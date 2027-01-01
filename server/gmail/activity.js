'use strict';
const { createHash } = require('node:crypto');
const { explain } = require('./quarantine');

const classes = new Set(['cashin','cashout','request','quarantine','unsupported','rejected']);
const fallback = {
  malformed:'Malformed notification.', oversize:'Message exceeded the size limit.',
  suspicious:'Verification rejected.', unsupported:'Unrecognized notification.',
  direction_disabled:'Detection was disabled for this direction.'
};
function check(ok) {
  if (!ok) throw Object.assign(new Error('Invalid activity filters or cursor.'),{status:400});
}
function query(filters, now=Date.now()) {
  const {limit=25, from=now-86400000, until=now+1, category='', search='', account='', cursor=null, known=[]}=filters;
  check(Number.isInteger(limit) && limit>=1 && limit<=100);
  check(Number.isSafeInteger(from) && Number.isSafeInteger(until) && from>=0 && from<until && until<=8640000000000000);
  check(category==='' || classes.has(category));
  check(typeof account==='string' && /^[a-zA-Z0-9_-]{0,64}$/.test(account));
  check(typeof search==='string' && search.length<=80 && !/[\x00-\x1f]/.test(search));
  check(Array.isArray(known) && known.length<=100 && known.every(t=>typeof t==='string' && /^[\w-]{22}$/.test(t)));
  const terms=['m.received_at>=?','m.received_at<?'];
  const args=[from,until];
  const name=search.trim().normalize('NFC');
  if (name) {
    // The search is an equality seek on either the first name or full name.
    terms.push(name.includes(' ') ? 'm.activity_customer=?' : 'm.activity_first=?');
    args.push(name);
  }
  if (account) { terms.push('m.account_id=?'); args.push(account); }
  if (category) { terms.push('m.activity_class=?'); args.push(category); }
  if (cursor!==null) {
    check(typeof cursor==='string' && /^\d{1,16}:\d{1,16}$/.test(cursor));
    const pair=cursor.split(':').map(Number);
    check(pair.every(Number.isSafeInteger) && pair[1]>0);
    // Give SQLite one tight upper range. Otherwise it may walk from the
    // original date ceiling before evaluating the tuple on deep pages.
    args[1]=Math.min(until,pair[0]+1);
    terms.push('(m.received_at,m.rowid)<(?,?)');
    args.push(...pair);
  }
  // No OFFSET, counts, raw MIME, ciphertext, payloads or Gmail identifiers in responses.
  const sql=`SELECT m.rowid AS id, m.received_at AS received, substr(a.nickname,1,64) AS nickname,
    m.activity_class AS category,m.activity_customer AS customer, m.outcome,
    coalesce(q.reason,m.verification_reason) AS reason,
    CASE WHEN m.activity_class IN ('cashin','cashout') THEN json_extract(m.candidate,'$.amountCents') END AS cents,
    CASE WHEN m.activity_class IN ('cashin','cashout') THEN json_extract(m.candidate,'$.notificationAt') END AS sent
    FROM gmail_messages m JOIN gmail_accounts a ON a.id=m.account_id
    LEFT JOIN gmail_quarantine q ON m.outcome='quarantine' AND q.account_id=m.account_id AND q.message_id=m.message_id
    WHERE ${terms.join(' AND ')}
    ORDER BY m.received_at DESC, m.rowid DESC LIMIT ?`;
  return {sql,args:[...args,limit+1],limit,known:new Set(known)};
}
function present(row) {
  const {category,received,nickname,customer,cents,outcome,reason}=row;
  const direction=['cashin','cashout'].includes(category)?category:null;
  const signedDate=typeof row.sent==='string' && Number.isFinite(Date.parse(row.sent)) ? Date.parse(row.sent) : null;
  let authentication='Not recorded';
  // Successful classifications require the verification gate. No separate
  // historical signature transcripts exist for re-verifying these messages.
  if (direction || outcome==='request' || outcome==='direction_disabled' ||
      Object.hasOwn(require('./quarantine').authenticatedReasons,reason)) authentication='Passed';
  else if (category==='quarantine') authentication='Pending';
  else if (['invalid_signature','signature_expired','revoked','malformed_key','invalid_selector'].includes(reason)) authentication='Failed';
  const detail=explain(reason) || (Object.hasOwn(fallback,outcome)?fallback[outcome]:null);
  return {nickname,customer:direction?customer:null,amountCents:direction && Number.isSafeInteger(cents) && cents>0 ? cents:null,
    received,notificationAt:signedDate,direction,category,authentication,detail};
}

function reader(db,cashin) {
  const statements=new Map();
  return (filters={},now)=>{
    const {sql,args,limit,known}=query(filters,now);
    if (!statements.has(sql)) statements.set(sql,db.prepare(sql));
    const rows=statements.get(sql).all(...args);
    const last=rows.length>limit?rows[limit-1]:null;
    const next=last?last.received+':'+last.id:null;
    const order=[],changes=[];
    for (const row of rows.slice(0,limit)) {
      const entry=present(row);
      if (cashin && entry.category==='cashin') entry.projection=cashin.preview(row.id);
      const token=createHash('sha256').update(String(row.id)+':'+JSON.stringify(entry)).digest('base64url').slice(0,22);
      order.push(token);
      if (!known.has(token)) changes.push({token,...entry});
    }
    return {order,changes,next};
  };
}
module.exports={reader,query};
