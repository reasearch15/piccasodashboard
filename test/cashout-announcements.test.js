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
    assert.equal(version, 3);
    assert.equal(games.length, 12);
    assert.deepEqual(games.find(game => game.id === 'yolo'), { id: 'yolo', name: 'YOLO', active: true });
    assert.deepEqual(games.find(game => game.id === 'vb_link'), { id: 'vb_link', name: 'Dragon Fury', active: true });
    assert.deepEqual(games.find(game => game.id === 'ultra_panda'), { id: 'ultra_panda', name: 'Ultra Thunder', active: true });
    const request = { method: 'Chime', name: 'private fixture name', amount: '31.42' };
    assert.equal((await admin.post('/api/cashouts', request)).status, 400);
    assert.equal((await admin.post('/api/cashouts', { ...request, gameId: 'invalid' })).status, 400);
    const actor = { id: 'fixture', username: 'fixture' };
    const legacyId = srv.ledger.createCashout(request, actor);
    const existingId = srv.ledger.createCashout({ ...request, gameId: 'vb_link' }, actor);
    assert.equal(srv.ledger.getCashout(existingId).gameName, 'Dragon Fury');
    assert.match(cashoutText(srv.ledger.getCashout(existingId)), /^Game : Dragon Fury$/m);
    const thunderId = srv.ledger.createCashout({ ...request, gameId: 'ultra_panda' }, actor);
    assert.equal(srv.ledger.getCashout(thunderId).gameName, 'Ultra Thunder');
    assert.match(cashoutText(srv.ledger.getCashout(thunderId)), /^Game : Ultra Thunder$/m);
    srv.ledger.db.prepare('UPDATE demo_cashouts SET game_name = ? WHERE id = ?').run('VB Link', existingId);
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
  const ledgerChanges = () => srv.ledger.db.prepare('SELECT total_changes() AS n').get().n;
  const before = ledgerChanges();
  const submission = { gameId: 'yolo', amount: '42.50', eventId: crypto.randomUUID() };
  assert.equal((await admin.post(submitPath, submission)).status, 400);
  assert.equal((await admin.post(submitPath, { ...submission, completed: true }, { csrf: false })).status, 403);
  const submitted = await admin.post(submitPath, { ...submission, completed: true, actor: 'spoofed' });
  assert.equal(submitted.json.status, 'pending');
  assert.equal(ledgerChanges(), before, 'a manual announcement must never write to the ledger');
  assert.equal(calls[1].path, '/internal/v1/picasso-announcements/events');
  assert.equal(Object.hasOwn(calls[1].payload, 'reference'), false);
  assert.equal(calls[1].payload.eventId, submission.eventId);
  assert.equal(calls[1].payload.completed, true);
  assert.match(calls[1].payload.actor, /^picasso:/);
  const dragon = await admin.post(previewPath, { gameId: 'vb_link', gameName: 'VB Link', amount: '10.00' });
  assert.deepEqual(dragon.json, { templateVersion: 1, html: '<b>Game:</b> Dragon Fury' });
  const thunder = await admin.post(previewPath, { gameId: 'ultra_panda', gameName: 'Ultra Panda', amount: '10.00' });
  assert.deepEqual(thunder.json, { templateVersion: 1, html: '<b>Game:</b> Ultra Thunder' });
  assert.equal(calls.at(-1).payload.gameId, 'ultra_panda');
  assert.equal(calls.at(-1).payload.gameName, 'Ultra Thunder');
});

