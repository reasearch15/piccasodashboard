'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {AUTH_MIGRATIONS,LEDGER_MIGRATIONS}=require('../server/db');
const {projector,configuration,batchSql}=require('../server/gmail/cashin');
const {observe,setup,selected}=require('./cashin-fixture');
const {startServer}=require('./helpers');
const select='/api/gmail/cashin/select';
const activity='/api/gmail/activity';
const env={PICASSO_DEMO_GMAIL_CASHIN:'forward',PICASSO_DEMO_GMAIL_CASHIN_FROM:'2026-01-01T00:00:00Z'};
const options=configuration(env,'demo');
const count=s=>s.ledger.db.prepare("SELECT COUNT(*) n FROM demo_payments WHERE source='gmail'").get().n;

test('projection is opt-in, loopback DEMO only and forward requires explicit UTC cutoff',async t=>{
  for(const invalid of [{...env,NODE_ENV:'production'},{...selected,PICASSO_HOST:'0.0.0.0'},
    {...selected,PICASSO_TRUST_PROXY:'true'},{...env,PICASSO_DEMO_GMAIL_CASHIN_FROM:''}])
    assert.throws(()=>configuration(invalid,'demo'));
  assert.throws(()=>configuration(selected,'live'));
  const srv=await startServer();
  t.after(()=>srv.close());
  observe(srv.accounts.db,1);
  const admin=srv.client();
  await admin.login(srv.adminUsername,srv.adminPassword);
  assert.equal((await admin.post(activity,{})).json.changes[0].projection,undefined);
  assert.equal((await admin.post(select,{})).status,404);
  assert.equal(count(srv),0);
});

test('historical selection, staff race, rejection, restore, independent Telegram and one settlement',async t=>{
  const {srv,admin,staff}=await setup();
  t.after(()=>srv.close());
  const [a,b]=await Promise.all([staff('staff.one'),staff('staff.two')]);
  const totals=async()=> (await admin.get('/api/calculations')).json.totals.Chime;
  const before=await totals();
  const {ticket}=(await admin.post(activity,{})).json.changes[0].projection;
  assert.equal((await a.post(select,{ticket})).status,403);
  assert.equal((await admin.post(select,{ticket:ticket+'z'})).status,409);
  const results=await Promise.all([admin.post(select,{ticket}),admin.post(select,{ticket})]);
  assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);
  const paymentId=results.find(r=>r.status===201).json.id;
  const url='/api/payments/'+paymentId+'/';
  const payments=await a.get('/api/payments');
  assert.doesNotMatch(payments.text,/private-id|demo-north|gmail_auth|gmail_selected_by/);
  assert.doesNotMatch(payments.text,/gmail|North Desk|"source"/i);
  assert.equal(srv.ledger.state().payments.find(p=>p.id===paymentId).gmailNickname,'North Desk');
  const other=srv.ledger.createIncomingPayment({method:'Chime',amountCents:1234,name:'Taylor Demo',
    receivedAt:new Date().toISOString(),chatId:'-100',messageId:45,parserVersion:'test'});
  assert.equal(other.outcome,'created');
  assert.equal((await a.post('/api/payments/'+other.id+'/delete')).status,204);
  assert.equal((await a.post(url+'delete')).status,204);
  assert.equal((await admin.post(select,{ticket})).status,409);
  assert.equal((await a.post(url+'restore')).status,403);
  assert.deepEqual(await totals(),before);
  assert.equal((await admin.post(url+'restore')).status,204);
  assert.deepEqual(await totals(),before);
  const race=await Promise.all([a.post(url+'accept'),b.post(url+'accept')]);
  assert.deepEqual(race.map(r=>r.status).sort(),[204,409]);
  assert.equal((await a.post(url+'accept')).status,409);
  const db=srv.ledger.db;
  const p=db.prepare('SELECT * FROM demo_payments WHERE id=?').get(paymentId);
  const audit=db.prepare('SELECT * FROM payment_decisions WHERE payment_id=? ORDER BY rowid').all(paymentId);
  assert.deepEqual(audit.map(d=>d.action),['not_ours','restore','accept']);
  assert.equal(p.accepted_by_id,audit[2].actor_id);
  assert.equal(p.accepted_at,audit[2].decided_at);
  assert.equal(p.accepted_by,race[0].status===204?'staff.one':'staff.two');
  assert.equal((await totals()).acceptedIn,before.acceptedIn+1234);
  assert.equal((await totals()).runningIn,before.runningIn+1234);
  assert.equal((await a.post('/api/settlements',{paymentId})).status,403);
  const settlement=await admin.post('/api/settlements',{paymentId});
  assert.ok(settlement.status<300,settlement.text);
  const after=await totals();
  assert.equal(after.runningIn,0);
  assert.equal(after.acceptedIn,before.acceptedIn+1234);
  assert.equal((await admin.post('/api/settlements',{paymentId})).status,409);
  assert.deepEqual(await totals(),after);
});

