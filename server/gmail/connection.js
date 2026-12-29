'use strict';
const crypto = require('node:crypto');

function settings(env) {
  const key = env.PICASSO_GMAIL_KEY;
  return {
    key: /^[0-9a-f]{64}$/i.test(key || '') ? Buffer.from(key, 'hex') : null,
    allowNetwork: env.PICASSO_GMAIL_ALLOW_NETWORK === 'true',
    interval: Number(env.PICASSO_GMAIL_INTERVAL_SECONDS || 30),
    concurrency: Number(env.PICASSO_GMAIL_CONCURRENCY || 2)
  };
}

function seal(key, id, password) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(id));
  const encrypted = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()]);
  return [nonce, cipher.getAuthTag(), encrypted];
}

function unseal(key, account) {
  try {
    const cipher = crypto.createDecipheriv('aes-256-gcm', key, account.nonce);
    cipher.setAAD(Buffer.from(account.id));
    cipher.setAuthTag(account.tag);
    return Buffer.concat([cipher.update(account.encrypted), cipher.final()]).toString();
  } catch {
    throw Object.assign(new Error(), { keyFailure: true });
  }
}

function reason(e) {
  if (e?.keyFailure) return 'credential_error';
  if (e?.authenticationFailed || e?.serverResponseCode === 'AUTHENTICATIONFAILED') return 'auth_failed';
  return 'connection_failed';
}

async function withInbox(options, email, password, read) {
  if (!options.allowNetwork && !options.factory) throw new Error('Network disabled');
  const factory = options.factory || (cfg => new (require('imapflow').ImapFlow)(cfg));
  const client = factory({
    host: 'imap.gmail.com', port: 993, secure: true, tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    auth: { user: email, pass: password }, logger: false, logRaw: false,
    disableAutoIdle: true, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000
  });
  client.on('error', () => client.close());
  const timeout = setTimeout(() => client.close(), 45000);
  try {
    await client.connect();
    const box = await client.mailboxOpen('INBOX', { readOnly: true });
    if (!box.readOnly || !box.uidValidity || !client.capabilities.has('X-GM-EXT-1')) throw new Error();
    return await read(client, box);
  } finally {
    clearTimeout(timeout);
    client.close();
  }
}
module.exports = { seal, unseal, settings, withInbox, reason };
