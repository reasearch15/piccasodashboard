'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const { dkimSign, sealMessage } = require('mailauth');
const qp = require('libqp');

// Offline synthetic signing authority. The application sees only mocked TXT answers.
const { DatabaseSync }=require('node:sqlite');
const { AUTH_MIGRATIONS }=require('../server/db');
const { keyStore, KeyError, nameFor, txtAnswer }=require('../server/gmail/signing-keys');
const trust = {};
function memory() {
  const db=new DatabaseSync(':memory:');
  for (const sql of AUTH_MIGRATIONS) db.exec(sql);
  return db;
}
const dns=async name=>({record:trust[name.replace(/^[^.]+/,'synthetic')],ttl:300});
const keys=keyStore(memory(),{dns});
const signers = {};
for (const domain of ['chime.com','google.com']) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa',{modulusLength:2048});
  signers[domain] = { signingDomain:domain, selector:'synthetic',
    privateKey:privateKey.export({format:'pem',type:'pkcs8'}) };
  trust['synthetic._domainkey.'+domain] = 'p='+publicKey.export({format:'der',type:'spki'}).toString('base64');
}
const { inspect } = require('../server/gmail/parsers');
const { fixture, inbox, message } = require('./mock-gmail');
const { createWorker } = require('../server/gmail/worker');
const account = {id:'synthetic',email:inbox().email,cashin:true,cashout:true};
const subject = {
  cashin:'Zoë X. just sent you money 💸',
  cashout:'You sent money. 💸',
  request:'Zoë X. is requesting $12.34'
};
const headlines = {
  cashin:'The funds are in your Chime account and available for immediate use. You just got paid! Test, you just received $12.34 from Zoë X. for 🍀. The funds are in your Chime account and available to use right away.',
  cashout:'You just sent $12.34 for "🍀" to Zoë X. Way to pay! Hi Test, you just sent $12.34 for "🍀" to Zoë X. You can view details about this transaction in the Chime app.',
  request:'Zoë X. is requesting $12.34 Zoë X. just requested $12.34 for "🍀".'
};
function part(value,encoding) {
  const data=Buffer.from(value);
  return encoding==='base64' ? data.toString('base64') : qp.encode(data);
}
async function synthetic(kind,options={}) {
  const chimeSigner=options.chimeSigner||signers['chime.com'];
  const arcSigner=options.arcSigner||signers['google.com'];
  const title=options.subject ?? subject[kind];
  const headline=options.headline ?? headlines[kind];
  const tail=' View in Chime app '+(kind==='request'?'This request will expire in 14 days if it’s not fulfilled.':'')+(options.tail||'');
  const encoding=kind==='request'?'quoted-printable':'base64';
  const html='<html><body><p>'+(options.html ?? headline).replaceAll('ë','&euml;')+'</p>'+tail+'</body></html>';
  const raw=[
    'From: '+(options.from || 'Chime <alerts@account.chime.com>'),
    'Reply-To: noreply@chime.com','To: '+account.email,
    'Subject: =?UTF-8?B?'+Buffer.from(title).toString('base64')+'?=',
    'MIME-Version: 1.0','Content-Type: multipart/alternative; boundary="sample"',
    'Message-ID: <synthetic@email.amazonses.com>','Date: '+(options.date??'Thu, 01 Jan 2026 00:00:00 +0000'),'',
    '--sample','Content-Type: text/plain; charset=UTF-8','Content-Transfer-Encoding: '+encoding,'',
    options.invalid ?? part(headline+tail,encoding),
    '--sample','Content-Type: text/html; charset=UTF-8','Content-Transfer-Encoding: quoted-printable','',
    part(html,'quoted-printable'),options.close ?? '--sample--',''
  ].join('\r\n');
  const signed=await dkimSign(raw,{canonicalization:'relaxed/simple',algorithm:'rsa-sha256',
    headerList:'From:Reply-To:To:Subject:MIME-Version:Content-Type:Message-ID:Date',
    signTime:options.signTime,signatureData:[chimeSigner]});
  assert.equal(signed.errors.length,0);
  const prefix=signed.signatures.match(/;\s*b=([a-z0-9+/]{8})/i)[1];
  const authResults='mx.google.com; dkim='+(options.dkim||'pass')+' header.i=@chime.com header.s='+chimeSigner.selector+' header.b="'+prefix+
    '"; spf=pass smtp.mailfrom=sample@ses.chime.com; dmarc='+(options.dmarc||'pass')+' header.from='+(options.domain||'chime.com');
  const body=['Return-Path: <sample@ses.chime.com>','Received: from example.smtp-out.amazonses.com (test) by mx.google.com with ESMTPS id test',
    'Received-SPF: pass (google.com: sample)','Authentication-Results: '+authResults,signed.signatures+raw].join('\r\n');
  const seal=await sealMessage(body,{...arcSigner,authResults,cv:'none'});
  return Buffer.from('Delivered-To: '+account.email+'\r\n'+seal.toString()+body);
}
const read = (raw,a=account)=>inspect(raw,a,undefined,'9876543210987654321',keys);
function closed(r) {
  assert.ok(['suspicious','malformed','unsupported'].includes(r.outcome),r.outcome);
  assert.equal(r.candidate,undefined);
}

test('UTC calendar days with optional padding, month/year transitions and leap years',()=>{
  const {notificationDate}=require('../server/gmail/chime-mime');
  for(const year of [1999,2000,2026,2027,2028,2100,2400]){
    for(let ms=Date.UTC(year,0,1);ms<Date.UTC(year+1,0,1);ms+=86400000){
      const date=new Date(ms),header=date.toUTCString().replace('GMT','+0000');
      assert.equal(notificationDate(header),date.toISOString());
      assert.equal(notificationDate(header.replace(', 0',', ')),date.toISOString());
    }
  }
  for(const bad of ['Fri, 0 Jan 2027','Mon, 1 Jan 2027','Mon, 29 Feb 2100','Sun, 29 Feb 2026','Wed, 31 Apr 2024'])
    assert.throws(()=>notificationDate(bad+' 00:00:00 +0000'),/invalid_notification_date/);
  for(const bad of ['Fri, 001 Jan 2027 00:00:00 +0000','Fri, 1 Jan 2027 00:00:00 +0545','2027-01-01',null])
    assert.throws(()=>notificationDate(bad),/unsupported_date_format/);
});

test('authenticated rollover dates and encoded ampersand memos preserve direction and request exclusion',async()=>{
  for(const kind of Object.keys(headlines)){
    const date='Fri, 1 Jan 2027 00:33:18 +0000';
    const headline=headlines[kind].replaceAll('🍀','A &amp; B');
    const raw=await synthetic(kind,{date,headline});
    const result=await read(raw);
    if(kind==='request') assert.deepEqual(result,{outcome:'request'});
    else {
      assert.equal(result.candidate.direction,kind);
      assert.equal(result.candidate.notificationAt,'2027-01-01T00:33:18.000Z');
      assert.equal(result.candidate.amountCents,1234);
    }
    closed(await read(Buffer.from(raw.toString().replace('Fri, 1 Jan','Sat, 2 Jan'))));
    for(const html of [headline.replaceAll('12.34','13.34'),headline.replaceAll('Zoë','Sam'),
      headline.replaceAll('A &amp; B','A &amp; C'),headline.replaceAll('&amp;','&lt;')]){
      const r=await read(await synthetic(kind,{date,headline,html}));
      closed(r);
      assert.equal(r.reason,'body_mismatch');
    }
    closed(await read(await synthetic(kind,{headline:headline.replaceAll('&amp;','&amp;amp;')})));
    closed(await read(await synthetic(kind,{headline,tail:' refunded'})));
  }
});

