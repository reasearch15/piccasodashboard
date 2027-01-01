'use strict';
const { randomUUID } = require('node:crypto');
const { openAuthDb, transaction } = require('../db');
const { unseal, withInbox, reason } = require('./connection');
const { recordVerified } = require('./cashin');
const { inspect, MAX_BYTES } = require('./parsers');

function createWorker(db, options) {
  const { concurrency, interval, key } = options;
  if (!key || (!options.allowNetwork && !options.factory) ||
      !Number.isInteger(interval) || interval < 5 || interval > 86400 ||
      !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8)
    throw new Error('Invalid or disabled Gmail worker configuration.');

  const keys = require('./signing-keys').keyStore(db, {
    dns: options.dns || (options.factory ? async()=>{ throw new Error(); } : undefined)
  });
  const { recovery, guarded } = require('./quarantine');
  const quarantine = recovery(db,options,keys);
  function claim() {
    const now = Date.now();
    return transaction(db, () => {
      if (db.prepare('SELECT count(*) n FROM gmail_accounts WHERE expires>?').get(now).n >= concurrency) return;
      const row = db.prepare(`SELECT a.*,c.nonce,c.tag,c.encrypted FROM gmail_accounts a
        JOIN gmail_credentials c ON a.id=c.account_id
        WHERE enabled=1 AND (cashin=1 OR cashout=1) AND due<=? AND (expires IS NULL OR expires<=?)
        ORDER BY due,id LIMIT 1`).get(now,now);
      if (!row) return;
      row.lease = randomUUID();
      db.prepare('UPDATE gmail_accounts SET lease=?,expires=? WHERE id=?').run(row.lease, now+90000,row.id);
      return row;
    });
  }

  async function sync(a) {
    const guard = () => {
      if (!db.prepare('SELECT 1 FROM gmail_accounts WHERE id=? AND lease=? AND expires>? AND enabled=1')
        .get(a.id,a.lease,Date.now())) throw new Error('Lease lost');
    };
    try {
      await withInbox(options, a.email, unseal(key,a), async (client,box) => {
        const validity = String(box.uidValidity);
        const last = a.validity === validity ? a.checkpoint : 0;
        const end = Number(box.uidNext) - 1;
        if (!Number.isSafeInteger(end) || end < last) throw new Error();
        // Freeze UIDNEXT before search. Include a day of timezone overlap,
        // then check INTERNALDATE to the millisecond. Never use unread state.
        const uids = end > last ? await client.search({
          uid: (last+1) + ':' + end, since: new Date(a.start_at - 86400000)
        }, { uid:true }) : [];
        if (!Array.isArray(uids)) throw new Error();
        const ids = uids.filter(uid => uid > last && uid <= end).sort((x,y) => x-y);
        const batch = ids.slice(0,25);
        for (const uid of batch) {
          guard();
          const meta = await client.fetchOne(String(uid), { uid:true, internalDate:true, size:true }, { uid:true });
          const received = meta?.internalDate?.getTime();
          if (!meta?.emailId || meta.uid !== uid || !Number.isFinite(received)) throw new Error();
          const message = String(meta.emailId);
          if (received < a.start_at || db.prepare('SELECT 1 FROM gmail_messages WHERE account_id=? AND message_id=?').get(a.id,message)) continue;
          let source, result = { outcome:'oversize' };
          if (meta.size <= MAX_BYTES) {
            const mail = await client.fetchOne(String(uid), { uid:true, source:{ maxLength:MAX_BYTES+1 } }, { uid:true });
            if (!mail?.source || mail.uid !== uid || String(mail.emailId) !== message) throw new Error();
            source = mail.source;
            // Gmail INTERNALDATE may signal a lagging server, never a time
            // source for DKIM. Retain the original for a later full check.
            if(options.clock && received>Date.now()+30000) options.clock.alarm('receipt_ahead');
            if(!options.clock?.unsafe()) result = await inspect(source,a,options.registry,message,keys);
          }
          transaction(db, () => {
            guard();
            // A separately approved gap recovery may have won during IMAP I/O.
            if(db.prepare('SELECT 1 FROM gmail_messages WHERE account_id=? AND message_id=?').get(a.id,message))return;
            if(source && options.clock?.unsafe()) result={outcome:'quarantine',reason:'clock_unreliable'};
            result=guarded(result);
            db.prepare(`INSERT INTO gmail_messages(account_id,message_id,folder,validity,uid,received_at,detected_at,outcome,candidate,verification_reason)
              VALUES(?,?,'INBOX',?,?,?,?,?,?,?)`).run(a.id,message,validity,uid,received,Date.now(),result.outcome,
                result.candidate ? JSON.stringify(result.candidate) : null,result.reason??null);
            recordVerified(db,a.id,message,result,options.production);
            if (result.outcome==='quarantine') quarantine.retain(a,message,source,result.reason);
            db.prepare('UPDATE gmail_accounts SET validity=?,checkpoint=? WHERE id=?').run(validity,uid,a.id);
          });
          if(options.clock?.unsafe()) break;
        }
        transaction(db, () => {
          guard();
          if(options.clock?.unsafe()){
            db.prepare("UPDATE gmail_accounts SET lease=NULL,expires=NULL,health='catching_up',due=0 WHERE id=?").run(a.id);
            return;
          }
          const more = ids.length > batch.length;
          const now = Date.now();
          db.prepare(`UPDATE gmail_accounts SET lease=NULL,expires=NULL,validity=?,checkpoint=?,failures=0,
            last_error=NULL,health=?,last_success=?,due=? WHERE id=?`)
            .run(validity,more ? batch.at(-1) : end,more ? 'catching_up' : 'healthy',now,more ? now : now+interval*1000,a.id);
        });
      });
    } catch (e) {
      const error = reason(e);
      const due = options.clock?.unsafe()?0:error === 'connection_failed' ? Date.now()+Math.min(900000,30000*2**Math.min(5,a.failures)) : null;
      db.prepare(`UPDATE gmail_accounts SET lease=NULL,expires=NULL,failures=failures+1,
        last_error=?,health=?,due=? WHERE id=? AND lease=?`).run(error,error,due,a.id,a.lease);
    }
  }
  let recovering = false;
  async function tick() {
    if(options.clock){
      await options.clock.poll();
      if(options.clock.unsafe())return;
    }
    const work = [];
    if (!recovering) {
      recovering = true;
      work.push(quarantine.retry().finally(()=>{recovering=false;}));
    }
    for (let i=0; i<concurrency; i++) {
      const row = claim();
      if (!row) break;
      work.push(sync(row));
    }
    await Promise.all(work);
  }
  return { tick };
}

if (require.main === module) {
  const config = require('../config').loadConfig(process.env);
  if ((config.ledgerMode !== 'demo' && !config.gmail.production) || !config.gmail.allowNetwork || !config.gmail.key) {
    console.error('Gmail worker disabled. Requires enabled Gmail mode, explicit network permission and a key.');
    process.exit(1);
  }
  const db=openAuthDb(config.dataDir);
  if(config.gmail.production) config.gmail.clock=require('./clock').monitor(db,config.gmail.interval);
  const worker = createWorker(db,config.gmail);
  const pulse=()=>db.prepare('INSERT OR REPLACE INTO gmail_worker_health VALUES(1,?)').run(Date.now());
  pulse();
  setInterval(pulse,10000);
  // Leases bound concurrent connections even across independent processes.
  const run = () => worker.tick().catch(() => console.error('Gmail worker database operation failed.'));
  setInterval(run, 2000);
  run();
}
module.exports = { createWorker };
