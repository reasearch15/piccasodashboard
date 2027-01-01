'use strict';
const crypto = require('node:crypto');
const { transaction } = require('../db');
const { recordVerified } = require('./cashin');
const { inspect } = require('./parsers');
const { KeyError } = require('./signing-keys');
const AGE = 72*3600000;
const MAX_ATTEMPTS = 24;
const MAX_BYTES = 32*1024*1024;
const MAX_ROWS = 256;

function guarded(result) {
  try { result.checkKeys?.(); return result; }
  catch(e) {
    if (!(e instanceof KeyError)) throw e;
    return {outcome:e.retry?'quarantine':'suspicious',reason:e.message};
  }
}
function recovery(db,options,keys) {
  const key=crypto.hkdfSync('sha256',options.key,Buffer.alloc(0),'picasso/gmail/quarantine/v1',32);
  const aad=(id,message)=>Buffer.from(JSON.stringify([id,message]));
  function finish(id,message,result) {
    const updated=db.prepare(`UPDATE gmail_messages SET outcome=?,candidate=?,verification_reason=?
      WHERE account_id=? AND message_id=? AND outcome='quarantine'`)
      .run(result.outcome,result.candidate?JSON.stringify(result.candidate):null,result.reason??null,id,message);
    db.prepare('DELETE FROM gmail_quarantine WHERE account_id=? AND message_id=?').run(id,message);
    if (updated.changes) recordVerified(db,id,message,result,options.production);
    if (updated.changes && ['shadow','request','direction_disabled'].includes(result.outcome))
      db.prepare('UPDATE gmail_key_health SET last_recovery=?').run(Date.now());
  }

  // Called inside the same short transaction as intake and checkpoint advancement.
  function retain(a,message,source,reason) {
    const used=db.prepare('SELECT count(*) n,coalesce(sum(length(ciphertext)),0) bytes FROM gmail_quarantine').get();
    if (used.n>=MAX_ROWS || used.bytes+source.length>MAX_BYTES)
      return finish(a.id,message,{outcome:'suspicious',reason:'storage_limit'});
    const nonce=crypto.randomBytes(12);
    const cipher=crypto.createCipheriv('aes-256-gcm',key,nonce);
    cipher.setAAD(aad(a.id,message));
    const ciphertext=Buffer.concat([cipher.update(source),cipher.final()]);
    const now=Date.now();
    db.prepare(`INSERT INTO gmail_quarantine(account_id,message_id,reason,nonce,tag,ciphertext,cashin,cashout,due,expires)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(a.id,message,reason,nonce,cipher.getAuthTag(),ciphertext,a.cashin,a.cashout,now+30000,now+AGE);
  }
  function claim() {
    const now=Date.now();
    return transaction(db,()=>{
      for(const r of db.prepare('SELECT account_id,message_id FROM gmail_quarantine WHERE expires<=?').all(now))
        finish(r.account_id,r.message_id,{outcome:'suspicious',reason:'retention_expired'});
      const row=db.prepare(`SELECT q.*,a.version,a.email FROM gmail_quarantine q JOIN gmail_accounts a ON a.id=q.account_id
        WHERE a.enabled=1 AND a.removed_at IS NULL AND (a.cashin=1 OR a.cashout=1)
        AND q.due<=? AND (q.lease_until IS NULL OR q.lease_until<=?) ORDER BY q.due LIMIT 1`).get(now,now);
      if (!row) return;
      row.lease=crypto.randomUUID();
      db.prepare('UPDATE gmail_quarantine SET lease=?,lease_until=? WHERE account_id=? AND message_id=?')
        .run(row.lease,now+60000,row.account_id,row.message_id);
      return row;
    });
  }
  async function retry() {
    if (options.clock?.unsafe()) return;
    const row=claim();
    if (!row) return;
    const {account_id:id,message_id:message}=row;
    let raw, result;
    try {
      const cipher=crypto.createDecipheriv('aes-256-gcm',key,row.nonce);
      cipher.setAAD(aad(id,message));
      cipher.setAuthTag(row.tag);
      raw=Buffer.concat([cipher.update(row.ciphertext),cipher.final()]);
    } catch { result={outcome:'quarantine',reason:'decryption_error'}; }
    if (raw) {
      const a=db.prepare('SELECT id,email,cashin,cashout FROM gmail_accounts WHERE id=?').get(id);
      a.cashin &= row.cashin;
      a.cashout &= row.cashout;
      try { result=await inspect(raw,a,options.registry,message,keys); }
      finally { raw.fill(0); }
    }
    transaction(db,()=>{
      const now=Date.now();
      if (!db.prepare(`SELECT 1 FROM gmail_quarantine q JOIN gmail_accounts a ON a.id=q.account_id
        WHERE q.lease=? AND q.lease_until>? AND q.expires>? AND a.enabled=1 AND a.version=?`)
        .get(row.lease,now,now,row.version)) return;
      if(options.clock?.unsafe()) {
        db.prepare('UPDATE gmail_quarantine SET lease=NULL,lease_until=NULL WHERE lease=?').run(row.lease);
        return;
      }
      result=guarded(result);
      if (result.outcome!=='quarantine') return finish(id,message,result);
      const tries=row.attempts+1;
      if (tries>=MAX_ATTEMPTS) return finish(id,message,{outcome:'suspicious',reason:'retry_limit'});
      db.prepare(`UPDATE gmail_quarantine SET attempts=?,reason=?,due=?,lease=NULL,lease_until=NULL WHERE lease=?`)
        .run(tries,result.reason,now+Math.min(6*3600000,30000*2**tries),row.lease);
    });
  }
  return {retain,retry};
}
function summary(db) {
  const h=db.prepare('SELECT * FROM gmail_key_health').get();
  const q=db.prepare(`SELECT count(*) quarantined, count(*) FILTER (WHERE enabled=1 AND (a.cashin=1 OR a.cashout=1)) pending,
    min(CASE WHEN enabled=1 AND (a.cashin=1 OR a.cashout=1) THEN max(due_time,coalesce(lease_until,0)) END) nextRetry
    FROM (SELECT account_id,due AS due_time,lease_until FROM gmail_quarantine) q JOIN gmail_accounts a ON a.id=q.account_id`).get();
  const rejected=db.prepare("SELECT count(*) n FROM gmail_messages WHERE outcome IN ('malformed','suspicious','oversize')").get().n;
  const activeFailure=db.prepare("SELECT state FROM gmail_key_cache WHERE expires>? AND state NOT IN ('valid','pending') ORDER BY touched DESC LIMIT 1").get(Date.now());
  const reason=db.prepare('SELECT reason FROM gmail_quarantine ORDER BY due LIMIT 1').get()?.reason || activeFailure?.state ||
    db.prepare(`SELECT verification_reason reason FROM gmail_messages WHERE outcome='suspicious'
      AND verification_reason IS NOT NULL ORDER BY detected_at DESC LIMIT 1`).get()?.reason;
  return {...q,rejected,unknown:h?.discoveries??0,failures:h?.failures??0,lastRefresh:h?.last_refresh??null,
    lastRecovery:h?.last_recovery??null,detail:explain(reason),
    status:q.quarantined||activeFailure?'Needs attention':h?.last_refresh?'Available':'Awaiting verification'};
}
const authenticatedReasons={
    invalid_mime_structure:'Invalid MIME structure.',invalid_transfer_encoding:'Invalid transfer encoding.',
    invalid_text_encoding:'Invalid text encoding.',invalid_subject:'Invalid subject encoding.',
    unsupported_date_format:'Unexpected UTC date format.',invalid_notification_date:'Invalid date or weekday.',
    body_mismatch:'Plain text and HTML summaries disagree.',
    unsupported_payment_template:'Unsupported Chime notification template.',
    ambiguous_payment_state:'Unclear payment status or conflicting content.',
    notification_decode_error:'Unable to decode authenticated notification.'
};
const explanations={
    signature_timestamp_in_future:'Signature is in the future. Waiting for fresh verification.',
    signature_time_invalid:'Signature time invalid or in the future. Waiting for full verification.',
    signature_expired:'Signature expired. Review the original and server time.',
    clock_unreliable:'Server time unreliable. Waiting for synchronization and fresh verification.',
    ...authenticatedReasons,
    invalid_envelope:'Invalid mail envelope.',authentication_error:'Unable to complete sender verification.',
    account_removed:'Account removed. Retained email discarded.',
    revoked:'Signing key revoked. Message rejected.', malformed_key:'Invalid public key. Message rejected.',
    invalid_selector:'Unapproved signing domain or invalid selector.',invalid_signature:'Sender or signature checks failed.',
    missing_key:'Public key unavailable. Waiting for DNS.',dns_timeout:'DNS timed out. A retry is scheduled.',
    dns_failure:'DNS lookup failed. Waiting to retry.',rate_limit:'Lookup limit reached. Waiting to retry.',
    refresh_busy:'Key refresh in progress.',storage_limit:'Encrypted storage limit reached. Message rejected.',
    retry_limit:'Retry limit reached. Message rejected.',retention_expired:'Retention expired. Email content removed.',
    decryption_error:'Cannot decrypt retained mail. Check worker key configuration.'
  };
function explain(reason) { return Object.hasOwn(explanations,reason) ? explanations[reason] : null; }
module.exports={recovery,guarded,summary,explain,authenticatedReasons};
