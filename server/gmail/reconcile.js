'use strict';
// One bounded page per tick. Publish only completed passes. Never writes to
// either database and never retries or creates financial operations.
const reports=new WeakMap();
function reconciliation(auth,ledger){
  const state={results:new Map(),error:false,projectionError:false};
  reports.set(auth,state);
  const page=auth.prepare(`SELECT m.rowid AS n,m.account_id,m.message_id,m.activity_class,
    json_extract(m.candidate,'$.amountCents') cents,r.seq,m.detected_at
    FROM gmail_messages m LEFT JOIN gmail_cashin_ready r USING(account_id,message_id)
    WHERE m.rowid>? AND m.rowid<=? ORDER BY m.rowid LIMIT 250`);
  const incoming=ledger.db.prepare("SELECT amount_cents FROM demo_payments WHERE source='gmail' AND gmail_account_id=? AND gmail_message_id=?");
  const outgoing=ledger.db.prepare("SELECT amount_cents FROM demo_cashouts WHERE gmail_account_id IS NOT NULL AND gmail_account_id=? AND gmail_message_id=?");
  let start=0,end=0,next=0,pass=new Map();
  function tick(now=Date.now()){
    if(now<next && next-now<=60000)return;
    try{
      if(!start)end=auth.prepare('SELECT coalesce(max(rowid),0) n FROM gmail_messages').get().n;
      const rows=page.all(start,end);
      for(const r of rows){
        if(!['cashin','cashout'].includes(r.activity_class))continue;
        if(!pass.has(r.account_id))pass.set(r.account_id,{checked:0,unstaged:0,absent:0,mismatch:0});
        const s=pass.get(r.account_id);
        const args=[r.account_id,r.message_id];
        const [expected,wrong]=r.activity_class==='cashin'?[incoming,outgoing]:[outgoing,incoming];
        const row=expected.get(...args);
        s.checked++;
        if(!r.seq)s.unstaged++;
        if(!row && (!r.seq||now-r.detected_at>=60000))s.absent++;
        if(wrong.get(...args)||(row&&row.amount_cents!==r.cents))s.mismatch++;
      }
      start=rows.at(-1)?.n||0;
      if(!start||start>=end){
        state.results=pass;state.at=now;state.error=false;
        pass=new Map();start=0;next=now+60000;
      }
    }catch{
      state.error=true;start=0;pass=new Map();next=now+15000;
      console.error('Gmail read-only reconciliation failed.');
    }
  }
  return {tick,state};
}
module.exports={reconciliation,reports};