test('publication settings survive refresh and a fresh administrator session', async t => {
  let settings = { automatic: false, manual: false };
  let approved = false;
  const atlas = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET') return res.end(JSON.stringify({ settings, publicationApproved: approved, announcements: [] }));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { automatic, manual } = JSON.parse(Buffer.concat(chunks));
    if (!approved && (automatic || manual)) {
      res.statusCode = 409;
      return res.end(JSON.stringify({ code: 'PUBLICATION_NOT_APPROVED' }));
    }
    settings = { automatic, manual };
    res.end(JSON.stringify(settings));
  });
  atlas.listen(0, '127.0.0.1');
  await once(atlas, 'listening');
  t.after(() => new Promise(resolve => atlas.close(resolve)));
  const srv = await startServer({
    PICASSO_ATLAS_URL: 'http://127.0.0.1:' + atlas.address().port,
    PICASSO_ATLAS_TOKEN: 'test-credential-not-used-in-production',
  });
  t.after(() => srv.close());
  const route = '/api/cashout-announcements';
  const both = { automatic: true, manual: true };
  const admin = srv.client();
  assert.equal((await admin.login(srv.adminUsername, srv.adminPassword)).status, 200);
  const rejected = await admin.post(route + '/settings', both);
  assert.equal(rejected.status, 409);
  assert.match(rejected.json.error, /approval|approved/);
  assert.deepEqual((await admin.get(route)).json.settings, { automatic: false, manual: false });
  approved = true;
  assert.equal((await admin.post(route + '/settings', { automatic: 'true', manual: true })).status, 400);
  assert.equal((await admin.post(route + '/settings', both, { csrf: false })).status, 403);
  assert.deepEqual((await admin.post(route + '/settings', both)).json, both);
  assert.deepEqual((await admin.get(route)).json.settings, both);
  assert.equal((await admin.post('/api/auth/logout', {})).status, 204);
  const freshAdmin = srv.client();
  assert.equal((await freshAdmin.login(srv.adminUsername, srv.adminPassword)).status, 200);
  assert.deepEqual((await freshAdmin.get(route)).json.settings, both);
});
test('publication controls use the saved response instead of stale renders or checkbox state', async () => {
  const { readFileSync } = require('node:fs');
  const { runInNewContext } = require('node:vm');
  const elements = new Map();
  const box = name => elements.get('announcement-' + name);
  const get = id => elements.get(id) ?? null;
  const element = id => ({ id, addEventListener() {}, classList: { add() {}, remove() {} } });
  for (const id of ['content', 'heading', 'notice', 'confirm-settlement', 'confirm-reset-password', 'password-dialog', 'reset', 'logout']) {
    elements.set(id, element(id));
  }
  const content = get('content');
  const button = element('save-settings');
  content.querySelectorAll = () => ['automatic', 'manual'].map(box).filter(Boolean);
  Object.defineProperty(content, 'innerHTML', {
    set(html) {
      for (const name of ['automatic', 'manual']) {
        const openingTag = html.match(new RegExp('<input id="announcement-' + name + '"[^>]*>'))?.[0];
        if (openingTag) elements.set('announcement-' + name, {
          ...element('announcement-' + name), type: 'checkbox', checked: /\bchecked\b/.test(openingTag),
        });
      }
    }
  });
  const original = { automatic: false, manual: false };
  let stored = original;
  let staleResponse;
  let delayRead = false;
  const respond = (data, status = 200) => ({ ok: status === 200, status, json: async () => data });
  const context = {
    URL, Intl, clearTimeout, setTimeout: () => 0,
    document: {
      currentScript: { src: 'http://fixture/assets/mock/app.js' },
      getElementById: get, querySelectorAll: () => [], querySelector: () => button,
    },
    fetch: async (path, options) => {
      if (path === '/api/cashout-games') return respond({ games: [] });
      if (path.endsWith('/settings')) {
        stored = JSON.parse(options.body);
        return respond(stored);
      }
      if (delayRead) {
        delayRead = false;
        return new Promise(resolve => { staleResponse = () => resolve(respond({ settings: original, announcements: [] })); });
      }
      return respond({ settings: stored, announcements: [] });
    }
  };
  const src = readFileSync(require.resolve('../public/app.js'), 'utf8');
  runInNewContext(src.slice(0, src.indexOf('(async()=>{try{session=')) + '\n' +
    'session = { user: { role: "admin" }, csrfToken: "test" }; page = "announcements";' +
    'globalThis.dashboard = { render, save: actions.announcementssettings };', context);
  await context.dashboard.render();
  assert.equal(box('manual').checked, false);
  delayRead = true;
  const staleRender = context.dashboard.render();
  box('automatic').checked = true;
  box('manual').checked = true;
  await context.dashboard.save();
  staleResponse();
  await staleRender;
  await context.dashboard.render();
  assert.equal(box('automatic').checked, true);
  assert.equal(box('manual').checked, true);
  assert.match(get('notice').textContent, /settings saved/);

  stored = { automatic: false, manual: true };
  await context.dashboard.render();
  assert.equal(box('automatic').checked, false, 'a render must use current server settings');
  assert.equal(box('manual').checked, true);
});
test('manual form sends no reference, reuses the retry ID and starts a new ID after acceptance', async () => {
  const { readFileSync } = require('node:fs');
  const { runInNewContext } = require('node:vm');
  const elements = Object.fromEntries(['content', 'confirm-settlement', 'confirm-reset-password',
    'password-dialog', 'reset', 'logout', 'notice', 'send-announcement', 'announcement-confirmed',
    'announcement-game', 'announcement-amount'].map(id => [id, { classList: { remove() {} }, addEventListener() {} }]));
  elements['announcement-game'].value = 'game_vault';
  elements['announcement-amount'].value = '50.00';
  elements['announcement-confirmed'].checked = true;
  const requests = [];
  let failFirst;
  const context = {
    URL, Intl, crypto, clearTimeout, setTimeout: () => 0,
    document: {
      currentScript: { src: 'http://fixture/assets/mock/app.js' },
      getElementById: id => elements[id], querySelectorAll: () => []
    },
    fetch: async (_path, options) => {
      requests.push(JSON.parse(options.body));
      if (requests.length === 1) {
        return new Promise((_resolve, reject) => { failFirst = reject; });
      }
      return { ok: true, status: 200, json: async () => ({ status: 'pending' }) };
    }
  };
  const src = readFileSync(require.resolve('../public/app.js'), 'utf8');
  runInNewContext(src.slice(0, src.indexOf('(async()=>{try{session=')) +
    '\nglobalThis.send = actions.sendannouncement;', context);
  const first = context.send();
  await context.send();
  assert.equal(requests.length, 1);
  failFirst(new Error('Connection lost'));
  await assert.rejects(first, /Connection lost/);
  await context.send();
  assert.deepEqual(requests[0], requests[1]);
  assert.deepEqual(Object.keys(requests[1]).sort(), ['amount', 'completed', 'eventId', 'gameId']);
  assert.equal(elements['announcement-confirmed'].checked, false);
  elements['announcement-confirmed'].checked = true;
  await context.send();
  assert.notEqual(requests[2].eventId, requests[1].eventId);
});