test('signed malformed inputs report safe codes only',async()=>{
  for(const [opts,reason] of [[{date:'Sat, 1 Jan 2027 00:00:00 +0000'},'invalid_notification_date'],
    [{date:'not a date'},'unsupported_date_format'],[{invalid:'%%%bad'},'invalid_transfer_encoding'],
    [{invalid:'/w=='},'invalid_text_encoding'],[{close:'--oops'},'invalid_mime_structure']]){
    assert.deepEqual(await read(await synthetic('cashin',opts)),{outcome:'malformed',reason});
  }
});

test('signed Chime alternatives agree, Unicode and HTML entities decode, identity stays exact',async()=>{
  for (const direction of ['cashin','cashout']) {
    const raw=await synthetic(direction);
    const result=await read(raw);
    assert.equal(result.outcome,'shadow');
    assert.deepEqual(result.candidate,{
      provider:'Chime',direction,amountCents:1234,currency:'USD',accountId:'synthetic',
      gmailMessageId:'9876543210987654321', [direction==='cashin'?'sender':'recipient']:'Zoë X.',
      notificationAt:'2026-01-01T00:00:00.000Z',reference:null,occurredAt:null,status:'completed'
    });
    assert.deepEqual(await read(raw,{...account,[direction]:false}),{outcome:'direction_disabled'});
  }
});

test('blank and punctuation-only memos retain the amount and counterparty',async()=>{
  for(const memo of ['','.']) {
    const r=await read(await synthetic('cashin',{headline:headlines.cashin.replace('🍀',memo)}));
    assert.equal(r.candidate.amountCents,1234);
  }
});

test('payment requests never produce candidates, including swapped subjects and mixed alternatives',async()=>{
  const original=await synthetic('request');
  for (const switches of [{},{cashin:false},{cashout:false},{cashin:false,cashout:false}])
    assert.deepEqual(await read(original,{...account,...switches}),{outcome:'request'});
  for(const direction of ['cashin','cashout']){
    closed(await read(await synthetic('request',{subject:subject[direction]})));
    closed(await read(await synthetic(direction,{subject:subject.request})));
    closed(await read(await synthetic(direction,{html:headlines.request})));
    closed(await read(await synthetic(direction,{tail:' Payment request'})));
    closed(await read(await synthetic('request',{headline:headlines[direction],subject:subject[direction]})));
  }
});

test('ignore claimed sender and injected results without valid sealed, aligned authentication',async()=>{
  const raw=await synthetic('cashin');
  for(const extra of ['Authentication-Results: mx.google.com; dkim=pass header.i=@chime.com',
    'From: Chime <alerts@account.chime.com>', 'Subject: You sent money.',
    'ARC-Authentication-Results: i=1; mx.google.com; dmarc=pass header.from=chime.com'])
    closed(await read(Buffer.concat([Buffer.from(extra+'\r\n'),raw])));
  for(const opts of [{from:'Chime <alerts@example.invalid>'},{dmarc:'fail'},{domain:'example.invalid'},{dkim:'fail'}])
    closed(await read(await synthetic('cashin',opts)));
  closed(await read(raw,{...account,email:'other@example.invalid'}));
  for (const [pattern,replacement] of [
    [/ARC-Seal:/,'Ignored:'],[/ARC-Message-Signature:/,'Ignored:'],[/DKIM-Signature:/,'Ignored:'],
    [/s=synthetic;/g,'s=other;'],[/d=google.com;/g,'d=example.invalid;'],
    [/header\.from=chime\.com/g,'header.from=other.com'],[/12\.34/g,'98.76']
  ]) {
    const changed=Buffer.from(raw.toString().replace(pattern,replacement));
    assert.notDeepEqual(changed,raw);
    closed(await read(changed));
  }
});

test('signed conflicting directions, amounts, recipients and subject names fail closed',async()=>{
  for(const options of [
    {subject:subject.cashout},{subject:subject.cashin.replace('Zoë','Example')},
    {html:headlines.cashin.replace('12.34','12.35')},{html:headlines.cashout},
    {tail:' Another $99.99'},{html:headlines.cashin.replace('Zoë','Example')}
  ]) closed(await read(await synthetic('cashin',options)));
  for(const headline of [headlines.cashout.replace('12.34','12.35'),headlines.cashout.replace('Zoë','Other')])
    closed(await read(await synthetic('cashout',{headline})));
});

test('no zero, imprecise, oversized, negative, ambiguous or non-dollar amounts',async()=>{
  for (const amount of ['$0.00','$-1.00','$1.0','$1.234','$1e2','$01.00','$21474836.48','€12.34','USD 12.34'])
    closed(await read(await synthetic('cashin',{headline:headlines.cashin.replace('$12.34',amount)})));
});

test('malformed boundaries, missing bodies, bad transfer encodings and invalid UTF-8',async()=>{
  for(const options of [{close:''},{close:'--sample\n--sample--'},{invalid:'!bad!'},{invalid:'/w=='},{invalid:''}])
    closed(await read(await synthetic('cashin',options)));
  closed(await read(await synthetic('request',{invalid:'broken=ZZ'})));
  closed(await read(Buffer.from('From: Chime <alerts@account.chime.com>\r\n\r\nbad')));
});

test('unknown, unsettled or reversed messages never indicate success',async()=>{
  for (const state of ['pending','processing','failed','cancelled','canceled','reversed','refunded','declined','not sent','returned']) {
    closed(await read(await synthetic('cashout',{tail:' '+state})));
    closed(await read(await synthetic('cashin',{subject:'Payment '+state})));
  }
  closed(await read(await synthetic('cashin',{headline:'Zoë X. $12.34'})));
});

test('concurrent sync and repeated label observations persist one shadow per ID and metadata only for request',async t=>{
  const {srv,db,worker,boxes,add}=await fixture(dns);
  t.after(()=>srv.close());
  const snapshot=()=>['demo_payments','demo_cashouts','demo_settlements','telegram_events','cashout_announcement_events','payment_decisions']
    .map(table=>srv.ledger.db.prepare('SELECT * FROM '+table).all());
  const before=snapshot();
  const items=[];
  for(const kind of ['cashin','cashout','request']){
    const source=await synthetic(kind);
    for(let n=0;n<2;n++) items.push({...message(items.length+1,kind),source});
  }
  boxes.set(account.email,{items});
  await add();
  await Promise.all([worker.tick(),createWorker(db,srv.config.gmail).tick()]);
  db.exec('UPDATE gmail_accounts SET checkpoint=0,due=0');
  await createWorker(db,srv.config.gmail).tick();
  const rows=db.prepare('SELECT outcome,candidate FROM gmail_messages ORDER BY uid').all();
  assert.deepEqual(rows.map(r=>r.outcome),['shadow','shadow','request']);
  assert.equal(rows[2].candidate,null);
  assert.equal(JSON.parse(rows[1].candidate).gameId,undefined);
  assert.deepEqual(snapshot(),before);
});

const withKeys=(raw,store)=>inspect(raw,account,undefined,'101',store);
function rotate(domain,selector) {
  const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  return { signer:{signingDomain:domain,selector,privateKey:privateKey.export({format:'pem',type:'pkcs8'})},
    record:'v=DKIM1; k=rsa; p='+publicKey.export({format:'der',type:'spki'}).toString('base64') };
}

test('new Chime and Google selectors and same-selector key replacement work without a restart',async()=>{
  const db=memory(),records={...trust}, queries=[];
  const store=keyStore(db,{dns:async name=>{queries.push(name);return {record:records[name],ttl:600};}});
  const old=await synthetic('cashin');
  assert.equal((await withKeys(old,store)).outcome,'shadow');
  const c=rotate('chime.com','next-2'), g=rotate('google.com','arc-2030');
  records[nameFor('chime.com','next-2')]=c.record;
  records[nameFor('google.com','arc-2030')]=g.record;
  const fresh=await synthetic('cashout',{chimeSigner:c.signer,arcSigner:g.signer});
  assert.equal((await withKeys(fresh,store)).outcome,'shadow');
  assert.equal(queries.length,4);
  const changed=rotate('chime.com','next-2');
  records[nameFor('chime.com','next-2')]=changed.record;
  const replaced=await synthetic('cashout',{chimeSigner:changed.signer,arcSigner:g.signer});
  assert.equal((await withKeys(replaced,store)).outcome,'shadow');
  assert.equal((await withKeys(fresh,store)).outcome,'suspicious');
  assert.equal(db.prepare('SELECT discoveries FROM gmail_key_health').get().discoveries,4);
});

