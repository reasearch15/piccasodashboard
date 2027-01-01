'use strict';
const { dkimVerify, arc } = require('mailauth');
const { KeyError, nameFor } = require('./signing-keys');

function signer(value,domain) {
  const tags = value.split(';').map(t=>t.trim());
  function tag(k) {
    const matches=tags.filter(t=>new RegExp('^'+k+'\\s*=','i').test(t));
    if (matches.length!==1) throw new KeyError('invalid_selector',false);
    return matches[0].slice(matches[0].indexOf('=')+1).trim();
  }
  const selector=tag('s');
  if(tag('d')!==domain) throw new KeyError('invalid_selector',false);
  return {domain,selector,name:nameFor(domain,selector)};
}

async function resolveAll(jobs) {
  const results=await Promise.allSettled(jobs);
  const errors=results.filter(r=>r.status==='rejected').map(r=>r.reason);
  if (errors.length) throw errors.find(e=>!e.retry) || errors[0];
  return results.map(r=>r.value);
}

async function authentic(raw, h, mailbox, keys) {
  if (h.from !== 'Chime <alerts@account.chime.com>' || h['reply-to'] !== 'noreply@chime.com' ||
      !mailbox || h.to?.toLowerCase() !== mailbox.toLowerCase() ||
      h['delivered-to']?.toLowerCase() !== mailbox.toLowerCase() ||
      !/^<[\w.-]+@email\.amazonses\.com>$/.test(h['message-id']) ||
      !/^<[\w.-]+@ses\.chime\.com>$/.test(h['return-path']) ||
      !/^pass \(google\.com:/.test(h['received-spf']) ||
      !h.received?.some(line => /^from [\w-]+\.smtp-out\.amazonses\.com .* by mx\.google\.com with ESMTPS /.test(line)) ||
      !h['authentication-results']?.startsWith('mx.google.com;') ||
      h['arc-authentication-results'] !== 'i=1; ' + h['authentication-results'] ||
      !h['arc-seal'] || !h['arc-message-signature'] || !h['dkim-signature']?.length ||
      h['dkim-signature'].length > 2) return false;

  const chime=h['dkim-signature'].filter(s=>/(?:^|;)\s*d\s*=\s*chime\.com\s*(?:;|$)/i.test(s));
  if (chime.length!==1) return false;
  const required=[signer(chime[0],'chime.com'),signer(h['arc-message-signature'],'google.com'),signer(h['arc-seal'],'google.com')];
  const names=[...new Map(required.map(s=>[s.name,s])).values()];
  if (!keys) throw new KeyError('dns_failure');
  let rows=await resolveAll(names.map(s=>keys.read(s.domain,s.selector)));
  for (let attempt=0;attempt<2;attempt++) {
    const ok=await verify(raw,rows);
    keys.current(rows);
    if (ok) return rows;
    if (attempt || !rows.some(r=>r.cached)) return false;
    // A selector may have been reused before the old DNS TTL ran out.
    rows=await resolveAll(rows.map((row,i)=>row.cached ?
      keys.read(names[i].domain,names[i].selector,row.generation) : row));
  }
  return false;
}

async function verify(raw,rows) {
  const pinned=async (name,type)=>{
    const row=rows.find(r=>r.name===name.toLowerCase());
    if (!row || type!=='TXT') throw Object.assign(new Error(),{code:'ENOTFOUND'});
    return [[row.record]];
  };
  const verified = await dkimVerify(raw, { resolver: pinned });
  const signatures = verified.results.filter(r => r.signingDomain === 'chime.com');
  if (signatures.length !== 1) return false;
  const sig = signatures[0];
  if (sig.status.result==='neutral' && sig.status.comment==='expired')
    throw new KeyError('signature_expired',false);
  if (sig.status.result !== 'pass' || sig.canonBodyLengthLimited ||
      sig.algo !== 'rsa-sha256' || sig.format !== 'relaxed/simple') return false;
  const signed = sig.signingHeaders.keys.toLowerCase().split(/:\s*/);
  if (!['from','to','reply-to','date','subject','mime-version','content-type','message-id'].every(k => signed.includes(k)))
    return false;

  const seal = await arc(verified.arc, { resolver: pinned });
  if (seal.status.result !== 'pass' || seal.i !== 1 || seal.signature?.signingDomain !== 'google.com' ||
      seal.signature.status.result !== 'pass') return false;
  const auth = seal.authenticationResults;
  const results = [auth.dkim].flat().filter(r => r?.header?.i === '@chime.com');
  const aligned = auth.mta === 'mx.google.com' && auth.spf?.result === 'pass' &&
    auth.dmarc?.result === 'pass' && auth.dmarc.header?.from === 'chime.com' &&
    results.length === 1 && results[0].result === 'pass' && results[0].header.s === sig.selector &&
    results[0].header.b === sig.signature.slice(0, 8);
  if (aligned && !sig.signatureTimeValid)
    throw new KeyError(Date.parse(sig.signTime)>Date.now()?'signature_timestamp_in_future':'signature_time_invalid');
  return aligned;
}
module.exports = { authentic };