test('announcement history refreshes a pending delivery without sending again', async () => {
  const { readFileSync } = require('node:fs');
  const { runInNewContext } = require('node:vm');
  const row = {
    id: 'announcement-fixture', gameName: 'Game Vault', amountCents: 5000, source: 'manual',
    reference: 'manual:fixture', actor: 'picasso:fixture', createdAt: '2026-12-14T02:54:47.073Z',
  };
  const states = [
    { ...row, status: 'pending', publishedAt: null, telegramMessageId: null },
    { ...row, status: 'published', publishedAt: '2026-12-14T02:54:48.153Z', telegramMessageId: '7089' },
  ];
  let html = '';
  let scheduled;
  const calls = [];
  const content = {
    classList: { add() {}, remove() {} }, addEventListener() {},
    querySelectorAll: () => [],
    set innerHTML(value) { html = value; },
  };
  const stub = () => ({ classList: { add() {}, remove() {} }, addEventListener() {} });
  const elements = Object.fromEntries(['heading', 'notice', 'confirm-settlement', 'confirm-reset-password', 'password-dialog', 'reset', 'logout'].map(id => [id, stub()]));
  const context = {
    URL, Intl, clearTimeout, setTimeout(fn, delay) { scheduled = { fn, delay }; return 1; },
    document: {
      currentScript: { src: 'http://fixture/assets/mock/app.js' },
      getElementById: id => id === 'content' ? content : elements[id] ?? null,
      querySelectorAll: () => [],
    },
    fetch: async (path, options = {}) => {
      calls.push({ path, method: options.method || 'GET', cache: options.cache });
      if (path === '/api/cashout-games') return { ok: true, status: 200, json: async () => ({ games: [] }) };
      const announcement = states[Math.min(calls.filter(call => call.path === '/api/cashout-announcements').length, states.length) - 1];
      return { ok: true, status: 200, json: async () => ({ settings: { automatic: false, manual: true }, announcements: [announcement], publicationApproved: true, destination: 'channel', permissionStatus: 'Configured' }) };
    },
  };
  const src = readFileSync(require.resolve('../public/app.js'), 'utf8');
  runInNewContext(src.slice(0, src.indexOf('(async()=>{try{session=')) +
    'session = { user: { role: "admin" }, csrfToken: "test" }; page = "announcements";\n' +
    'globalThis.dashboard = { render };', context);
  await context.dashboard.render();
  assert.match(html, /Game Vault/);
  assert.match(html, />pending</);
  assert.equal(scheduled.delay, 2000);
  assert.equal(calls.some(call => call.method !== 'GET'), false);
  assert.equal(calls.find(call => call.path === '/api/cashout-announcements').cache, 'no-store');
  const refresh = scheduled.fn;
  scheduled = undefined;
  refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(html, />published</);
  assert.match(html, /7089/);
  assert.equal(scheduled, undefined);
  assert.equal(calls.filter(call => call.path === '/api/cashout-announcements').length, 2);
  assert.equal(calls.some(call => call.method !== 'GET'), false);
});