test('untrusted domains and malformed selectors never reach DNS',async()=>{
  let calls=0;
  const store=keyStore(memory(),{dns:async()=>{calls++;throw new Error();}});
  const raw=(await synthetic('cashin')).toString();
  for (const [find,replace] of [['d=chime.com','d=other.invalid'],['d=google.com','d=google.com.invalid'],
    ['s=synthetic;','s=foo.bar;'],['s=synthetic;','s=-bad;'],['s=synthetic;','s=bad/name;']])
    closed(await withKeys(Buffer.from(raw.replace(find,replace)),store));
  for(const selector of ['.','-', 'foo%23','a'.repeat(64),'a b','a@b','а']) assert.throws(()=>nameFor('chime.com',selector));
  assert.throws(()=>nameFor('other.example','abc'));
  assert.equal(calls,0);
});

test('TXT answers require an exact question, single record and bounded alias TTL',()=>{
  const name=nameFor('chime.com','one');
  const p={Question:[{name:name+'.',type:16}],Status:0,Answer:[
    {name,type:5,TTL:40,data:'alias.example.'},{name:'alias.example.',type:16,TTL:90,data:'"p=ab" "cd"'}]};
  assert.deepEqual(txtAnswer(name,p),{record:'p=abcd',ttl:40});
  assert.throws(()=>txtAnswer('other',p));
  assert.throws(()=>txtAnswer(name,{...p,TC:true}));
  assert.throws(()=>txtAnswer(name,{...p,Status:3}),/missing_key/);
  assert.throws(()=>txtAnswer(name,{...p,Answer:[]}),/missing_key/);
  assert.throws(()=>txtAnswer(name,{...p,Answer:[...p.Answer,p.Answer[1]]}),/malformed_key/);
});

test('coalesced lookups, cross-worker leases, restart, TTL cap and expiration',async()=>{
  let calls=0,t=100000;
  const db=memory(),options={now:()=>t,dns:async name=>{calls++;return {...await dns(name),ttl:99999};}};
  const a=keyStore(db,options),b=keyStore(db,options);
  const jobs=Array.from({length:12},()=>a.read('google.com','one'));
  await assert.rejects(b.read('google.com','one'),/refresh_busy/);
  await Promise.all(jobs);
  await b.read('google.com','one');
  assert.equal(calls,1);
  t+=3600001;
  await keyStore(db,options).read('google.com','one');
  assert.equal(calls,2);
  const zero=keyStore(db,{now:()=>t,dns:async name=>{calls++;return {...await dns(name),ttl:0};}});
  await zero.read('google.com','zero');
  await zero.read('google.com','zero');
  assert.equal(calls,4);
});

test('outage and timeout are transient, unavailable keys quarantine, invalid signatures reject',async()=>{
  const raw=await synthetic('cashin');
  for(const reason of ['dns_failure','dns_timeout','missing_key']) {
    let calls=0;
    const store=keyStore(memory(),{timeout:8,dns:async name=>{
      if(name.endsWith('google.com')) return dns(name);
      calls++;
      if(reason==='dns_timeout') return new Promise(()=>{});
      throw new KeyError(reason);
    }});
    assert.deepEqual(await withKeys(raw,store),{outcome:'quarantine',reason});
    assert.equal(calls,reason==='missing_key'?1:2);
  }
  const changed=Buffer.from(raw.toString().replace('Subject: ','Subject: altered '));
  assert.deepEqual(await withKeys(changed,keyStore(memory(),{dns})),{outcome:'suspicious',reason:'invalid_signature'});
});

test('malformed and revoked keys never yield a shadow candidate',async()=>{
  const raw=await synthetic('cashin');
  for(const record of ['p=', 'v=DKIM1; p=;', 'p=invalid', 'k=rsa; p=abc; p=abc','k=ed25519; p=abcd']) {
    const store=keyStore(memory(),{dns:async n=>n.endsWith('chime.com')?{record,ttl:120}:dns(n)});
    const result=await withKeys(raw,store);
    closed(result);
    assert.equal(result.reason,/p=;?$/.test(record)?'revoked':'malformed_key');
  }
});

test('expired key revocation fences in-flight results and prevents resurrection after restart',async()=>{
  let t=100000,revoked=false;
  const db=memory(),options={now:()=>t,dns:async name=>revoked && name.endsWith('chime.com')?
    {record:'v=DKIM1; p=',ttl:60}:{...await dns(name),ttl:1}};
  const raw=await synthetic('cashin');
  const first=await withKeys(raw,keyStore(db,options));
  assert.equal(first.outcome,'shadow');
  t+=1500; revoked=true;
  assert.equal((await withKeys(raw,keyStore(db,options))).reason,'revoked');
  assert.throws(()=>first.checkKeys(),/revoked/);
  t+=61000; revoked=false;
  assert.equal((await withKeys(raw,keyStore(db,options))).reason,'revoked');
});

test('lookup budget is shared across worker instances',async()=>{
  const db=memory(),store=keyStore(db,{dns});
  for(let i=0;i<60;i++) await store.read('chime.com','s'+i);
  await assert.rejects(keyStore(db,{dns}).read('chime.com','overflow'),/rate_limit/);
});

const retryPath='/api/gmail/verification/retry';
const {base}=require('./mock-gmail');
async function interrupted(t, kinds=['cashin']) {
  let offline=true;
  const resolve=async name=>{
    if (offline) throw new KeyError('missing_key');
    return dns(name);
  };
  const f=await fixture(resolve);
  const {srv,worker,boxes,add,db}=f;
  t.after(async()=>{ if (srv.server.listening) await srv.close(); });
  const id=await add();
  const items=await Promise.all(kinds.map(async (kind,i)=>({...message(i+1),source:await synthetic(kind)})));
  boxes.set(account.email,{items});
  const snapshot=()=>['demo_payments','demo_cashouts','demo_settlements','telegram_events','cashout_announcement_events','payment_decisions']
    .map(table=>srv.ledger.db.prepare('SELECT * FROM '+table).all());
  const before=snapshot();
  await worker.tick();
  assert.equal(db.prepare('SELECT count(*) n FROM gmail_quarantine').get().n,kinds.length);
  assert.deepEqual(snapshot(),before);
  return {...f,id,resolve,online(){offline=false;},snapshot,before};
}

test('encrypted MIME survives restart, bounded backoff, automatic recovery and duplicate-free replay',async t=>{
  const f=await interrupted(t);
  const {db,srv,env,factory}=f;
  const q=db.prepare('SELECT * FROM gmail_quarantine').get();
  assert.equal(q.reason,'missing_key');
  assert.ok(!Buffer.from(q.ciphertext).includes('Delivered-To'));
  assert.equal(db.prepare('SELECT candidate FROM gmail_messages').get().candidate,null);
  assert.equal(db.prepare('SELECT checkpoint FROM gmail_accounts').get().checkpoint,1);
  db.exec('UPDATE gmail_quarantine SET due=0');
  await f.worker.tick();
  const second=db.prepare('SELECT * FROM gmail_quarantine').get();
  assert.equal(second.attempts,1);
  assert.ok(second.due>=Date.now()+59000);
  db.exec("UPDATE gmail_quarantine SET due=0,lease='crashed',lease_until=1; UPDATE gmail_key_cache SET expires=0");
  await srv.close({keep:true});
  f.online();
  const again=await require('./helpers').startServer(env,srv,factory);
  t.after(()=>again.close());
  const fresh=again.accounts.db;
  const make=()=>createWorker(fresh,{...again.config.gmail,dns:f.resolve});
  await Promise.all([make().tick(),make().tick()]);
  assert.equal(fresh.prepare('SELECT count(*) n FROM gmail_quarantine').get().n,0);
  assert.ok(fresh.prepare('SELECT last_recovery FROM gmail_key_health').get().last_recovery);
  fresh.exec('UPDATE gmail_accounts SET checkpoint=0,due=0');
  await make().tick();
  const rows=fresh.prepare('SELECT * FROM gmail_messages').all();
  assert.equal(rows.length,1);
  assert.equal(rows[0].outcome,'shadow');
  assert.equal(JSON.parse(rows[0].candidate).amountCents,1234);
});

