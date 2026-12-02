const assert=require('node:assert/strict'),test=require('node:test'),Core=require('./settlement-core.js');const S=()=>({payments:[],cashouts:[],settlements:[]}),P=(id,m,c,o)=>({id,method:m,name:id,amountCents:c,status:'accepted',receivedAt:'2026-01-01',acceptedAt:'2026-01-02T00:00:00.000Z',acceptedBy:'Staff',acceptOrder:o}),O=(id,m,c)=>({id,method:m,name:id,amountCents:c,status:'done',createdAt:'2026-01-01',completedAt:'2026-01-01T23:59:59.999Z',createdBy:'Staff',settlementId:null});
test('$800 + $50 - $300 settles $500 and leaves $50',()=>{const s=S();s.payments.push(P('a','Venmo',80000,1),P('b','Venmo',5000,2));s.cashouts.push(O('o','Venmo',30000));const p=Core.previewSettlement(s,'a');assert.deepEqual([p.incomingCents,p.outgoingCents,p.netCents,p.remainingCents],[80000,30000,50000,5000]);Core.commitSettlement(s,'a','Admin','now','S1');const t=Core.totals(s,'Venmo');assert.deepEqual([t.acceptedIn,t.completedOut,t.totalSettlements,t.runningIn,t.runningOut,t.running],[85000,30000,50000,5000,0,5000])});
test('cash-outs count once and methods stay independent',()=>{const s=S();s.payments.push(P('v1','Venmo',10000,1),P('v2','Venmo',5000,2),P('c1','Chime',9000,3));s.cashouts.push(O('vo','Venmo',3000),O('co','Chime',1000));Core.commitSettlement(s,'v1','A','now','S1');assert.equal(Core.previewSettlement(s,'v2').outgoingCents,0);assert.equal(Core.previewSettlement(s,'c1').outgoingCents,1000)});
test('negative blocked; zero allowed',()=>{const s=S();s.payments.push(P('p','Venmo',1000,1));s.cashouts.push(O('o','Venmo',2000));assert.equal(Core.commitSettlement(s,'p','A','now','S').ok,false);assert.equal(s.settlements.length,0);const z=S();z.payments.push(P('p','Venmo',1000,1));z.cashouts.push(O('o','Venmo',1000));assert.equal(Core.commitSettlement(z,'p','A','now','S').ok,true)});
test('late-accepted older arrival is not lost and history stays immutable',()=>{const s=S();s.payments.push(P('first','Venmo',1000,1));const record=Core.commitSettlement(s,'first','A','now','S1').record;const late=P('late','Venmo',2000,2);late.receivedAt='2025-01-01';s.payments.push(late);assert.deepEqual(Core.previewSettlement(s,'late').incoming.map(x=>x.id),['late']);assert.equal(record.incoming.length,1)});
test('settlement colors are method-local and repeat after ten',()=>{assert.deepEqual(Core.SETTLEMENT_COLORS,['#3B82F6','#22C55E','#14B8A6','#06B6D4','#8B5CF6','#6366F1','#EAB308','#84CC16','#0EA5E9','#D946EF']);assert.equal(Core.settlementColor(1),'#3B82F6');assert.equal(Core.settlementColor(2),'#22C55E');assert.equal(Core.settlementColor(3),'#14B8A6');assert.equal(Core.settlementColor(11),'#3B82F6')});
test('Venmo and Chime receive independent settlement numbers regardless of interleaving',()=>{const s=S();for(let i=1;i<=3;i++){s.payments.push(P('v'+i,'Venmo',1000,i),P('c'+i,'Chime',1000,i));const v=Core.commitSettlement(s,'v'+i,'A','v'+i,'VS'+i).record,c=Core.commitSettlement(s,'c'+i,'A','c'+i,'CS'+i).record;assert.equal(v.methodSettlementNumber,i);assert.equal(c.methodSettlementNumber,i);assert.equal(Core.settlementColor(v.methodSettlementNumber),Core.settlementColor(c.methodSettlementNumber))}});
test('running totals use settlement membership and remain method-independent',()=>{const s=S();s.payments.push(P('v1','Venmo',10000,1),P('v2','Venmo',4000,2),P('c1','Chime',9000,1));s.cashouts.push(O('vo1','Venmo',3000),O('co1','Chime',2000));Core.commitSettlement(s,'v1','A','now','VS1');assert.deepEqual([Core.totals(s,'Venmo').runningIn,Core.totals(s,'Venmo').runningOut,Core.totals(s,'Venmo').running],[4000,0,4000]);assert.deepEqual([Core.totals(s,'Chime').runningIn,Core.totals(s,'Chime').runningOut,Core.totals(s,'Chime').running],[9000,2000,7000])});
test('settlement snapshots preserve staff/admin attribution and mark missing history Unknown',()=>{const s=S(),staff=P('staff-pay','Venmo',3000,1),admin=P('admin-pay','Venmo',4000,2),unknown=P('old-pay','Venmo',5000,3),staffOut=O('staff-out','Venmo',1000),adminOut=O('admin-out','Venmo',1000),unknownOut=O('old-out','Venmo',1000);Object.assign(staff,{acceptedById:'staff-7',acceptedBy:'Riley'});Object.assign(admin,{acceptedById:'admin',acceptedBy:'Owner'});delete unknown.acceptedBy;Object.assign(staffOut,{createdById:'staff-7',createdBy:'Riley'});Object.assign(adminOut,{createdById:'admin',createdBy:'Owner'});delete unknownOut.createdBy;s.payments.push(staff,admin,unknown);s.cashouts.push(staffOut,adminOut,unknownOut);const r=Core.commitSettlement(s,'old-pay','Owner','now','S1').record;assert.deepEqual(r.incoming.map(x=>[x.acceptedById,x.acceptedBy]),[['staff-7','Riley'],['admin','Owner'],[null,'Unknown']]);assert.deepEqual(r.cashouts.map(x=>[x.requestedById,x.requestedBy]),[['staff-7','Riley'],['admin','Owner'],[null,'Unknown']]);assert.equal(r.incoming[0].acceptedAt,'2026-01-02T00:00:00.000Z');assert.equal(r.cashouts[0].timestamp,'2026-01-01')});
test('payments sort pending, unsettled, then settled with newest-first stable ordering',()=>{const s=S(),pendingOld={id:'p-a',method:'Venmo',status:'pending',receivedAt:'2026-01-01'},pendingNew={id:'p-b',method:'Chime',status:'pending',receivedAt:'2026-01-03'},greenOld=P('g-a','Venmo',1000,1),greenNew=P('g-b','Chime',1000,2),grayOld=P('s-a','Venmo',1000,3),grayNew=P('s-b','Chime',1000,4);greenOld.acceptedAt='2026-01-04';greenNew.acceptedAt='2026-01-05';grayOld.acceptedAt='2026-01-06';grayNew.acceptedAt='2026-01-07';s.payments.push(grayOld,pendingOld,greenOld,grayNew,pendingNew,greenNew);s.settlements.push({method:'Venmo',incoming:[{id:'s-a'}],cashouts:[],newCutoffOrder:3,netCents:1000},{method:'Chime',incoming:[{id:'s-b'}],cashouts:[],newCutoffOrder:4,netCents:1000});assert.deepEqual(Core.sortPayments(s).map(x=>x.id),['p-b','p-a','g-b','g-a','s-b','s-a']);pendingNew.status='accepted';pendingNew.acceptedAt='2026-01-08';assert.deepEqual(Core.sortPayments(s).map(x=>x.id),['p-a','p-b','g-b','g-a','s-b','s-a']);pendingOld.status='deleted';pendingOld.status='pending';assert.equal(Core.sortPayments(s).findIndex(x=>x.id==='p-a'),0)});

