'use strict';
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {stat}=require('node:fs/promises');
const https=require('node:https');
const run=promisify(execFile);
const mono=()=>Number(process.hrtime.bigint()/1000000n);

// Independent TLS time is a veto only. Never set the host clock or supply
// a substitute verification time to mailauth. No account data leaves here.
function reference(){
  return new Promise((resolve,reject)=>{
    const req=https.request('https://www.google.com/generate_204',{
      method:'HEAD',agent:false,signal:AbortSignal.timeout(5000),headers:{'Cache-Control':'no-cache'}
    },res=>{
      res.resume();
      const date=Date.parse(res.headers.date);
      if(res.statusCode!==204||!Number.isFinite(date))return reject(new Error());
      resolve(date);
    });
    req.once('error',reject);
    req.end();
  });
}
async function probe(){
  const [{stdout},sync]=await Promise.all([
    run('/usr/bin/timedatectl',['show','-p','NTPSynchronized','--value'],{timeout:4000}),
    stat('/run/systemd/timesync/synchronized')
  ]);
  const age=Date.now()-sync.mtimeMs;
  if(stdout.trim()!=='yes'||age < -5000||age>2400000)return 'ntp_unreliable';
  const remote=await reference();
  return Math.abs(Date.now()-remote)>10000?'external_skew':null;
}
function monitor(db,interval,{wall=Date.now,steady=mono,sample=probe}={}){
  let origin=wall()-steady(),next=0,running=false,good=0,reason='checking',generation=0;
  const previous=db.prepare('SELECT * FROM gmail_clock_health').get();
  let incident=previous?.incident_at??null,detail=previous?.incident_reason??null;
  function save(){
    db.prepare('INSERT OR REPLACE INTO gmail_clock_health VALUES(1,?,?,?,?,?)')
      .run(wall(),reason,incident,detail,interval);
  }
  function alarm(code){
    generation++;
    if(reason!==code)console.error('Gmail clock verification paused:',code);
    reason=detail=code;incident=wall();good=0;save();
  }
  function unsafe(){
    const offset=wall()-steady(),delta=offset-origin;
    if(Math.abs(delta)>2000){
      origin=offset;next=0;
      alarm(delta>0?'forward_jump':'backward_jump');
    }
    return reason;
  }
  async function poll(){
    unsafe();
    if(running||steady()<next)return;
    running=true;
    try{
      const before=generation;
      let problem;
      try{problem=await sample();}catch{problem='probe_failed';}
      unsafe();
      if(before!==generation)return;
      if(problem)alarm(problem);
      else if(!reason||++good>=2){reason=null;save();}
      else save();
    }finally{
      next=steady()+(reason?5000:30000);
      running=false;
    }
  }
  save();
  return {unsafe,poll,alarm};
}
function health(db,now=Date.now()){
  const state=db.prepare('SELECT * FROM gmail_clock_health').get();
  if(!state)return {reason:'no_clock_sample'};
  const age=now-state.checked;
  return {...state,reason:state.reason||(age< -2000||age>75000?'clock_sample_stale':null)};
}
module.exports={monitor,health,probe};