test('admin metrics and manual queue recovery keep requests nonfinancial and do not refetch mail',async t=>{
  const f=await interrupted(t,['request','cashout']);
  const summary=async()=>(await f.admin.get(base)).json.verification;
  const initial=await summary();
  assert.equal(initial.pending,2);
  assert.equal(initial.quarantined,2);
  assert.ok(initial.nextRetry && initial.failures && initial.unknown);
  assert.doesNotMatch(JSON.stringify(initial),/Delivered-To|BEGIN PUBLIC|example.invalid|Zoë|synthetic/);
  f.online();
  const count=f.commands.length;
  assert.equal((await f.admin.post(retryPath)).json.queued,2);
  await f.worker.tick(); await f.worker.tick();
  assert.equal(f.commands.length,count);
  const health=await summary();
  assert.equal(health.pending,0);
  assert.ok(health.lastRecovery && health.lastRefresh);
  assert.equal(health.nextRetry,null);
  const rows=f.db.prepare('SELECT * FROM gmail_messages ORDER BY uid').all();
  assert.deepEqual(rows.map(r=>r.outcome),['request','shadow']);
  assert.equal(rows[0].candidate,null);
  assert.deepEqual(f.snapshot(),f.before);
  assert.ok(f.db.prepare("SELECT 1 FROM audit_log WHERE action='gmail_verification_retry'").get());
});

test('tampering, disabled mailbox, expiry and removal never promote quarantine',async t=>{
  const f=await interrupted(t,['cashout','cashin']);
  f.online();
  f.db.exec('UPDATE gmail_quarantine SET tag=zeroblob(16), due=0');
  await f.worker.tick();
  assert.equal(f.db.prepare("SELECT count(*) n FROM gmail_quarantine WHERE reason='decryption_error'").get().n,1);
  await f.admin.post(base+'/'+f.id+'/edit',{enabled:false});
  assert.equal((await f.admin.post(retryPath)).json.queued,0);
  f.db.exec("UPDATE gmail_quarantine SET expires=0 WHERE message_id='1'");
  await f.worker.tick();
  assert.equal(f.db.prepare("SELECT verification_reason FROM gmail_messages WHERE message_id='1'").get().verification_reason,'retention_expired');
  await f.admin.post(base+'/'+f.id+'/remove');
  assert.equal(f.db.prepare('SELECT count(*) n FROM gmail_quarantine').get().n,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM gmail_messages WHERE candidate IS NOT NULL').get().n,0);
  assert.deepEqual(f.snapshot(),f.before);
});

test('retry cap and storage ceiling are terminal and erase encrypted copies',async t=>{
  const f=await interrupted(t);
  f.db.exec('UPDATE gmail_quarantine SET due=0,attempts=23');
  await f.worker.tick();
  assert.equal(f.db.prepare('SELECT verification_reason FROM gmail_messages').get().verification_reason,'retry_limit');
  assert.equal(f.db.prepare('SELECT count(*) n FROM gmail_quarantine').get().n,0);
  const {retain}=require('../server/gmail/quarantine').recovery(f.db,f.srv.config.gmail,keys);
  const a=f.db.prepare('SELECT * FROM gmail_accounts').get();
  for(let i=2;i<=258;i++) {
    f.db.prepare("INSERT INTO gmail_messages(account_id,message_id,folder,validity,uid,received_at,detected_at,outcome) VALUES(?,?,'INBOX','1',?,1,1,'quarantine')").run(a.id,String(i),i);
    retain(a,String(i),Buffer.from('temporary'),'missing_key');
  }
  assert.equal(f.db.prepare('SELECT count(*) n FROM gmail_quarantine').get().n,256);
  assert.equal(f.db.prepare("SELECT verification_reason FROM gmail_messages WHERE message_id='258'").get().verification_reason,'storage_limit');
});

test('auth v2 upgrade preserves encrypted credentials, checkpoint and previous message identity',t=>{
  const fs=require('node:fs'),path=require('node:path');
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'picasso-keys-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  const old=new DatabaseSync(path.join(dir,'auth.db'));
  for (const sql of AUTH_MIGRATIONS.slice(0,2)) old.exec(sql);
  old.exec(`CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL);
    INSERT INTO schema_migrations VALUES (1,'old'),(2,'old');
    INSERT INTO gmail_accounts(id,nickname,mailbox_key,enabled,cashin,cashout,start_at,checkpoint) VALUES('a','demo','m',1,1,1,1,77);
    INSERT INTO gmail_credentials VALUES('a',randomblob(12),randomblob(16),randomblob(16));
    INSERT INTO gmail_messages(account_id,message_id,folder,validity,uid,received_at,detected_at,outcome)
      VALUES('a','saved','INBOX','1',77,1,1,'request');`);
  const saved=old.prepare('SELECT * FROM gmail_credentials').get();
  old.close();
  const upgraded=require('../server/db').openAuthDb(dir);
  try {
    assert.deepEqual(upgraded.prepare('SELECT * FROM gmail_credentials').get(),saved);
    assert.equal(upgraded.prepare('SELECT checkpoint FROM gmail_accounts').get().checkpoint,77);
    assert.equal(upgraded.prepare('SELECT message_id FROM gmail_messages').get().message_id,'saved');
    assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(),[]);
  } finally { upgraded.close(); }
});

test('only signed incoming Chime mail reaches DEMO selection, no amount supplied by client',async t=>{
  const f=await fixture(dns,{PICASSO_DEMO_GMAIL_CASHIN:'selected'});
  t.after(()=>f.srv.close());
  await f.add();
  const items=await Promise.all(['cashin','request','cashout'].map(async(kind,i)=>({
    ...message(i+1),source:await synthetic(kind)
  })));
  f.boxes.set(account.email,{items});
  await f.worker.tick();
  assert.equal(f.db.prepare('SELECT count(*) n FROM gmail_cashin_ready').get().n,1);
  const rows=(await f.admin.post('/api/gmail/activity',{from:0})).json.changes;
  assert.equal(rows.length,3);
  const candidates=rows.filter(r=>r.projection?.ticket);
  assert.equal(candidates.length,1);
  const sql=f.srv.ledger.db.prepare("SELECT * FROM demo_payments WHERE source='gmail'");
  assert.equal(sql.all().length,0);
  const res=await f.admin.post('/api/gmail/cashin/select',{ticket:candidates[0].projection.ticket,amountCents:1});
  assert.equal(res.status,201,res.text);
  const p=sql.get();
  assert.equal(p.amount_cents,1234);
  assert.equal(p.gmail_auth,'passed');
  assert.equal(p.received_at,'2026-01-01T00:00:00.000Z');
  assert.equal(p.status,'pending');
});

