'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { startServer } = require('./helpers');
const { cashoutText } = require('../server/telegram/messages');

test('requires a catalog game when enforced and completion records a private durable event without Atlas', async () => {
  const srv = await startServer({
    PICASSO_LEDGER_MODE: 'production', PICASSO_PAYMENT_START_AT: '2026-01-01T00:00:00Z',
    PICASSO_REQUIRE_CASHOUT_GAME: 'true',
  });
  try {
    const admin = srv.client();
    assert.equal((await admin.login(srv.adminUsername, srv.adminPassword)).status, 200);
    const { version, games } = (await admin.get('/api/cashout-games')).json;
    assert.equal(version, 2);
    assert.equal(games.length, 12);
    assert.deepEqual(games.find(game => game.id === 'yolo'), { id: 'yolo', name: 'YOLO', active: true });
    const request = { method: 'Chime', name: 'private fixture name', amount: '31.42' };
    assert.equal((await admin.post('/api/cashouts', request)).status, 400);
    assert.equal((await admin.post('/api/cashouts', { ...request, gameId: 'invalid' })).status, 400);
    const actor = { id: 'fixture', username: 'fixture' };
    const legacyId = srv.ledger.createCashout(request, actor);
    const existingId = srv.ledger.createCashout({ ...request, gameId: 'vb_link' }, actor);
    assert.equal((await admin.post('/api/cashouts', { ...request, gameId: 'YOLO' })).status, 400);
    const response = await admin.post('/api/cashouts', { ...request, gameId: 'yolo', gameName: 'Override' });
    assert.equal(response.status, 201);
    const id = response.json.id;
    assert.equal(srv.ledger.getCashout(id).gameName, 'YOLO');
    assert.match(cashoutText(srv.ledger.getCashout(id)), /^Game : YOLO$/m);
    assert.equal(srv.ledger.completeCashoutFromTelegram(legacyId, { telegramUserId: 1, displayName: 'fixture' }), true);
    assert.doesNotMatch(cashoutText(srv.ledger.getCashout(legacyId)), /^Game :/m);
    assert.equal(srv.ledger.completeCashoutFromTelegram(id, { telegramUserId: 1, displayName: 'fixture' }), true);
    assert.equal(srv.ledger.completeCashoutFromTelegram(id, { telegramUserId: 1, displayName: 'fixture' }), false);
    const events = srv.ledger.db.prepare('SELECT * FROM cashout_announcement_events').all();
    assert.equal(events.length, 1);
    assert.equal(events[0].state, 'pending');
    assert.doesNotMatch(events[0].payload, /private fixture name/);
    const payload = JSON.parse(events[0].payload);
    assert.deepEqual([payload.gameId, payload.gameName, payload.amountCents], ['yolo', 'YOLO', 3142]);
    const { cashouts } = (await admin.get('/api/cashouts')).json;
    assert.equal(cashouts.find(row => row.id === legacyId).gameName, null);
    assert.equal(cashouts.find(row => row.id === existingId).gameName, 'VB Link');
    assert.equal(cashouts.find(row => row.id === id).gameName, 'YOLO');
    assert.equal((await admin.post('/api/cashout-announcements', { completed: true }, { csrf: false })).status, 403);
  } finally {
    await srv.close();
  }
});

test('admin previews and sends YOLO directly with confirmed completion and a server-derived actor', async t => {
  const calls = [];
  const atlas = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks));
    calls.push({ path: req.url, payload });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url.endsWith('/events') ? { eventId: payload.eventId, status: 'pending' } :
      { templateVersion: 1, html: '<b>Game:</b> ' + payload.gameName }));
  });
  atlas.listen(0, '127.0.0.1');
  await once(atlas, 'listening');
  t.after(() => new Promise(resolve => atlas.close(resolve)));
  const srv = await startServer({
    PICASSO_ATLAS_URL: 'http://127.0.0.1:' + atlas.address().port,
    PICASSO_ATLAS_TOKEN: 'test-credential-not-used-in-production',
  });
  t.after(() => srv.close());
  const admin = srv.client();
  assert.equal((await admin.login(srv.adminUsername, srv.adminPassword)).status, 200);

  const previewPath = '/api/cashout-announcements/preview';
  assert.equal((await admin.post(previewPath, { gameId: 'unknown', amount: '42.50' })).status, 400);
  const preview = await admin.post(previewPath, { gameId: 'yolo', gameName: 'Override', amount: '42.50' });
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.json, { templateVersion: 1, html: '<b>Game:</b> YOLO' });
  assert.deepEqual(calls, [{
    path: '/internal/v1/picasso-announcements/preview',
    payload: { gameId: 'yolo', gameName: 'YOLO', amountCents: 4250 },
  }]);
  const submitPath = '/api/cashout-announcements';
  const submission = { gameId: 'yolo', amount: '42.50', reference: 'external:fixture', eventId: crypto.randomUUID() };
  assert.equal((await admin.post(submitPath, submission)).status, 400);
  assert.equal((await admin.post(submitPath, { ...submission, completed: true }, { csrf: false })).status, 403);
  const submitted = await admin.post(submitPath, { ...submission, completed: true, actor: 'spoofed' });
  assert.equal(submitted.json.status, 'pending');
  assert.equal(calls[1].path, '/internal/v1/picasso-announcements/events');
  assert.equal(calls[1].payload.reference, submission.reference);
  assert.equal(calls[1].payload.completed, true);
  assert.match(calls[1].payload.actor, /^picasso:/);
});
