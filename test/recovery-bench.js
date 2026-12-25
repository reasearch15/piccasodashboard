'use strict';
// Run explicitly with node --expose-gc test/recovery-bench.js <size>. Disposable data only.
const { fixture } = require('./recovery-fixture');
const { Client } = require('./helpers');
const { recoveryReader } = require('../server/recovery');
const { setTimeout: wait } = require('node:timers/promises');
const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
async function bench(n) {
  const { app, admin, db } = await fixture(n);
  try {
    const report = {
      n,
      bytes:
        db.prepare('PRAGMA page_count').get().page_count * db.prepare('PRAGMA page_size').get().page_size,
    };
    const plans = new Set();
    const direct = recoveryReader({
      function() {},
      exec: (sql) => db.exec(sql),
      prepare(sql) {
        if (n === 3761)
          for (const row of db
            .prepare('EXPLAIN QUERY PLAN ' + sql)
            .all(...Array(sql.split('?').length - 1).fill(1)))
            plans.add(row.detail);
        return db.prepare(sql);
      },
    });
    const get = (path) => async () => {
      const response = await admin.get(path);
      if (response.status !== 200) throw Error('HTTP ' + response.status);
      return Buffer.byteLength(response.text);
    };
    async function run(name, fn, reps = 3) {
      global.gc?.();
      const timings = [],
        cpu = [],
        lag = [],
        memory = [];
      let size;
      for (let i = 0; i < reps; i++) {
        Client.transcript.length = 0;
        const before = process.memoryUsage().rss;
        let max = 0,
          last = performance.now();
        const timer = setInterval(() => {
          const now = performance.now();
          max = Math.max(max, now - last - 2);
          last = now;
        }, 2);
        const c = process.cpuUsage(),
          t = performance.now();
        size = await fn();
        const elapsed = (size.done || performance.now()) - t,
          u = process.cpuUsage(c);
        if (size.done) size = 204;
        await wait(6);
        clearInterval(timer);
        timings.push(elapsed);
        cpu.push((u.system + u.user) / 1000);
        lag.push(max);
        memory.push((process.memoryUsage().rss - before) / 1048576);
      }
      report[name] = [median(timings), size, median(cpu), median(lag), Math.max(...memory)].map(
        (x) => +x.toFixed(2),
      );
    }
    await run('first', get('/api/trash'));
    await run('sql', () => direct(new URLSearchParams('q=cod')).total);
    await run('search', get('/api/trash?q=cod'));
    await run('common', get('/api/trash?q=e'));
    const pending = app.ledger.createIncomingPayment.bind(app.ledger);
    for (const concurrent of [false, true]) {
      let i = 0;
      await run(concurrent ? 'busyAccept' : 'accept', async () => {
        const id = pending({
          method: 'Venmo',
          name: 'Test',
          amountCents: 100,
          receivedAt: new Date().toISOString(),
          chatId: '10',
          messageId: ++i + (concurrent ? 10 : 0),
          parserVersion: 'test',
        });
        const search = concurrent ? get('/api/trash?q=cod')() : null;
        const r = await admin.post('/api/payments/' + (id.id || id) + '/accept');
        if (r.status !== 204) throw Error('accept ' + r.status);
        const done = performance.now();
        await search;
        return { done };
      });
    }
    if (n <= 50000)
      await run('old', () => {
        const explicit = app.ledger.explicitNotOurs();
        const payments = app.ledger
          .state()
          .payments.filter((p) => p.status === 'deleted')
          .map((p) => ({
            id: p.id,
            method: p.method,
            name: p.name,
            amountCents: p.amountCents,
            receivedAt: p.receivedAt,
            deletedAt: p.deletedAt,
            deletedById: p.deletedById,
            deletedBy: p.deletedBy,
            recipient: p.recipient,
            legacyDeleted: !explicit.has(JSON.stringify([p.id, p.deletedAt])),
          }));
        return Buffer.byteLength(JSON.stringify({ payments }));
      });
    if (n <= 10000) await run('payments', get('/api/payments'), 1);
    if (plans.size) report.plans = [...plans];
    console.log(JSON.stringify(report));
  } finally {
    await app.close();
  }
}
bench(Number(process.argv[2] || 3761));
