'use strict';
const {transaction}=require('../db');

function reject(message){throw Object.assign(new Error(message),{status:409});}

// Keep the original evidence intact. Before settlement the journal excludes
// a duplicate. After settlement a new opposite entry offsets it prospectively.
function install(ledger,routes,roles){
  const db=ledger.db;
  routes.push({method:'GET',path:'/api/corrections',roles,handler:()=>({body:{
    corrections:db.prepare('SELECT * FROM duplicate_corrections ORDER BY id DESC LIMIT 100').all()
  }})});
  routes.push({method:'POST',path:'/api/corrections/:kind/:id',roles,publish:['payments','cashouts','settlements'],
    handler:({params:{kind,id},body,user})=>transaction(db,()=>{
      const incoming=kind==='in';
      if(!incoming && kind!=='out') reject('Unknown record type.');
      const reason=typeof body.reason==='string'?body.reason.trim():'';
      if(reason.length<5 || reason.length>300 || /[\x00-\x1f]/.test(reason)) reject('Provide a reason of 5 to 300 characters.');
      const s=ledger.state();
      const item=(incoming?s.payments:s.cashouts).find(x=>x.id===id);
      if(!item || item.status!==(incoming?'accepted':'done') ||
        db.prepare('SELECT 1 FROM duplicate_corrections WHERE (kind=? AND original=?) OR adjustment_id=?').get(kind,id,id))
        reject('Record unavailable or already corrected.');
      const settled=s.settlements.some(r=>(incoming?r.incoming:r.cashouts).some(x=>x.id===id));
      const effect=item.amountCents*(incoming?-1:1);
      if(settled!==body.settled || effect!==body.effect) reject('Financial state changed. Refresh and review the correction.');
      if(!incoming){
        const event=db.prepare('SELECT state FROM cashout_announcement_events WHERE cashout_id=?').get(id);
        if(event?.state==='pending') reject('Await the Atlas receipt and reconcile publication before correcting.');
        if(event && body.reviewed!==true) reject('Review Announcement History first.');
      }
      const at=new Date().toISOString();
      let adjustment=null;
      if(settled){
        adjustment=ledger.nextId(incoming?'out':'in');
        const name='Duplicate adjustment · '+id;
        if(incoming) db.prepare(`INSERT INTO demo_cashouts
          (id,method,name,amount_cents,status,created_at,created_by_id,created_by,completed_at,completed_by_id,completed_by,completed_via)
          VALUES(?,?,?,?,'done',?,?,?,?,?,?,'adjustment')`)
          .run(adjustment,item.method,name,item.amountCents,at,user.id,user.username,at,user.id,user.username);
        else db.prepare(`INSERT INTO demo_payments
          (id,method,name,amount_cents,status,received_at,accepted_at,accepted_by_id,accepted_by,source,created_at,accept_order)
          VALUES(?,?,?,?,'accepted',?,?,?,?,'adjustment',?,(SELECT COALESCE(MAX(accept_order),0)+1 FROM demo_payments))`)
          .run(adjustment,item.method,name,item.amountCents,at,at,user.id,user.username,at);
      }
      db.prepare(`INSERT INTO duplicate_corrections(kind,original,method,effect,was_settled,actor_id,actor,reason,at,adjustment_id)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(kind,id,item.method,effect,Number(settled),user.id,user.username,reason,at,adjustment);
      return {status:204};
    })});
}
module.exports={install};
