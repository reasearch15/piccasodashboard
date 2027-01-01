'use strict';
const {authenticatedReasons}=require('./quarantine');

// Read only indexed recent intake and the last 25 financial handoffs per account.
// Legacy "malformed" observations carry no evidence of authentication.
function ingestion(auth,ledger,now=Date.now()){
  const cursor=Number(ledger.meta('gmail_live_sequence')??0);
  const lastPulse=auth.prepare('SELECT heartbeat FROM gmail_worker_health').get()?.heartbeat;
  const misses=auth.prepare(`SELECT outcome,verification_reason FROM gmail_messages
    WHERE account_id=? AND detected_at>=? AND outcome IN ('malformed','unsupported','suspicious','oversize','quarantine')
    ORDER BY detected_at DESC LIMIT 200`);
  const candidates=auth.prepare(`SELECT r.message_id,r.seq,m.detected_at,m.activity_class
    FROM gmail_cashin_ready r JOIN gmail_messages m USING(account_id,message_id)
    WHERE r.account_id=? ORDER BY r.seq DESC LIMIT 25`);
  const lookup={
    cashin:ledger.db.prepare("SELECT 1 FROM demo_payments WHERE source='gmail' AND gmail_account_id=? AND gmail_message_id=?"),
    cashout:ledger.db.prepare('SELECT 1 FROM demo_cashouts WHERE gmail_account_id IS NOT NULL AND gmail_account_id=? AND gmail_message_id=?')
  };
  return auth.prepare('SELECT id,enabled,cashin,cashout FROM gmail_accounts WHERE removed_at IS NULL').all().map(a=>{
    const recent=misses.all(a.id,now-86400000);
    const verified=recent.filter(x=>Object.hasOwn(authenticatedReasons,x.verification_reason)).length;
    const malformed=recent.filter(x=>x.outcome==='malformed'&&!Object.hasOwn(authenticatedReasons,x.verification_reason)).length;
    const samples=candidates.all(a.id);
    let missing=0,waiting=0,projected=0;
    for(const row of samples){
      if(lookup[row.activity_class]?.get(a.id,row.message_id)) projected++;
      else if(row.seq>cursor && now-row.detected_at<60000) waiting++;
      else missing++;
    }
    const paused=!a.enabled||!(a.cashin||a.cashout);
    const stale=!lastPulse || now-lastPulse>60000;
    const critical=verified>=2 || malformed>=2 || missing>0 || stale;
    const status=paused?'Paused':critical?'Needs attention':verified||malformed||recent.some(x=>x.outcome==='quarantine')?'Review':
      waiting?'Projecting':samples.length?'Up to date':'Awaiting payments';
    return {id:a.id,status,alert:!paused&&critical,verified,malformed,stale,missing,waiting,projected,
      latest:samples[0]?.detected_at??null,capped:recent.length===200};
  });
}
module.exports={ingestion};
