'use strict';
const { randomBytes, createHmac } = require('node:crypto');
const { transaction } = require('../db');
const { pendingDraft } = require('./projection');

const BATCH = 25;
function configuration(env, mode) {
  const setting=env.PICASSO_DEMO_GMAIL_CASHIN || 'off';
  if (setting==='off') return null;
  if (mode!=='demo' || env.NODE_ENV==='production' ||
      !['127.0.0.1','::1'].includes(env.PICASSO_HOST || '127.0.0.1') ||
      env.PICASSO_TRUST_PROXY==='true' || !['selected','forward'].includes(setting))
    throw new Error('Gmail cash-in is restricted to local loopback DEMO mode (selected or forward).');
  if (setting==='selected') return {setting};
  const raw=env.PICASSO_DEMO_GMAIL_CASHIN_FROM;
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(raw) ||
      !Number.isFinite(Date.parse(raw)) || new Date(raw).toISOString()!==raw.replace('Z','.000Z'))
    throw new Error('Set PICASSO_DEMO_GMAIL_CASHIN_FROM to a valid UTC instant YYYY-MM-DDTHH:mm:ssZ.');
  return {setting,from:Date.parse(raw)};
}

// Only the Chime verifier supplies a live checkKeys guard. The sequence is
// written atomically with shadow intake/recovery, never seeded from history.
function recordVerified(db,account,message,result,production=false) {
  const c=result.candidate;
  if (result.outcome!=='shadow' || typeof result.checkKeys!=='function' ||
      c?.provider!=='Chime' || !(c.direction==='cashin' || production && c.direction==='cashout') || c.status!=='completed' ||
      c.accountId!==account || c.gmailMessageId!==message) return;
  db.prepare(`INSERT INTO gmail_cashin_ready(account_id,message_id) VALUES(?,?)
    ON CONFLICT(account_id,message_id) DO NOTHING`).run(account,message);
}

const fields=`m.rowid AS observation,m.account_id,m.message_id,m.received_at,m.detected_at,
  m.outcome,m.verification_reason,m.candidate,a.nickname,a.enabled,a.cashin,a.cashout,a.removed_at`;
const batchSql=`SELECT r.seq,${fields} FROM gmail_cashin_ready r
  JOIN gmail_messages m ON m.account_id=r.account_id AND m.message_id=r.message_id
  JOIN gmail_accounts a ON a.id=m.account_id
  WHERE r.seq>? ORDER BY r.seq LIMIT ?`;

// Phase 2A stores authenticated classification, not raw signatures. Only
// Chime's verified path can write this shadow shape in normal intake.
function eligible(row,out=false) {
  if (!row || !row.enabled || !(out ? row.cashout : row.cashin) || row.removed_at!==null ||
      row.outcome!=='shadow' || row.verification_reason!==null || !row.message_id || !row.account_id) return null;
  let c;
  try { c=JSON.parse(row.candidate); } catch { return null; }
  const name=out?c?.recipient:c?.sender;
  if (c?.provider!=='Chime' || c.direction!==(out?'cashout':'cashin') || c.status!=='completed' || c.currency!=='USD' ||
      c.accountId!==row.account_id || c.gmailMessageId!==row.message_id ||
      !Number.isSafeInteger(c.amountCents) || c.amountCents<=0 || c.amountCents>2147483647 ||
      typeof name!=='string' || !name.trim() || name.length>80 || /[\x00-\x1f@]/.test(name) ||
      typeof c.notificationAt!=='string' || !Number.isFinite(Date.parse(c.notificationAt)) ||
      new Date(c.notificationAt).toISOString()!==c.notificationAt) return null;
  return {...pendingDraft({outcome:'shadow',candidate:c},row.message_id),receivedAt:c.notificationAt,
    nickname:row.nickname,authentication:'passed'};
}

function projector(db,ledger,events,options) {
  if (!options) return null;
  if (ledger.mode!=='demo' || !['forward','selected'].includes(options.setting)) throw new Error('DEMO only.');
  const forward=options.setting==='forward';
  const secret=randomBytes(32);
  const lookup=db.prepare(`SELECT ${fields} FROM gmail_messages m JOIN gmail_accounts a ON a.id=m.account_id WHERE m.rowid=?`);
  const existing=ledger.db.prepare("SELECT status FROM demo_payments WHERE source='gmail' AND gmail_account_id=? AND gmail_message_id=?");
  const cursorKey='gmail_cashin_seq';
  const startKey='gmail_cashin_from';
  const batch=db.prepare(batchSql);
  if (forward) {
    if (!Number.isSafeInteger(options.from)) throw new Error('Missing Gmail cash-in boundary.');
    transaction(ledger.db,()=>{
      if (ledger.meta(startKey)!==String(options.from)) {
        const high=db.prepare('SELECT coalesce(max(seq),0) AS n FROM gmail_cashin_ready').get().n;
        ledger.setMeta(cursorKey,high);
        ledger.setMeta(startKey,options.from);
      }
    });
  }

  function tick() {
    if (!forward || ledger.meta(startKey)!==String(options.from)) return 0;
    const cursor=Number(ledger.meta(cursorKey));
    const rows=batch.all(cursor,BATCH);
    if (!rows.length) return 0;
    const count=transaction(ledger.db,()=>{
      if (ledger.meta(startKey)!==String(options.from) || Number(ledger.meta(cursorKey))!==cursor) return 0;
      let n=0;
      for (const row of rows) {
        const p=eligible(row);
        if (!p || row.received_at<options.from || row.detected_at<options.from || Date.parse(p.receivedAt)<options.from) continue;
        if (ledger.insertGmailPayment(p)) n++;
      }
      ledger.setMeta(cursorKey,rows.at(-1).seq);
      return n;
    });
    if (count) events.publish(['payments']);
    return count;
  }

  // Bind a single admin selection to the exact metadata previewed in this
  // process. No Gmail message or account ID travels in the selection token.
  function selection(row) {
    const p=eligible(row);
    if (!p) return null;
    const prior=existing.get(p.accountId,p.messageId);
    if (prior) return {status:prior.status};
    const digest=createHmac('sha256',secret).update(JSON.stringify([row.observation,p])).digest('base64url');
    return {ticket:row.observation+'.'+digest};
  }
  function select(ticket,user) {
    const invalid=()=>{throw Object.assign(new Error('Not eligible or already projected. Refresh Detected Emails.'),{status:409});};
    if (typeof ticket!=='string' || !/^\d{1,16}\.[\w-]{43}$/.test(ticket)) invalid();
    const row=lookup.get(Number(ticket.split('.')[0]));
    if (selection(row)?.ticket!==ticket) invalid();
    const id=transaction(ledger.db,()=>ledger.insertGmailPayment(eligible(row),user.id));
    if (!id) invalid();
    events.publish(['payments']);
    return id;
  }
  let timer;
  function start() {
    if (!forward || timer) return;
    const run=()=>{
      try { tick(); } catch { console.error('DEMO Gmail cash-in batch failed. Retrying.'); }
    };
    timer=setInterval(run,3000);
    timer.unref();
    run();
  }
  return {start,stop:()=>clearInterval(timer),tick,select,setting:options.setting,
    preview:id=>selection(lookup.get(id))};
}
module.exports={eligible,configuration,recordVerified,projector,batchSql};