const liveEnv={PICASSO_LEDGER_MODE:'production',PICASSO_PAYMENT_START_AT:'2026-01-01T00:00:00Z',PICASSO_GMAIL_PRODUCTION:'true'};
async function auditFixture(t){
  const f=await fixture(dns,liveEnv);
  t.after(()=>f.srv.close());
  const id=await f.add(),db=f.db;
  const time={now:Date.now()},data={INBOX:[],All:[],Junk:[],Trash:[]};
  const state={validity:1n,opens:0,fetches:[],error:false};
  const factory=()=>{
    let path;
    return {
      on(){},close(){},capabilities:new Set(['X-GM-EXT-1','ESEARCH']),
      async connect(){state.opens++;if(state.error)throw Error('private failure');},
      async list(){return ['All','Junk','Trash'].map(path=>({path,specialUse:'\\'+path}));},
      async mailboxOpen(folder,opts){
        assert.ok(opts.readOnly);path=folder;
        return {readOnly:true,uidValidity:state.validity,uidNext:Math.max(0,...data[path].map(x=>x.uid))+1};
      },
      async search(q,opts){
        const [lo,hi]=q.uid.split(':').map(Number);
        const keys=data[path].map(x=>x.uid).filter(n=>lo<=n&&n<=hi);
        if(opts.returnOptions)return {count:keys.length,min:Math.min(...keys)};
        assert.ok(opts.uid&&opts.strict&&hi-lo<100);
        return keys;
      },
      async *fetch(ids){
        state.fetches.push(ids.length);
        if(state.truncated)return;
        for(const m of data[path])if(ids.includes(m.uid))yield {...m,size:m.source.length};
      },
      async fetchOne(uid){const m=data[path].find(x=>x.uid===+uid);return {...m,size:m.source.length};}
    };
  };
  const config=f.srv.config.gmail;
  config.factory=factory;
  const make=()=>require('../server/gmail/mailbox-audit').createAudit(db,config,()=>time.now);
  const advance=(ms=1000)=>{
    time.now+=ms;
    db.prepare('INSERT OR REPLACE INTO gmail_clock_health VALUES(1,?,NULL,NULL,NULL,30)').run(time.now);
  };
  const run=async(n=8)=>{for(let i=0;i<n;i++){advance();const w=make();w.pulse();await w.tick();}};
  const add=async(uid,kind='cashin',age=10000)=>({...message(uid),source:await synthetic(kind),internalDate:new Date(time.now-age)});
  const health=()=>require('../server/gmail/health').mailboxHealth(db,id,time.now);
  advance();
  return {...f,id,data,state,make,advance,run,addMail:add,health,time,url:base+'/'+id+'/recovery/'};
}

test('mailbox audit confirms only two completed passes, deduplicates folders and recovers signed originals once',async t=>{
  const f=await auditFixture(t);
  const m=await f.addMail(12);
  f.data.INBOX=[m];f.data.All=[{...m,uid:88},await f.addMail(89,'cashout')];
  f.data.Junk=[await f.addMail(9,'request')];
  await f.run();
  assert.equal(f.health().gaps.total,0);
  assert.ok(f.health().jobs.every(x=>x.last));
  f.advance(900000);await f.run(3);
  assert.equal(f.health().gaps.total,0);
  await f.run(1);
  assert.equal(f.health().gaps.total,3);
  assert.equal(f.health().gaps.financial,2);
  assert.equal(f.db.prepare('select count(*) n from gmail_messages').get().n,0);
  const preview=async()=> (await f.admin.post(f.url+'preview',{gaps:true})).json;
  const report=await preview();
  assert.deepEqual(report.items.map(i=>i.direction),['cashin','cashout']);
  assert.equal(report.excluded[0].reason,'request');
  const apply=()=>f.admin.post(f.url+'apply',{manifest:report.manifest,reviewed:true,gaps:true});
  assert.equal((await apply()).status,409);
  f.srv.config.gmailRecoveryApproval=report.manifest;
  f.data.INBOX[0]={...m,source:Buffer.concat([m.source,Buffer.from('tampered')])};
  assert.equal((await apply()).status,409);
  f.data.INBOX[0]=m;
  assert.equal((await apply()).json.queued,2);
  assert.equal((await apply()).json.alreadyApplied,true);
  assert.equal(f.health().gaps.total,1);
  assert.equal(f.db.prepare('SELECT checkpoint FROM gmail_accounts').get().checkpoint,0);
  assert.equal(f.db.prepare("SELECT count(*) n FROM gmail_recovery_audit WHERE prior_outcome='mailbox_gap'").get().n,2);
  assert.equal(f.db.prepare('SELECT count(*) n FROM gmail_cashin_ready').get().n,2);
  const {ledger,events}=f.srv;
  require('../server/gmail/live').install(f.db,ledger,events,[],[],[]).tick();
  assert.equal(ledger.listPayments()[0].status,'pending');
  assert.equal(ledger.listCashouts()[0].status,'pending');
  assert.equal(ledger.db.prepare('SELECT count(*) n FROM cashout_announcement_events').get().n,0);
});

test('mailbox audit paginates sparse UID ranges, survives restart and separates daily window',async t=>{
  const f=await auditFixture(t),m=await f.addMail(1);
  for(let i=1;i<=205;i++){
    f.data.INBOX.push({...m,uid:i,emailId:String(i)});
    f.db.prepare("INSERT INTO gmail_messages(account_id,message_id,folder,validity,uid,received_at,detected_at,outcome) VALUES(?,?,'INBOX','1',?,?,?,'request')")
      .run(f.id,String(i),i,+m.internalDate,f.time.now);
  }
  f.data.INBOX.push(await f.addMail(990000,'cashin',4*86400000),await f.addMail(990001,'cashin',32*86400000));
  await f.run(16);
  assert.equal(Math.max(...f.state.fetches),100);
  assert.equal(f.db.prepare('SELECT count(*) n FROM gmail_audit_hits').get().n,1);
  assert.equal(f.health().gaps.total,0);
  f.advance(86400000);await f.run(16);
  assert.equal(f.health().gaps.total,1);
  assert.ok(f.health().jobs.every(x=>x.last));
});

test('mailbox audit fences concurrent claims, stale heartbeats, outages and UID validity changes',async t=>{
  const f=await auditFixture(t);
  f.data.INBOX=[await f.addMail(1)];
  await Promise.all([f.make().tick(),f.make().tick()]);
  assert.equal(f.state.opens,1);
  await f.run(7);
  assert.equal(f.health().alert,false);
  f.advance(900000);assert.equal(f.health().stale,true);
  f.state.error=true;await f.run(2);
  assert.equal(f.state.opens,9);
  assert.ok(f.health().jobs.some(j=>j.error==='connection_failed'));
  f.state.error=false;f.state.validity=2n;f.advance(31000);await f.run(1);
  assert.ok(f.health().jobs.some(j=>j.error==='uid_validity_changed'));
  await f.run(5);assert.equal(f.health().gaps.total,0);
  f.advance(900000);await f.run(4);assert.equal(f.health().gaps.total,1);
});

test('mailbox audit reports stalled progress, pauses on bad clock and yields to other accounts',async t=>{
  const f=await auditFixture(t);
  const other=await f.add('South');
  await f.run(4);
  assert.equal(f.db.prepare('SELECT count(distinct account_id) n FROM gmail_audit_jobs WHERE last_step IS NOT NULL').get().n,2);
  f.advance(360000);
  f.make().pulse();assert.equal(f.health().alert,true);
  f.db.exec("UPDATE gmail_clock_health SET reason='external_skew'");
  const before=f.state.opens;
  await f.make().tick();assert.equal(f.state.opens,before);
  assert.equal(f.db.prepare("SELECT count(*) n FROM gmail_audit_jobs WHERE error='clock_unreliable'").get().n,1);
  assert.notEqual(other,f.id);
});

test('mailbox audit refuses partial fetches and suppresses late observations without changing intake',async t=>{
  const f=await auditFixture(t),m=await f.addMail(8);
  f.data.INBOX=[m];
  await f.run();
  f.advance(900000);f.state.truncated=true;await f.run(1);
  assert.ok(f.health().jobs.some(j=>j.error==='incomplete_fetch'));
  assert.equal(f.health().gaps.total,0);
  f.state.truncated=false;f.advance(31000);await f.run(1);
  f.db.prepare("INSERT INTO gmail_messages(account_id,message_id,folder,validity,uid,received_at,detected_at,outcome) VALUES(?,?,'INBOX','1',?,?,?,'request')")
    .run(f.id,m.emailId,m.uid,+m.internalDate,f.time.now);
  await f.run(3);
  assert.equal(f.health().gaps.total,0);
  assert.equal(f.db.prepare('SELECT checkpoint FROM gmail_accounts').get().checkpoint,0);
});

