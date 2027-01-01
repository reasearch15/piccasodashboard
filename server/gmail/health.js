'use strict';
const {authenticatedReasons}=require('./quarantine');

function mailboxHealth(db,id,now){
  const heartbeat=db.prepare('SELECT heartbeat FROM gmail_audit_pulse').get()?.heartbeat;
  const stale=!heartbeat||heartbeat>now+5000||now-heartbeat>60000;
  const jobs=db.prepare('SELECT * FROM gmail_audit_jobs WHERE account_id=?').all(id).map(j=>{
    const p=j.progress?JSON.parse(j.progress):null;
    const period=j.kind==='rolling'?900000:86400000;
    const overdue=now-j.due>300000 || (p && now-p.start>period+300000) ||
      (j.last_success&&now-j.last_success>period+300000) || j.due>now+period+5000;
    return {kind:j.kind,last:j.last_success,next:j.due,changed:j.changed_at,checked:p?.checked,
      error:j.error,failures:j.failures,overdue:!!overdue};
  });
  const gaps=db.prepare(`SELECT count(*) total,
    count(*) FILTER(WHERE classification IN ('cashin','cashout')) financial
    FROM gmail_audit_gaps g WHERE account_id=? AND NOT EXISTS
    (SELECT 1 FROM gmail_messages m WHERE m.account_id=g.account_id AND m.message_id=g.message_id)`).get(id);
  const alert=!!(gaps.total||stale||jobs.length!==2||jobs.some(j=>j.error||j.overdue||j.changed>now-86400000));
  return {stale,jobs,gaps,alert};
}

// Read only indexed recent intake and the last 25 financial handoffs per account.
// Legacy "malformed" observations carry no evidence of authentication.
function ingestion(auth,ledger,now=Date.now(),production=false){
  const clock=production?require('./clock').health(auth,now):{};
  const audit=require('./reconcile').reports.get(auth);
  const totals=auth.prepare(`SELECT count(*) rejected,
    count(*) FILTER(WHERE verification_reason='invalid_signature' AND received_at>detected_at+60000) clockReview,
    count(*) FILTER(WHERE verification_reason IN ('retry_limit','retention_expired','storage_limit')) exhausted
    FROM gmail_messages WHERE account_id=? AND outcome IN ('malformed','suspicious','oversize')`);
  const held=auth.prepare('SELECT count(*) n FROM gmail_quarantine WHERE account_id=?');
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
  return auth.prepare('SELECT id,enabled,cashin,cashout,checkpoint,last_success,failures,health FROM gmail_accounts WHERE removed_at IS NULL').all().map(a=>{
    const {rejected,exhausted,clockReview}=totals.get(a.id);
    const quarantine=held.get(a.id).n;
    const scan=audit?.results.get(a.id);
    const reconciliationError=!!(audit?.error||audit?.projectionError);
    const syncError=!!(a.failures||a.last_success>now+5000||
      (production&&(!a.last_success||now-a.last_success>Math.max(180000,(clock.interval_seconds||30)*3000))));
    const recent=misses.all(a.id,now-86400000);
    const authFailures=recent.filter(r=>r.outcome==='suspicious').length;
    const timing=recent.filter(r=>['signature_timestamp_in_future','signature_time_invalid','clock_unreliable'].includes(r.verification_reason)).length;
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
    const mailbox=production&&!paused?mailboxHealth(auth,a.id,now):null;
    const stale=!lastPulse || now-lastPulse>60000 || lastPulse>now+5000;
    const critical=!!(mailbox?.alert||clock.reason||syncError||reconciliationError||scan?.unstaged||scan?.absent||scan?.mismatch||
      authFailures>=2||clockReview||timing||exhausted||verified>=2||malformed>=2||missing||stale);
    const status=paused?'Paused':critical?'Needs attention':verified||malformed||rejected||quarantine?'Review':
      waiting?'Projecting':samples.length?'Up to date':'Awaiting payments';
    return {id:a.id,status,alert:!!clock.reason||(!paused&&critical),verified,malformed,stale,missing,waiting,projected,
      authFailures,timing,clockReview,exhausted,quarantine,rejected,checkpoint:a.checkpoint,syncError,clock,
      mailbox,scan,scanAt:audit?.at,reconciliationError,
      latest:samples[0]?.detected_at??null,capped:recent.length===200};
  });
}
module.exports={ingestion,mailboxHealth};
