'use strict';
const {createHash}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {AUTH_MIGRATIONS,transaction}=require('../db');
const {unseal,withInbox}=require('./connection');
const {keyStore}=require('./signing-keys');
const {inspect,MAX_BYTES}=require('./parsers');
const {eligible,recordVerified}=require('./cashin');

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function fail(message){throw Object.assign(new Error(message),{status:409,review:true});}
const pageSize=50;

// Never touch the worker's leases, DNS cache, counters or mailbox checkpoints.
// Resolve fresh public keys using the normal verifier and honor prior revocations.
function verifier(auth,options){
  const db=new DatabaseSync(':memory:');
  for(const sql of AUTH_MIGRATIONS) db.exec(sql);
  for(const row of auth.prepare('SELECT fingerprint FROM gmail_key_revocations').all())
    db.prepare('INSERT INTO gmail_key_revocations VALUES(?,0)').run(row.fingerprint);
  return {db,keys:keyStore(db,{dns:options.dns})};
}
function sameIdentity(ledger,id,message){
  return !!(ledger.prepare("SELECT 1 FROM demo_payments WHERE source='gmail' AND gmail_account_id=? AND gmail_message_id=?").get(id,message) ||
    ledger.prepare('SELECT 1 FROM demo_cashouts WHERE gmail_account_id IS NOT NULL AND gmail_account_id=? AND gmail_message_id=?').get(id,message));
}

function compare(ledger,items){
  // One read per direction per review, never used to merge or reject by similarity.
  const seen=new Map();
  for(const [direction,sql] of [
    ['cashin',`SELECT id,name,amount_cents,received_at AS at,status,source FROM demo_payments WHERE method='Chime'`],
    ['cashout',`SELECT id,name,amount_cents,created_at AS at,status,
      CASE WHEN gmail_account_id IS NOT NULL THEN 'gmail' ELSE 'manual' END source
      FROM demo_cashouts WHERE method='Chime' AND is_test=0`]]){
    const amounts=new Set(items.filter(x=>x.direction===direction).map(x=>x.cents));
    if(!amounts.size)continue;
    for(const row of ledger.prepare(sql+' ORDER BY id').iterate()){
      if(!amounts.has(row.amount_cents))continue;
      const k=direction+row.amount_cents;
      if(!seen.has(k))seen.set(k,[]);
      seen.get(k).push(row);
    }
  }
  const norm=s=>s.normalize('NFC').trim().toLowerCase().replace(/\s+/g,' ');
  for(const item of items){
    const matches=[];
    for(const row of seen.get(item.direction+item.cents)||[]){
      const delta=Math.abs(Date.parse(row.at)-Date.parse(item.at));
      if(delta>30*86400000)continue;
      const same=norm(item.name)===norm(row.name);
      if(!same && !(delta<=600000))continue;
      matches.push({id:row.id,source:row.source,status:row.status,at:row.at,sameName:same});
    }
    item.matches=matches.slice(0,10);
    item.matchCount=matches.length;
    item.matchDigest=digest(matches);
  }
}

