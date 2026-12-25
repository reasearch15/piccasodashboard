'use strict';
const { startServer } = require('./helpers');

async function fixture(n = 3761) {
  const app = await startServer({
    PICASSO_LEDGER_MODE: 'production',
    PICASSO_PAYMENT_START_AT: '2026-10-13T00:00:00+05:45',
  });
  const db = app.ledger.db;
  const deleted = Math.round((n * 919) / 3761),
    legacy = Math.round((n * 339) / 3761);
  const names = [
    'Codin',
    'Cody',
    'John Cody',
    'CODY SMITH',
    'McCody',
    'José',
    '100%_A',
    '<img src=x onerror=alert(1)>',
  ];
  db.exec('BEGIN');
  const ins = db.prepare(`INSERT INTO demo_payments
    (id,method,name,amount_cents,received_at,status,deleted_at,deleted_by_id,deleted_by,recipient_tag,accepted_at,accepted_by,accept_order)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const decision = db.prepare(
    "INSERT INTO payment_decisions(payment_id,actor_id,actor_role,action,previous_status,new_status,decided_at) VALUES(?,?,'staff','not_ours','pending','deleted',?)",
  );
  const histories = { Venmo: [], Chime: [] };
  const stamp = (i) => new Date(Date.UTC(2026, 10, 1, 20) + Math.floor(i / 3) * 60000).toISOString();
  for (let i = 0; i < n; i++) {
    const id = 'PAY-' + String(i).padStart(7, '0'),
      method = i % 2 ? 'Chime' : 'Venmo',
      date = stamp(i);
    const name =
      names[i] || (i === deleted ? 'Cody' : i >= 1000 && i % 100 === 0 ? 'Cody Brown' : 'Sender ' + i);
    const amount = i === 0 ? 2550 : 12550;
    if (i < deleted) {
      const actor = i < 2 ? 'early' : 'staff' + (i % 4);
      ins.run(
        id,
        method,
        name,
        amount,
        date,
        'deleted',
        date,
        actor,
        actor === 'early' ? 'Taylor' : actor,
        '@wallet' + (i % 4),
        null,
        null,
        null,
      );
      if (i >= legacy) decision.run(id, actor, date);
      if (i === legacy) {
        decision.run(id, actor, stamp(0));
        db.prepare(
          "INSERT INTO payment_decisions(payment_id,actor_id,actor_role,action,previous_status,new_status,decided_at) VALUES(?,'owner','admin','restore','deleted','pending',?)",
        ).run(id, stamp(4));
      }
    } else {
      ins.run(id, method, name, amount, date, 'accepted', null, null, null, '@wallet', date, 'Taylor', i);
      if (i < n * 0.92)
        histories[method].push({
          id,
          name,
          amountCents: amount,
          timestamp: date,
          acceptedAt: date,
          acceptedBy: 'Taylor',
          acceptedById: 'early',
        });
    }
  }
  for (const [method, incoming] of Object.entries(histories)) {
    const id = 'SET-' + method,
      createdAt = stamp(n),
      netCents = incoming.length * 12550;
    db.prepare(
      "INSERT INTO demo_settlements(id,method,created_at,admin,record_json) VALUES(?,?,?,'Owner',?)",
    ).run(
      id,
      method,
      createdAt,
      JSON.stringify({
        id,
        method,
        createdAt,
        admin: 'Owner',
        incoming,
        cashouts: [],
        incomingCents: netCents,
        outgoingCents: 0,
        netCents,
        remainingCents: 0,
        newCutoffPaymentId: incoming.at(-1).id,
        newCutoffOrder: Number(incoming.at(-1).id.slice(4)),
      }),
    );
  }
  db.exec('COMMIT');
  const admin = app.client();
  await admin.login(app.adminUsername, app.adminPassword);
  return { app, admin, db };
}
module.exports = { fixture };