test('mailbox audit failed authentication cannot create a financial draft or leak diagnostics to staff',async t=>{
  const f=await auditFixture(t),m=await f.addMail(8);
  f.data.All=[{...m,source:Buffer.concat([m.source,Buffer.from('forged')])}];
  await f.run();f.advance(900000);await f.run(4);
  assert.equal(f.health().gaps.total,1);
  assert.equal(f.health().gaps.financial,0);
  const p=(await f.admin.post(f.url+'preview',{gaps:true})).json;
  assert.equal(p.manifest,null);
  assert.equal(p.excluded[0].reason,'invalid_signature');
  const staff=f.srv.client(),password=require('./helpers').randomPassword();
  await f.admin.post('/api/staff',{username:'audit.staff',password});
  await staff.login('audit.staff',password);
  assert.equal((await staff.get('/api/gmail/health')).status,403);
  for(const op of ['preview','apply'])assert.equal((await staff.post(f.url+op,{gaps:true})).status,403);
});
test('production ignored NTP reply needs independent confirmation and expires after two polls',async()=>{
  const {createProbe,monitor}=require('../server/gmail/clock');
  let t=Date.parse('2027-01-02T10:02:40Z'),delta=605,offline=false;
  const ntp={synced:true,mtime:Date.parse('2027-01-02T09:06:54.356Z'),pollMs:2048000};
  const logs=[];
  const sample=createProbe({state:async()=>ntp,now:()=>t,log:(...x)=>logs.push(x),
    verify:async()=>{if(offline)throw Error('timeout');return t-delta;}});
  assert.equal(await sample(),null);
  assert.match(logs[0][1],/stale marker/);
  ntp.pollMs=1024000;
  assert.equal(await sample(),'ntp_marker_expired');
  ntp.pollMs=2048000;
  for(delta of [-10001,10001])assert.equal(await sample(),'external_skew');
  delta=0;ntp.synced=false;
  assert.equal(await sample(),'ntp_unreliable');
  ntp.synced=true;
  const db=memory(),clock=monitor(db,30,{sample,steady:()=>t,wall:()=>t});
  offline=true;await clock.poll();
  assert.equal(clock.unsafe(),'probe_failed');
  offline=false;t+=6000;await clock.poll();assert.ok(clock.unsafe());
  t+=6000;await clock.poll();assert.equal(clock.unsafe(),null);
  ntp.mtime=t+5001;assert.equal(await sample(),'ntp_unreliable');
  ntp.mtime=t;ntp.pollMs=NaN;assert.equal(await sample(),'probe_failed');
  db.close();
});

test('clock recovery releases rolling audit before its backoff expires',async t=>{
  const f=await auditFixture(t);
  await f.run();
  f.advance(901000);
  f.db.exec("UPDATE gmail_clock_health SET reason='ntp_marker_expired'");
  await f.make().tick();
  const rolling=()=>f.health().jobs.find(j=>j.kind==='rolling');
  assert.equal(rolling().error,'clock_unreliable');
  const retry=rolling().next;
  await f.run(4);
  assert.ok(f.time.now<retry);
  assert.equal(rolling().error,null);
  assert.equal(rolling().failures,0);
  assert.equal(rolling().last,f.time.now);
});

test('wall steps in either direction pause intake until two independent successful clock samples',async()=>{
  const db=memory();
  let elapsed=0,offset=0,problem=null;
  const clock=require('../server/gmail/clock').monitor(db,30,{
    steady:()=>elapsed,wall:()=>10000000+elapsed+offset,sample:async()=>problem});
  for(const jump of [0,3855000,-3855000]){
    offset+=jump;
    assert.equal(clock.unsafe(),jump>0?'forward_jump':jump<0?'backward_jump':'checking');
    await clock.poll();
    assert.ok(clock.unsafe());
    elapsed+=6000;
    await clock.poll();
    assert.equal(clock.unsafe(),null);
  }
  problem='ntp_unreliable';elapsed+=31000;await clock.poll();
  assert.equal(clock.unsafe(),problem);
  db.close();
});

test('future signed notification quarantines but forged content stays rejected',async()=>{
  const raw=await synthetic('cashout',{signTime:new Date(Date.now()+3855000)});
  const result=await read(raw);
  assert.equal(result.outcome,'quarantine');
  assert.equal(result.reason,'signature_timestamp_in_future');
  const altered=Buffer.concat([raw,Buffer.from('tampered')]);
  assert.equal((await read(altered)).outcome,'suspicious');
});

test('inflight clock alarm retains encrypted originals, blocks retry, resumes exactly once',async t=>{
  const f=await fixture(dns,liveEnv);
  t.after(()=>f.srv.close());
  await f.add();
  let fault=null;
  const clock={unsafe:()=>fault,alarm:r=>{fault=r;},poll:async()=>{}};
  const worker=createWorker(f.db,{...f.srv.config.gmail,clock});
  const items=[{...message(1),internalDate:new Date(Date.now()+3855000),source:await synthetic('cashout')},
    {...message(2),source:await synthetic('cashin')}];
  f.boxes.set(account.email,{items});
  await worker.tick();
  const q=f.db.prepare('SELECT * FROM gmail_quarantine').get();
  assert.equal(q.reason,'clock_unreliable');
  assert.ok(!Buffer.from(q.ciphertext).includes('Delivered-To'));
  assert.equal(f.db.prepare('select checkpoint from gmail_accounts').get().checkpoint,1);
  f.db.exec('UPDATE gmail_quarantine SET due=0');
  await worker.tick();
  assert.equal(f.db.prepare('SELECT attempts FROM gmail_quarantine').get().attempts,0);
  fault=null;
  await worker.tick();await worker.tick();
  assert.equal(f.db.prepare('SELECT count(*) n FROM gmail_quarantine').get().n,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM gmail_cashin_ready').get().n,2);
  assert.equal(f.db.prepare('select checkpoint from gmail_accounts').get().checkpoint,2);
});

test('legacy clock review requires receipt skew and complete fresh authentication',async t=>{
  const f=await incident(t);
  f.db.exec("UPDATE gmail_messages SET outcome='suspicious',verification_reason='invalid_signature',detected_at=received_at-3855000");
  f.db.exec("UPDATE gmail_messages SET detected_at=received_at WHERE uid=1");
  const p=await f.preview();
  assert.deepEqual(p.items.map(x=>x.direction),['cashout']);
  assert.deepEqual(p.excluded.map(x=>x.reason),['request','invalid_signature']);
  assert.equal((await f.apply(p.manifest)).status,409);
});

test('future DKIM time retries the same signed bytes and stages once when time catches up',async t=>{
  const f=await fixture(dns,liveEnv);
  t.after(()=>f.srv.close());
  await f.add();
  const at=Date.now()+2500;
  const source=await synthetic('cashin',{signTime:new Date(at)});
  f.boxes.set(account.email,{items:[{...message(1),source}]});
  await f.worker.tick();
  assert.equal(f.db.prepare('SELECT reason FROM gmail_quarantine').get().reason,'signature_timestamp_in_future');
  assert.equal(f.db.prepare('SELECT count(*) n FROM gmail_cashin_ready').get().n,0);
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,at-Date.now()+50)));
  f.db.exec('UPDATE gmail_quarantine SET due=0');
  await f.worker.tick();await f.worker.tick();
  assert.equal(f.db.prepare('SELECT count(*) n FROM gmail_quarantine').get().n,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM gmail_cashin_ready').get().n,1);
  assert.equal(f.db.prepare('SELECT activity_class FROM gmail_messages').get().activity_class,'cashin');
});

