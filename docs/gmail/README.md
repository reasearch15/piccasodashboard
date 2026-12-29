# Picasso Gmail Phase 1

Local implementation based on Picasso revision `6aa85ee`. Atlas inspection used local TeleChatApp revision `2cf0255`. No live mailbox, production database, Telegram destination, Atlas API or production service was used.

## Scope and demonstration

The existing admin dashboard has a Gmail Management page. The standard configuration is locked. The screenshots below use a loopback dashboard with disposable SQLite files, synthetic inboxes and generated test credentials. The green status is a simulated successful connection.

[Account list](accounts.png) · [Add account](add.png) · [Mobile](mobile.png)

The Playwright demonstration logs in as the disposable admin, adds Central with cash-in enabled and cash-out disabled, tests the connection, saves, disables the account, checks the password field is empty on edit, renames it, re-enables it, queues a manual synchronization and removes it. North demonstrates a successful sync and West a sanitized authentication failure. The visible addresses use the reserved .invalid domain. The tests neither require nor accept a real Gmail login.

To reproduce locally with Node 24.7+, Python Playwright and Chrome installed, run the following from the repository root.

```text
npm ci --ignore-scripts
node --test test/gmail.test.js
python test/gmail-browser.py
npm test
npm run test:listener
```

An optional output directory argument to the browser test saves new screenshots. The fixture binds only to loopback, blocks nonlocal page requests and uses a fake IMAP client. A separate Node test exercises the actual pinned ImapFlow client against a synthetic loopback IMAP peer. Only that test peer substitutes plaintext transport. The real client configuration fixes imap.gmail.com, implicit TLS on 993, certificate verification and TLS 1.2 minimum.

## Administration and storage

- The existing session, admin role, CSRF, origin and frontend version checks protect `GET /api/gmail/accounts` and POST operations for create, test, edit, stored credential test, sync and removal. Enable, disable and replacement are edits. New or replaced credentials are checked again on save. Nicknames and settings can change when the mailbox is offline. Address changes require a separate mailbox.
- New account forms use the current local time. The API also defaults to server time. Moving the boundary restarts scanning with message identity protection. A later boundary never deletes history. Turning off both directions suspends polling. With one direction off, future recognized messages for that direction get a terminal disabled outcome. Enabling a direction does not silently replay earlier intake.
- Connection tests have a separate limit of two in flight and twenty per minute per dashboard process. The admin list contains address, nickname, switches, health, dates and counts. No stored secret, ciphertext, authentication transcript or raw mail is returned. The password input is excluded from the existing form restoration code. Admin test results, edits, credential replacement, enablement changes, sync requests and removal use `audit_log` with the actor and mailbox ID.
- Auth migration v2 adds `gmail_accounts`, `gmail_credentials`, `gmail_messages` and a due index. Existing ledger migrations, tables, payment decisions and settlement snapshots are unchanged. The account row holds the single INBOX checkpoint and worker lease. Account modifications and their audits share a short auth database transaction. Credentials and message metadata are separate. No extra database is required.
- Removal deletes the credential row, clears the address, retires the account and invalidates its lease. The account ID, nickname, keyed mailbox lookup and observations survive. The same normalized address with the same key reuses its old identity on re-add. Aliases or different addresses are not merged. Removing an account does not revoke its App Password at Google or erase encrypted historical backups.

## Operation and recovery

No real network operation is enabled by default. Only after explicit authorization should an operator consider local network testing. The dashboard and worker must share a dedicated local demo data directory and the same protected configuration. Never point a demo worker at a production data directory.

| Setting | Behavior |
|---|---|
| PICASSO_LEDGER_MODE | Only demo permits Gmail mutations or worker startup |
| PICASSO_DATA_DIR | Local directory containing auth.db |
| PICASSO_GMAIL_ALLOW_NETWORK | Defaults off. Requires explicit true for a real connection |
| PICASSO_GMAIL_KEY | Exactly 32 random bytes encoded as 64 hex characters, supplied separately from SQLite |
| PICASSO_GMAIL_INTERVAL_SECONDS | Default 30, valid range 5–86400 |
| PICASSO_GMAIL_CONCURRENCY | Default 2, valid range 1–8 across workers sharing the same configuration and database |

`npm run gmail:worker` is a separate foreground entry point. `deploy/picasso-gmail-local.service.example` is an uninstalled local user supervisor example with restart limits. No automatic service installation or production integration was added. The dashboard does not start the worker. Sync now queues work for an independently running worker. Refresh reads the latest persisted state. No worker heartbeat is displayed.

