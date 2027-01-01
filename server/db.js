'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

// Real accounts and sessions. Kept in its own file so it can later sit beside a
// production ledger without ever sharing tables with demo transactions.
const AUTH_MIGRATIONS = [
  `CREATE TABLE users (
     id TEXT PRIMARY KEY,
     username TEXT NOT NULL UNIQUE COLLATE NOCASE,
     role TEXT NOT NULL CHECK (role IN ('admin', 'staff')),
     password_hash TEXT NOT NULL,
     disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
     created_at TEXT NOT NULL,
     created_by_id TEXT,
     updated_at TEXT NOT NULL,
     password_changed_at TEXT NOT NULL
   );
   CREATE TABLE sessions (
     token_hash TEXT PRIMARY KEY,
     user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     csrf_token TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     last_seen_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL
   );
   CREATE INDEX sessions_user_id ON sessions(user_id);
   CREATE TABLE audit_log (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     at TEXT NOT NULL,
     actor_id TEXT,
     actor_username TEXT,
     action TEXT NOT NULL,
     target_id TEXT,
     target_username TEXT
   );`,
  // v2: isolated shadow intake. Keep migrations self-contained for deploy.sh.
  `
CREATE TABLE gmail_accounts (
 id TEXT PRIMARY KEY, nickname TEXT NOT NULL, email TEXT UNIQUE COLLATE NOCASE, mailbox_key TEXT UNIQUE NOT NULL,
 enabled INTEGER NOT NULL, cashin INTEGER NOT NULL, cashout INTEGER NOT NULL,
 start_at INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1, removed_at INTEGER,
 health TEXT NOT NULL DEFAULT 'connected', last_success INTEGER, last_error TEXT,
 failures INTEGER NOT NULL DEFAULT 0, due INTEGER, lease TEXT, expires INTEGER,
 validity TEXT, checkpoint INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX gmail_due ON gmail_accounts(enabled,due);
CREATE TABLE gmail_credentials (
 account_id TEXT PRIMARY KEY REFERENCES gmail_accounts(id),
 nonce BLOB NOT NULL, tag BLOB NOT NULL, encrypted BLOB NOT NULL
);
CREATE TABLE gmail_messages (
 account_id TEXT NOT NULL REFERENCES gmail_accounts(id),
 message_id TEXT NOT NULL, folder TEXT NOT NULL, validity TEXT NOT NULL, uid INTEGER NOT NULL,
 received_at INTEGER NOT NULL, detected_at INTEGER NOT NULL,
 outcome TEXT NOT NULL, candidate TEXT,
 PRIMARY KEY(account_id,message_id), UNIQUE(account_id,folder,validity,uid)
);
`,
  // v3: shadow verification. No changes to Gmail accounts or ledger records.
  `CREATE TABLE gmail_key_cache (
     name TEXT PRIMARY KEY, record TEXT, fingerprint TEXT, state TEXT NOT NULL, expires INTEGER NOT NULL,
     generation TEXT, lease TEXT, lease_until INTEGER, touched INTEGER NOT NULL
   );
   CREATE TABLE gmail_key_revocations (fingerprint TEXT PRIMARY KEY, revoked_at INTEGER NOT NULL);
   CREATE TABLE gmail_key_health (
     id INTEGER PRIMARY KEY CHECK(id=1), last_refresh INTEGER, last_recovery INTEGER,
     discoveries INTEGER DEFAULT 0, failures INTEGER DEFAULT 0, last_failure TEXT,
     window_start INTEGER DEFAULT 0, requests INTEGER DEFAULT 0
   );
   ALTER TABLE gmail_messages ADD COLUMN verification_reason TEXT;
   CREATE TABLE gmail_quarantine (
     account_id TEXT NOT NULL, message_id TEXT NOT NULL, reason TEXT NOT NULL,
     nonce BLOB NOT NULL, tag BLOB NOT NULL, ciphertext BLOB NOT NULL,
     cashin INTEGER NOT NULL, cashout INTEGER NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL, expires INTEGER NOT NULL,
     lease TEXT, lease_until INTEGER,
     PRIMARY KEY(account_id,message_id),
     FOREIGN KEY(account_id,message_id) REFERENCES gmail_messages(account_id,message_id)
   );
   CREATE INDEX gmail_quarantine_due ON gmail_quarantine(due);
   CREATE INDEX gmail_verification_outcome ON gmail_messages(outcome);`,
  // v4: virtual metadata projections, indexed for read-only activity pages.
  `ALTER TABLE gmail_messages ADD COLUMN activity_class TEXT GENERATED ALWAYS AS (
     CASE WHEN outcome='shadow' AND json_valid(candidate) THEN
       CASE json_extract(candidate,'$.direction') WHEN 'cashin' THEN 'cashin' WHEN 'cashout' THEN 'cashout' ELSE 'unsupported' END
       WHEN outcome='request' THEN 'request' WHEN outcome='quarantine' THEN 'quarantine'
       WHEN outcome IN ('suspicious','oversize','malformed') THEN 'rejected' ELSE 'unsupported' END
   ) VIRTUAL;
   ALTER TABLE gmail_messages ADD COLUMN activity_customer TEXT COLLATE NOCASE GENERATED ALWAYS AS (
     CASE WHEN activity_class IN ('cashin','cashout') THEN substr(trim(json_extract(candidate,
       CASE activity_class WHEN 'cashin' THEN '$.sender' ELSE '$.recipient' END)),1,80) END
   ) VIRTUAL;
   ALTER TABLE gmail_messages ADD COLUMN activity_first TEXT COLLATE NOCASE GENERATED ALWAYS AS (
     substr(activity_customer,1,instr(activity_customer || ' ',' ')-1)
   ) VIRTUAL;
   CREATE INDEX gmail_log_time ON gmail_messages(received_at);
   CREATE INDEX gmail_log_class ON gmail_messages(activity_class,received_at);
   CREATE INDEX gmail_log_account ON gmail_messages(account_id,received_at);
   CREATE INDEX gmail_log_customer ON gmail_messages(activity_customer,received_at) WHERE activity_customer IS NOT NULL;
   CREATE INDEX gmail_log_first ON gmail_messages(activity_first,received_at) WHERE activity_first IS NOT NULL;`,
  // v5: forward-only intake sequence, no historical backfill or financial data.
  `CREATE TABLE gmail_cashin_ready (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     account_id TEXT NOT NULL, message_id TEXT NOT NULL,
     UNIQUE(account_id,message_id),
     FOREIGN KEY(account_id,message_id) REFERENCES gmail_messages(account_id,message_id)
   );`,
  `CREATE TABLE gmail_worker_health (singleton INTEGER PRIMARY KEY CHECK(singleton=1), heartbeat INTEGER NOT NULL);`,
  `CREATE INDEX gmail_recent_intake ON gmail_messages(account_id,detected_at);
   CREATE INDEX gmail_recent_ready ON gmail_cashin_ready(account_id,seq);
   CREATE TABLE gmail_recovery_audit (
     account_id TEXT NOT NULL, message_id TEXT NOT NULL, manifest TEXT NOT NULL,
     prior_outcome TEXT NOT NULL, prior_reason TEXT, actor_id TEXT NOT NULL,
     applied_at INTEGER NOT NULL, direction TEXT NOT NULL, amount_cents INTEGER NOT NULL,
     PRIMARY KEY(account_id,message_id),
     FOREIGN KEY(account_id,message_id) REFERENCES gmail_messages(account_id,message_id)
   );
   CREATE INDEX gmail_recovery_manifest ON gmail_recovery_audit(manifest);`,
  `CREATE TABLE gmail_clock_health (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), checked INTEGER NOT NULL,
    reason TEXT, incident_at INTEGER, incident_reason TEXT, interval_seconds INTEGER NOT NULL
   );
   CREATE INDEX gmail_account_outcomes ON gmail_messages(account_id,outcome,detected_at);`,
  `CREATE TABLE gmail_audit_pulse(singleton INTEGER PRIMARY KEY CHECK(singleton=1),heartbeat INTEGER NOT NULL);
   CREATE TABLE gmail_audit_jobs(
     account_id TEXT REFERENCES gmail_accounts(id),kind TEXT CHECK(kind IN ('rolling','extended')),
     version INTEGER NOT NULL, due INTEGER NOT NULL DEFAULT 0, attempted INTEGER NOT NULL DEFAULT 0,
     lease TEXT, until_at INTEGER, progress TEXT, previous TEXT, epochs TEXT NOT NULL DEFAULT '{}',
     last_success INTEGER, last_step INTEGER, changed_at INTEGER, failures INTEGER DEFAULT 0, error TEXT,
     PRIMARY KEY(account_id,kind)
   );
   CREATE INDEX gmail_audit_due ON gmail_audit_jobs(due,attempted);
   CREATE TABLE gmail_audit_hits(
     account_id TEXT,kind TEXT,scan TEXT,message_id TEXT,folder TEXT,validity TEXT,uid INTEGER,
     received_at INTEGER,classification TEXT,reason TEXT,
     PRIMARY KEY(account_id,kind,scan,message_id)
   );
   CREATE TABLE gmail_audit_gaps(
     account_id TEXT REFERENCES gmail_accounts(id),message_id TEXT,folder TEXT,validity TEXT,uid INTEGER,
     received_at INTEGER,classification TEXT,reason TEXT,confirmed_at INTEGER,last_seen INTEGER,
     PRIMARY KEY(account_id,message_id)
   );`,
];