test('read-only reconciliation finds pre-stage gaps and reports suspicious spikes and clock faults',async t=>{
  const f=await incident(t);
  const {db,srv,id}=f;
  db.exec("UPDATE gmail_messages SET outcome='suspicious',verification_reason='invalid_signature'");
  const now=Date.now();
  db.prepare("UPDATE gmail_messages SET outcome='shadow',candidate=?,verification_reason=NULL WHERE uid=1")
    .run(JSON.stringify({direction:'cashin',amountCents:1234,status:'completed'}));
  db.prepare("INSERT INTO gmail_clock_health VALUES(1,?,'forward_jump',?,'forward_jump',30)").run(now,now);
  db.prepare('INSERT INTO gmail_worker_health VALUES(1,?)').run(now);
  db.prepare('UPDATE gmail_accounts SET last_success=?').run(now);
  const scan=require('../server/gmail/reconcile').reconciliation(db,srv.ledger);
  const before=db.prepare('select total_changes() n').get().n;
  scan.tick(now);
  const s=require('../server/gmail/health').ingestion(db,srv.ledger,now,true)[0];
  assert.equal(s.clock.reason,'forward_jump');
  assert.equal(s.authFailures,3);
  assert.equal(s.scan.unstaged,1);
  assert.equal(s.scan.absent,1);
  assert.equal(s.alert,true);
  assert.equal(db.prepare('select total_changes() n').get().n,before);
});
async function incident(t){
  const f=await fixture(dns,liveEnv);
  t.after(()=>f.srv.close());
  const id=await f.add(),items=[];
  const db=f.db;
  for(const kind of ['cashin','cashout','request','cashin']){
    const uid=items.length+1;
    const date='Fri, 1 Jan 2027 00:33:18 +0000';
    const headline=headlines[kind].replaceAll('🍀','A &amp; B');
    const source=await synthetic(kind,{date,headline,...(uid===4?{dmarc:'fail'}:{})});
    items.push({...message(uid),source});
    db.prepare(`INSERT INTO gmail_messages(account_id,message_id,folder,validity,uid,received_at,detected_at,outcome)
      VALUES(?,?,'INBOX','1',?,?,?,?)`).run(id,String(uid),uid,+items.at(-1).internalDate,Date.now(),uid===2?'unsupported':'malformed');
  }
  db.prepare("UPDATE gmail_accounts SET validity='1',checkpoint=4 WHERE id=?").run(id);
  f.boxes.set(account.email,{items});
  const url='/api/gmail/accounts/'+id+'/recovery/';
  return {...f,id,items,url,preview:async()=> (await f.admin.post(url+'preview',{})).json,
    apply:manifest=>f.admin.post(url+'apply',{manifest,reviewed:true})};
}

test('admin preview is read-only, independently approval gated and excludes requests and authentication failures',async t=>{
  const f=await incident(t);
  const snapshot=()=>['gmail_accounts','gmail_messages','gmail_cashin_ready','gmail_key_cache','gmail_key_health','gmail_recovery_audit']
    .map(table=>f.db.prepare('SELECT * FROM '+table).all());
  const old=snapshot();
  const report=await f.preview();
  assert.deepEqual(report.items.map(i=>i.direction),['cashin','cashout']);
  assert.deepEqual(report.excluded.map(i=>i.reason),['request','invalid_signature']);
  assert.equal(report.canApply,false);
  assert.equal((await f.apply(report.manifest)).status,409);
  const staff=f.srv.client(),password=require('./helpers').randomPassword();
  await f.admin.post('/api/staff',{username:'recovery.staff',password});
  await staff.login('recovery.staff',password);
  for(const op of ['preview','apply'])assert.equal((await staff.post(f.url+op,{})).status,403);
  assert.equal((await staff.get('/api/gmail/health')).status,403);
  assert.deepEqual(snapshot(),old);
  assert.equal(f.srv.ledger.listPayments().length+f.srv.ledger.listCashouts().length,0);
});

test('approved synthetic recovery commits once, retains audit and queues pending only with no payouts',async t=>{
  const f=await incident(t);
  const {manifest}=await f.preview();
  f.srv.config.gmailRecoveryApproval=manifest;
  assert.equal((await f.preview()).canApply,true);
  const results=await Promise.all([f.apply(manifest),f.apply(manifest)]);
  assert.equal(results.filter(r=>r.json.queued===2).length,1);
  assert.equal((await f.apply(manifest)).json.queued,0);
  const audit=f.db.prepare('SELECT * FROM gmail_recovery_audit ORDER BY message_id').all();
  assert.deepEqual(audit.map(r=>r.prior_outcome),['malformed','unsupported']);
  assert.ok(audit.every(r=>r.manifest===manifest&&r.actor_id&&r.applied_at&&r.amount_cents===1234));
  assert.equal(f.db.prepare('SELECT checkpoint FROM gmail_accounts').get().checkpoint,4);
  const {ledger,events}=f.srv;
  const p=require('../server/gmail/live').install(f.db,ledger,events,[],[],[]);
  p.tick();p.tick();
  assert.deepEqual(ledger.listPayments().map(x=>x.status),['pending']);
  assert.deepEqual(ledger.listCashouts().map(x=>[x.status,x.gameId,x.alreadySent]),[['pending',null,true]]);
  assert.equal(ledger.dueDeliveries().length,0);
  assert.equal(ledger.calculations().Chime.running,0);
  assert.equal(ledger.db.prepare('SELECT count(*) n FROM cashout_announcement_events').get().n,0);
  assert.equal((await f.preview()).items.length,0);
});

