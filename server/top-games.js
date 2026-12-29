'use strict';
const { createHmac, timingSafeEqual } = require('node:crypto');
const { activeGame } = require('./game-catalog');
const HOUR = 3600000;

function authorizedRanking(req, token) {
  if (!token || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
      Object.keys(req.headers).some(k => k === 'forwarded' || k === 'x-real-ip' || k.startsWith('x-forwarded-'))) return false;
  const expected = Buffer.from('Bearer ' + createHmac('sha256', token).update('picasso:top-games:v1').digest('hex'));
  const actual = Buffer.from(req.headers.authorization || '');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Scan once, newest first. Each completion is counted once, including exact lower boundaries.
function rankGames(db, at, maxHours) {
  const rows = db.prepare(`SELECT game_id, completed_at FROM demo_cashouts
    WHERE status='done' AND is_test=0 AND cancelled_at IS NULL AND completed_via IN ('telegram','gmail_staff')
      AND NOT EXISTS (SELECT 1 FROM duplicate_corrections WHERE kind='out' AND original=demo_cashouts.id)
    AND completed_at >= ? AND completed_at < ? AND completed_at >= created_at
    AND game_id IS NOT NULL ORDER BY completed_at DESC`)
    .all(new Date(at - maxHours * HOUR).toISOString(), new Date(at).toISOString());
  const games = new Map();
  let i = 0;
  for (let hours = 3; hours <= maxHours; hours += 3) {
    const start = new Date(at - hours * HOUR).toISOString();
    while (i < rows.length && rows[i].completed_at >= start) {
      const { game_id: id, completed_at: timestamp } = rows[i++];
      const game = activeGame(id);
      const latest = Date.parse(timestamp);
      if (!game || !Number.isFinite(latest) || new Date(latest).toISOString() !== timestamp) continue;
      if (!games.has(id)) games.set(id, { id, name: game.name, latest, count: 0 });
      games.get(id).count++;
    }
    if (games.size >= 3) {
      const sorted = [...games.values()].sort((a, b) => b.count - a.count || b.latest - a.latest || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return { hours, games: sorted.slice(0, 3).map(({ id, name }) => ({ id, name })) };
    }
  }
  return { hours: maxHours, games: [] };
}
module.exports = { authorizedRanking, rankGames };