test('relay reports an outage and resumes the same durable event after a restart', async () => {
  const requests = [];
  let available = false;
  const atlas = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks));
    requests.push(payload.eventId);
    res.setHeader('Content-Type', 'application/json');
    if (!available) {
      res.statusCode = 503;
      res.end('{}');
    } else {
      res.end(JSON.stringify({ id: 'atlas-fixture', eventId: payload.eventId }));
    }
  });
  atlas.listen(0, '127.0.0.1');
  await once(atlas, 'listening');
  const config = {
    PICASSO_LEDGER_MODE: 'production', PICASSO_PAYMENT_START_AT: '2026-01-01T00:00:00Z',
    PICASSO_ATLAS_URL: 'http://127.0.0.1:' + atlas.address().port,
    PICASSO_ATLAS_TOKEN: 'test-credential-not-used-in-production',
  };
  const relayHealth = '/internal/announcement-relay-health';
  const until = async predicate => {
    for (let i = 0; i < 50; i++) {
      if (await predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('Relay state did not change in time');
  };
  let srv = await startServer(config);
  try {
    const requester = { id: 'fixture', username: 'fixture' };
    const id = srv.ledger.createCashout({ method: 'Chime', name: 'fixture', amount: '12', gameId: 'juwa' }, requester);
    assert.equal(srv.ledger.completeCashoutFromTelegram(id, { telegramUserId: 1, displayName: 'fixture' }), true);
    assert.equal((await srv.client().get(relayHealth, { headers: { 'X-Forwarded-For': '192.0.2.1' } })).status, 404);
    const event = () => srv.ledger.db.prepare('SELECT * FROM cashout_announcement_events WHERE cashout_id = ?').get(id);
    await until(() => event().last_error === 'atlas_unavailable');
    const original = event().event_id;
    assert.equal(event().state, 'pending');
    assert.equal((await srv.client().get(relayHealth)).json.retrying, 1);
    assert.equal(srv.ledger.getCashout(id).status, 'done');

    const reuse = { dataDir: srv.dataDir, adminPassword: srv.adminPassword };
    await srv.close({ keep: true });
    available = true;
    srv = await startServer(config, reuse);
    await until(() => event().state === 'accepted');
    assert.deepEqual(requests, [original, original]);
    assert.equal(event().attempt_count, 2);
    assert.equal((await srv.client().get(relayHealth)).json.retrying, 0);
  } finally {
    await srv.close();
    await new Promise(resolve => atlas.close(resolve));
  }
});
