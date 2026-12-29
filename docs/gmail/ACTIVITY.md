# Phase 2B · Detected Emails

The admin-only Gmail Management section contains a collapsed activity panel. [Desktop example](activity.png) · [Mobile example](activity-mobile.png). Both examples contain synthetic data.

## Reading activity

- The panel fetches its first page on expansion. It does not invoke IMAP, parsing, DNS, retries, ledger actions or announcements.
- Date filtering and order use Gmail receipt time so even incomplete messages have a stable position. The displayed notification time uses the stored sender timestamp when available. Otherwise the UI marks receipt time. Today and custom dates use browser-local midnight, inclusive of the selected end day. The 24-hour, 7-day and 30-day windows are rolling.
- Filter by account and by cash-in, cash-out, payment request, unsupported, quarantined or rejected. Search an exact first name or full displayed customer name. Comparison uses SQLite NOCASE, which folds ASCII case only. The all-accounts view preserves retired account history.
- Passed indicates an outcome the existing parser emits after its authentication gate. The log cannot independently validate a historical signature. Verification failures, pending retries and unavailable authentication information are distinguished. Requests have no financial candidate. Stored customer and amount fields are not available for them.
- On the first page the open panel checks every 30 seconds while the tab is visible. Older pages support manual refresh. The app reconciles changed row tokens, drops departed entries and keeps only one page of row data plus navigation cursors. A refresh still runs the indexed page query so it catches edits and recoveries on that page. Counts are not computed by the activity endpoint.

## Persistence and API

Auth migration v4 adds three virtual classification and customer fields plus five indexes on the existing gmail_messages table. They cover receipt time, class, account, first name and full name. Name indexes are partial. Creating indexes is one-time work proportional to existing history and requires additional disk space. No additional message bodies, HTML, credentials or quarantine copies are retained. The worker and retention rules are unchanged.

POST /api/gmail/activity uses the existing admin, origin and CSRF guards. It carries search text in the body. The default page has 25 records and the enforced limit is 100. The server orders by receipt milliseconds and SQLite row ID, using an exclusive cursor and a single lookahead row. The cursor is a navigation hint, not a durable identity. Reopen the log after offline database maintenance that might renumber SQLite row IDs. Account and Gmail message identities remain authoritative. Results contain only display fields, order tokens and the next cursor.

## Disposable benchmark

Run `node test/gmail-activity-bench.js` from the repository root. The fixture creates isolated SQLite files, simulates four accounts, populates 100,000 observations including tied timestamps, checks the indexed query plans and verifies a full 1,000-page traversal at 100 rows per page. Quarantine entries in the benchmark simulate metadata only. No retained email content is used. Files are removed on exit.

Local warm results on Node 24.18.1 with a 64,249,856-byte checkpointed auth.db. Size includes synthetic users, observations, indexes and schema. Latencies are p50 / p95 in milliseconds over 100 in-process reads and 20 authenticated loopback HTTP requests per case after warm-up. Reads include row projection and change tokens. Payload sizes are uncompressed JSON, excluding headers.

| Case | Read ms | HTTP ms | Bytes |
|---|---:|---:|---:|
| Last 24 hours, 25 rows | 0.269 / 0.305 | 1.114 / 1.670 | 6,526 |
| Page 901, 100 rows | 0.519 / 0.561 | 1.237 / 1.435 | 26,443 |
| Last 7 days | 0.175 / 0.195 | 0.777 / 0.826 | 6,526 |
| Last 30 days | 0.177 / 0.193 | 0.752 / 0.827 | 6,526 |
| Custom range | 0.177 / 0.199 | 0.723 / 0.791 | 6,670 |
| Account | 0.175 / 0.191 | 0.742 / 0.905 | 6,522 |
| First name | 0.186 / 0.211 | 0.723 / 0.759 | 6,617 |
| Full name | 0.154 / 0.172 | 0.713 / 1.139 | 6,617 |
| Account, category and full name | 0.187 / 0.206 | 0.712 / 0.754 | 6,649 |
| Unchanged refresh | 0.175 / 0.201 | 0.669 / 0.714 | 675 |
| Cash-in | 0.146 / 0.165 | 0.742 / 1.626 | 6,481 |
| Cash-out | 0.148 / 0.161 | 0.712 / 1.494 | 6,534 |
| Requests | 0.109 / 0.128 | 0.609 / 0.639 | 6,012 |
| Quarantine | 0.111 / 0.131 | 0.603 / 0.687 | 6,962 |
| Unsupported | 0.106 / 0.118 | 0.590 / 0.615 | 6,862 |
| Rejected | 0.108 / 0.119 | 0.570 / 0.601 | 6,837 |

These results describe one local run. Different data distributions, simultaneous writes and cold caches may change timings. All 100,000 row tokens were unique and the traversal returned all observations. All benchmark query plans used indexed seeks with no message table scan or temporary sorting tree.

Regression checks passed with 281 Node tests, 32 Python listener tests and a separate browser workflow. The browser test checked lazy loading, page transitions, request exclusion, filters, unchanged refresh and mobile width. The existing local database was opened read-only. The migration and display projection were checked on an in-memory copy of the eight observations with substitute account and message identifiers. No customer details were included in this document or the screenshots.