// Simulated transactions only. Every table is prefixed demo_ and the file is
// named demo-ledger.db so nothing here can be mistaken for real records.
const LEDGER_MIGRATIONS = [
  `CREATE TABLE demo_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE demo_payments (
     id TEXT PRIMARY KEY,
     method TEXT NOT NULL CHECK (method IN ('Venmo', 'Chime')),
     name TEXT NOT NULL,
     amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
     status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'deleted')),
     received_at TEXT NOT NULL,
     accepted_at TEXT,
     accepted_by_id TEXT,
     accepted_by TEXT,
     accept_order INTEGER,
     deleted_at TEXT,
     deleted_by_id TEXT,
     deleted_by TEXT,
     restored_at TEXT,
     restored_by_id TEXT,
     restored_by TEXT
   );
   CREATE TABLE demo_cashouts (
     id TEXT PRIMARY KEY,
     method TEXT NOT NULL CHECK (method IN ('Venmo', 'Chime')),
     name TEXT NOT NULL,
     amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
     status TEXT NOT NULL CHECK (status IN ('pending', 'done', 'cancelled')),
     created_at TEXT NOT NULL,
     created_by_id TEXT,
     created_by TEXT,
     completed_at TEXT,
     completed_by_id TEXT,
     completed_by TEXT,
     cancelled_at TEXT,
     cancelled_by_id TEXT,
     cancelled_by TEXT,
     settlement_id TEXT
   );
   CREATE TABLE demo_settlements (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     id TEXT NOT NULL UNIQUE,
     method TEXT NOT NULL,
     created_at TEXT NOT NULL,
     admin_id TEXT,
     admin TEXT NOT NULL,
     record_json TEXT NOT NULL
   );`,
  // v2: Telegram source tracking, cash-out delivery outbox, Telegram audit.
  // Existing rows keep their values; new columns default to "not Telegram".
  `ALTER TABLE demo_payments ADD COLUMN source TEXT NOT NULL DEFAULT 'demo';
   ALTER TABLE demo_payments ADD COLUMN source_chat_id TEXT;
   ALTER TABLE demo_payments ADD COLUMN source_message_id INTEGER;
   ALTER TABLE demo_payments ADD COLUMN parser_version TEXT;
   ALTER TABLE demo_payments ADD COLUMN created_at TEXT;
   CREATE UNIQUE INDEX demo_payments_source ON demo_payments(source_chat_id, source_message_id) WHERE source_chat_id IS NOT NULL;
   ALTER TABLE demo_cashouts ADD COLUMN request_no INTEGER;
   ALTER TABLE demo_cashouts ADD COLUMN delivery_status TEXT NOT NULL DEFAULT 'not_required'
     CHECK (delivery_status IN ('not_required', 'queued', 'sending', 'retrying', 'sent', 'failed', 'skipped'));
   ALTER TABLE demo_cashouts ADD COLUMN delivery_attempts INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE demo_cashouts ADD COLUMN delivery_next_at INTEGER;
   ALTER TABLE demo_cashouts ADD COLUMN delivery_last_error TEXT;
   ALTER TABLE demo_cashouts ADD COLUMN delivered_at TEXT;
   ALTER TABLE demo_cashouts ADD COLUMN telegram_chat_id TEXT;
   ALTER TABLE demo_cashouts ADD COLUMN telegram_message_id INTEGER;
   ALTER TABLE demo_cashouts ADD COLUMN callback_token TEXT;
   ALTER TABLE demo_cashouts ADD COLUMN message_sync_needed INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE demo_cashouts ADD COLUMN message_sync_attempts INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE demo_cashouts ADD COLUMN message_sync_next_at INTEGER;
   ALTER TABLE demo_cashouts ADD COLUMN completed_via TEXT;
   ALTER TABLE demo_cashouts ADD COLUMN completed_by_telegram_id TEXT;
   CREATE UNIQUE INDEX demo_cashouts_callback ON demo_cashouts(callback_token) WHERE callback_token IS NOT NULL;
   CREATE UNIQUE INDEX demo_cashouts_request_no ON demo_cashouts(request_no) WHERE request_no IS NOT NULL;
   CREATE TABLE telegram_events (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     at TEXT NOT NULL,
     update_id INTEGER,
     kind TEXT NOT NULL,
     outcome TEXT NOT NULL,
     chat_id TEXT,
     message_id INTEGER,
     telegram_user_id TEXT,
     ref_id TEXT,
     detail TEXT
   );
   CREATE TABLE telegram_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
  // v3: Admin Attention events. Review items only; never part of any total.
  `CREATE TABLE attention_events (
     id TEXT PRIMARY KEY,
     method TEXT NOT NULL CHECK (method IN ('Venmo', 'Chime')),
     event_type TEXT NOT NULL CHECK (event_type IN ('total_in_adjustment', 'total_out_adjustment', 'unrecognized_financial')),
     amount_cents INTEGER,
     reason TEXT,
     original_text TEXT NOT NULL,
     message_at TEXT NOT NULL,
     source_chat_id TEXT NOT NULL,
     source_message_id INTEGER NOT NULL,
     parser_version TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ignored')),
     created_at TEXT NOT NULL,
     ignored_at TEXT,
     ignored_by_id TEXT,
     ignored_by TEXT,
     UNIQUE (source_chat_id, source_message_id)
   );`,
  // v4: recipient identifier from real Chime messages (e.g. Kristen-Huey-1).
  `ALTER TABLE demo_payments ADD COLUMN recipient_tag TEXT;`,
  // v5: removal of a cancelled request's Telegram message, tracked separately
  // from the financial status so a Telegram failure can never change money.
  `ALTER TABLE demo_cashouts ADD COLUMN telegram_delete_status TEXT NOT NULL DEFAULT 'none'
     CHECK (telegram_delete_status IN ('none', 'pending', 'deleted', 'already_absent', 'failed'));
   ALTER TABLE demo_cashouts ADD COLUMN telegram_delete_attempts INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE demo_cashouts ADD COLUMN telegram_delete_next_at INTEGER;
   ALTER TABLE demo_cashouts ADD COLUMN telegram_deleted_at TEXT;
   ALTER TABLE demo_cashouts ADD COLUMN telegram_delete_error TEXT;`,
  // v6: explicitly marked $0.00 TEST cash-outs. SQLite cannot change a CHECK
  // constraint in place, so the table is rebuilt once: every row and column is
  // copied unchanged, and the indexes are recreated. Real cash-outs keep the
  // strict "amount > 0" rule; only is_test = 1 rows may (and must) be $0.00.
  `CREATE TABLE demo_cashouts_v6 (
     id TEXT PRIMARY KEY,
     method TEXT NOT NULL CHECK (method IN ('Venmo', 'Chime')),
     name TEXT NOT NULL,
     amount_cents INTEGER NOT NULL,
     status TEXT NOT NULL CHECK (status IN ('pending', 'done', 'cancelled')),
     created_at TEXT NOT NULL,
     created_by_id TEXT,
     created_by TEXT,
     completed_at TEXT,
     completed_by_id TEXT,
     completed_by TEXT,
     cancelled_at TEXT,
     cancelled_by_id TEXT,
     cancelled_by TEXT,
     settlement_id TEXT,
     request_no INTEGER,
     delivery_status TEXT NOT NULL DEFAULT 'not_required'
       CHECK (delivery_status IN ('not_required', 'queued', 'sending', 'retrying', 'sent', 'failed', 'skipped')),
     delivery_attempts INTEGER NOT NULL DEFAULT 0,
     delivery_next_at INTEGER,
     delivery_last_error TEXT,
     delivered_at TEXT,
     telegram_chat_id TEXT,
     telegram_message_id INTEGER,
     callback_token TEXT,
     message_sync_needed INTEGER NOT NULL DEFAULT 0,
     message_sync_attempts INTEGER NOT NULL DEFAULT 0,
     message_sync_next_at INTEGER,
     completed_via TEXT,
     completed_by_telegram_id TEXT,
     telegram_delete_status TEXT NOT NULL DEFAULT 'none'
       CHECK (telegram_delete_status IN ('none', 'pending', 'deleted', 'already_absent', 'failed')),
     telegram_delete_attempts INTEGER NOT NULL DEFAULT 0,
     telegram_delete_next_at INTEGER,
     telegram_deleted_at TEXT,
     telegram_delete_error TEXT,
     is_test INTEGER NOT NULL DEFAULT 0 CHECK (is_test IN (0, 1)),
     CHECK ((is_test = 0 AND amount_cents > 0) OR (is_test = 1 AND amount_cents = 0))
   );
   INSERT INTO demo_cashouts_v6 (id, method, name, amount_cents, status, created_at, created_by_id, created_by, completed_at,
     completed_by_id, completed_by, cancelled_at, cancelled_by_id, cancelled_by, settlement_id, request_no, delivery_status,
     delivery_attempts, delivery_next_at, delivery_last_error, delivered_at, telegram_chat_id, telegram_message_id, callback_token,
     message_sync_needed, message_sync_attempts, message_sync_next_at, completed_via, completed_by_telegram_id,
     telegram_delete_status, telegram_delete_attempts, telegram_delete_next_at, telegram_deleted_at, telegram_delete_error, is_test)
   SELECT id, method, name, amount_cents, status, created_at, created_by_id, created_by, completed_at,
     completed_by_id, completed_by, cancelled_at, cancelled_by_id, cancelled_by, settlement_id, request_no, delivery_status,
     delivery_attempts, delivery_next_at, delivery_last_error, delivered_at, telegram_chat_id, telegram_message_id, callback_token,
     message_sync_needed, message_sync_attempts, message_sync_next_at, completed_via, completed_by_telegram_id,
     telegram_delete_status, telegram_delete_attempts, telegram_delete_next_at, telegram_deleted_at, telegram_delete_error, 0
   FROM demo_cashouts ORDER BY rowid;
   DROP TABLE demo_cashouts;
   ALTER TABLE demo_cashouts_v6 RENAME TO demo_cashouts;
   CREATE UNIQUE INDEX demo_cashouts_callback ON demo_cashouts(callback_token) WHERE callback_token IS NOT NULL;
   CREATE UNIQUE INDEX demo_cashouts_request_no ON demo_cashouts(request_no) WHERE request_no IS NOT NULL;`,
  // v7: an Admin Attention event can be resolved by an approved reconciliation.
  // The event and its original text are kept; it links to the payment created.
  `ALTER TABLE attention_events ADD COLUMN resolution TEXT;
   ALTER TABLE attention_events ADD COLUMN resolved_payment_id TEXT;`,
  // v8: record new payment decisions without backfilling legacy events.
  `CREATE TABLE payment_decisions (
     seq INTEGER PRIMARY KEY,
     payment_id TEXT NOT NULL,
     actor_id TEXT NOT NULL,
     actor_role TEXT NOT NULL CHECK (actor_role IN ('staff', 'admin')),
     action TEXT NOT NULL CHECK (action IN ('accept', 'not_ours', 'restore')),
     previous_status TEXT NOT NULL,
     new_status TEXT NOT NULL,
     decided_at TEXT NOT NULL,
     reason TEXT
   );
   CREATE INDEX payment_decisions_payment ON payment_decisions(payment_id, action, decided_at);`,
  `ALTER TABLE demo_cashouts ADD COLUMN game_id TEXT;
   ALTER TABLE demo_cashouts ADD COLUMN game_name TEXT;`,
  `CREATE TABLE cashout_announcement_events (
    event_id TEXT PRIMARY KEY,
    cashout_id TEXT NOT NULL UNIQUE,
    payload TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','accepted','failed')),
    attempt_count INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    accepted_at TEXT,
    last_error TEXT
  );
  CREATE INDEX cashout_announcement_events_due ON cashout_announcement_events(state, next_attempt_at);`,

  // v11: internal Gmail provenance. Only nickname is shown alongside source.
  `ALTER TABLE demo_payments ADD COLUMN gmail_account_id TEXT;
   ALTER TABLE demo_payments ADD COLUMN gmail_message_id TEXT;
   ALTER TABLE demo_payments ADD COLUMN gmail_nickname TEXT;
   ALTER TABLE demo_payments ADD COLUMN gmail_auth TEXT;
   ALTER TABLE demo_payments ADD COLUMN gmail_selected_by TEXT;
   CREATE UNIQUE INDEX demo_payments_gmail ON demo_payments(gmail_account_id,gmail_message_id)
     WHERE source='gmail';`,
  `ALTER TABLE demo_cashouts ADD COLUMN gmail_account_id TEXT;
   ALTER TABLE demo_cashouts ADD COLUMN gmail_message_id TEXT;
   ALTER TABLE demo_cashouts ADD COLUMN gmail_nickname TEXT;
   ALTER TABLE demo_cashouts ADD COLUMN gmail_auth TEXT;
   CREATE UNIQUE INDEX gmail_out_identity ON demo_cashouts(gmail_account_id,gmail_message_id)
     WHERE gmail_account_id IS NOT NULL;
   CREATE TABLE gmail_decisions (
     id INTEGER PRIMARY KEY, cashout_id TEXT NOT NULL, actor_id TEXT NOT NULL, actor TEXT NOT NULL,
     action TEXT NOT NULL, game_id TEXT, at TEXT NOT NULL);
   CREATE TABLE duplicate_corrections (
     id INTEGER PRIMARY KEY, kind TEXT NOT NULL, original TEXT NOT NULL, method TEXT NOT NULL,
     effect INTEGER NOT NULL, was_settled INTEGER NOT NULL, actor_id TEXT NOT NULL, actor TEXT NOT NULL,
     reason TEXT NOT NULL, at TEXT NOT NULL, adjustment_id TEXT, UNIQUE(kind,original));`,
];

function migrate(db, migrations) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  const current = db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get().v;
  migrations.slice(current).forEach((sql, i) => {
    transaction(db, () => {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(current + i + 1, new Date().toISOString());
    });
  });
}

function open(file, migrations) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db, migrations);
  return db;
}

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

const openAuthDb = dataDir => open(path.join(dataDir, 'auth.db'), AUTH_MIGRATIONS);
// Demo and production ledgers are separate files and never open each other.
const LEDGER_FILES = { demo: 'demo-ledger.db', production: 'ledger.db' };
const openLedgerDb = (dataDir, mode = 'demo') => open(path.join(dataDir, LEDGER_FILES[mode]), LEDGER_MIGRATIONS);

module.exports = { LEDGER_FILES, openAuthDb, openLedgerDb, transaction, AUTH_MIGRATIONS, LEDGER_MIGRATIONS };
