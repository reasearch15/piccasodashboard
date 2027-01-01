'use strict';
const { randomUUID, createHmac } = require('node:crypto');
const { transaction } = require('../db');
const { seal, unseal, withInbox, reason } = require('./connection');

function reject(status, message) {
  throw Object.assign(new Error(message), { status });
}
function flag(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') reject(400, 'Expected a switch value.');
  return Number(value);
}

function routes(accounts, config, roles, cashin,ledger) {
  const db = accounts.db;
  const options = config.gmail;
  const available = (config.ledgerMode === 'demo' || options.production) && !!options?.key && !!(options.allowNetwork || options.factory);
  const base = '/api/gmail/accounts';
  const activity = require('./activity').reader(db, cashin);
  const audit = (user, action, id) => accounts.audit(user, 'gmail_' + action, { id });
  const lookup = id => db.prepare(`SELECT a.*,c.nonce,c.tag,c.encrypted FROM gmail_accounts a
      JOIN gmail_credentials c ON a.id=c.account_id WHERE id=? AND removed_at IS NULL`).get(id);
  let testing = 0;
  let recent = [];

  async function check(user, id, email, getPassword, saved) {
    recent = recent.filter(t => t > Date.now() - 60000);
    if (testing >= 2 || recent.length >= 20) reject(429, 'Please retry the connection test later.');
    testing++;
    recent.push(Date.now());
    let error;
    try {
      await withInbox(options, email, getPassword(), () => true);
    } catch (e) { error = reason(e); }
    finally { testing--; }
    transaction(db, () => {
      audit(user, error ? 'test_failed' : 'test_ok', id);
      if (saved) db.prepare(`UPDATE gmail_accounts SET health=?,last_error=?,
        due=CASE WHEN ? IN ('auth_failed','credential_error') THEN NULL ELSE COALESCE(due,0) END
        WHERE id=? AND version=? AND lease IS NULL`)
        .run(error || 'connected', error || null, error || null, id, saved.version);
    });
    if (error) reject(422, 'Connection test failed. ' + error);
  }

  async function mutate({ user, params, body }, action) {
    if (!available) reject(503, 'Local Gmail access is disabled.');
    let id = params.id || randomUUID();
    const old = params.id && lookup(id);
    if (params.id && !old) reject(404, 'Mailbox not found.');
    const password = typeof body.password === 'string' ? body.password.replace(/ /g, '') : '';
    const email = old ? old.email : String(body.email || '').trim().toLowerCase();
    if (!/^[^@\s\x00-\x1f]+@[^@\s\x00-\x1f]+\.[a-z]{2,}$/i.test(email) || email.length > 254)
      reject(400, 'Enter a valid Gmail address.');
    const mailboxKey = createHmac('sha256',options.key).update('mailbox:'+email).digest('hex');
    if (!old) {
      const retired = db.prepare('SELECT id FROM gmail_accounts WHERE mailbox_key=? AND removed_at IS NOT NULL').get(mailboxKey);
      if (retired) id = retired.id;
    }
    if (old && body.email !== undefined && body.email !== email) reject(400, 'Add different mailboxes separately.');
    if ((!old || password) && !/^[a-z0-9]{16}$/i.test(password)) reject(400, 'Enter a 16-character App Password.');
    if (action === 'test') {
      await check(user, id, email, () => password || unseal(options.key, old), !password && old);
      return { body: { connected: true } };
    }

    const nickname = body.nickname ?? old?.nickname;
    if (typeof nickname !== 'string' || !nickname.trim() || nickname.length > 64 || /[\x00-\x1f]/.test(nickname))
      reject(400, 'Enter a nickname up to 64 characters.');
    const start = body.startAt === undefined ? old?.start_at ?? Date.now() : Date.parse(body.startAt);
    if (!Number.isFinite(start) || start < 0 || start > Date.now() + 60000) reject(400, 'Invalid initial date.');
    const enabled = flag(body.enabled, old?.enabled ?? 1);
    const incoming = flag(body.cashin, old?.cashin ?? 1);
    const outgoing = flag(body.cashout, old?.cashout ?? 1);
    if (action === 'save' && password) await check(user, id, email, () => password);
    return transaction(db, () => {
      if (old && lookup(id)?.version !== old.version) reject(409, 'Mailbox changed. Refresh first.');
      if (action === 'remove') {
        db.prepare("UPDATE gmail_messages SET outcome='suspicious',verification_reason='account_removed' WHERE account_id=? AND outcome='quarantine'").run(id);
        db.prepare('DELETE FROM gmail_quarantine WHERE account_id=?').run(id);
        db.prepare('DELETE FROM gmail_credentials WHERE account_id=?').run(id);
        db.prepare(`UPDATE gmail_accounts SET enabled=0,email=NULL,removed_at=?,lease=NULL,expires=NULL,
          version=version+1,due=NULL WHERE id=?`).run(Date.now(), id);
      } else if (action === 'sync') {
        if (!old.enabled || !(old.cashin || old.cashout) || old.expires > Date.now()) reject(409, 'Enable the mailbox or wait for the current sync.');
        db.prepare("UPDATE gmail_accounts SET due=0,health='queued' WHERE id=?").run(id);
      } else {
        if (!old) {
          if (db.prepare('SELECT 1 FROM gmail_accounts WHERE email=?').get(email)) reject(409, 'Mailbox already registered.');
          // Re-adding a retired mailbox preserves message identities across rescans.
          if (db.prepare('SELECT 1 FROM gmail_accounts WHERE id=? AND removed_at IS NOT NULL').get(id)) {
            db.prepare(`UPDATE gmail_accounts SET nickname=?,email=?,enabled=?,cashin=?,cashout=?,start_at=?,
              removed_at=NULL,version=version+1,due=0,checkpoint=0,validity=NULL,last_success=NULL WHERE id=?`)
              .run(nickname.trim(),email,enabled,incoming,outgoing,start,id);
          } else {
            db.prepare(`INSERT INTO gmail_accounts(id,nickname,email,enabled,cashin,cashout,start_at,mailbox_key,due)
              VALUES(?,?,?,?,?,?,?,?,0)`).run(id,nickname.trim(),email,enabled,incoming,outgoing,start,mailboxKey);
          }
        } else {
          db.prepare(`UPDATE gmail_accounts SET nickname=?,enabled=?,cashin=?,cashout=?,
            checkpoint=CASE WHEN start_at=? THEN checkpoint ELSE 0 END,start_at=?,version=version+1,
            lease=NULL,expires=NULL,due=0 WHERE id=?`).run(nickname.trim(), enabled, incoming, outgoing, start, start, id);
        }
        if (password) {
          db.prepare('INSERT OR REPLACE INTO gmail_credentials VALUES(?,?,?,?)').run(id, ...seal(options.key,id,password));
          db.prepare("UPDATE gmail_accounts SET health='connected',last_error=NULL,failures=0 WHERE id=?").run(id);
          if (old) audit(user,'password_replaced',id);
        }
        if (old && enabled !== old.enabled) audit(user, enabled ? 'enabled' : 'disabled', id);
      }
      audit(user, action === 'save' ? old ? 'updated' : 'created' : action, id);
      return { body: { id } };
    });
  }

  const health=()=>require('./health').ingestion(db,ledger,Date.now(),!options.factory);
  return [
    ...(options.production ? [
      {method:'GET',path:'/api/gmail/health',roles,noTouch:true,handler:()=>({body:{ingestion:health()}})},
      ...require('./review').routes(accounts,ledger,config,roles)
    ]:[]),
    ...(cashin ? [{ method:'POST',path:'/api/gmail/cashin/select',roles,handler:({req,body,user})=>{
      if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
          Object.keys(req.headers).some(k=>k==='forwarded'||k==='x-real-ip'||k.startsWith('x-forwarded-')))
        reject(403,'Local DEMO only.');
      const id=cashin.select(body.ticket,user);
      audit(user,'cashin_selected',id);
      return {status:201,body:{id}};
    }}] : []),
    { method:'POST',path:'/api/gmail/activity',roles,handler:({body})=>({body:activity(body)}) },
    { method: 'GET', path: base, roles, handler: () => ({ body: {
      ...(options.production && {ingestion:health()}),
      available, production:options.production, heartbeat:db.prepare('SELECT heartbeat FROM gmail_worker_health').get()?.heartbeat, cashinMode:cashin?.setting??'off', verification: require('./quarantine').summary(db), accounts: db.prepare(`SELECT id,nickname,email,enabled,cashin,cashout,start_at AS startAt,
        CASE WHEN enabled=0 THEN 'disabled' WHEN expires>? THEN 'syncing' ELSE health END AS status,
        last_error AS error,last_success AS lastSuccess,
        (SELECT count(*) FROM gmail_messages WHERE account_id=a.id) AS messages
        FROM gmail_accounts a WHERE removed_at IS NULL ORDER BY nickname COLLATE NOCASE`).all(Date.now())
    } }) },
    { method:'POST',path:'/api/gmail/verification/retry',roles,handler:({user})=>{
      if (!available) reject(503,'Local Gmail access is disabled.');
      return transaction(db,()=>{
        const now=Date.now();
        const {changes}=db.prepare(`UPDATE gmail_quarantine SET due=? WHERE expires>? AND
          (lease_until IS NULL OR lease_until<=?) AND account_id IN
          (SELECT id FROM gmail_accounts WHERE enabled=1 AND (cashin=1 OR cashout=1))`).run(now,now,now);
        if (changes) db.exec(`UPDATE gmail_key_cache SET expires=0 WHERE lease IS NULL
          AND state IN ('dns_timeout','dns_failure','rate_limit','missing_key')`);
        audit(user,'verification_retry',null);
        return {body:{queued:changes}};
      });
    } },
    ...[['','save'],['/test','test'],['/:id/edit','save'],['/:id/test','test'],['/:id/remove','remove'],['/:id/sync','sync']]
      .map(([suffix,action]) => ({ method:'POST', path:base+suffix, roles, handler: args => mutate(args,action) }))
  ];
}
module.exports = { routes };
