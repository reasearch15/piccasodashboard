'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac, randomUUID } = require('node:crypto');
const { startServer } = require('./helpers');
const { rankGames } = require('../server/top-games');
const H = 3600000;
const token = randomUUID();
const env = { PICASSO_LEDGER_MODE: 'production', PICASSO_PAYMENT_START_AT: '2026-01-01T00:00:00Z',
  PICASSO_ATLAS_URL: 'http://127.0.0.1:1', PICASSO_ATLAS_TOKEN: token };
async function fixture(t) {
  const srv = await startServer(env);
  t.after(() => srv.close());
  const db = srv.ledger.db, at = Date.now();
  const add = (game, age, amount = 1, status = 'done', via = 'telegram') =>
    db.prepare(`INSERT INTO demo_cashouts (id,game_id,game_name,method,name,amount_cents,status,is_test,created_at,completed_at,completed_via)
      VALUES (?,?,'historical','Chime','fixture',?,?,?,'2020-01-01T00:00:00.000Z',?,?)`)
      .run(randomUUID(), game, amount, status, Number(!amount), new Date(at - age * H).toISOString(), via);
  return { at, db, srv, add };
}
test('adaptive window, exact lower boundary, canonical labels, frequency before recency and no financial output', async t => {
  const { at, db, add } = await fixture(t);
  add('ultra_panda', 2); add('ultra_panda', 4); add('juwa', 1, 50000); add('juwa2', 6); add('yolo', 7);
  assert.deepEqual(rankGames(db, at, 72), { hours: 6, games: [
    { id: 'ultra_panda', name: 'Ultra Thunder' }, { id: 'juwa', name: 'Juwa' }, { id: 'juwa2', name: 'Juwa2' }
  ] });
  add('vb_link', 1); add('fire_kirin', 1);
  assert.deepEqual(rankGames(db, at, 72).games.map(g => g.name), ['Fire Kirin', 'Juwa', 'Dragon Fury']);
});
test('excludes tests, pending, cancelled, future, invalid, missing, unknown, nonstaff and beyond 72 hours', async t => {
  const { at, db, add } = await fixture(t);
  add('yolo', 0); add('yolo', -1); add('yolo', 72.01); add('yolo', 1, 0);
  add('yolo', 1, 5, 'pending'); add('yolo', 2, 3, 'cancelled'); add('yolo', 2, 1, 'done', null);
  add('invalid', 1); add(null, 2); add('juwa', 1); add('juwa2', 2);
  db.prepare("UPDATE demo_cashouts SET completed_at=? WHERE status='cancelled'").run('invalid');
  assert.deepEqual(rankGames(db, at, 72), { hours: 72, games: [] });
  add('yolo', 72);
  assert.equal(rankGames(db, at, 69).games.length, 0);
  assert.equal(rankGames(db, at, 72).games.length, 3);
});
test('ranking requires direct authenticated loopback and is read-only, admin proxy requires session', async t => {
  const { srv, at, db, add } = await fixture(t);
  add('juwa', 1); add('yolo', 2); add('vb_link', 3);
  const headers = { Authorization: 'Bearer ' + createHmac('sha256', token).update('picasso:top-games:v1').digest('hex') };
  const url = srv.base + '/internal/top-games?at=' + at + '&hours=';
  const before = db.prepare('select total_changes() n').get().n;
  const catalog = srv.base + '/internal/top-games?view=catalog';
  assert.equal((await fetch(catalog)).status, 404);
  assert.equal((await fetch(catalog, { headers: { ...headers, Forwarded: 'for=localhost' } })).status, 404);
  assert.deepEqual(await (await fetch(catalog, { headers })).json(), {
    games: require('../server/game-catalog').games.filter(g => g.active).map(({ id, name }) => ({ id, name }))
  });
  for (const h of [{}, { Authorization: 'Bearer ' + token }, { ...headers, 'X-Forwarded-For': '127.0.0.1' },
    { ...headers, Forwarded: 'for=localhost' }, { ...headers, 'X-Real-IP': '127.0.0.1' }])
    assert.equal((await fetch(url + 72, { headers: h })).status, 404);
  for (const h of [0, 2, 4, 75]) assert.equal((await fetch(url + h, { headers })).status, 400);
  assert.deepEqual(await (await fetch(url + 72, { headers })).json(), rankGames(db, at, 72));
  assert.equal(db.prepare('select total_changes() n').get().n, before);
  assert.equal((await srv.client().get('/api/cashout-announcements?section=top-games')).status, 401);
});
