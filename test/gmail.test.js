'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { fixture, base, inbox, message, password } = require('./mock-gmail');
const { randomPassword, startServer } = require('./helpers');
const { createWorker } = require('../server/gmail/worker');
const { settings, unseal } = require('../server/gmail/connection');
const { inspect, MAX_BYTES } = require('../server/gmail/parsers');
const { openAuthDb } = require('../server/db');

async function setup(t) {
  const f = await fixture();
  t.after(() => f.srv.close());
  return f;
}
const one = db => db.prepare('SELECT * FROM gmail_accounts').get();
const rows = db => db.prepare('SELECT * FROM gmail_messages ORDER BY uid').all();
const due = db => db.exec('UPDATE gmail_accounts SET due=0');
const funds = db => ['demo_payments','demo_cashouts','demo_settlements','cashout_announcement_events','telegram_events','payment_decisions']
  .map(table=>db.prepare('SELECT * FROM '+table).all());

test('no network by default, invalid worker configuration fails closed',async t=>{
  const srv = await startServer();
  t.after(()=>srv.close());
  const client=srv.client();
  await client.login(srv.adminUsername,srv.adminPassword);
  assert.equal((await client.post(base,inbox())).status,503);
  assert.equal(settings({}).interval,30);
  assert.throws(()=>createWorker(srv.accounts.db,settings({})));
});

test('management is admin only with CSRF and origin validation',async t=>{
  const {srv,admin}=await setup(t);
  const staff=srv.client(), pass=randomPassword();
  await admin.post('/api/staff',{username:'reviewer',password:pass});
  await staff.login('reviewer',pass);
  assert.equal((await srv.client().get(base)).status,401);
  assert.equal((await staff.get(base)).status,403);
  const retry='/api/gmail/verification/retry';
  assert.equal((await staff.post(retry)).status,403);
  assert.equal((await admin.post(retry,{},{csrf:false})).status,403);
  for(const suffix of ['','/test','/id/edit','/id/sync','/id/test','/id/remove'])
    assert.equal((await staff.post(base+suffix,inbox())).status,403);
  assert.equal((await admin.post(base,inbox(),{csrf:false})).status,403);
  assert.equal((await admin.post(base,inbox(),{headers:{Origin:'https://example.invalid'}})).status,403);
});

test('failed connection never saves, error and audit omit secrets',async t=>{
  const {admin,boxes,db}=await setup(t);
  boxes.set(inbox().email,{error:'auth'});
  for(const suffix of ['/test','']){
    const r=await admin.post(base+suffix,inbox());
    assert.equal(r.status,422);
    assert.match(r.text,/auth_failed/);
    assert.ok(!r.text.includes(password));
  }
  assert.equal(one(db),undefined);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM audit_log').all()).includes(password));
});

test('save validates, encrypts and replaces with fresh nonce, audit, enable, disable, manual sync and remove',async t=>{
  const {admin,db,add,srv,boxes,worker}=await setup(t);
  const id=await add(), url=base+'/'+id;
  assert.equal((await admin.post(base,inbox())).status,409);
  const secret=()=>db.prepare('SELECT *,account_id AS id FROM gmail_credentials').get();
  const first=secret();
  assert.ok(!Buffer.from(first.encrypted).includes(password));
  const list=await admin.get(base);
  assert.doesNotMatch(list.text,/password|nonce|encrypted|tag/i);
  assert.ok(!list.text.includes(password));
  assert.equal((await admin.post(url+'/test')).status,200);
  const next=crypto.randomBytes(8).toString('hex');
  assert.equal((await admin.post(url+'/edit',{password:next,nickname:'Edited',cashout:false,enabled:false})).status,200);
  assert.notDeepEqual(first.nonce,secret().nonce);
  assert.equal(unseal(srv.config.gmail.key,secret()),next);
  assert.throws(()=>unseal(srv.config.gmail.key,{...secret(),id:'other'}));
  assert.equal(one(db).cashout,0);
  assert.equal(one(db).nickname,'Edited');
  assert.equal((await admin.post(url+'/sync')).status,409);
  await admin.post(url+'/edit',{enabled:true});
  boxes.set(inbox().email,{items:[message(1)]});
  assert.equal((await admin.post(url+'/sync')).status,200);
  await worker.tick();
  assert.equal(rows(db).length,1);
  await admin.post(url+'/remove');
  assert.equal(secret(),undefined);
  assert.equal(rows(db)[0].account_id,id);
  assert.equal((await admin.get(base)).json.accounts.length,0);
  assert.equal(one(db).email,null);
  assert.equal(await add(),id);
  await worker.tick();
  assert.equal(rows(db).length,1);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action='gmail_remove' AND target_id=?").get(id));
});

