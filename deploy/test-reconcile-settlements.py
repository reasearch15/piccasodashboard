import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('reconcile', Path(__file__).with_name('reconcile-settlements.py'))
reconciliation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reconciliation)


def fixture(db, method):
    db.executescript("""
        CREATE TABLE demo_meta (key, value);
        INSERT INTO demo_meta VALUES ('ledger_kind', 'production');
        CREATE TABLE demo_payments (id, method, status, accept_order, accepted_at, amount_cents);
        CREATE TABLE demo_cashouts (id, method, status, completed_at, amount_cents, settlement_id, is_test);
        CREATE TABLE demo_settlements (seq, id, method, created_at, record_json);
    """)
    def stamp(hour):
        return f'2026-12-01T{hour:02d}:00:00.000Z'
    def incoming(n):
        return dict(id=f'p{n}', amountCents=1000, acceptedAt=stamp(n * 2))
    def outgoing(key, hour):
        return dict(id=key, amountCents=100, completedAt=stamp(hour))
    for n in (1, 2):
        p = incoming(n)
        db.execute('INSERT INTO demo_payments VALUES (?, ?, ?, ?, ?, ?)',
                   (p['id'], method, 'accepted', n, p['acceptedAt'], 1000))
    first = [outgoing('before', 1), outgoing('exact', 2), outgoing('move', 3), outgoing('running', 5)]
    for o in first:
        db.execute('INSERT INTO demo_cashouts VALUES (?, ?, ?, ?, ?, ?, ?)',
                   (o['id'], method, 'done', o['completedAt'], 100, 's1', 0))
    for n in (1, 2):
        r = dict(id=f's{n}', method=method, createdAt=stamp(5 + n),
                 previousCutoffPaymentId='p1' if n == 2 else None, newCutoffPaymentId=f'p{n}', newCutoffOrder=n,
                 incoming=[incoming(n)], cashouts=first if n == 1 else [],
                 incomingCents=1000, outgoingCents=400 if n == 1 else 0,
                 netCents=600 if n == 1 else 1000, remainingCents=1000 if n == 1 else 0)
        db.execute('INSERT INTO demo_settlements VALUES (?, ?, ?, ?, ?)', (n, r['id'], method, r['createdAt'], json.dumps(r)))
    db.commit()


class ReconciliationTests(unittest.TestCase):
    def test_reassignment_and_idempotency_for_each_method(self):
        for method in reconciliation.METHODS:
            with self.subTest(method=method), sqlite3.connect(':memory:') as db:
                fixture(db, method)
                planned = reconciliation.reconcile(db)
                self.assertEqual([(m['id'], m['original'], m['corrected']) for m in planned['moved']],
                                 [('move', 's1', 's2'), ('running', 's1', None)])
                self.assertEqual(reconciliation.reconcile(db, True), planned)
                self.assertEqual(reconciliation.reconcile(db, True)['moved'], [])
                self.assertEqual(planned['methods'][method]['after']['running'], [0, 100, -100])
                self.assertEqual(db.execute('SELECT COUNT(*) FROM settlement_reconciliation_audit').fetchone()[0], 1)

    def test_invalid_records_and_write_failure_leave_original_ledger(self):
        with sqlite3.connect(':memory:') as db:
            fixture(db, 'Venmo')
            db.execute("UPDATE demo_cashouts SET completed_at = NULL WHERE id = 'running'")
            db.commit()
            with self.assertRaisesRegex(ValueError, 'Invalid timestamp'):
                reconciliation.reconcile(db, True)
            db.execute("UPDATE demo_cashouts SET completed_at = '2026-12-01T05:00:00.000Z' WHERE id = 'running'")
            db.executescript("""CREATE TRIGGER prevent_write BEFORE UPDATE ON demo_cashouts
                                 BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;""")
            with self.assertRaisesRegex(sqlite3.IntegrityError, 'simulated failure'):
                reconciliation.reconcile(db, True)
            self.assertEqual(len(reconciliation.reconcile(db)['moved']), 2)
            self.assertIsNone(db.execute("SELECT name FROM sqlite_master WHERE name = 'settlement_reconciliation_audit'").fetchone())

    def test_reconciliation_cannot_race_a_writer(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'ledger.db'
            first = sqlite3.connect(path)
            second = sqlite3.connect(path, timeout=0)
            try:
                fixture(first, 'Chime')
                first.execute('BEGIN IMMEDIATE')
                with self.assertRaisesRegex(sqlite3.OperationalError, 'locked'):
                    reconciliation.reconcile(second, True)
                first.rollback()
                self.assertEqual(len(reconciliation.reconcile(second, True)['moved']), 2)
            finally:
                second.close()
                first.close()


if __name__ == '__main__':
    unittest.main()
