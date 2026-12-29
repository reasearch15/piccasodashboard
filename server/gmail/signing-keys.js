'use strict';
const { createPublicKey, randomUUID, createHash } = require('node:crypto');
const { transaction } = require('../db');

const MAX_TTL = 3600;
const LIMIT = 60;
class KeyError extends Error {
  constructor(reason, retry=true) {
    super(reason);
    this.retry = retry;
  }
}
function nameFor(domain,selector) {
  if (!['chime.com','google.com'].includes(domain) || typeof selector !== 'string' ||
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(selector))
    throw new KeyError('invalid_selector',false);
  return selector.toLowerCase()+'._domainkey.'+domain;
}

// Google Public DNS returns TXT in a single string or presentation-format
// fragments. Only consume an answer chain rooted at the exact question.
function txtAnswer(name,packet) {
  const host = value => String(value).toLowerCase().replace(/\.$/,'');
  if (packet.Question?.length !== 1 || host(packet.Question[0].name)!==name ||
      packet.Question[0].type!==16 || packet.TC || packet.CD || ![0,3].includes(packet.Status))
    throw new KeyError('dns_failure');
  if (packet.Status === 3) throw new KeyError('missing_key');
  let owner=name, ttl=MAX_TTL;
  for (let depth=0;depth<4;depth++) {
    const answers=(packet.Answer||[]).filter(a=>host(a.name)===owner && [5,16].includes(a.type));
    if (!answers.length) throw new KeyError('missing_key');
    if (answers.length!==1) throw new KeyError('malformed_key',false);
    const a=answers[0];
    if (!Number.isSafeInteger(a.TTL)||a.TTL<0) throw new KeyError('dns_failure');
    ttl=Math.min(ttl,a.TTL);
    if (a.type===5) {
      // DNS delegation is resolved by the recursive resolver. No additional
      // outbound request is ever made to an alias supplied in the response.
      owner=host(a.data);
      continue;
    }
    let record=a.data.trim();
    if (/^"[^"]*"(?:\s*"[^"]*")*$/.test(record)) record=record.slice(1,-1).replace(/"\s*"/g,'');
    return {record,ttl};
  }
  throw new KeyError('dns_failure');
}

async function lookup(name,signal) {
  const response=await fetch('https://dns.google/resolve?type=TXT&do=1&cd=0&name='+encodeURIComponent(name),
    {signal,redirect:'error',cache:'no-store',headers:{Accept:'application/json'}});
  if (!response.ok) throw new KeyError('dns_failure');
  let body='';
  for await (const chunk of response.body) {
    body+=Buffer.from(chunk).toString('utf8');
    if (body.length>65536) throw new KeyError('dns_failure');
  }
  return txtAnswer(name,JSON.parse(body));
}

function validate(record) {
  const bad=()=>{throw new KeyError('malformed_key',false);};
  if (typeof record!=='string'||record.length>4096) bad();
  const tags=Object.create(null);
  for (const part of record.trim().replace(/;$/,'').split(';')) {
    const m=/^\s*([a-z]+)\s*=\s*(.*?)\s*$/.exec(part);
    if (!m || Object.hasOwn(tags,m[1])) bad();
    tags[m[1]]=m[2];
  }
  if (tags.p==='') throw new KeyError('revoked',false);
  if (!tags.p || tags.v!==undefined && tags.v!=='DKIM1' || tags.k!==undefined && tags.k!=='rsa' ||
      tags.h && !tags.h.split(':').includes('sha256') || tags.s && !tags.s.split(':').some(s=>['email','*'].includes(s)) ||
      tags.t?.split(':').includes('y')) bad();
  const encoded=tags.p.replace(/[ \t]/g,'');
  try {
    const der=Buffer.from(encoded,'base64');
    const key=createPublicKey({key:der,type:'spki',format:'der'});
    if (key.asymmetricKeyType!=='rsa'||key.asymmetricKeyDetails.modulusLength<2048 ||
        key.asymmetricKeyDetails.modulusLength>4096 ||
        key.export({type:'spki',format:'der'}).toString('base64')!==encoded) bad();
    return createHash('sha256').update(der).digest('hex');
  } catch { bad(); }
}

