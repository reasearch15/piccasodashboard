'use strict';
const {randomUUID}=require('node:crypto');
const {transaction,openAuthDb}=require('../db');
const {withInbox,unseal,reason}=require('./connection');
const {inspect,MAX_BYTES}=require('./parsers');
const {guarded}=require('./quarantine');
const {keyStore}=require('./signing-keys');
const clock=require('./clock');
const DAY=86400000;
const periods={rolling:900000,extended:DAY};
const folders=['INBOX','\\All','\\Junk','\\Trash'];
function stop(code){throw Object.assign(new Error(),{audit:code});}
async function select(client,role,inbox){
  if(role==='INBOX' && inbox)return inbox;
  if(!folders.includes(role))stop('folder_unavailable');
  const path=role==='INBOX'?role:(await client.list()).find(x=>x.specialUse===role)?.path;
  if(!path)stop('folder_unavailable');
  const box=await client.mailboxOpen(path,{readOnly:true});
  if(!box.readOnly||!box.uidValidity)stop('folder_unavailable');
  return box;
}

function createAudit(db,options,now=Date.now){
  const keys=keyStore(db,{dns:options.dns});
  const observed=db.prepare('SELECT 1 FROM gmail_messages WHERE account_id=? AND message_id=?');
  const seen=db.prepare('SELECT 1 FROM gmail_audit_hits WHERE account_id=? AND kind=? AND scan=? AND message_id=?');
  const safe=()=>{if(clock.health(db,now()).reason)stop('clock_unreliable');};
  const pulse=()=>db.prepare('INSERT OR REPLACE INTO gmail_audit_pulse VALUES(1,?)').run(now());
  function claim(){
    return transaction(db,()=>{
      const t=now();
      for(const kind of Object.keys(periods)){
        db.prepare(`INSERT INTO gmail_audit_jobs(account_id,kind,version)
          SELECT id,?,version FROM gmail_accounts WHERE enabled=1 AND removed_at IS NULL AND (cashin OR cashout)
          ON CONFLICT(account_id,kind) DO UPDATE SET version=excluded.version,progress=NULL,
            previous=NULL,due=0,last_success=NULL,error=NULL,failures=0
          WHERE version<>excluded.version AND coalesce(until_at,0)<=?`).run(kind,t);
      }
      const j=db.prepare(`SELECT j.*,a.email,a.start_at,a.cashin,a.cashout,a.id,c.nonce,c.tag,c.encrypted
        FROM gmail_audit_jobs j JOIN gmail_accounts a ON a.id=j.account_id
        JOIN gmail_credentials c ON c.account_id=a.id
        WHERE a.enabled=1 AND a.removed_at IS NULL AND (a.cashin OR a.cashout) AND a.version=j.version
        AND (j.due<=? OR (j.error='clock_unreliable' AND ?=1))
        AND NOT EXISTS(SELECT 1 FROM gmail_audit_jobs b WHERE b.account_id=j.account_id AND b.until_at>?)
        ORDER BY attempted,due,j.account_id,kind DESC LIMIT 1`).get(t,clock.health(db,t).reason?0:1,t);
      if(!j)return;
      j.lease=randomUUID();
      db.prepare('UPDATE gmail_audit_jobs SET attempted=?,lease=?,until_at=? WHERE account_id=? AND kind=?')
        .run(t,j.lease,t+90000,j.id,j.kind);
      return j;
    });
  }
  function guard(j){
    safe();
    if(!db.prepare(`SELECT 1 FROM gmail_audit_jobs j JOIN gmail_accounts a ON a.id=j.account_id
        WHERE j.lease=? AND j.until_at>? AND a.version=? AND a.enabled=1 AND a.removed_at IS NULL`)
      .get(j.lease,now(),j.version))stop('audit_interrupted');
  }

  // A pass freezes its time window and each folder's UID ceiling. ESEARCH
  // MIN skips sparse UID holes without ever requesting an unbounded UID list.
  async function step(j,client,inbox){
    guard(j);
    if(!client.capabilities.has('ESEARCH'))stop('esearch_unavailable');
    const t=now(),epochs=JSON.parse(j.epochs);
    const p=j.progress?JSON.parse(j.progress):{scan:randomUUID(),start:t,
      from:Math.max(j.start_at,t-(j.kind==='rolling'?2:30)*DAY),index:0,cursor:1,checked:0};
    const folder=folders[p.index],box=await select(client,folder,inbox);
    const validity=String(box.uidValidity);
    if(epochs[folder] && epochs[folder]!==validity){
      epochs[folder]=validity;
      return transaction(db,()=>{
        guard(j);
        db.prepare(`UPDATE gmail_audit_jobs SET progress=NULL,previous=NULL,epochs=?,changed_at=?,due=?,
          error='uid_validity_changed',lease=NULL,until_at=NULL WHERE lease=?`)
          .run(JSON.stringify({[folder]:validity}),now(),now()+1000,j.lease);
      });
    }
    epochs[folder]=validity;
    const end=Number(box.uidNext)-1;
    if(!Number.isSafeInteger(end)||end<0||end<(p.end??0))stop('invalid_uid_range');
    p.end??=end;
    const hits=[];
    if(p.cursor<=p.end){
      const query={since:new Date(p.from-DAY)};
      if(folder!=='INBOX')query.from='alerts@account.chime.com';
      const bounds=await client.search({...query,uid:p.cursor+':'+p.end},
        {uid:true,returnOptions:['MIN','COUNT']});
      if(!Number.isSafeInteger(bounds?.count)||bounds.count<0)stop('invalid_search');
      if(!bounds.count)p.cursor=p.end+1;
      else{
        const lo=bounds.min,hi=Math.min(lo+99,p.end);
        if(!Number.isSafeInteger(lo)||lo<p.cursor||lo>p.end)stop('invalid_search');
        const ids=await client.search({...query,uid:lo+':'+hi},{uid:true,strict:true});
        if(!Array.isArray(ids)||!ids.includes(lo)||ids.length>100||
          ids.some(n=>!Number.isSafeInteger(n)||n<lo||n>hi))stop('invalid_search');
        const remaining=new Set(ids),meta=[];
        for await(const m of client.fetch(ids,{uid:true,internalDate:true,size:true},{uid:true})){
          if(!remaining.delete(m.uid)||!m.emailId||!Number.isFinite(+m.internalDate)||
             !Number.isSafeInteger(m.size)||m.size<1)stop('invalid_metadata');
          meta.push(m);
        }
        if(remaining.size)stop('incomplete_fetch');
        p.cursor=hi+1;
        for(const m of meta.sort((a,b)=>a.uid-b.uid)){
          const mid=String(m.emailId),received=+m.internalDate;
          if(received<p.from||received>p.start)continue;
          // At most five new originals per slice, one at a time. Never
          // persist raw mail, credentials, or parsed customer details.
          if(observed.get(j.id,mid)||seen.get(j.id,j.kind,p.scan,mid)){p.checked++;continue;}
          if(hits.length>=5){p.cursor=m.uid;break;}
          guard(j);
          let result={outcome:'oversize'};
          if(m.size<=MAX_BYTES){
            const mail=await client.fetchOne(String(m.uid),{uid:true,source:{maxLength:MAX_BYTES+1}},{uid:true});
            if(mail?.uid!==m.uid||String(mail.emailId)!==mid||mail.source?.length!==m.size)stop('incomplete_fetch');
            result=guarded(await inspect(mail.source,j,undefined,mid,keys));
            if(result.outcome==='quarantine')stop('verification_deferred');
          }
          hits.push([mid,folder,validity,m.uid,received,result.candidate?.direction||result.outcome,result.reason??null]);
          p.checked++;
        }
      }
    }
    if(p.cursor>p.end){p.index++;p.cursor=1;delete p.end;}
    transaction(db,()=>{
      guard(j);
      for(const hit of hits){
        if(!observed.get(j.id,hit[0]))db.prepare('INSERT OR IGNORE INTO gmail_audit_hits VALUES(?,?,?,?,?,?,?,?,?,?)')
          .run(j.id,j.kind,p.scan,...hit);
      }
      if(db.prepare('SELECT count(*) n FROM gmail_audit_hits WHERE account_id=? AND kind=? AND scan=?')
        .get(j.id,j.kind,p.scan).n>1000)stop('gap_capacity');
      const complete=p.index===folders.length;
      if(complete){
        // Only the intersection of two completed passes can raise a gap.
        db.prepare(`INSERT INTO gmail_audit_gaps
          SELECT h.account_id,h.message_id,h.folder,h.validity,h.uid,h.received_at,h.classification,h.reason,?,?
          FROM gmail_audit_hits h JOIN gmail_audit_hits old USING(account_id,kind,message_id)
          WHERE h.account_id=? AND h.kind=? AND h.scan=? AND old.scan=?
          AND NOT EXISTS(SELECT 1 FROM gmail_messages m WHERE m.account_id=h.account_id AND m.message_id=h.message_id)
          ON CONFLICT(account_id,message_id) DO UPDATE SET folder=excluded.folder,validity=excluded.validity,
            uid=excluded.uid,received_at=excluded.received_at,last_seen=excluded.last_seen,
            classification=excluded.classification,reason=excluded.reason`)
          .run(now(),now(),j.id,j.kind,p.scan,j.previous);
        // Only ephemeral comparison scratch is rotated. Confirmed evidence remains.
        db.prepare('DELETE FROM gmail_audit_hits WHERE account_id=? AND kind=? AND scan<>?').run(j.id,j.kind,p.scan);
      }
      db.prepare(`UPDATE gmail_audit_jobs SET lease=NULL,until_at=NULL,last_step=?,due=?,progress=?,
        previous=?,epochs=?,last_success=?,failures=0,error=NULL WHERE lease=?`)
        .run(now(),complete?p.start+periods[j.kind]:now(),complete?null:JSON.stringify(p),
          complete?p.scan:j.previous,JSON.stringify(epochs),complete?now():j.last_success,j.lease);
    });
  }
  async function tick(){
    const j=claim();
    if(!j)return;
    try{
      safe();
      await withInbox(options,j.email,unseal(options.key,j),(client,box)=>step(j,client,box));
    }catch(e){
      const code=e.audit||reason(e);
      const wait=Math.min(3600000,30000*2**Math.min(7,j.failures));
      transaction(db,()=>{
        const due=now()+wait;
        const changed=db.prepare(`UPDATE gmail_audit_jobs SET error=?,failures=failures+1,due=?,lease=NULL,until_at=NULL
          WHERE lease=?`).run(code,due,j.lease);
        if(changed.changes&&['auth_failed','connection_failed','credential_error'].includes(code))
          db.prepare('UPDATE gmail_audit_jobs SET due=max(due,?) WHERE account_id=?').run(due,j.id);
      });
      console.error('Mailbox audit deferred:',code);
    }
  }
  return {tick,pulse};
}
module.exports={createAudit,select,periods};

if(require.main===module){
  const config=require('../config').loadConfig(process.env);
  if(!config.gmail.production||!config.gmail.allowNetwork||!config.gmail.key)throw Error('Audit disabled');
  const db=openAuthDb(config.dataDir),audit=createAudit(db,config.gmail);
  audit.pulse();
  setInterval(audit.pulse,10000);
  async function run(){
    // A stalled IMAP or DNS call must not leave a heartbeat-only zombie.
    // Exit before lease expiry. systemd restarts and resumes the saved page.
    const deadline=setTimeout(()=>process.exit(1),75000);
    try{await audit.tick();}
    catch{console.error('Mailbox audit database failure.');process.exit(1);}
    finally{clearTimeout(deadline);}
    setTimeout(run,1500);
  }
  run();
}