test('read-only UID fetch, exact initial date, duplicate labels, generation change and no ledger side effects',async t=>{
  const {db,boxes,commands,worker,add,srv}=await setup(t);
  const snapshot=funds(srv.ledger.db);
  const box={items:[{...message(1),internalDate:new Date(0)},message(2,'9876543210123456789'),message(3,'9876543210123456789'),message(4)]};
  boxes.set(inbox().email,box);
  await add();
  await worker.tick();
  assert.equal(rows(db).length,2);
  assert.equal(one(db).checkpoint,4);
  assert.deepEqual(commands[0],['imap.gmail.com',993,true,true,false]);
  assert.deepEqual(commands[1],['INBOX',{readOnly:true}]);
  assert.ok(commands.filter(c=>c[0]==='search'||c[0]==='fetch').every(c=>c[2].uid&&!('seen' in c[1])));
  assert.equal(commands.filter(c=>c[1]?.source).length,2);
  box.validity=2n;
  box.items=[message(1,'9876543210123456789'),message(2,'new')];
  due(db);
  await worker.tick();
  assert.equal(rows(db).length,3);
  assert.equal(one(db).validity,'2');
  assert.equal(one(db).checkpoint,2);
  assert.deepEqual(funds(srv.ledger.db),snapshot);
});

test('authentication and transient failure isolation, retry schedule, successful peer',async t=>{
  const {db,boxes,worker,add}=await setup(t);
  for(const name of ['North','South','East']) await add(name);
  boxes.set(inbox().email,{error:'auth'});
  boxes.set(inbox('South').email,{error:'network'});
  boxes.set(inbox('East').email,{items:[message(1)]});
  await worker.tick(); await worker.tick();
  const byName=name=>db.prepare('SELECT * FROM gmail_accounts WHERE nickname=?').get(name);
  assert.equal(byName('North').due,null);
  assert.equal(byName('North').health,'auth_failed');
  assert.ok(byName('South').due>Date.now()+25000);
  db.exec("UPDATE gmail_accounts SET due=0 WHERE nickname='South'");
  await worker.tick();
  assert.ok(byName('South').due>Date.now()+55000);
  assert.equal(byName('East').health,'healthy');
  assert.equal(rows(db).length,1);
});

test('partial checkpoint survives server restart, expired lease and duplicate worker claims',async t=>{
  const {db,boxes,worker,add,srv,env,factory}=await fixture();
  const box={items:[message(1),message(2)],fail:2};
  boxes.set(inbox().email,box);
  await add();
  await worker.tick();
  assert.equal(one(db).checkpoint,1);
  db.exec("UPDATE gmail_accounts SET due=0,lease='dead',expires=1");
  await srv.close({keep:true});
  const again=await startServer(env,srv,factory);
  t.after(()=>again.close());
  box.fail=null;
  const second=openAuthDb(srv.dataDir);
  try {
    const a=createWorker(again.accounts.db,again.config.gmail);
    const b=createWorker(second,again.config.gmail);
    await Promise.all([a.tick(),b.tick()]);
    assert.equal(rows(second).length,2);
    assert.equal(one(second).checkpoint,2);
    assert.equal(one(second).health,'healthy');
  } finally {second.close();}
});

test('concurrent disable fences an in-flight mailbox read',async t=>{
  const {admin,db,boxes,worker,add}=await setup(t);
  const id=await add();
  boxes.set(inbox().email,{items:[message(1)],wait:()=>admin.post(base+'/'+id+'/edit',{enabled:false})});
  await worker.tick();
  assert.equal(rows(db).length,0);
  assert.equal(one(db).enabled,0);
});

