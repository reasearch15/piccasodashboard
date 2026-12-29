'use strict';
const { randomUUID } = require('node:crypto');

function atlasConfiguration(env) {
  if (!env.PICASSO_ATLAS_URL && !env.PICASSO_ATLAS_TOKEN) return null;
  const url = new URL(env.PICASSO_ATLAS_URL);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/' ||
      url.username || url.password || url.search || url.hash || (env.PICASSO_ATLAS_TOKEN || '').length < 32) {
    throw new Error('Use a loopback Atlas URL and a dedicated credential of at least 32 characters.');
  }
  return { base: url.origin + '/internal/v1/picasso-announcements', token: env.PICASSO_ATLAS_TOKEN };
}

function checkedError(status, message) {
  return Object.assign(new Error(message), { status });
}

async function requestAtlas(config, path, body, signal) {
  if (!config) throw checkedError(503, 'Announcement service is not configured.');
  let response;
  try {
    response = await fetch(config.base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000),
      redirect: 'error',
    });
  } catch {
    throw checkedError(503, 'Announcement service unavailable.');
  }
  const result = await response.json().catch(() => null);
  if (path === '/settings' && response.status === 409 && result?.code === 'PUBLICATION_NOT_APPROVED') {
    throw checkedError(409, 'Public publishing has not been approved. No settings were saved.');
  }
  if (path === '/events' && body?.source === 'manual' && !response.ok) {
    const messages = {
      PUBLICATION_NOT_APPROVED: 'Public publishing has not been approved in Atlas.',
      MANUAL_DISABLED: 'Enable manual announcements in Publication Settings, then retry.',
      CHANNEL_POSTING_DISABLED: 'Posting is disabled for the configured Telegram channel. Check Channel Permissions.',
      SUBMISSION_CONFLICT: 'This submission ID already has different details. Check Announcement History before starting a new submission.',
    };
    if (Object.hasOwn(messages, result?.code)) throw checkedError(response.status, messages[result.code]);
    if (response.status === 400) throw checkedError(400, 'Check the game, amount and completion confirmation.');
    if (response.status === 409) throw checkedError(409, 'This submission conflicts with an existing announcement. Check Announcement History before retrying.');
  }
  if (!response.ok || !result) {
    throw checkedError(response.status === 400 || response.status === 409 ? response.status : 503,
      response.status === 409 ? 'The announcement action could not be completed. Refresh Announcement History and check the current status.' :
        response.status === 400 ? 'Check the announcement fields.' : 'Announcement service unavailable.');
  }
  return result;
}

function createRelay(config, db) {
  if (!config) return { stop() {}, health: () => ({ enabled: false }) };
  const controller = new AbortController();
  let running = false;
  let lastSuccessfulTick = null;
  async function tick() {
    if (running || controller.signal.aborted) return;
    running = true;
    try {
      const rows = db.prepare("SELECT * FROM cashout_announcement_events WHERE state = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT 10").all(Date.now());
      for (const row of rows) {
        if (controller.signal.aborted) break;
        try {
          const receipt = await requestAtlas(config, '/events', JSON.parse(row.payload), controller.signal);
          if (receipt.eventId !== row.event_id || !receipt.id) throw checkedError(503, 'Invalid acceptance receipt.');
          if (!controller.signal.aborted) db.prepare("UPDATE cashout_announcement_events SET state = 'accepted', attempt_count = attempt_count + 1, accepted_at = ?, last_error = NULL WHERE event_id = ?").run(new Date().toISOString(), row.event_id);
        } catch (error) {
          if (controller.signal.aborted) break;
          const permanent = [400, 409].includes(error.status);
          const delay = Math.min(900_000, 3000 * 2 ** Math.min(row.attempt_count, 9));
          db.prepare('UPDATE cashout_announcement_events SET state = ?, attempt_count = attempt_count + 1, next_attempt_at = ?, last_error = ? WHERE event_id = ?')
            .run(permanent ? 'failed' : 'pending', Date.now() + delay, permanent ? 'event_rejected' : 'atlas_unavailable', row.event_id);
        }
      }
      if (!controller.signal.aborted) lastSuccessfulTick = Date.now();
    } finally {
      running = false;
    }
  }
  const timer = setInterval(() => void tick().catch(() => console.error('Announcement relay database operation failed.')), 3000);
  timer.unref();
  return {
    stop() { clearInterval(timer); controller.abort(); },
    health() {
      const cutoff = new Date(Date.now() - 120_000).toISOString();
      const counts = db.prepare(`
        SELECT count(*) FILTER (WHERE state = 'failed') AS failed,
               count(*) FILTER (WHERE state = 'pending' AND created_at <= ?) AS stuck,
               count(*) FILTER (WHERE state = 'pending' AND last_error = 'atlas_unavailable') AS retrying
        FROM cashout_announcement_events`).get(cutoff);
      return { enabled: true, healthy: lastSuccessfulTick !== null && Date.now() - lastSuccessfulTick < 90_000, ...counts };
    },
  };
}

function saveCompletionEvent(db, cashout) {
  if (!cashout.game_id || !cashout.game_name || cashout.is_test) return;
  const eventId = randomUUID();
  const payload = {
    eventId, source: 'automatic', reference: 'picasso:' + cashout.id,
    gameId: cashout.game_id, gameName: cashout.game_name, amountCents: cashout.amount_cents,
    actor: cashout.completed_via==='gmail_staff' ? 'picasso:'+cashout.completed_by_id : 'telegram:' + cashout.completed_by_telegram_id, completed: true, occurredAt: cashout.completed_at,
  };
  db.prepare("INSERT INTO cashout_announcement_events (event_id, cashout_id, payload, state, next_attempt_at, created_at) VALUES (?, ?, ?, 'pending', ?, ?)")
    .run(eventId, cashout.id, JSON.stringify(payload), Date.now(), cashout.completed_at);
}

module.exports = { atlasConfiguration, createRelay, requestAtlas, saveCompletionEvent };