async function preview(auth,ledger,options,id,after=0,gaps=false){
  const checkClock=()=>{
    if(!options.factory && require('./clock').health(auth).reason)
      fail('Wait for a healthy worker clock before reviewing receipts.');
  };
  checkClock();
  if(!Number.isSafeInteger(after)||after<0)fail('Invalid review cursor.');
  const account=auth.prepare(`SELECT a.*,c.nonce,c.tag,c.encrypted FROM gmail_accounts a
    JOIN gmail_credentials c ON c.account_id=a.id WHERE a.id=? AND a.enabled=1 AND a.removed_at IS NULL`).get(id);
  if(!account)fail('An active mailbox is required.');
  const rows=gaps?auth.prepare(`SELECT g.rowid AS observation,g.*,'mailbox_gap' AS outcome, NULL AS verification_reason
    FROM gmail_audit_gaps g WHERE g.account_id=? AND g.rowid>? AND g.received_at>=?
    AND NOT EXISTS(SELECT 1 FROM gmail_messages m WHERE m.account_id=g.account_id AND m.message_id=g.message_id)
    ORDER BY g.rowid LIMIT ?`).all(id,after,account.start_at,pageSize+1):
    auth.prepare(`SELECT rowid AS observation,* FROM gmail_messages WHERE account_id=? AND rowid>?
    AND (outcome IN ('malformed','unsupported') OR
      (outcome='suspicious' AND verification_reason='invalid_signature' AND received_at>detected_at+60000))
    AND candidate IS NULL ORDER BY rowid LIMIT ?`).all(id,after,pageSize+1);
  const next=rows.length>pageSize?rows[pageSize-1].observation:null;
  const entries=[],items=[],excluded=[];
  if(!rows.length)return {manifest:null,items,excluded,next,entries};
  const {db,keys}=verifier(auth,options);
  try{
    await withInbox(options,account.email,unseal(options.key,account),async(client,box)=>{
      let selected='INBOX';
      for(const row of rows.slice(0,pageSize)){
        const ref=digest([id,row.message_id]).slice(0,12);
        const skip=reason=>excluded.push({ref,received:row.received_at,reason});
        if(gaps&&selected!==row.folder){
          box=await require('./mailbox-audit').select(client,row.folder);
          selected=row.folder;
        }
        if(row.folder!==selected||row.validity!==String(box.uidValidity)) {skip('mailbox_changed');continue;}
        const mail=await client.fetchOne(String(row.uid),{uid:true,internalDate:true,size:true,source:{maxLength:MAX_BYTES+1}},{uid:true});
        if(!mail?.source||mail.uid!==row.uid||String(mail.emailId)!==row.message_id||
           mail.internalDate?.getTime()!==row.received_at||mail.source.length!==mail.size||mail.size>MAX_BYTES){
          skip('original_unavailable');continue;
        }
        const rawHash=createHash('sha256').update(mail.source).digest('hex');
        const result=await inspect(mail.source,account,undefined,row.message_id,keys);
        const c=result.candidate;
        if(result.outcome!=='shadow'||typeof result.checkKeys!=='function'){
          skip(result.reason||result.outcome);continue;
        }
        const draft=eligible({...row,enabled:1,cashin:account.cashin,cashout:account.cashout,removed_at:null,
          outcome:'shadow',verification_reason:null,candidate:JSON.stringify(c)},c.direction==='cashout');
        if(!draft){skip('invalid_candidate');continue;}
        if(sameIdentity(ledger,id,row.message_id)||auth.prepare('SELECT 1 FROM gmail_cashin_ready WHERE account_id=? AND message_id=?').get(id,row.message_id)){
          skip('already_linked');continue;
        }
        entries.push({row,result,rawHash,raw:mail.source});
        items.push({ref,prior:row.outcome,at:c.notificationAt,direction:c.direction,cents:c.amountCents,name:draft.name});
      }
    });
    compare(ledger,items);
    // Another signature may have refreshed a cached selector during this batch.
    // Reverify against its current generation, never accept stale key evidence.
    for(const entry of entries){
      try{entry.result.checkKeys();}
      catch(e){
        if(e.message!=='refresh_busy')throw e;
        const next=await inspect(entry.raw,account,undefined,entry.row.message_id,keys);
        if(next.outcome!=='shadow'||digest(next.candidate)!==digest(entry.result.candidate))
          fail('Verification changed. Prepare a new preview.');
        entry.result=next;
      }
    }
    for(const entry of entries){
      entry.result.checkKeys();
      delete entry.raw;
    }
    checkClock();
    const manifest=items.length?digest([id,account.version,after,items,entries.map(e=>gaps?
      ['mailbox_gap',e.row.message_id,e.row.folder,e.row.validity,e.row.uid,e.row.received_at,e.rawHash]:
      [e.row.message_id,e.rawHash])]):null;
    return {manifest,items,excluded,next,entries,version:account.version};
  }finally{db.close();}
}

