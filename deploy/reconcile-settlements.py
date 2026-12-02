"""Rebuild settlement OUT membership from the ledger. Dry run unless --apply."""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import sqlite3

METHODS = ('Chime', 'Venmo')
VERSION = 'settlement-out-cutoff-v1'
TIMESTAMP = re.compile(r'\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)')


def require(condition, message):
    if not condition:
        raise ValueError(message)


def time(value, record):
    require(isinstance(value, str) and TIMESTAMP.fullmatch(value), f'Invalid timestamp: {record}')
    return datetime.fromisoformat(value.replace('Z', '+00:00'))


def cents(items):
    return sum(row['amount_cents'] for row in items)


def balances(payments, cashouts, settled_in, settled_out):
    incoming = [row for key, row in payments.items() if key in settled_in]
    outgoing = [row for key, row in cashouts.items() if key in settled_out]
    running_in = [row for key, row in payments.items() if key not in settled_in]
    running_out = [row for key, row in cashouts.items() if key not in settled_out]
    settled = [cents(incoming), cents(outgoing)]
    running = [cents(running_in), cents(running_out)]
    total = [cents(payments.values()), cents(cashouts.values())]
    for pair in (total, settled, running):
        pair.append(pair[0] - pair[1])
    require(total == [a + b for a, b in zip(settled, running)], 'Accounting identities failed')
    return dict(total=total, settled=settled, running=running)


def reconcile(db, apply=False):
    db.row_factory = sqlite3.Row
    db.execute('BEGIN IMMEDIATE' if apply else 'BEGIN')
    try:
        report = rebuild(db, apply)
        require(db.execute('PRAGMA integrity_check').fetchone()[0] == 'ok', 'SQLite integrity check failed')
        db.commit()
        return report
    except BaseException:
        db.rollback()
        raise


