'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./recovery-fixture');
const { startServer, randomPassword } = require('./helpers');

test('Not Ours on an isolated production-shaped ledger', async (t) => {
  const { app, admin, db } = await fixture();
  t.after(() => app.close());
  const read = async (q = '', options = {}) => {
    const r = await admin.get('/api/trash?' + new URLSearchParams({ q, ...options }));
    assert.equal(r.status, 200, r.json?.error);
    return r.json;
  };
  const history = () => db.prepare('SELECT record_json FROM demo_settlements').all();
  const before = history(),
    totals = app.ledger.calculations();
  const audit = () => db.prepare('SELECT * FROM payment_decisions ORDER BY seq').all();
  const original = audit();
  await t.test('literal matching, normalized text, fields and exact cents', async () => {
    for (const [term, count] of [
      [' cod ', 5],
      ['CoD', 5],
      ['ody', 4],
      ['c', 462],
      ['JOSÉ', 1],
      ['%_', 1],
      ['%', 1],
      ["' OR 1=1 --", 0],
      ['$25.5', 1],
      ['25.50', 1],
      ['$25', 0],
      ['Taylor', 2],
      ['@wallet3', 229],
      ['PAY-0000004', 1],
      ['VEN', 460],
      ['<img', 1],
      ['absent', 0],
      ['', 919],
    ]) {
      const data = await read(term);
      assert.equal(data.total, count, term);
    }
  });
  await t.test('filters combine and respect browser midnight', async () => {
    const filters = {
      actor: 'early',
      method: 'Venmo',
      date: '2026-11-02',
      start: '2026-11-01T18:15:00.000Z',
      end: '2026-11-02T18:15:00.000Z',
    };
    assert.equal((await read('cod', filters)).total, 1);
    assert.equal((await read('cod', { date: filters.date })).total, 0);
    assert.equal((await read('none')).actors.length, 5);
  });
  await t.test('all pages, ties, legacy and repeated decisions', async () => {
    let cursor,
      all = [];
    do {
      const result = await read('', cursor ? { cursor } : {});
      assert.equal(result.total, 919);
      assert.equal(result.actors.length, 5);
      if (!cursor) assert.equal(result.payments.length, 50);
      all.push(...result.payments);
      cursor = result.nextCursor;
    } while (cursor);
    assert.equal(all.filter((p) => p.legacyDeleted).length, 339);
    assert.equal(new Set(all.map((p) => p.id)).size, 919);
    assert.deepEqual(
      all.map((p) => p.id),
      db
        .prepare("SELECT id FROM demo_payments WHERE status='deleted' ORDER BY deleted_at DESC,id")
        .all()
        .map((p) => p.id),
    );
    assert.equal((await read('', { limit: 100 })).payments.length, 100);
  });
  await t.test('reject invalid parameters and unauthorized clients, isolate demo', async () => {
    assert.equal((await read('x'.repeat(100))).total, 0);
    for (const query of [
      'limit=101',
      'limit=0',
      'limit=2.3',
      'cursor=xxx',
      'date=2026-02-30',
      'q=' + 'x'.repeat(101),
      'q=a&q=b',
      'method=Other',
      'ledger=demo',
      'actor=' + 'x'.repeat(257),
    ])
      assert.equal((await admin.get('/api/trash?' + query)).status, 400, query);
    const staff = app.client(),
      password = randomPassword();
    assert.equal((await staff.get('/api/trash?q=cod')).status, 401);
    await admin.post('/api/staff', { username: 'reviewer', password });
    await staff.login('reviewer', password);
    assert.equal((await staff.get('/api/trash?q=cod')).status, 403);
    assert.equal((await staff.get('/api/trash?filters=header', {
      headers: { 'X-Picasso-Recovery': 'q=cod' },
    })).status, 403);
    const demo = await startServer();
    try {
      const c = demo.client();
      await c.login(demo.adminUsername, demo.adminPassword);
      assert.equal((await c.get('/api/trash?q=cod')).json.total, 0);
    } finally {
      await demo.close();
    }
  });
  await t.test('private filter transport, pagination and query-only API compatibility', async () => {
    const url = '/api/trash?filters=header';
    const viaHeader = params => admin.get(url, { headers: { 'X-Picasso-Recovery': params.toString() } });
    const params = new URLSearchParams({ q: 'cod', limit: '2' });
    const page = await viaHeader(params);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.deepEqual(page.json, await read('cod', {limit: 2}));
    params.set('cursor', page.json.nextCursor);
    assert.deepEqual((await viaHeader(params)).json, (await admin.get('/api/trash?' + params)).json);
    assert.equal((await viaHeader(new URLSearchParams({q:'José'}))).json.total, 1);
    assert.equal((await admin.get(url)).status, 400);
    assert.equal((await admin.get('/api/trash?q=a', {headers:{'X-Picasso-Recovery':'q=b'}})).status,400);
    assert.equal((await viaHeader('q=x&ledger=other')).status,400);
    assert.equal((await app.client().get(url,{headers:{'X-Picasso-Recovery':'q=a'}})).status,401);
  });
  await t.test('legacy and explicit restore preserve financial records and audit', async () => {
    assert.deepEqual(audit(), original);
    for (const id of ['PAY-0000000', 'PAY-0000339']) {
      const [p] = (await read(id)).payments;
      assert.equal(p.legacyDeleted, id.endsWith('000'));
      const url = '/api/payments/' + id + '/restore';
      const attempts = await Promise.all([admin.post(url), admin.clone().post(url)]);
      assert.deepEqual(attempts.map(r=>r.status).sort(), [204,409]);
      assert.equal((await read(id)).total, 0);
      const current = (await admin.get('/api/payments')).json.payments.find((row) => row.id === id);
      assert.equal(current.status, 'pending');
      assert.equal(current.amountCents, p.amountCents);
      assert.equal(current.receivedAt, p.receivedAt);
      const last = audit().at(-1);
      assert.deepEqual(
        [last.payment_id, last.action, last.actor_role, last.previous_status, last.new_status],
        [id, 'restore', 'admin', 'deleted', 'pending'],
      );
    }
    assert.equal(audit().length, original.length + 2);
    assert.deepEqual(audit().slice(0, original.length), original);
    assert.equal((await read('cod')).total, 4);
    assert.deepEqual(history(), before);
    assert.deepEqual(app.ledger.calculations(), totals);
  });
});