test('bounded indexed forward processing skips history and malformed or excluded outcomes, recovers after failure and restart',async t=>{
  let srv=await startServer(selected);
  t.after(()=>srv.close());
  const db=srv.accounts.db;
  observe(db,1);
  const open=()=>projector(db,srv.ledger,srv.events,options);
  const first=open(),second=open();
  assert.match(db.prepare('EXPLAIN QUERY PLAN '+batchSql).all(0,25).map(r=>r.detail).join(' '),/SEARCH r USING INTEGER PRIMARY KEY/);
  observe(db,2,{time:options.from-1});
  let uid=2;
  for(const outcome of ['request','unsupported','rejected','quarantine']) observe(db,++uid,{outcome});
  for(const patch of [{direction:'cashout'},{amountCents:-1},{status:'failed'},{provider:'Venmo'},
    {accountId:'mismatch'},{notificationAt:'invalid'}]) observe(db,++uid,{patch});
  assert.equal(first.tick(),0);
  for(let n=0;n<26;n++) observe(db,++uid);
  observe(db,uid,{id:'demo-south'});
  srv.ledger.db.exec(`CREATE TEMP TRIGGER fail_insert BEFORE INSERT ON demo_payments
    WHEN NEW.gmail_message_id='private-id-15' BEGIN SELECT RAISE(ABORT,'temporary'); END`);
  assert.throws(()=>first.tick(),/temporary/);
  assert.equal(count(srv),0);
  srv.ledger.db.exec('DROP TRIGGER temp.fail_insert');
  assert.equal(second.tick(),25);
  assert.equal(first.tick(),2);
  assert.equal(second.tick(),0);
  observe(db,++uid);
  await srv.close({keep:true});
  srv=await startServer(env,srv);
  assert.equal(count(srv),28);
  assert.equal(projector(srv.accounts.db,srv.ledger,srv.events,options).tick(),0);
  assert.equal(count(srv),28);
});

test('additive upgrades preserve old observation, checkpoint and payment without backfill',()=>{
  for(const steps of [AUTH_MIGRATIONS,LEDGER_MIGRATIONS]){
    const db=new DatabaseSync(':memory:');
    try{
      const previous=steps===AUTH_MIGRATIONS?4:10;
      for(const sql of steps.slice(0,previous)) db.exec(sql);
      if(steps===AUTH_MIGRATIONS){
        observe(db,1,{ready:false});
        db.exec('UPDATE gmail_accounts SET checkpoint=92');
        const history=db.prepare('SELECT * FROM gmail_messages').all();
        db.exec(steps.slice(previous).join('\n'));
        assert.deepEqual(db.prepare('SELECT * FROM gmail_messages').all(),history);
        assert.equal(db.prepare('SELECT checkpoint FROM gmail_accounts').get().checkpoint,92);
        assert.equal(db.prepare('SELECT count(*) n FROM gmail_cashin_ready').get().n,0);
      }else{
        db.exec(`INSERT INTO demo_payments(id,method,name,amount_cents,status,received_at,source,created_at)
          VALUES('old','Chime','Example',500,'pending','2026','telegram','2026')`);
        db.exec(steps.slice(-2).join('\n'));
        const old=db.prepare("SELECT * FROM demo_payments WHERE id='old'").get();
        assert.equal(old.amount_cents,500);
        assert.equal(old.gmail_account_id,null);
      }
    }finally{db.close();}
  }
});

test('two dashboard processes competing for a batch commit each identity once',async t=>{
  const {fork}=require('node:child_process');
  const {once}=require('node:events');
  const srv=await startServer(selected);
  projector(srv.accounts.db,srv.ledger,srv.events,options);
  for(let uid=1;uid<=25;uid++) observe(srv.accounts.db,uid);
  const script=`
    const {openAuthDb,openLedgerDb}=require('./server/db');
    const {DemoLedger}=require('./server/demo-ledger');
    const {projector}=require('./server/gmail/cashin');
    const auth=openAuthDb(process.argv[1]),db=openLedgerDb(process.argv[1]);
    const p=projector(auth,new DemoLedger(db),{publish(){}},JSON.parse(process.argv[2]));
    process.once('message',()=>{
      const n=p.tick();
      auth.close(); db.close();
      process.send(n,()=>process.disconnect());
    });
    process.send('ready');
  `;
  const children=Array.from({length:2},()=>fork('-e',[script,srv.dataDir,JSON.stringify(options)],{
    execArgv:[],cwd:require('node:path').resolve(__dirname,'..')
  }));
  t.after(async()=>{
    for(const c of children) if(c.exitCode===null) c.kill();
    await srv.close();
  });
  const codes=children.map(c=>once(c,'exit'));
  const ready=await Promise.all(children.map(c=>once(c,'message',{signal:AbortSignal.timeout(10000)})));
  assert.deepEqual(ready.map(([value])=>value),['ready','ready']);
  const counts=children.map(c=>once(c,'message',{signal:AbortSignal.timeout(10000)}));
  children.forEach(c=>c.send('go'));
  assert.deepEqual((await Promise.all(counts)).map(([n])=>n).sort(),[0,25]);
  assert.deepEqual(await Promise.all(codes),[[0,null],[0,null]]);
  assert.equal(count(srv),25);
});

test('staff SSE announces projected receipts only by topic and preserves admin activity metadata',async t=>{
  const {srv,admin,staff}=await setup();
  const ctrl=new AbortController();
  t.after(async()=>{ctrl.abort();await srv.close();});
  const user=await staff('privacy.staff');
  const stream=await fetch(srv.base+'/api/events',{
    headers:{Cookie:user.cookieHeader()},signal:AbortSignal.any([ctrl.signal,AbortSignal.timeout(10000)])
  });
  assert.equal(stream.status,200);
  const reader=stream.body.pipeThrough(new TextDecoderStream()).getReader();
  const [row]=(await admin.post(activity,{})).json.changes;
  assert.equal(row.nickname,'North Desk');
  assert.equal((await admin.post(select,{ticket:row.projection.ticket})).status,201);
  let events='';
  while(!events.includes('event: change') || !events.endsWith('\n\n')){
    const {done,value}=await reader.read();
    assert.ok(!done);
    events+=value;
  }
  assert.deepEqual(events.split('\n').filter(l=>l.startsWith('data: ')).map(l=>JSON.parse(l.slice(6))),
    [{},{topics:['payments']}]);
  assert.doesNotMatch(events,/gmail|North Desk|private-id|demo-north/i);
});
