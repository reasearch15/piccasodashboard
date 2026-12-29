'use strict';
// Standalone load test. No .env, network client, or existing database.
const {fixture}=require('./mock-gmail');
const {reader,query}=require('../server/gmail/activity');
const {transaction}=require('../server/db');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const count=100000;
const end=Date.now(),day=86400000;
async function main(){
  const {srv,db,admin,add}=await fixture();
  try {
    const ids=['East','West','North','South'];
    for(let i=0;i<ids.length;i++) ids[i]=await add(ids[i]);
    const put=db.prepare(`INSERT INTO gmail_messages(account_id,message_id,folder,validity,uid,received_at,detected_at,outcome,candidate,verification_reason)
      VALUES(?,?,'INBOX','1',?,?,?,?,?,?)`);
    transaction(db,()=>{
      for(let i=1;i<=count;i++){
        const account=ids[Math.floor(i/11)%4],message=String(1000000000+i);
        const received=end-90000*Math.floor(i/3);
        const kind=['cashin','cashout','cashin','request','cashin','unsupported','cashout','quarantine','cashin','suspicious','cashout'][i%11];
        const name='Example'+Math.floor(i/11)%1000+' T.';
        const candidate=kind.startsWith('cash')?JSON.stringify({direction:kind,amountCents:i,notificationAt:new Date(received-500).toISOString(),
          [kind==='cashin'?'sender':'recipient']:name,accountId:account,gmailMessageId:message,provider:'Chime',currency:'USD',
          status:'completed',reference:null,occurredAt:null}):null;
        put.run(account,message,i,received,received+1000,candidate?'shadow':kind,candidate,
          kind==='suspicious'?'invalid_signature':kind==='quarantine'?'dns_timeout':null);
      }
    });
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const file=path.join(srv.dataDir,'auth.db');
    console.log('Auth DB bytes',fs.statSync(file).size,'records',db.prepare('SELECT count(*) n FROM gmail_messages').get().n);
    const read=reader(db), all={from:0,until:end+1};
    let cursor=null,deep=null,pages=0,seen=new Set();
    do {
      if(pages===900) deep=cursor;
      const page=read({...all,limit:100,cursor});
      for(const row of page.changes) { assert.ok(!seen.has(row.token));seen.add(row.token); }
      cursor=page.next; pages++;
    }while(cursor);
    assert.equal(seen.size,count);
    console.log('Full traversal pages',pages,'unique',seen.size);
    const sample=read({},end);
    const scenarios={last24:{},deep:{...all,cursor:deep,limit:100},week:{from:end-day*7},month:{from:end-day*30},
      custom:{from:end-day*11,until:end-day*10},account:{...all,account:ids[0]},
      first:{...all,search:'Example421'},full:{...all,search:'Example421 T.'},
      combined:{...all,search:'Example421 T.',category:'cashout',account:ids[1]},delta:{known:sample.order}};
    for(const category of ['cashin','cashout','request','quarantine','unsupported','rejected']) scenarios[category]={category};
    function stats(ms){
      ms.sort((a,b)=>a-b);
      return [ms[Math.floor(ms.length/2)],ms[Math.ceil(ms.length*.95)-1]].map(x=>x.toFixed(3)).join('/');
    }
    for(const [label,filters] of Object.entries(scenarios)) {
      const {sql,args}=query(filters,end);
      const plan=db.prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(x=>x.detail).join(' ');
      assert.match(plan,/SEARCH m USING INDEX gmail_log_/);
      assert.doesNotMatch(plan,/SCAN m|TEMP B-TREE/);
      const times=[],http=[];
      let result;
      for(let n=0;n<105;n++){
        const start=performance.now();
        read(filters,end);
        if(n>=5)times.push(performance.now()-start);
      }
      for(let n=0;n<22;n++){
        const start=performance.now();
        result=await admin.post('/api/gmail/activity',filters);
        if(n>=2)http.push(performance.now()-start);
        assert.equal(result.status,200);
      }
      console.log(label,result.json.changes.length,stats(times),stats(http),Buffer.byteLength(result.text),plan.match(/gmail_log_\w+/)[0]);
    }
  } finally {await srv.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
