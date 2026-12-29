'use strict';
const { chime } = require('./chime');
// Each future adapter must verify origin independently of body classification.
const providers = Object.freeze({
  Venmo: Object.freeze({ cashin: null, cashout: null }),
  Chime: chime
});
const MAX_BYTES = 256 * 1024;
async function inspect(source, account, registry = providers, gmailMessageId, keys) {
  if (!Buffer.isBuffer(source) || source.length > MAX_BYTES) return { outcome: 'oversize' };
  const split = source.toString('latin1', 0, 32768).match(/^([\s\S]*?)\r?\n\r?\n/);
  if (!split || !/^from:[ \t]*[^\r\n]+/im.test(split[1]) || split[1].includes('\0'))
    return { outcome: 'malformed' };
  try {
    for (const [provider, directions] of Object.entries(registry)) {
      if (directions === chime) {
        if (/^from:.*chime\.com/im.test(split[1])) return chime(source, account, gmailMessageId, keys);
        continue;
      }
      for (const [direction, adapter] of Object.entries(directions)) {
        if (!adapter?.matches(source)) continue;
        if (adapter.verify(source, account.email) !== true) return { outcome: 'suspicious' };
        if (!account[direction]) return { outcome: 'direction_disabled' };
        const result = adapter.parse(source);
        if (['request','pending','failed','unrelated','suspicious'].includes(result.status))
          return { outcome: result.status };
        const { amountCents, currency, sender, recipient, reference, occurredAt, status } = result;
        if (status !== 'completed' || !Number.isSafeInteger(amountCents) || amountCents <= 0 ||
            currency !== 'USD' || (occurredAt != null && !Number.isFinite(Date.parse(occurredAt))) ||
            [sender,recipient,reference,occurredAt].some(v => v != null && (typeof v !== 'string' || v.length > 200)))
          return { outcome: 'malformed' };
        return { outcome: 'shadow', candidate: { accountId:account.id, provider, direction,
          amountCents, currency, sender, recipient, reference, occurredAt, status } };
      }
    }
    return { outcome: 'unsupported' };
  } catch { return { outcome: 'malformed' }; }
}
module.exports = { inspect, MAX_BYTES };
