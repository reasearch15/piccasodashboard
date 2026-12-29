'use strict';
const {startServer,randomPassword}=require('./helpers');
const selected={PICASSO_DEMO_GMAIL_CASHIN:'selected'};
function observe(db,uid,{id='demo-north',time=Date.now(),outcome='shadow',patch={},ready=true}={}) {
  db.prepare(`INSERT OR IGNORE INTO gmail_accounts(id,nickname,mailbox_key,enabled,cashin,cashout,start_at)
    VALUES(?,?,?,1,1,1,0)`).run(id,id==='demo-north'?'North Desk':'South Desk',id);
  const message='private-id-'+uid;
  const candidate={provider:'Chime',sender:'Taylor Demo',direction:'cashin',amountCents:1234,
    currency:'USD',accountId:id,gmailMessageId:message,status:'completed',notificationAt:new Date(time).toISOString(),...patch};
  db.prepare(`INSERT INTO gmail_messages(account_id,message_id,folder,validity,uid,received_at,detected_at,outcome,candidate)
    VALUES(?,?,'INBOX','1',?,?,?,?,?)`).run(id,message,uid,time,time,outcome,JSON.stringify(candidate));
  if(ready) db.prepare('INSERT INTO gmail_cashin_ready(account_id,message_id) VALUES(?,?)').run(id,message);
}
async function setup(){
  const srv=await startServer(selected);
  const admin=srv.client();
  await admin.login(srv.adminUsername,srv.adminPassword);
  const password=randomPassword();
  const staff=async username=>{
    await admin.post('/api/staff',{username,password});
    const client=srv.client();
    await client.login(username,password);
    return client;
  };
  observe(srv.accounts.db,1,{ready:false});
  return {srv,admin,staff,password};
}
module.exports={observe,setup,selected};
