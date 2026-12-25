'use strict';

const fold = (value) => value.normalize('NFC').toUpperCase().normalize('NFC');
const actor = "COALESCE(NULLIF(deleted_by_id,''),NULLIF(deleted_by,''),'Unknown')";
const time = "COALESCE(deleted_at,'')";
const allowed = new Set(['q', 'actor', 'method', 'date', 'start', 'end', 'limit', 'cursor']);

function check(ok) {
  if (!ok) throw Object.assign(new Error('Invalid Not Ours filters or cursor.'), { status: 400 });
}

function filters(params) {
  for (const [k, v] of params) check(allowed.has(k) && params.getAll(k).length === 1 && !v.includes('\0'));
  const {
    q = '',
    actor: staff = '',
    method = '',
    date = '',
    start,
    end,
    limit = '50',
    cursor,
  } = Object.fromEntries(params);
  check(/^[1-9]\d{0,2}$/.test(limit) && Number(limit) <= 100);
  check(staff.length <= 256 && ['', 'Venmo', 'Chime'].includes(method) && [...q].length <= 100);
  const where = ["status='deleted'"],
    args = [];
  if (staff) {
    where.push(actor + '=?');
    args.push(staff);
  }
  if (method) {
    where.push('method=?');
    args.push(method);
  }
  // Browser sends both midnight instants: the offsets may differ on DST boundaries.
  if (date) {
    const day = Date.parse(date + 'T00:00:00Z');
    check(
      /^\d{4}-\d\d-\d\d$/.test(date) && Number.isFinite(day) && new Date(day).toISOString().startsWith(date),
    );
    const from = start === undefined ? day : Date.parse(start);
    const until = end === undefined ? day + 86400000 : Date.parse(end);
    check(
      (start === undefined) === (end === undefined) &&
        Math.abs(from - day) <= 50400000 &&
        Math.abs(until - day - 86400000) <= 50400000 &&
        until - from >= 72000000 &&
        until - from <= 100800000,
    );
    where.push('julianday(deleted_at)>=julianday(?) AND julianday(deleted_at)<julianday(?)');
    args.push(new Date(from).toISOString(), new Date(until).toISOString());
  } else check(start === undefined && end === undefined);
  const term = fold(q.trim());
  if (term) {
    const money = /^\$?(\d+)(?:\.(\d{1,2}))?$/.exec(term);
    const cents = money && Number(money[1] + (money[2] || '').padEnd(2, '0'));
    where.push('(amount_cents=? OR recovery_matches(?,name,recipient_tag,id,deleted_by,method))');
    args.push(Number.isSafeInteger(cents) ? cents : -1, term);
  }
  const after = [];
  if (cursor !== undefined) {
    check(/^[\w-]{1,1024}$/.test(cursor));
    let key;
    try {
      key = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    } catch {
      check(false);
    }
    check(
      Array.isArray(key) &&
        key.length === 2 &&
        key.every((x) => typeof x === 'string' && !x.includes('\0')) &&
        (!key[0] || Number.isFinite(Date.parse(key[0]))) &&
        key[1].length > 0,
    );
    after.push(key[0], key[0], key[1]);
  }
  return { where: where.join(' AND '), args, after, limit: Number(limit) };
}

function recoveryReader(db) {
  db.function('recovery_matches', { deterministic: true, varargs: true }, (term, ...values) =>
    Number(values.some((value) => value != null && fold(value).includes(term))),
  );
  return (params) => {
    const { where, args, after, limit } = filters(params);
    const seek = after.length ? ' AND (' + time + '<? OR (' + time + '=? AND id>?))' : '';
    // One short read snapshot, including the independent actor list and full count.
    db.exec('BEGIN');
    try {
      const actors = db
        .prepare(
          'SELECT ' +
            actor +
            " AS id, COALESCE(MAX(deleted_by),'Unknown') AS name FROM demo_payments WHERE status='deleted' GROUP BY 1 ORDER BY name,1",
        )
        .all();
      const { total } = db.prepare('SELECT count(*) AS total FROM demo_payments WHERE ' + where).get(...args);
      const payments = db
        .prepare(
          'SELECT id,method,name,amount_cents AS amountCents,received_at AS receivedAt,deleted_at AS deletedAt,' +
            'deleted_by_id AS deletedById,deleted_by AS deletedBy,recipient_tag AS recipient,' +
            "NOT EXISTS (SELECT 1 FROM payment_decisions d WHERE d.payment_id=p.id AND d.action='not_ours' AND d.decided_at=p.deleted_at) AS legacyDeleted " +
            'FROM demo_payments p WHERE ' +
            where +
            seek +
            ' ORDER BY ' +
            time +
            ' DESC,id LIMIT ?',
        )
        .all(...args, ...after, limit + 1);
      const more = payments.length > limit;
      if (more) payments.pop();
      for (const p of payments) p.legacyDeleted = Boolean(p.legacyDeleted);
      const last = payments.at(-1);
      const nextCursor = more
        ? Buffer.from(JSON.stringify([last.deletedAt || '', last.id])).toString('base64url')
        : null;
      return { payments, total, actors, nextCursor };
    } finally {
      db.exec('ROLLBACK');
    }
  };
}

module.exports = { recoveryReader };