function routes(accounts,ledger,config,roles){
  const auth=accounts.db;
  let running=false;
  return ['preview','apply'].map(mode=>({method:'POST',path:'/api/gmail/accounts/:id/recovery/'+mode,roles,
    handler:async({params:{id},user,body})=>{
      if(user.role!=='admin'||!config.gmail.production||ledger.mode!=='production')fail('Administrator required.');
      const apply=mode==='apply',approved=config.gmailRecoveryApproval;
      if(apply && (!/^[a-f0-9]{64}$/.test(approved)||body.manifest!==approved||body.reviewed!==true))
        fail('This manifest has not been approved for recovery.');
      if(running)fail('A mailbox review is already running.');
      running=true;
      try{
        const prior=()=>auth.prepare('SELECT count(*) n FROM gmail_recovery_audit WHERE account_id=? AND manifest=?').get(id,approved).n;
        if(apply&&prior())return {body:{queued:0,alreadyApplied:true}};
        const gaps=body.gaps===true;
        const {entries,version,...report}=await preview(auth,ledger.db,config.gmail,id,body.after,gaps);
        if(!apply)return {body:{...report,canApply:!!report.manifest&&report.manifest===approved}};
        if(report.manifest!==approved)fail('Review changed. Prepare a new preview.');
        return transaction(auth,()=>{
          if(prior())return {body:{queued:0,alreadyApplied:true}};
          if(!auth.prepare('SELECT 1 FROM gmail_accounts WHERE id=? AND version=? AND enabled=1 AND removed_at IS NULL').get(id,version))
            fail('Mailbox changed. Prepare a new preview.');
          for(const {row,result} of entries){
            if(sameIdentity(ledger.db,id,row.message_id))fail('Already recorded.');
            const update=gaps?auth.prepare(`INSERT INTO gmail_messages
              (account_id,message_id,folder,validity,uid,received_at,detected_at,outcome,candidate)
              SELECT account_id,message_id,folder,validity,uid,received_at,?,'shadow',? FROM gmail_audit_gaps
              WHERE account_id=? AND message_id=? AND folder=? AND validity=? AND uid=? AND received_at=?
              AND NOT EXISTS(SELECT 1 FROM gmail_cashin_ready WHERE account_id=? AND message_id=?)
              ON CONFLICT DO NOTHING`).run(Date.now(),JSON.stringify(result.candidate),id,row.message_id,
                row.folder,row.validity,row.uid,row.received_at,id,row.message_id):
              auth.prepare(`UPDATE gmail_messages SET outcome='shadow',candidate=?,verification_reason=NULL
              WHERE account_id=? AND message_id=? AND outcome=? AND candidate IS NULL AND verification_reason IS ?
              AND NOT EXISTS(SELECT 1 FROM gmail_cashin_ready WHERE account_id=? AND message_id=?)`)
              .run(JSON.stringify(result.candidate),id,row.message_id,row.outcome,row.verification_reason,id,row.message_id);
            if(update.changes!==1)fail('Observation changed. Prepare a new preview.');
            auth.prepare('INSERT INTO gmail_recovery_audit VALUES(?,?,?,?,?,?,?,?,?)')
              .run(id,row.message_id,approved,row.outcome,row.verification_reason,user.id,Date.now(),result.candidate.direction,result.candidate.amountCents);
            recordVerified(auth,id,row.message_id,result,true);
          }
          accounts.audit(user,'gmail_recovery_applied',{id:approved});
          return {body:{queued:entries.length}};
        });
      }catch(error){
        if(error.review)throw error;
        fail('Mailbox review unavailable. No recovery was committed.');
      }finally{running=false;}
    }}));
}
module.exports={preview,routes};
