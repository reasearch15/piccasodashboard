'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {fixture}=require('./mock-gmail');
const {randomPassword}=require('./helpers');
const {reader,query}=require('../server/gmail/activity');
const route='/api/gmail/activity';

async function setup(t) {
  const f=await fixture();
  t.after(()=>f.srv.close());
  const id=await f.add();
  let counter=0;
  const put=f.db.prepare(`INSERT INTO gmail_messages(account_id,message_id,folder,validity,uid,received_at,detected_at,outcome,candidate,verification_reason)
    VALUES(?,?,'INBOX','1',?,?,?,?,?,?)`);
  function insert(kind='cashin',time=Date.now()-1000,customer='Example X.',reason=null){
    const uid=++counter;
    const candidate=['cashin','cashout'].includes(kind)?JSON.stringify({provider:'Chime',currency:'USD',status:'completed',
      direction:kind,amountCents:uid,[kind==='cashin'?'sender':'recipient']:customer,
      notificationAt:new Date(time-1000).toISOString(),reference:'private-reference'}):null;
    put.run(id,'private-id-'+uid,uid,time,time,candidate?'shadow':kind,candidate,reason);
  }
  return {...f,id,insert,read:reader(f.db)};
}

test('activity is admin only, CSRF and origin protected, bounded and redacted',async t=>{
  const {admin,srv,insert,commands}=await setup(t);
  const staff=srv.client(),password=randomPassword();
  await admin.post('/api/staff',{username:'activitytest',password});
  await staff.login('activitytest',password);
  assert.equal((await staff.post(route,{})).status,403);
  assert.equal((await srv.client().post(route,{})).status,401);
  assert.equal((await admin.post(route,{},{csrf:false})).status,403);
  assert.equal((await admin.post(route,{},{headers:{Origin:'https://example.invalid'}})).status,403);
  for(const args of [{limit:101},{limit:0},{limit:2.5},{category:'hack'},{cursor:'123'},{from:2,until:1},{known:Array(101).fill('x')},{search:'x'.repeat(81)}])
    assert.equal((await admin.post(route,args)).status,400);
  const n=commands.length;
  insert();insert('suspicious',undefined,undefined,'private-address@example.invalid');
  const result=await admin.post(route,{});
  assert.equal(result.status,200);
  assert.doesNotMatch(result.text,/private-|example.invalid|mailbox|password|ciphertext|nonce|signature/i);
  assert.equal(result.json.changes.length,2);
  assert.equal(commands.length,n);
});

test('tied timestamps have gap-free keyset pagination and a 100-row maximum',async t=>{
  const {read,insert}=await setup(t);
  const time=Date.now()-10000;
  for(let i=0;i<127;i++) insert('cashin',time);
  const first=read();
  assert.equal(first.changes.length,25);
  insert('cashin',time+100);
  const second=read({cursor:first.next,limit:100});
  assert.equal(second.changes.length,100);
  const third=read({cursor:second.next});
  assert.equal(third.next,null);
  assert.deepEqual([...first.changes,...second.changes,...third.changes].map(r=>r.amountCents),
    Array.from({length:127},(_,i)=>127-i));
});

test('all six filters, request exclusion, sanitized reasons, notification fallback and archived account',async t=>{
  const {read,insert,admin,id}=await setup(t);
  insert();insert('cashout');insert('request');insert('quarantine',undefined,undefined,'dns_timeout');
  insert('unsupported');insert('suspicious',undefined,undefined,'invalid_signature');
  for(const category of ['cashin','cashout','request','quarantine','unsupported','rejected']){
    const rows=read({category}).changes;
    assert.equal(rows.length,1);
    const r=rows[0];
    assert.equal(r.category,category);
    assert.equal(r.nickname,'North');
    if(category.startsWith('cash')){
      assert.equal(r.customer,'Example X.');
      assert.equal(r.direction,category);
      assert.equal(r.notificationAt,r.received-1000);
    }else {
      assert.equal(r.amountCents,null);assert.equal(r.direction,null);assert.equal(r.customer,null);
      assert.equal(r.notificationAt,null);
    }
  }
  assert.equal(read({category:'request'}).changes[0].authentication,'Passed');
  assert.equal(read({category:'rejected'}).changes[0].authentication,'Failed');
  assert.match(read({category:'quarantine'}).changes[0].detail,/timed out/);
  await admin.post('/api/gmail/accounts/'+id+'/remove');
  assert.equal(read({account:id}).changes.length,6);
});

test('date window boundaries, exact name and first name use indexed seeks',async t=>{
  const {read,insert,db,id}=await setup(t);
  const now=Date.now(),day=86400000;
  insert('cashin',now-day,'One X.');
  insert('cashout',now-day-1,'One Y.');
  insert('cashout',now,'Two Z.');
  assert.equal(read({},now).changes.length,2);
  assert.equal(read({from:now-day,until:now}).changes.length,1);
  assert.equal(read({from:0,search:'one'}).changes.length,2);
  assert.equal(read({from:0,search:'one y.'}).changes.length,1);
  assert.equal(read({from:0,search:'%'}).changes.length,0);
  for (const args of [{},{category:'request'},{account:id},{search:'One'},{search:'One X.'},{cursor:'123:1'}]){
    const q=query(args);
    const plan=db.prepare('EXPLAIN QUERY PLAN '+q.sql).all(...q.args).map(p=>p.detail).join('\n');
    assert.match(plan,/SEARCH m USING INDEX gmail_log_/);
    assert.doesNotMatch(plan,/SCAN m|TEMP B-TREE/);
  }
});

test('incremental refresh handles arrivals, in-place recovery and evictions',async t=>{
  const {insert,read,db}=await setup(t);
  insert('quarantine');insert('request');
  const first=read();
  assert.deepEqual(read({known:first.order}).changes,[]);
  db.exec("UPDATE gmail_messages SET outcome='request' WHERE outcome='quarantine'");
  const recovered=read({known:first.order});
  assert.equal(recovered.changes.length,1);
  assert.equal(recovered.changes[0].category,'request');
  insert('cashin',Date.now());
  const delta=read({known:recovered.order,limit:2});
  assert.equal(delta.changes.length,1);
  assert.equal(delta.order.length,2);
  assert.equal(delta.changes[0].direction,'cashin');
  assert.ok(delta.next);
});
