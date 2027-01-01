'use strict';
const { KeyError } = require('./signing-keys');
const { authentic } = require('./chime-auth');
const { envelope, decode, ParseError } = require('./chime-mime');

const unsafe = /\b(?:pending|processing|failed|failure|unsuccessful|incomplete|cancel\w*|revers\w*|refund\w*|declin\w*|returned|expired|disputed|rejected|voided|on hold|not (?:paid|sent|completed)|could not|couldn't|unable to)\b/i;
const requestWords = /\brequest(?:s|ed|ing)?\b/i;
const incoming = /^The funds are in your Chime account and available for immediate use\. You just got paid! [\p{L}\p{M}'’ -]{1,64}, you just received \$(\d{1,8}\.\d{2}) from ([\p{L}\p{M}'’ -]{1,64} \p{Lu}\.) for(?: [^$]{0,160}|[.])?\. The funds are in your Chime account and available to use right away\.$/u;
const outgoing = /^You just sent \$(\d{1,8}\.\d{2}) for "([^"$]{0,160})" to ([\p{L}\p{M}'’ -]{1,64} \p{Lu}\.) Way to pay! Hi [\p{L}\p{M}'’ -]{1,64}, you just sent \$\1 for "\2" to \3 You can view details about this transaction in the Chime app\.$/u;
const request = /^([\p{L}\p{M}'’ -]{1,64} \p{Lu}\.) is requesting \$(\d{1,8}\.\d{2}) \1 just requested \$\2 for "[^"$]{0,160}"\.$/u;

function normalize(s) {
  return s.normalize('NFC').replace(/[\u200b-\u200f\ufeff]/g,'').replace(/\s+/g,' ').replace(/ +\./g,'.').trim();
}
function cents(s) {
  if (!/^(?:0|[1-9]\d{0,7})\.\d{2}$/.test(s)) return 0;
  const n = Number(s.replace('.',''));
  return n <= 2147483647 ? n : 0;
}

// Each original summary must match the same complete template independently.
// '&' is impossible outside the memo in these templates. Never decode arbitrary
// entities, recurse, or normalize subject, amount or counterparty fields.
function sameSummary(plain,html) {
  if (/&amp;amp;/i.test(plain)) return false;
  if (plain===html) return true;
  return plain.includes('&amp;') && plain.replaceAll('&amp;','&')===html &&
    [incoming,outgoing,request].some(pattern=>pattern.test(plain.trim()) && pattern.test(html.trim()));
}

function classify({ subject,plain,html,notificationAt }) {
  const reject = { outcome:'unsupported',reason:'unsupported_payment_template' };
  const a = normalize(plain.replace(/https?:\/\/\S+/g,' '));
  const b = normalize(html);
  const sections = [a,b].map(s => s.split('View in Chime app'));
  if (sections.some(parts => parts.length !== 2)) return reject;
  if (!sameSummary(sections[0][0],sections[1][0])) return {outcome:'unsupported',reason:'body_mismatch'};
  const summary = sections[0][0].trim();
  const all = [subject,a,b].join(' ');
  if (unsafe.test(all) || sections.some(parts => /\$|\b(?:just sent|just received|got paid)\b/i.test(parts[1])))
    return {outcome:'unsupported',reason:'ambiguous_payment_state'};
  if (requestWords.test(all)) {
    const r = request.exec(summary);
    return r && cents(r[2]) && subject === r[1]+' is requesting $'+r[2] &&
      [a,b].every(s=>s.includes('This request will expire in 14 days if it’s not fulfilled.'))
      ? { outcome:'request' } : reject;
  }
  const received = incoming.exec(summary);
  const sent = outgoing.exec(summary);
  if (received && subject === received[2]+' just sent you money 💸' && cents(received[1]))
    return { direction:'cashin', sender:received[2], amountCents:cents(received[1]), notificationAt };
  if (sent && subject === 'You sent money. 💸' && cents(sent[1]))
    return { direction:'cashout', recipient:sent[3], amountCents:cents(sent[1]), notificationAt };
  return reject;
}

async function chime(source,account,gmailMessageId,keys) {
  let stage='invalid_envelope';
  try {
    const message = envelope(source);
    stage='authentication_error';
    const verified = account.id && await authentic(source,message.headers,account.email,keys);
    if (!verified) return { outcome:'suspicious',reason:'invalid_signature' };
    stage='notification_decode_error';
    const result = classify(decode(message));
    if (result.outcome) return result;
    if (!account[result.direction]) return { outcome:'direction_disabled' };
    return { outcome:'shadow', checkKeys:()=>keys.current(verified), candidate:{
      ...result, accountId:account.id, gmailMessageId:gmailMessageId ?? null,
      provider:'Chime', currency:'USD', status:'completed', reference:null, occurredAt:null
    } };
  } catch (e) {
    if (e instanceof KeyError) return {outcome:e.retry?'quarantine':'suspicious',reason:e.message};
    return { outcome:'malformed',reason:stage==='notification_decode_error' && e instanceof ParseError ? e.message : stage };
  }
}

module.exports = { chime, classify };