for (const method of Core.METHODS) {
  test(method + ' uses an inclusive millisecond cutoff across Nepal midnight', () => {
    const s = S();
    const selected = P('selected', method, 1000, 1);
    selected.acceptedAt = '2026-12-01T23:59:59.999+05:45';
    const next = P('next', method, 1000, 2);
    next.acceptedAt = '2026-12-02T00:00:00.000+05:45';
    s.payments.push(selected, next);
    for (const [id, completedAt] of [
      ['before', '2026-12-01T18:14:59.998Z'],
      ['at', '2026-12-01T18:14:59.999Z'],
      ['late', '2026-12-01T18:15:00.000Z'],
    ]) {
      s.cashouts.push({ ...O(id, method, 100), createdAt: '2026-12-01T18:00:00.000Z', completedAt });
    }

    const preview = Core.previewSettlement(s, selected.id);
    assert.deepEqual(preview.incoming.map(p => p.id), ['selected']);
    assert.deepEqual(preview.cashouts.map(o => o.id), ['before', 'at']);
    assert.deepEqual([preview.outgoingCents, preview.netCents, preview.remainingCents], [200, 800, 900]);
    const first = Core.commitSettlement(s, selected.id, 'Admin', 'now', 'S1').record;
    const historical = structuredClone(first);
    assert.equal(s.cashouts[2].settlementId, null);
    assert.equal(Core.commitSettlement(s, selected.id, 'Admin', 'now', 'duplicate').ok, false);

    // A historical snapshot also protects against a missing source link.
    s.cashouts[0].settlementId = null;
    const second = Core.commitSettlement(s, next.id, 'Admin', 'now', 'S2').record;
    assert.deepEqual(second.cashouts.map(o => o.id), ['late']);
    assert.equal(s.cashouts[2].settlementId, 'S2');
    assert.deepEqual(first, historical);
    assert.equal(Core.totals(s, method).totalSettlements, 1700);
  });
}

test('invalid cutoff and completion timestamps block settlement and identify records', () => {
  const s = S();
  const payment = P('selected', 'Venmo', 1000, 1);
  s.payments.push(payment);
  for (const acceptedAt of [undefined, '2026-02-30T00:00:00.000Z', '2026-01-02T00:00:00.000']) {
    payment.acceptedAt = acceptedAt;
    assert.match(Core.previewSettlement(s, payment.id).error, /Review required.*selected.*acceptance timestamp/);
  }
  payment.acceptedAt = '2026-01-02T00:00:00.000Z';
  const missing = { ...O('missing', 'Venmo', 100), completedAt: null };
  const invalid = { ...O('invalid', 'Venmo', 100), completedAt: '2026-01-02T24:00:00Z' };
  s.cashouts.push(missing, invalid);
  const preview = Core.previewSettlement(s, payment.id);
  const commit = Core.commitSettlement(s, payment.id, 'Admin', 'now', 'S1');
  assert.equal(preview.ok, false);
  assert.match(preview.error, /Review required.*missing, invalid/);
  assert.deepEqual(commit, preview);
  assert.deepEqual(s.settlements, []);
  assert.deepEqual(s.cashouts.map(o => o.settlementId), [null, null]);
});
