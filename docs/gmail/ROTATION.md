# Phase 2A+ · Signing keys and recovery

Local shadow processing only. The current application session and configured mailbox were left untouched. The new schema will be applied by Picasso's normal migration runner when the updated application is next started. The browser demonstration used a disposable profile, simulated account data, and a seeded synthetic timeout.

[Admin verification panel](verification.png)

## Trust and rotation

Only the exact signing domains chime.com (DKIM) and google.com (ARC message signature and seal) and one ASCII DNS label of at most 63 characters are eligible. Each label starts and ends in a letter or digit and may contain internal hyphens. The resolver receives only the preconstructed TXT names. No names from the SES signature are looked up. The former pinned JSON file is unused, including during outages.

The network implementation uses the [Google Public DNS HTTPS JSON API](https://developers.google.com/speed/public-dns/docs/doh/json) at a fixed URL with TLS validation and redirects disabled. Queries request DNSSEC records with checking enabled. Responses must match the question, be complete and resolve to a single TXT record. The client may consume inline DNS delegation records but never opens an HTTP connection to a delegated host. TXT lookup exposes the public selector and signing domain to the recursive resolver, never mailbox addresses or MIME. This policy trusts the HTTPS resolver and allows unsigned DNS zones. It does not perform independent local DNSSEC validation.

Key validation accepts RSA SPKI public keys of 2048–4096 bits compatible with email and SHA-256. The verifier checks Chime DKIM, signed headers, body coverage, Google ARC, the sealed Gmail assessment and aligned DMARC. DMARC is checked through the authenticated Gmail result. It is not a separate signature. Only these checks can produce a shadow candidate.

- Positive entries use the shortest supplied chain TTL capped at one hour. Zero TTL is single-use. Refresh is on demand when a message needs the key. A failed check using a cached key permits one forced lookup and complete re-verification to handle reuse of a selector.
- An empty p tag indicates revocation. Previously observed key fingerprints are blocked persistently, including cached aliases. Results are fenced against superseded keys before candidate storage. There is no stale-key fallback. Revocation cannot be known before the next refresh and does not retroactively alter prior shadow history.
- Retryable negative entries last five seconds. Invalid and revoked records are negatively cached for 60 seconds. Revocation fingerprints survive expiry. Public key cache rows are capped at 512. Expired records are pruned as new selectors arrive. Revocation fingerprints are retained separately.
- Two attempts at most per refresh with a 2.5-second deadline each. One process coalesces identical requests. Database leases bound cross-process concurrency to four key refreshes with a shared 60-attempt fixed-minute budget. A peer holding the lease defers verification. Unexpected infrastructure errors fail closed.

## Storage and replay

Auth migration v3 adds gmail_key_cache, gmail_key_revocations, gmail_key_health, gmail_quarantine, a nullable gmail_messages.verification_reason and indexes. It does not rewrite Gmail credentials, change mailbox checkpoints, create another database or alter the ledger.

The intake transaction writes the quarantined observation, encrypted MIME and checkpoint together. A dedicated HKDF-SHA256 subkey is derived from the existing application key. AES-256-GCM uses a fresh nonce and binds each ciphertext to the account and Gmail message IDs. No plaintext MIME is stored. The previous key remains required to decrypt copies. Do not regenerate it or put it in database backups.

A worker tick can claim one retry for 60 seconds. A restart leaves it recoverable. Decryption and verification run outside the write transaction. An account version change, removal or lost lease prevents stale completion. Originally disabled directions cannot be enabled retroactively by replay. A successful transaction updates the original account/message observation in place, purges the encrypted copy and records recovery time. Requests remain metadata only. Invalid signatures, invalid selectors, structurally invalid keys and revoked keys never create candidates. No financial ledger or announcement API is involved.

The first retry is due in 30 seconds. Subsequent delays double up to six hours. Encrypted intake is limited globally to 256 entries and 32 MiB of ciphertext. Overflow rejects the new message and leaves the reason on the observation. After 24 failed retries or 72 hours, the worker rejects and drops retained content. Expiry cleanup runs on worker ticks, so an offline worker does not physically delete expired copies until restart. Removal purges the account's queued copies. Backups, SQLite free pages and WAL may retain encrypted history under their separate retention policies.

## Administration

Gmail Management shows verification metrics aggregated across accounts. Unknown selectors seen is a cumulative discovery counter, including first use and rediscovery after eviction. Failed lookups counts unsuccessful refreshes, not each network attempt. Pending counts include scheduled or claimed jobs on enabled accounts. Rejected covers suspicious, malformed and oversized observations. Ordinary unrelated unsupported messages and payment requests do not count as rejections. The panel shows safe descriptions only.

Retry verification is an audited, admin-only, CSRF-protected POST to /api/gmail/verification/retry. It advances eligible due times and clears short transient negative caching. It does not change the retention deadline, remove rate limits, retry permanently rejected records, undo revocations, start a worker or fetch mail. The worker processes the queue independently. Refresh the dashboard to see updated state.

## Validation and release boundary

Tests exercise ephemeral signing keys, simulated DNS, disposable database upgrades, restart recovery and the browser controls. No real mailbox, production database or resolver integration test is required for this suite. Real network behavior, selector formats, resolver reachability and policy compatibility remain to be validated in an explicitly approved shadow session. Never restore an older database to roll back code. Stop any future worker first and preserve the additive tables, pending encrypted copies and their matching protected key.