test('unrecognized data fails closed and synthetic candidates remain shadow only',async t=>{
  const {db,boxes,srv,add}=await setup(t);
  const source=message(1).source, account={id:'example',cashin:1,cashout:1};
  assert.equal((await inspect(source,account)).outcome,'unsupported');
  assert.equal((await inspect(Buffer.from('bad'),account)).outcome,'malformed');
  assert.equal((await inspect(Buffer.alloc(MAX_BYTES+1),account)).outcome,'oversize');
  const result={status:'completed',amountCents:100,currency:'USD',sender:'Example',recipient:'Other',reference:'test',occurredAt:'2026-01-01T00:00:00Z'};
  const adapter={matches:()=>true,verify:()=>true,parse:()=>result};
  const registry={Synthetic:{cashout:adapter}};
  for(const status of ['pending','failed','request','unrelated','suspicious']) {
    result.status=status;
    assert.equal((await inspect(source,account,registry)).outcome,status);
  }
  result.status='completed';
  assert.equal((await inspect(source,{...account,cashout:0},registry)).outcome,'direction_disabled');
  const snapshot=funds(srv.ledger.db);
  boxes.set(inbox().email,{items:[message(1),message(2),{...message(3),source:Buffer.from('bad')}]});
  await add();
  await createWorker(db,{...srv.config.gmail,registry}).tick();
  assert.deepEqual(rows(db).map(x=>x.outcome),['shadow','shadow','malformed']);
  assert.equal(JSON.parse(rows(db)[0].candidate).accountId,one(db).id);
  assert.deepEqual(funds(srv.ledger.db),snapshot);
});

