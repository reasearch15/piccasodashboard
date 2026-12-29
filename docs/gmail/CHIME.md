# Chime shadow parser • Phase 2A

The seven locally supplied Gmail exports were inspected outside the repository. Only synthetic mail belongs in tests. Do not place originals, client names, tracking links, mailbox credentials or private keys here.

## Boundaries

The existing worker now awaits the Chime parser and passes its account-scoped Gmail message ID as a string. The only durable destination is the existing shadow intake. Venmo remains disabled. No schema, ledger, dashboard action, Atlas contract or publication policy changed.

The supplied exports had seven distinct RFC Message-IDs from Amazon SES and one delivery mailbox. No separate transaction ID or transfer time was established. The signed Date becomes `notificationAt`. The provider time `occurredAt` and financial `reference` remain null. Do not substitute email IDs or tracking URL parameters for payment IDs. The exported files did not establish IMAP Gmail IDs. The offline run used simulated mailbox and message identities.

## Authentication

The parser accepts only the observed direct delivery shape. It verifies the exact sender and reply address, checks the signed recipient and delivered mailbox against the configured address and requires consistent Gmail trace evidence. A duplicate authentication or identity field, a failed signature, an unknown key or an inconsistent result prevents candidate creation.

Phase 2A+ supersedes the original static selector list. [Signing key management and recovery](ROTATION.md) describes the current DNS trust model and encrypted retry queue. The original public key JSON is historical reference material only. The verifier does not use it as a fallback.

Authentication still requires the full Chime signature, a valid first Google ARC set, consistent Gmail authentication results and aligned Chime DKIM and DMARC passes. The Amazon SES signature does not substitute for Chime. Changes to signature modes, forwarding, alias mismatches or other unrecognized delivery shapes fail closed.

## Content

The observed structure was UTF-8 multipart/alternative with plain text followed by HTML. Monetary notifications used encoded-word subjects, base64 plain text and quoted-printable HTML. The request used a plain subject and two quoted-printable parts. Only the observed two-part structure is supported. Transfer decoding is bounded by the existing 256 KiB source limit. HTML is parsed into an inert tree. No links, remote images or attachments are used.

Both versions must agree on the financial summary after known padding, whitespace, punctuation, entity and plaintext link handling. Success requires a matching subject, confirmation wording, counterparty and positive exact-cent USD amount. Incoming notifications require the funds-available text. Outgoing notifications require the repeated payment summary and confirmation to agree. Requests need their own subject, request body and expiry text and produce only a request outcome. Unknown, conflicting or negative states are excluded. Memos do not assign a game. Signed notifications do not prove a transfer is irrevocable.

## Local checks

Run `node --test test/gmail-chime.test.js test/gmail.test.js` for the synthetic parser and worker suites. The isolated test process generates temporary signing keys. The normal application accepts neither those keys nor test adapters from email content.

A separate in-memory run of the originals produced three incoming and three outgoing candidates plus one metadata-only request. Concurrent and repeated scans retained seven observations. Spoofed senders, changed subjects and injected results were also checked. No customer data is needed for the repeatable tests.

Existing message identities prevent reprocessing earlier unsupported observations automatically. Use a new isolated test data directory or a separately reviewed replay procedure for Phase 2B. Cross-source or cross-account financial overlap remains a management decision. No mailbox connection, staff acceptance, ledger mutation or publication is authorized by this document.
