(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;root.PicassoCore=api})(typeof globalThis!=='undefined'?globalThis:this,function(){
const METHODS=['Venmo','Chime'],SETTLEMENT_COLORS=['#3B82F6','#22C55E','#14B8A6','#06B6D4','#8B5CF6','#6366F1','#EAB308','#84CC16','#0EA5E9','#D946EF'];const latest=(s,m)=>s.settlements.filter(x=>x.method===m).sort((a,b)=>b.newCutoffOrder-a.newCutoffOrder)[0]||null;const cutoffOrder=(s,m)=>latest(s,m)?.newCutoffOrder||0;const settlementNumber=(s,r)=>r.methodSettlementNumber||s.settlements.filter(x=>x.method===r.method).indexOf(r)+1;const settlementColor=n=>SETTLEMENT_COLORS[(n-1)%10];
const isPaymentSettled=(s,p)=>p.status==='accepted'&&s.settlements.some(x=>x.method===p.method&&x.incoming.some(t=>t.id===p.id));const paymentPriority=(s,p)=>p.status==='pending'?0:isPaymentSettled(s,p)?2:1;function sortPayments(s,payments=s.payments){return payments.slice().sort((a,b)=>{const priority=paymentPriority(s,a)-paymentPriority(s,b);if(priority)return priority;const time=x=>new Date(x.status==='pending'?x.receivedAt:(x.acceptedAt||x.receivedAt)).getTime()||0,difference=time(b)-time(a);return difference||String(a.id).localeCompare(String(b.id))})}
function totals(s,m){const methodSettlements=s.settlements.filter(x=>x.method===m),settledIncomingIds=new Set(methodSettlements.flatMap(x=>x.incoming.map(t=>t.id))),settledCashoutIds=new Set(methodSettlements.flatMap(x=>x.cashouts.map(t=>t.id))),accepted=s.payments.filter(p=>p.method===m&&p.status==='accepted'),completed=s.cashouts.filter(o=>o.method===m&&o.status==='done'),acceptedIn=accepted.reduce((n,p)=>n+p.amountCents,0),completedOut=completed.reduce((n,o)=>n+o.amountCents,0),settled=methodSettlements.reduce((n,x)=>n+x.netCents,0),runningIn=accepted.filter(p=>!settledIncomingIds.has(p.id)).reduce((n,p)=>n+p.amountCents,0),runningOut=completed.filter(o=>!settledCashoutIds.has(o.id)).reduce((n,o)=>n+o.amountCents,0);return{acceptedIn,completedOut,settled,totalSettlements:settled,runningIn,runningOut,running:runningIn-runningOut}}
// Require an explicit timezone and reject calendar dates that Date.parse normalizes.
function settlementTime(value) {
  if (typeof value !== 'string') return NaN;
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match || match[0] !== value) return NaN;
  const date = new Date(match[1] + 'T00:00:00.000Z');
  if (!Number.isFinite(date.getTime()) || !date.toISOString().startsWith(match[1])) return NaN;
  return Date.parse(value);
}

function previewSettlement(s, id) {
  const selected = s.payments.find(p => p.id === id);
  if (!selected || selected.status !== 'accepted') return { ok: false, error: 'Payment is not accepted.' };
  const prior = cutoffOrder(s, selected.method);
  if (selected.acceptOrder <= prior) return { ok: false, error: 'Payment is already settled.' };

  const cutoff = settlementTime(selected.acceptedAt);
  if (!Number.isFinite(cutoff)) {
    return { ok: false, error: 'Review required: payment ' + selected.id + ' has a missing or invalid acceptance timestamp.' };
  }

  const incoming = s.payments.filter(p => p.method === selected.method && p.status === 'accepted'
    && p.acceptOrder > prior && p.acceptOrder <= selected.acceptOrder).sort((a, b) => a.acceptOrder - b.acceptOrder);
  const recordedCashoutIds = new Set(s.settlements.flatMap(r => r.cashouts.map(o => o.id)));
  const completed = s.cashouts.filter(o => o.method === selected.method && o.status === 'done'
    && !o.settlementId && !recordedCashoutIds.has(o.id))
    .map(cashout => ({ cashout, completedAt: settlementTime(cashout.completedAt) }));
  const invalid = completed.filter(o => !Number.isFinite(o.completedAt)).map(o => o.cashout.id);
  if (invalid.length) {
    return { ok: false, error: 'Review required: cash-outs with missing or invalid completion timestamps: ' + invalid.join(', ') };
  }
  const cashouts = completed.filter(o => o.completedAt <= cutoff)
    .sort((a, b) => a.completedAt - b.completedAt).map(o => o.cashout);

  const incomingCents = incoming.reduce((n, p) => n + p.amountCents, 0);
  const outgoingCents = cashouts.reduce((n, o) => n + o.amountCents, 0);
  const netCents = incomingCents - outgoingCents;
  return {
    ok: netCents >= 0,
    error: netCents < 0 ? 'Cannot Settle: completed cash-outs exceed eligible incoming payments.' : null,
    method: selected.method,
    selected,
    priorCutoffOrder: prior,
    previousCutoff: latest(s, selected.method)?.newCutoffPaymentId || null,
    incoming,
    cashouts,
    incomingCents,
    outgoingCents,
    netCents,
    remainingCents: totals(s, selected.method).running - netCents,
  };
}

function commitSettlement(s,id,admin,createdAt,settlementId){const p=previewSettlement(s,id);if(!p.ok)return p;const record={id:settlementId,method:p.method,methodSettlementNumber:s.settlements.filter(x=>x.method===p.method).length+1,createdAt,admin,previousCutoffPaymentId:p.previousCutoff,newCutoffPaymentId:p.selected.id,newCutoffOrder:p.selected.acceptOrder,incoming:p.incoming.map(x=>({id:x.id,name:x.name,amountCents:x.amountCents,timestamp:x.receivedAt,acceptedAt:x.acceptedAt,acceptedById:x.acceptedById||null,acceptedBy:x.acceptedById&&x.acceptedBy?x.acceptedBy:'Unknown'})),cashouts:p.cashouts.map(x=>({id:x.id,name:x.name,amountCents:x.amountCents,timestamp:x.createdAt,completedAt:x.completedAt,requestedById:x.createdById||null,requestedBy:x.createdById&&x.createdBy?x.createdBy:'Unknown'})),incomingCents:p.incomingCents,outgoingCents:p.outgoingCents,netCents:p.netCents,remainingCents:p.remainingCents};s.settlements.push(record);p.cashouts.forEach(o=>o.settlementId=settlementId);return{ok:true,record}}
return{METHODS,SETTLEMENT_COLORS,settlementNumber,settlementColor,isPaymentSettled,paymentPriority,sortPayments,cutoffOrder,totals,previewSettlement,commitSettlement}});
