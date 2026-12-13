'use strict';
// Cash-out message text. Sent as plain text (no parse_mode), so recipient
// names typed by staff can never inject Telegram formatting or links.

const money = c => `$${(c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const requestId = no => `CO-${String(no).padStart(6, '0')}`;
const STATUS = { pending: 'PENDING', done: 'COMPLETED', cancelled: 'CANCELLED' };

function cashoutText(o) {
  const lines = [
    '!! Cashout Request !!',
    `Tag name : ${o.name}`,
    `Amount : ${o.isTest ? 'TEST — $0.00' : money(o.amountCents)}`,
  ];
  if (o.gameName) lines.push(`Game : ${o.gameName}`);
  if (o.status === 'done') lines.push('Status : COMPLETED');
  if (o.status === 'cancelled') lines.push('Status : CANCELLED');
  return lines.join('\n');
}

// Inline callback button (not a URL). callback_data is an opaque random token
// that is resolved server-side; it carries no internal IDs or amounts.
const completedKeyboard = token => ({ inline_keyboard: [[{ text: 'Completed', callback_data: `c:${token}` }]] });
const NO_KEYBOARD = { inline_keyboard: [] };

module.exports = { cashoutText, completedKeyboard, NO_KEYBOARD, requestId };
