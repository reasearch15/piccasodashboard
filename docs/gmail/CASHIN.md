# Chime cash-in in local DEMO

Projection defaults to off. It creates only pending rows. It does not authorize mail access, accept money, initiate payouts, or publish Telegram messages.

## Reproduce without Gmail

From the dashboard directory, run `node --test test/gmail-cashin.test.js test/gmail-chime.test.js`. The signed fixtures use a fake mailbox and synthetic DNS records. Run `python test/gmail-cashin-browser.py` with Playwright and Chrome installed to create [pending](cashin-pending.png) and [accepted](cashin-accepted.png) screenshots. These tests start their own loopback servers with temporary databases, independently of the configured account.

## Local controls

Use only a disposable DEMO data directory and a clean process environment for testing. Leave the configured mailbox and its data directory alone pending approval. The web server reads the following environment values at startup. Do not edit .env. In a clean shell with PICASSO_DATA_DIR pointing at the isolated, initialized test directory, use `node server/index.js` to avoid loading .env. Leave network integrations disabled.

- `PICASSO_LEDGER_MODE=demo`, `PICASSO_HOST=127.0.0.1`, `PICASSO_TRUST_PROXY=false`. Production mode and non-loopback binding are refused when projection is enabled.
- `PICASSO_DEMO_GMAIL_CASHIN=selected` enables individual admin review only. Open Gmail Management → Detected Emails, choose dates and Cash-in, then use **Add to demo** on one verified receipt. Confirm the displayed sender, amount and account. Check Payments before accepting. Refresh the log if the server was restarted or the row changed.
- `PICASSO_DEMO_GMAIL_CASHIN=forward` also requires `PICASSO_DEMO_GMAIL_CASHIN_FROM` as an explicit UTC instant in `YYYY-MM-DDTHH:mm:ssZ`. Applies to all enabled cash-in accounts in that directory. Start the updated dashboard before the updated intake worker. A fresh boundary records the current maximum verification sequence and skips existing history. Only later sequences with notification, receipt and initial detection times all at or after the cutoff qualify. A disabled account at processing time is skipped. Eligible skipped receipts can be selected individually later. Selection is also available in forward mode and deliberately bypasses the date boundary.
- Restarting with the same boundary resumes the saved cursor, including queued work from downtime. Use a **new cutoff** when reactivating if the gap must be excluded. A new cutoff skips any existing backlog, even unprocessed rows.
- Set `PICASSO_DEMO_GMAIL_CASHIN=off` or remove the variable and restart the dashboard to stop further projection. Existing pending and accepted rows keep normal permissions and behavior. Do not reset the ledger or downgrade the schema to disable the feature.

## Processing and recovery

Auth migration 5 adds `gmail_cashin_ready`. Verified incoming classification records the account and message identity in the same transaction as intake or successful quarantine recovery. This metadata index is maintained even with projection off. Existing shadow observations are never bulk copied. Individual historical selections rely on the original successful Chime classification in the trusted local database. They cannot reverify the discarded MIME. Admin selection tickets are process-local and bound to server data. Staff APIs omit account nicknames, mail identifiers and source labels. Only administrators can inspect mailbox information in Gmail Management and Detected Emails.

Ledger migration 11 adds nullable Gmail provenance columns and a unique partial account/message index on `demo_payments`. No separate financial ledger is created. Every three seconds forward mode reads at most 25 entries by indexed sequence. The worker retains its 30-second mailbox schedule. The dashboard checks the saved sequence again under an immediate ledger write transaction and commits the inserts and cursor together. Failures roll back and retry on the next tick. The Payments SSE notification follows commit. Refresh Payments after a missed event.

Accept, Not Ours and admin Restore retain the existing conditional writes and `payment_decisions` history. Settlement uses existing acceptance order and timestamps. Different messages, accounts and payment sources remain independent. Review possible overlaps while pending and use **Not Ours** for the unwanted row. The existing workflow has no general undo for an accepted payment. Escalate accepted overlaps for management review.

## Isolated measurements

A local run with 2,500 synthetic receipts measured 100 batches of 25 inserts. Median was 3.00 ms and p95 was 3.57 ms. Empty polls averaged 0.029 ms over 1,000 calls. SQLite used the sequence primary key and indexed joins on both message and account. These measurements cover local projection only. The existing Payments screen still loads its usual full payment list on refresh.