test('changed overlap manifest, Gmail identity and UID validity fail closed',async t=>{
  const f=await incident(t);
  const {manifest}=await f.preview();
  f.srv.config.gmailRecoveryApproval=manifest;
  f.srv.ledger.createIncomingPayment({method:'Chime',amountCents:1234,name:'Zoë X.',receivedAt:'2027-01-01T00:33:00Z',
    chatId:'sample',messageId:1,parserVersion:'test'});
  assert.equal((await f.apply(manifest)).status,409);
  const next=await f.preview();
  assert.equal(next.items[0].matches[0].source,'telegram');
  assert.notEqual(next.manifest,manifest);
  f.items[0].emailId='different';
  assert.equal((await f.preview()).items.length,1);
  f.boxes.get(account.email).validity=2n;
  assert.equal((await f.preview()).items.length,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM gmail_cashin_ready').get().n,0);
});

test('recovery excludes identities already recorded and rolls back interrupted writes',async t=>{
  const f=await incident(t);
  const {manifest}=await f.preview();
  f.srv.config.gmailRecoveryApproval=manifest;
  f.db.exec("CREATE TEMP TRIGGER stop_recovery BEFORE INSERT ON gmail_recovery_audit WHEN NEW.message_id='2' BEGIN SELECT RAISE(ABORT,'test'); END");
  assert.equal((await f.apply(manifest)).status,409);
  assert.equal(f.db.prepare('SELECT count(*) n FROM gmail_cashin_ready').get().n,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM gmail_recovery_audit').get().n,0);
  f.srv.ledger.db.prepare(`INSERT INTO demo_payments(id,method,name,amount_cents,status,received_at,source,gmail_account_id,gmail_message_id)
    VALUES('old','Chime','Test',1234,'deleted','2027','gmail',?,'1')`).run(f.id);
  const report=await f.preview();
  assert.equal(report.items.length,1);
  assert.equal(report.excluded[0].reason,'already_linked');
});

test('healthy mailbox with repeated authenticated failures or missing projection triggers admin warning',async t=>{
  const f=await fixture(dns,liveEnv);
  t.after(()=>f.srv.close());
  await f.add();
  const source=await synthetic('cashin',{date:'Sat, 1 Jan 2027 00:33:18 +0000'});
  const outgoing=await synthetic('cashout',{date:'Fri, 1 Jan 2027 00:33:18 +0000'});
  f.boxes.set(account.email,{items:[{...message(1),source},{...message(2),source},{...message(3),source:outgoing}]});
  await f.worker.tick();
  f.db.prepare('INSERT INTO gmail_worker_health VALUES(1,?)').run(Date.now());
  const status=async()=> (await f.admin.get('/api/gmail/accounts')).json;
  const result=await status();
  assert.equal(result.accounts[0].status,'healthy');
  assert.equal(result.ingestion[0].verified,2);
  assert.equal(result.ingestion[0].alert,true);
  const rows=(await f.admin.post('/api/gmail/activity',{from:0})).json.changes;
  assert.equal(rows.filter(r=>r.authentication==='Passed'&&r.detail==='Invalid date or weekday.').length,2);
  f.db.exec('UPDATE gmail_messages SET detected_at=0');
  f.srv.ledger.setMeta('gmail_live_sequence',1);
  assert.equal((await status()).ingestion[0].missing,1);
  f.srv.ledger.setMeta('gmail_live_sequence',0);
  require('../server/gmail/live').install(f.db,f.srv.ledger,f.srv.events,[],[],[]).tick();
  const healthy=(await status()).ingestion[0];
  assert.equal(healthy.alert,false);
  assert.equal(healthy.projected,1);
});
test('production signed intake, Gmail payout isolation, competing accepts, Atlas and settled compensation',async t=>{
  const {startServer,randomPassword}=require('./helpers');
  const f=await fixture(dns,liveEnv);
  let srv=f.srv;
  t.after(()=>srv.close());
  const {db,worker,boxes,add}=f;
  await add();
  await add('West');
  boxes.set(inbox('West').email,{error:'auth'});
  const items=await Promise.all(['cashin','cashout','request','cashout','cashin'].map(async(kind,i)=>({
    ...message(i+1),source:await synthetic(kind)
  })));
  items.push({...message(6),source:items[0].source,internalDate:new Date('2025-12-31T23:59:59Z')});
  boxes.set(account.email,{items});
  await worker.tick();
  assert.equal(db.prepare('SELECT count(*) n FROM gmail_cashin_ready').get().n,4);
  await srv.close({keep:true});
  srv=await startServer(f.env,srv,f.factory);
  const admin=srv.client();
  await admin.login(srv.adminUsername,srv.adminPassword);
  assert.equal((await admin.post('/api/gmail/cashin/select',{})).status,404);
  const staff=async username=>{
    const password=randomPassword(),client=srv.client();
    await admin.post('/api/staff',{username,password});
    await client.login(username,password);
    return client;
  };
  const a=await staff('one.staff'),b=await staff('two.staff');
  const ledger=srv.ledger,sql=ledger.db;
  assert.equal(ledger.listPayments().length,2);
  const [p,q]=ledger.listPayments();
  const [o,z]=ledger.listCashouts();
  assert.equal(ledger.listCashouts().length,2);
  assert.equal(o.alreadySent,true);
  assert.equal(ledger.getCashout(o.id).gmailNickname,'North');
  const checkPrivacy=async()=>{
    for(const url of ['/api/session','/api/payments','/api/cashouts']){
      const response=await a.get(url);
      assert.equal(response.status,200);
      assert.doesNotMatch(response.text,/gmail|North|example\.invalid|"source"|mailbox|message_id/i);
    }
  };
  await checkPrivacy();
  assert.equal((await a.get('/api/gmail/accounts')).status,403);
  assert.ok((await admin.get('/api/gmail/accounts')).json.accounts.some(x=>x.nickname==='North'));
  assert.equal((await a.post('/api/cashouts/'+o.id+'/receipt-accept',{})).status,400);
  assert.equal(o.gameId,null);
  assert.equal(o.createdAt,'2026-01-01T00:00:00.000Z');
  assert.equal(ledger.calculations().Chime.running,0);
  assert.throws(()=>ledger.queueHistoricalDelivery(o.id));
  assert.equal(ledger.completeCashoutFromTelegram(o.id,{telegramUserId:1,displayName:'demo'}),false);
  assert.throws(()=>ledger.cancelCashout(o.id,{id:'a',username:'user'}));
  const route='/api/cashouts/'+o.id+'/gmail-';
  const accept=route+'accept',game={gameId:'juwa'};
  assert.equal((await a.post(accept,{})).status,400);
  assert.equal((await b.post(accept,{gameId:'invalid'})).status,400);
  assert.equal((await a.post(route+'reject')).status,204);
  await checkPrivacy();
  assert.equal((await b.post(route+'restore')).status,403);
  assert.equal((await admin.post(route+'restore')).status,204);
  const events=()=>sql.prepare('SELECT * FROM cashout_announcement_events').all();
  assert.equal(events().length,0);
  const race=await Promise.all([a.post(accept,game),b.post(accept,game)]);
  assert.deepEqual(race.map(x=>x.status).sort(),[204,409]);
  assert.equal(events().length,1);
  const payload=JSON.parse(events()[0].payload);
  assert.equal(payload.gameId,'juwa');
  assert.equal(payload.reference,'picasso:'+o.id);
  assert.equal(payload.source,'automatic');
  assert.doesNotMatch(events()[0].payload,/gmail|North|Zoë/i);
  assert.equal(sql.prepare('SELECT count(*) n FROM gmail_decisions').get().n,3);
  await checkPrivacy();
  assert.equal(ledger.calculations().Chime.running,-1234);
  assert.equal((await b.post('/api/payments/'+p.id+'/accept')).status,204);
  assert.equal(ledger.calculations().Chime.running,0);
  assert.ok((await admin.post('/api/settlements',{paymentId:p.id})).status<300);
  await checkPrivacy();
  const snapshot=ledger.state().settlements;
  assert.equal(snapshot[0].netCents,0);
  const reason='Confirmed duplicate on other source';
  const correct='/api/corrections/in/'+p.id;
  const body={reason,effect:-1234,settled:true};
  assert.equal((await b.post(correct,body)).status,403);
  assert.equal((await admin.post(correct,{...body,settled:false})).status,409);
  assert.equal((await admin.post(correct,body)).status,204);
  assert.equal((await admin.post(correct,body)).status,409);
  assert.equal(ledger.calculations().Chime.running,-1234);
  const reverse='/api/corrections/out/'+o.id;
  const reviewed={reason,settled:true,effect:1234,reviewed:true};
  assert.equal((await admin.post(reverse,reviewed)).status,409);
  sql.exec("UPDATE cashout_announcement_events SET state='accepted'");
  assert.equal((await admin.post(reverse,reviewed)).status,204);
  assert.equal(ledger.calculations().Chime.running,0);
  assert.deepEqual(ledger.state().settlements,snapshot);
  await a.post('/api/payments/'+q.id+'/accept');
  assert.equal((await admin.post('/api/corrections/in/'+q.id,{...body,settled:false})).status,204);
  assert.equal(ledger.calculations().Chime.running,0);
  assert.equal(events().length,1);
  assert.equal(ledger.getCashout(z.id).status,'pending');
  assert.equal(ledger.dueDeliveries().length,0);
  await srv.close({keep:true});
  srv=await startServer(f.env,srv,f.factory);
  assert.equal(srv.ledger.calculations().Chime.running,0);
  assert.equal(srv.ledger.db.prepare('SELECT count(*) n FROM demo_cashouts WHERE gmail_account_id IS NOT NULL').get().n,2);
  assert.equal(srv.ledger.db.prepare('SELECT event_id FROM cashout_announcement_events').get().event_id,payload.eventId);
});

test('maintenance blocks staff login and current staff sessions while admins can use Gmail',async t=>{
  const f=await fixture(dns,liveEnv);
  t.after(()=>f.srv.close());
  const password=require('./helpers').randomPassword(),username='test.staff';
  await f.admin.post('/api/staff',{username,password});
  const staff=f.srv.client();
  await staff.login(username,password);
  f.srv.config.staffMaintenance=true;
  assert.equal((await staff.get('/api/payments')).status,503);
  assert.equal((await f.srv.client().login(username,password)).status,503);
  assert.equal((await f.admin.get('/api/gmail/accounts')).json.available,true);
});
