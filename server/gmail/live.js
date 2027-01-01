'use strict';
const {transaction}=require('../db');
const {batchSql,eligible}=require('./cashin');
const {activeGame}=require('../game-catalog');
const {saveCompletionEvent}=require('../cashout-announcement-relay');

function fail(status,message){throw Object.assign(new Error(message),{status});}

function install(auth,ledger,events,routes,users,admins){
  if(ledger.mode!=='production') throw new Error('Expected production ledger');
  const db=ledger.db;
  const batch=auth.prepare(batchSql);
  const cursor=()=>Number(ledger.meta('gmail_live_sequence')??0);
  function tick(){
    const start=cursor();
    const rows=batch.all(start,25);
    if(!rows.length) return;
    const topics=new Set();
    transaction(db,()=>{
      if(cursor()!==start) return;
      for(const row of rows){
        const incoming=eligible(row);
        if(incoming){
          if(ledger.insertGmailPayment(incoming)) topics.add('payments');
          continue;
        }
        const p=eligible(row,true);
        if(!p) continue;
        const inserted=db.prepare(`INSERT INTO demo_cashouts
          (id,method,name,amount_cents,status,created_at,gmail_account_id,gmail_message_id,gmail_nickname,gmail_auth)
          VALUES(?,?,?,?,'pending',?,?,?,?,?)
          ON CONFLICT(gmail_account_id,gmail_message_id) WHERE gmail_account_id IS NOT NULL DO NOTHING`)
          .run(ledger.nextId('out'),p.method,p.name,p.amountCents,p.receivedAt,p.accountId,p.messageId,p.nickname,p.authentication);
        if(inserted.changes) topics.add('cashouts');
      }
      ledger.setMeta('gmail_live_sequence',rows.at(-1).seq);
    });
    if(topics.size) events.publish([...topics]);
  }

  for(const action of ['accept','reject','restore']){
    // Keep the original URL working for clients open during rollout.
    const route={method:'POST',path:'/api/cashouts/:id/receipt-'+action,roles:action==='restore'?admins:users,
      publish:['cashouts'],handler:({params:{id},body,user})=>transaction(db,()=>{
        const now=new Date().toISOString();
        const game=action==='accept'?activeGame(body.gameId):null;
        if(action==='accept'&&!game) fail(400,'Select an active game.');
        const where=` WHERE id=? AND gmail_account_id IS NOT NULL AND gmail_auth='passed'
          AND callback_token IS NULL AND delivery_status='not_required' AND is_test=0
          AND NOT EXISTS(SELECT 1 FROM duplicate_corrections WHERE kind='out' AND original=demo_cashouts.id)`;
        let result;
        if(game){
          result=db.prepare(`UPDATE demo_cashouts SET status='done',completed_at=?,completed_by_id=?,completed_by=?,
            game_id=?,game_name=?,completed_via='gmail_staff'`+where+" AND status='pending'")
            .run(now,user.id,user.username,game.id,game.name,id);
        }else if(action==='reject'){
          result=db.prepare(`UPDATE demo_cashouts SET status='cancelled',cancelled_at=?,cancelled_by_id=?,cancelled_by=?`+where+" AND status='pending'")
            .run(now,user.id,user.username,id);
        }else{
          result=db.prepare(`UPDATE demo_cashouts SET status='pending',cancelled_at=NULL,cancelled_by_id=NULL,cancelled_by=NULL`+where+" AND status='cancelled'")
            .run(id);
        }
        if(!result.changes) fail(409,'This receipt is no longer eligible. Refresh Cash Out.');
        db.prepare('INSERT INTO gmail_decisions(cashout_id,actor_id,actor,action,game_id,at) VALUES(?,?,?,?,?,?)')
          .run(id,user.id,user.username,action,game?.id??null,now);
        if(game) saveCompletionEvent(db,db.prepare('SELECT * FROM demo_cashouts WHERE id=?').get(id));
        return {status:204};
      })};
    routes.push(route,{...route,path:'/api/cashouts/:id/gmail-'+action});
  }
  require('./corrections').install(ledger,routes,admins);
  let timer;
  const audit=require('./reconcile').reconciliation(auth,ledger);
  function run(){
    try{tick();audit.state.projectionError=false;}
    catch{audit.state.projectionError=true;console.error('Gmail projection failed. Retrying from committed sequence.');}
    audit.tick();
  }
  return {tick,start(){run();timer=setInterval(run,3000);timer.unref();},stop(){clearInterval(timer);}};
}
module.exports={install};