def rebuild(db, apply):
    kind = db.execute("SELECT value FROM demo_meta WHERE key = 'ledger_kind'").fetchone()
    require(kind and kind[0] == 'production', 'Expected a production ledger')
    payments = {r['id']: r for r in db.execute("SELECT * FROM demo_payments WHERE status = 'accepted'")}
    cashouts = {r['id']: r for r in db.execute("SELECT * FROM demo_cashouts WHERE status = 'done' AND is_test = 0")}
    times_in = {key: time(r['accepted_at'], key) for key, r in payments.items()}
    times_out = {key: time(r['completed_at'], key) for key, r in cashouts.items()}
    orders = [r['accept_order'] for r in payments.values()]
    require(all(isinstance(order, int) and order > 0 for order in orders) and len(set(orders)) == len(orders),
            'Missing or duplicate accepted payment order')
    require(all(r['method'] in METHODS and isinstance(r['amount_cents'], int) and r['amount_cents'] > 0
                for r in [*payments.values(), *cashouts.values()]), 'Unexpected method or amount')
    invalid_link = db.execute("SELECT id FROM demo_cashouts WHERE settlement_id IS NOT NULL AND (status != 'done' OR is_test != 0)").fetchone()
    require(not invalid_link, f'Ineligible linked OUT: {invalid_link[0] if invalid_link else ""}')

    original = {}
    corrected = {}
    prior = {}
    old_links = {}
    new_links = {}
    in_ids = set()
    snapshot_out = {}
    before_prior_net = dict.fromkeys(METHODS, 0)
    after_prior_net = dict.fromkeys(METHODS, 0)
    previous_time = {}
    for sid, method, created_at, raw in db.execute(
            'SELECT id, method, created_at, record_json FROM demo_settlements ORDER BY seq'):
        r = json.loads(raw)
        at = time(created_at, sid)
        require(method in METHODS and (r['id'], r['method'], time(r['createdAt'], sid)) == (sid, method, at)
                and (method not in previous_time or previous_time[method] <= at), f'Invalid settlement order or header: {sid}')
        previous_time[method] = at
        prev_id, prev_order = prior.get(method, (None, 0))
        selected = r['newCutoffPaymentId']
        order = r['newCutoffOrder']
        require(r['previousCutoffPaymentId'] == prev_id and selected in payments and order > prev_order
                and payments[selected]['accept_order'] == order and times_in[selected] <= at,
                f'Invalid cutoff chain: {sid}')
        expected = sorted((p for p in payments.values() if p['method'] == method
                           and prev_order < p['accept_order'] <= order), key=lambda p: p['accept_order'])
        require([x['id'] for x in r['incoming']] == [p['id'] for p in expected] and selected in {p['id'] for p in expected},
                f'IN membership does not reconstruct: {sid}')
        for item, payment in zip(r['incoming'], expected):
            key = item['id']
            require(key not in in_ids and item['amountCents'] == payment['amount_cents']
                    and time(item.get('acceptedAt'), key) == times_in[key] <= at, f'IN snapshot mismatch: {key}')
            in_ids.add(key)
        old_out = 0
        for item in r['cashouts']:
            key = item['id']
            require(key in cashouts and key not in old_links, f'Missing or duplicate OUT membership: {key}')
            row = cashouts[key]
            require(row['settlement_id'] == sid and row['method'] == method
                    and item['amountCents'] == row['amount_cents']
                    and time(item.get('completedAt'), key) == times_out[key] <= at, f'OUT snapshot or link mismatch: {key}')
            snapshot_out[key] = item
            old_links[key] = sid
            old_out += row['amount_cents']
        inc = cents(expected)
        running_at_commit = cents(p for key, p in payments.items() if p['method'] == method and times_in[key] <= at)
        running_at_commit -= cents(o for key, o in cashouts.items() if o['method'] == method and times_out[key] <= at)
        require([inc, old_out, inc - old_out, running_at_commit - before_prior_net[method] - (inc - old_out)]
                == [r['incomingCents'], r['outgoingCents'], r['netCents'], r['remainingCents']],
                f'Original totals do not reconstruct: {sid}')
        before_prior_net[method] += r['netCents']
        eligible = sorted((key for key, o in cashouts.items() if o['method'] == method and key not in new_links
                           and times_out[key] <= times_in[selected]), key=lambda key: (times_out[key], key))
        new_links.update(dict.fromkeys(eligible, sid))
        out = cents(cashouts[key] for key in eligible)
        require(inc >= out, f'Corrected settlement would be negative: {sid}')
        after_prior_net[method] += inc - out
        original[sid] = r
        corrected[sid] = {**r, 'cashouts': eligible, 'outgoingCents': out, 'netCents': inc - out,
                          'remainingCents': running_at_commit - after_prior_net[method]}
        prior[method] = (selected, order)
    for key, row in cashouts.items():
        require(row['settlement_id'] == old_links.get(key), f'Orphaned OUT link: {key}')
    for r in corrected.values():
        items = []
        for key in r['cashouts']:
            row = cashouts[key]
            items.append(snapshot_out.get(key) or dict(
                id=key, name=row['name'], amountCents=row['amount_cents'], timestamp=row['created_at'],
                completedAt=row['completed_at'], requestedById=row['created_by_id'],
                requestedBy=(row['created_by'] or 'Unknown') if row['created_by_id'] else 'Unknown'))
        # Retain the existing member order where membership is unchanged.
        old = original[r['id']]['cashouts']
        r['cashouts'] = old if {x['id'] for x in old} == {x['id'] for x in items} else items

    moved = [dict(id=key, method=row['method'], amountCents=row['amount_cents'], completedAt=row['completed_at'],
                  original=old_links.get(key), corrected=new_links.get(key))
             for key, row in cashouts.items() if old_links.get(key) != new_links.get(key)]
    require({key for key in cashouts if new_links.get(key)} == {x['id'] for r in corrected.values() for x in r['cashouts']},
            'Corrected membership does not match links')
    methods = {}
    for method in METHODS:
        ps = {key: row for key, row in payments.items() if row['method'] == method}
        os = {key: row for key, row in cashouts.items() if row['method'] == method}
        methods[method] = dict(before=balances(ps, os, in_ids, old_links), after=balances(ps, os, in_ids, new_links))
        require(methods[method]['after']['settled'][2] == after_prior_net[method], f'Historical net mismatch: {method}')
    fields = ('incomingCents', 'outgoingCents', 'netCents', 'remainingCents')
    report = dict(methods=methods, moved=moved, externalTransfers="Unverified; the ledger has no external settlement transfer records.", settlements=[
        dict(id=sid, date=r['createdAt'], method=r['method'], cutoff=next(
            x['acceptedAt'] for x in r['incoming'] if x['id'] == r['newCutoffPaymentId']),
            before={k: r[k] for k in fields}, after={k: corrected[sid][k] for k in fields})
        for sid, r in original.items()])
    if apply and moved:
        db.execute('CREATE TABLE IF NOT EXISTS settlement_reconciliation_audit '
                   '(version TEXT PRIMARY KEY, applied_at TEXT NOT NULL, evidence_json TEXT NOT NULL)')
        db.execute('INSERT INTO settlement_reconciliation_audit VALUES (?, ?, ?)',
                   (VERSION, datetime.now(timezone.utc).isoformat(), json.dumps(dict(report=report, original=original, corrected=corrected))))
        for sid, r in corrected.items():
            if r != original[sid]:
                db.execute('UPDATE demo_settlements SET record_json = ? WHERE id = ?', (json.dumps(r), sid))
        for move in moved:
            db.execute('UPDATE demo_cashouts SET settlement_id = ? WHERE id = ?', (move['corrected'], move['id']))
        require(not rebuild(db, False)['moved'], 'Reconciliation is not idempotent')
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('database', type=Path)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    mode = 'rw' if args.apply else 'ro'
    db = sqlite3.connect(args.database.resolve().as_uri() + '?mode=' + mode, uri=True)
    try:
        print(json.dumps(reconcile(db, args.apply), indent=2))
    finally:
        db.close()


if __name__ == '__main__':
    main()