function keyStore(db,{dns=lookup,timeout=2500,now=Date.now}={}) {
  db.exec('INSERT OR IGNORE INTO gmail_key_health(id) VALUES(1)');
  const pending=new Map();
  const get=name=>db.prepare('SELECT * FROM gmail_key_cache WHERE name=?').get(name);
  const health=()=>db.prepare('SELECT * FROM gmail_key_health WHERE id=1').get();
  function reserve() {
    transaction(db,()=>{
      const t=now();
      if (health().window_start+60000<=t)
        db.prepare('UPDATE gmail_key_health SET window_start=?,requests=0').run(t);
      if (!db.prepare('UPDATE gmail_key_health SET requests=requests+1 WHERE requests<?').run(LIMIT).changes)
        throw new KeyError('rate_limit');
    });
  }

  async function request(name) {
    for (let i=0;i<2;i++) {
      reserve();
      const controller=new AbortController();
      let timer;
      try {
        const answer=await Promise.race([dns(name,controller.signal),new Promise((_,reject)=>{
          timer=setTimeout(()=>{reject(new KeyError('dns_timeout'));controller.abort();},timeout);
        })]);
        if (!Number.isSafeInteger(answer.ttl)||answer.ttl<0) throw new KeyError('dns_failure');
        return {...answer,fingerprint:validate(answer.record)};
      } catch (e) {
        const error=e instanceof KeyError ? e : new KeyError('dns_failure');
        if (!error.retry || error.message==='missing_key' || i===1) throw error;
        await new Promise(resolve=>setTimeout(resolve,100));
      } finally { clearTimeout(timer); }
    }
  }

  async function refresh(name,previous) {
    const token=randomUUID();
    const cached=transaction(db,()=>{
      const t=now(),row=get(name);
      if (row?.lease_until>t) throw new KeyError('refresh_busy');
      if (row && row.expires>t && row.generation!==previous) return row;
      if (db.prepare('SELECT count(*) n FROM gmail_key_cache WHERE lease_until>?').get(t).n>=4)
        throw new KeyError('refresh_busy');
      if (!row) {
        db.prepare('DELETE FROM gmail_key_cache WHERE name IN (SELECT name FROM gmail_key_cache WHERE expires<=? AND (lease_until IS NULL OR lease_until<=?) ORDER BY touched DESC LIMIT -1 OFFSET 256)').run(t,t);
        if (db.prepare('SELECT count(*) n FROM gmail_key_cache').get().n>=512) throw new KeyError('rate_limit');
        db.exec('UPDATE gmail_key_health SET discoveries=discoveries+1');
      }
      db.prepare(`INSERT INTO gmail_key_cache(name,state,expires,lease,lease_until,touched)
        VALUES(?,'pending',0,?,?,?) ON CONFLICT(name) DO UPDATE SET lease=excluded.lease,
        lease_until=excluded.lease_until,touched=excluded.touched,expires=0`).run(name,token,t+15000,t);
    });
    if (cached) {
      if (cached.state!=='valid') throw new KeyError(cached.state,!['revoked','malformed_key'].includes(cached.state));
      return {...cached,cached:true};
    }
    let answer, failure;
    try { answer=await request(name); }
    catch (e) { failure=e instanceof KeyError ? e : new KeyError('dns_failure'); }
    const result=transaction(db,()=>{
      const t=now(), prior=get(name);
      // Revocation of a previously observed key also invalidates cached aliases.
      if (failure?.message==='revoked' && prior?.fingerprint) {
        db.prepare('INSERT OR IGNORE INTO gmail_key_revocations VALUES(?,?)').run(prior.fingerprint,t);
        db.prepare("UPDATE gmail_key_cache SET state='revoked',record=NULL WHERE fingerprint=?").run(prior.fingerprint);
      }
      if (answer && db.prepare('SELECT 1 FROM gmail_key_revocations WHERE fingerprint=?').get(answer.fingerprint)) {
        failure=new KeyError('revoked',false);
        answer=null;
      }
      const state=failure?.message || 'valid';
      const ttl=failure ? (failure.retry?5:60) : Math.min(MAX_TTL,answer.ttl);
      if (!db.prepare(`UPDATE gmail_key_cache SET state=?,record=?,fingerprint=coalesce(?,fingerprint),generation=?,expires=?,lease=NULL,lease_until=NULL
        WHERE name=? AND lease=? AND lease_until>?`).run(state,answer?.record??null,answer?.fingerprint??null,token,t+ttl*1000,name,token,t).changes)
        throw new KeyError('refresh_busy');
      if (failure) db.prepare('UPDATE gmail_key_health SET failures=failures+1,last_failure=?').run(state);
      else db.prepare('UPDATE gmail_key_health SET last_refresh=?').run(t);
      return get(name);
    });
    if (failure) throw failure;
    return {...result,cached:false,singleUse:answer.ttl===0};
  }
  function read(domain,selector,previous) {
    const name=nameFor(domain,selector);
    if (!pending.has(name)) pending.set(name,refresh(name,previous).finally(()=>pending.delete(name)));
    return pending.get(name);
  }
  function current(rows) {
    for (const row of rows) {
      const live=get(row.name);
      if (live?.state==='revoked') throw new KeyError('revoked',false);
      if (live?.generation!==row.generation || live.lease || live.state!=='valid' ||
          (!row.singleUse && live.expires<=now())) throw new KeyError('refresh_busy');
    }
  }
  return { read,current };
}
module.exports={ keyStore,KeyError,nameFor,txtAnswer };
