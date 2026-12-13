'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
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
    assert.equal((await admin.get('/api/cashout-games')).json.games.length, 11);
    const request = { method: 'Chime', name: 'private fixture name', amount: '31.42' };
    assert.equal((await admin.post('/api/cashouts', request)).status, 400);
    assert.equal((await admin.post('/api/cashouts', { ...request, gameId: 'invalid' })).status, 400);
    const response = await admin.post('/api/cashouts', { ...request, gameId: 'vb_link', gameName: 'Override' });
    assert.equal(response.status, 201);
    const id = response.json.id;
    assert.equal(srv.ledger.getCashout(id).gameName, 'VB Link');
    assert.match(cashoutText(srv.ledger.getCashout(id)), /Game : VB Link/);
    assert.equal(srv.ledger.completeCashoutFromTelegram(id, { telegramUserId: 1, displayName: 'fixture' }), true);
    assert.equal(srv.ledger.completeCashoutFromTelegram(id, { telegramUserId: 1, displayName: 'fixture' }), false);
    const events = srv.ledger.db.prepare('SELECT * FROM cashout_announcement_events').all();
    assert.equal(events.length, 1);
    assert.equal(events[0].state, 'pending');
    assert.doesNotMatch(events[0].payload, /private fixture name/);
    assert.equal(JSON.parse(events[0].payload).amountCents, 3142);
    assert.equal((await admin.post('/api/cashout-announcements', { completed: true }, { csrf: false })).status, 403);
  } finally {
    await srv.close();
  }
});