The scheduler checks for due work every two seconds. A short immediate transaction claims each account with a random lease token and 90-second expiry. A crashed process leaves recoverable leases. The connection has bounded socket timeouts and a 45-second close timer. A disabled, removed, edited or reclaimed mailbox cannot commit results with its old token. Temporary failures retry from 30 seconds to 15 minutes. Authentication and decryption failures pause automatic retries until operator intervention. Stale leases recover without manual resets.

The worker opens only auth.db. It requests read-only INBOX, requires Gmail capabilities and uses UID ranges, UIDVALIDITY, UIDNEXT and INTERNALDATE. The search overlaps the cutoff by a day for date rounding, then applies the exact boundary. Fetches use BODY.PEEK and never filter on read state. A new UIDVALIDITY generation starts a controlled rescan. Each pass processes at most 25 messages. UID search results can still be large on an initial import. Size-test before a large rollout.

Each durable observation and its checkpoint commit together. The primary key is the account plus stable Gmail message ID, shared across labels. Folder, UIDVALIDITY and UID are also unique per account. Repeated messages are skipped even after a crash or rescan. Distinct messages are allowed regardless of amount, name or timestamp. Cross-account and Telegram overlap remain management decisions. No financial fingerprinting or automatic matching was added.

## Security and backup

AES-256-GCM uses a fresh 12-byte nonce and binds each credential to the account UUID. The mailbox lookup uses domain-separated HMAC input. Generate the key with a secure random source, restrict access to the local service identities and escrow a separately encrypted recovery copy. Do not put it in Git, SQLite, dashboard settings, logs or database backup archives. Protect auth.db and backups as private data because they contain user data, mailbox addresses and intake metadata.

Back up auth.db with a consistent SQLite snapshot. Test recovery in an isolated directory with the network gate closed. Check migration versions, database integrity, account counts and decryption with the matching escrowed key before any approved restart. A lost key prevents credential recovery and matching retired mailbox identities. Do not simply replace the environment key. Recover the original or plan credential replacement and mailbox identity reconciliation. Automated key rotation is outside this phase. If compromise is suspected, stop workers, revoke affected Google App Passwords, review audit history and re-provision under a controlled key migration.

## Parsing and financial boundaries

The registry reserves Venmo and Chime in both directions. All real adapters are empty. Basic framing and size validation precede any adapter. Bodies over 256 KiB are skipped, complete raw messages are not stored, and no attachment, markup or URL is executed. This is not a full MIME validator. Future adapters must safely decode MIME and verify provider origin against trusted receiving evidence before parsing. Matching, verification, direction switches, completion state and normalized candidate validation are separate steps. Synthetic adapters exist in tests only.

Candidates carry provider, account, direction, amount in cents, USD currency, sender, recipient, optional reference, provider timestamp and completion state. No existing payments, payouts, settlements or announcements are written. A pure projection demonstrates pending payment and separate receipt shapes and validates the existing active game catalog and actor for a hypothetical completion. It is disconnected from all mutation routes.

Unsupported outcomes retain identifiers and metadata only. Real parsers will need a deliberate, approved refetch or replay path for messages previously classified as unsupported. Resetting the date alone will not override durable duplicate protection. No automatic promotion of historical observations is allowed.

## Atlas compatibility and corrections

Inspected files under TeleChatApp include `apps/backend/src/modules/cashout-announcements/cashout-announcement.routes.ts`, `top-games.ts`, `apps/backend/src/modules/leaderboard/telegram/leaderboard-telegram.processor.ts` and `apps/backend/prisma/schema.prisma`. No Atlas files were modified.

1. The strict intake accepts a trimmed actor of 1–120 characters. An internal `staff:<id>` fits. The current Picasso event builder assumes a Telegram actor. Change that mapping in Phase 2 without adding Gmail fields to Atlas.
2. Reuse a stable UUID, automatic source, `picasso:out-<digits>` reference, completed=true, valid game ID and name, positive integer cents up to 2147483647 and a nonfuture ISO completion timestamp. Keep provider time separately. The Atlas policy checks staff attestation, automatic publishing, automaticSince, destination enablement and publication approval. A receipt can mean held rather than published.
3. Atlas ranks published automatic announcements with valid Telegram message IDs against the active Picasso catalog. It deduplicates message and recognized payout identities within the publication window. The current code requests `view=catalog`. The legacy Picasso completion-based query filters to Telegram. It needs expansion only if a legacy consumer still uses it. No ranking, schedule, lookback or formatting changes are needed for the inspected Atlas path.
4. Atlas upserts by integration and event UUID, compares input hashes and has unique payout and source-reference constraints. Preserve the persisted event ID, exact payload and destination across retries. The publisher claims pending work conditionally, marks ambiguous dispatch unknown, retries rate limits and supports reconciliation. Do not blindly resubmit a fresh event after an uncertain send. Verify deployed versions, routing and policy separately before release.
5. Atlas supports audited correction by editing the existing Telegram message and removal through the existing command route. Published time is retained for an ordinary edit. Removed announcements fall outside future published-only rankings. Past Top 3 posts do not automatically change. Reconcile unknown sends before correction.

