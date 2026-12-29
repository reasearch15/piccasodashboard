'use strict';
// Pure pending draft for Gmail handoff. This module has no ledger,
// Telegram or Atlas dependency. Only validated shadow candidates enter here.
const { activeGame } = require('../game-catalog');

function pendingDraft({ outcome, candidate }, messageId) {
  if (outcome !== 'shadow' || candidate?.status !== 'completed' || !candidate.accountId || !messageId) return null;
  const { provider, accountId, amountCents, occurredAt, direction, sender, recipient } = candidate;
  const common = { source:'gmail', accountId, messageId, providerTime:occurredAt ?? null,
    method:provider, amountCents, status:'pending' };
  if (direction === 'cashin') return { ...common, queue:'payments', name:sender };
  if (direction === 'cashout') return { ...common, queue:'gmail_receipts', name:recipient, gameId:null };
  return null;
}

// The future acceptance transaction must call this on a server-loaded receipt
// and use the current session actor. No client-supplied names or timestamps.
function completionDraft(receipt, gameId, actor) {
  if (receipt?.queue !== 'gmail_receipts' || receipt.status !== 'pending' || receipt.source !== 'gmail')
    throw new Error('Expected a pending Gmail receipt.');
  if (!actor?.id || !actor.username || !['admin','staff'].includes(actor.role)) throw new Error('Invalid actor.');
  const game = activeGame(gameId);
  if (!game) throw new Error('Select an active game.');
  return { ...receipt, gameId:game.id, gameName:game.name, status:'done',
    completedById:actor.id, completedBy:actor.username, completedAt:new Date().toISOString(),
    completedVia:'gmail_staff', deliveryStatus:'not_required', callbackToken:null };
}
module.exports = { pendingDraft, completionDraft };