test('ImapFlow wire protocol uses EXAMINE and UID BODY.PEEK without STORE or unread search', {timeout:10000},async t=>{
  const {ImapFlow}=require('imapflow');
  const net=require('node:net');
  const {srv,db,add}=await setup(t);
  await add();
  const commands=[];
  const raw=message(1).source.toString();
  const server=net.createServer(socket=>{
    socket.write('* OK test server\r\n');
    let pending='';
    socket.on('data',chunk=>{
      pending+=chunk;
      while (pending.includes('\r\n')) {
        const line=pending.slice(0,pending.indexOf('\r\n'));
        pending=pending.slice(line.length+2);
        const [tag,verb,...rest]=line.split(' ');
        const command=verb==='LOGIN' ? verb : [verb,...rest].join(' ');
        commands.push(command);
        let result='OK done';
        if (verb==='CAPABILITY') socket.write('* CAPABILITY IMAP4rev1 X-GM-EXT-1\r\n');
        else if (verb==='EXAMINE') {
          socket.write('* 1 EXISTS\r\n* OK [UIDVALIDITY 12] valid\r\n* OK [UIDNEXT 2] next\r\n');
          result='OK [READ-ONLY] opened';
        } else if (command.startsWith('UID SEARCH')) socket.write('* SEARCH 1\r\n');
        else if (command.startsWith('UID FETCH')) {
          const attrs=command.includes('BODY.PEEK') ? 'BODY[]<0> {'+raw.length+'}\r\n'+raw :
            'RFC822.SIZE '+raw.length+' INTERNALDATE "01-Sep-2026 12:00:00 +0000"';
          socket.write('* 1 FETCH (UID 1 X-GM-MSGID 9876543210123456789 '+attrs+')\r\n');
        } else if (!['LOGIN','LIST','LSUB','NAMESPACE'].includes(verb)) result='BAD unexpected';
        socket.write(tag+' '+result+'\r\n');
      }
    });
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  // Only this synthetic loopback peer uses a plaintext transport.
  const factory=cfg=>new ImapFlow({...cfg,host:'127.0.0.1',port:server.address().port,
    secure:false,doSTARTTLS:false,socketTimeout:2500});
  await createWorker(db,{...srv.config.gmail,factory}).tick();
  assert.equal(rows(db)[0]?.message_id,'9876543210123456789',JSON.stringify(commands));
  assert.ok(commands.some(c=>c.startsWith('EXAMINE')));
  assert.ok(commands.some(c=>c.includes('BODY.PEEK[]')));
  assert.doesNotMatch(commands.join('\n'),/\b(STORE|SELECT|UNSEEN|SEEN|MOVE|DELETE|EXPUNGE|APPEND|COPY)\b/i);
});

test('future handoff separates receipts from requests and validates catalog and actor without posting',()=>{
  const {pendingDraft,completionDraft}=require('../server/gmail/projection');
  const candidate={accountId:'a',provider:'Synthetic',direction:'cashin',sender:'Sender',recipient:'Recipient',
    amountCents:500,status:'completed',occurredAt:'2026-01-01T00:00:00Z'};
  const actor={role:'staff',id:'id',username:'Example'};
  assert.equal(pendingDraft({outcome:'suspicious',candidate},'m'),null);
  const payment=pendingDraft({outcome:'shadow',candidate},'m');
  assert.equal(payment.queue,'payments');
  assert.equal(payment.name,'Sender');
  assert.throws(()=>completionDraft(payment,'yolo',actor));
  candidate.direction='cashout';
  const receipt=pendingDraft({outcome:'shadow',candidate},'m2');
  assert.equal(receipt.queue,'gmail_receipts');
  assert.equal(receipt.name,'Recipient');
  assert.throws(()=>completionDraft(receipt,null,actor));
  assert.throws(()=>completionDraft(receipt,'invalid',actor));
  assert.throws(()=>completionDraft(receipt,'yolo',null));
  const draft=completionDraft(receipt,'yolo',actor);
  assert.equal(draft.gameName,'YOLO');
  assert.equal(draft.completedById,'id');
  assert.equal(draft.deliveryStatus,'not_required');
  assert.equal(draft.callbackToken,null);
  assert.equal(draft.providerTime,candidate.occurredAt);
  assert.equal(receipt.status,'pending');
});

test('bounded catch-up persists each batch and never merges distinct Gmail accounts',async t=>{
  const {db,worker,boxes,add}=await setup(t);
  for(const name of ['North','South']) {
    await add(name);
    boxes.set(inbox(name).email,{items:Array.from({length:26},(_,i)=>message(i+1))});
  }
  await worker.tick();
  assert.equal(rows(db).length,50);
  assert.equal(one(db).health,'catching_up');
  await worker.tick();
  assert.equal(rows(db).length,52);
  assert.equal(one(db).health,'healthy');
});

test('additive auth migration preserves v1 users and audit across reopens',t=>{
  const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
  const {DatabaseSync}=require('node:sqlite');
  const {AUTH_MIGRATIONS}=require('../server/db');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'picasso-gmail-migration-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  const db=new DatabaseSync(path.join(dir,'auth.db'));
  db.exec(AUTH_MIGRATIONS[0]);
  db.exec(`CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL);
    INSERT INTO schema_migrations VALUES(1,'old');
    INSERT INTO users VALUES('u','example','admin','sample',0,'old',NULL,'old','old');
    INSERT INTO audit_log(at,action) VALUES('old','sample');`);
  db.close();
  for(let i=0;i<2;i++){
    const upgraded=openAuthDb(dir);
    try {
      assert.equal(upgraded.prepare('SELECT username FROM users').get().username,'example');
      assert.equal(upgraded.prepare('SELECT action FROM audit_log').get().action,'sample');
      assert.equal(rows(upgraded).length,0);
      assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(),[]);
    } finally { upgraded.close(); }
  }
});

test('failed credential replacement preserves working secret and refuses non-read-only mailbox',async t=>{
  const {srv,admin,db,boxes,add}=await setup(t);
  const id=await add();
  const {withInbox}=require('../server/gmail/connection');
  const options={...srv.config.gmail,factory:cfg=>({...srv.config.gmail.factory(cfg),
    mailboxOpen:async()=>({readOnly:false,uidValidity:1n})})};
  await assert.rejects(withInbox(options,inbox().email,password,()=>true));
  boxes.set(inbox().email,{error:'auth'});
  const r=await admin.post(base+'/'+id+'/edit',{password:crypto.randomBytes(8).toString('hex')});
  assert.equal(r.status,422);
  assert.equal(unseal(srv.config.gmail.key,db.prepare('SELECT *, account_id AS id FROM gmail_credentials').get()),password);
});