Current Picasso totals sum accepted incoming and completed outgoing records. Running totals exclude IDs in settlement snapshots. Editing a settled amount directly would change lifetime totals while leaving its historical snapshot unchanged. Use append-only, linked, reasoned corrections with actor, before/after values and timestamps. Recompute unsettled balances under explicit rules. For settled money post a compensating adjustment in an open period, preserving snapshots. Game-only changes need publication correction but no monetary adjustment. Require explicit incorporation into settlement-core and tests before enabling corrections. No accepted-row deletion or correction endpoint was added.

## Phase 2 and release gates

1. Obtain redacted original .eml examples for both directions of both providers. Include successful, pending, requested, failed, reversed, refunded, forwarded, duplicate-label and unrelated cases. Preserve complete MIME structure, sender and trusted authentication headers, reference relationships, currencies, timestamps and timezone evidence. Use approved original evidence for signature validation where redaction invalidates it. Never supply App Passwords as samples.
2. Implement verified adapters, bounded MIME handling and explicit replay. Compare shadow results with known activity under separately approved mailbox access.
3. Add a ledger-side unique intake key for account and message. Because intake and ledger are in separate SQLite files, commit the idempotent ledger insert first and acknowledge intake afterward. Crash replay must find the same ledger record. Reuse the existing cash-in decision service, staff Not Ours and admin restore.
4. Keep pending outgoing receipts outside operational requests. Add conditional pending decisions, outgoing decision history, staff Not Ours and admin restore. At acceptance validate the active game server-side and atomically create a completed non-deliverable out-ID row, staff attribution and one unique automatic event. Never create a queued request. Test concurrent acceptance, retries and recovery endpoints. Require audited corrections for accepted transactions.
5. Verify Atlas policy in staging and test lost receipts, reconciliation, format, eligibility and scheduling. Obtain distinct approval before live parsing, financial activation, announcements, Atlas modifications or deployment.
6. Before any production release validate backups, migration timing, installed Node and locked dependencies, mailbox volume and key recovery. A production build needs a separately approved change to the demo-only guard. Roll back by stopping the worker and disabling network access, preserving additive tables and audit history. Never restore an old snapshot over subsequent financial activity. Rotate or revoke exposed credentials independently of code rollback.


## Completion evidence

| Check | Local result |
|---|---|
| npm test | 254 passed, 0 failed, 0 skipped across 33 suites. Includes 14 Gmail tests and 240 existing tests |
| npm run test:listener | 32 passed |
| python test/gmail-browser.py docs/gmail | Passed in headless Chrome at desktop and mobile widths with synthetic mailboxes |
| npm audit --omit=dev | 0 reported vulnerabilities at inspection time |
| git diff --check | No whitespace errors |

The first regression run caught a deployment checker dependency on a standalone db.js. The migration now stays inline. The disposable deployment fixture copies the dependency lockfile. Production deployment logic was not changed. Tests covered read-only IMAP commands, failure isolation, generation changes, concurrent claims, restart and backfill, account lifecycle and re-add, authorization, credential integrity and redaction, unsupported mail and zero changes to financial, payout and announcement state. These checks do not certify live provider authenticity, production scheduling or end-to-end Telegram delivery.

## File inventory

| Files | Change |
|---|---|
| `server/gmail/admin.js`, `connection.js`, `worker.js`, `parsers.js`, `projection.js` | New administration, credentials, IMAP, worker, parsing and pure handoff code |
| `server/app.js`, `server/config.js`, `server/db.js` | Register protected routes, settings and additive auth migration |
| `public/index.html`, `public/app.js`, `public/styles.css` | Existing dashboard navigation, forms, controls and responsive account cards |
| `package.json`, `package-lock.json` | Pinned imapflow 2.15.3, npm worker and test scripts, new lockfile |
| `deploy/picasso-gmail-local.service.example` | Uninstalled local supervisor example |
| `test/gmail.test.js`, `test/mock-gmail.js`, `test/gmail-browser.py` | New tests, local fixture and browser demonstration |
| `test/helpers.js`, `test/deploy.test.js` | Optional injected mailbox client and representative lockfile in simulated deployments |
| `docs/gmail/README.md`, `accounts.png`, `add.png`, `mobile.png` | This report and synthetic screenshots |
