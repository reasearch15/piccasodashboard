'use strict';
// All data comes from the server and is authorized there. The CSRF token is
// held in memory only and never persisted in browser storage.
const METHODS=['Venmo','Chime'],$=id=>document.getElementById(id),money=c=>new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'}).format(c/100),stamp=x=>x?new Date(x).toLocaleString([],{dateStyle:'medium',timeStyle:'short'}):'—',safe=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const frontendRelease = new URL(document.currentScript.src).pathname.split('/')[2];
let session=null,page='payments',view={},pendingPreview=null,resetTarget=null;
const admin=()=>session?.user.role==='admin',restricted=p=>['calculations','settlements','staff','trash','attention','gmail','announcements'].includes(p);
function note(s){$('notice').textContent=s;$('notice').classList.remove('hidden');clearTimeout(note.t);note.t=setTimeout(()=>$('notice').classList.add('hidden'),4000)}

async function api(path, { method = 'GET', body, signal, recoveryFilters } = {}) {
  const headers = { Accept: 'application/json' };
  if (recoveryFilters) headers['X-Picasso-Recovery'] = recoveryFilters.toString();
  if (frontendRelease) headers['X-Picasso-Frontend'] = frontendRelease;
  if (method !== 'GET') {
    headers['Content-Type'] = 'application/json';
    headers['X-CSRF-Token'] = session?.csrfToken || '';
  }
  const r = await fetch(path, {
    method, headers, signal, credentials: 'same-origin', cache: 'no-store',
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  if (r.status === 401) {
    location.replace('/login');
    throw new Error('Your session has ended. Please log in again.');
  }
  const data = r.status === 204 ? null : await r.json().catch(() => null);
  if (r.status === 409 && data?.code === 'frontend_outdated') location.reload();
  if (!r.ok) throw Object.assign(new Error(data?.error || 'Request failed (' + r.status + ').'), { status: r.status });
  return data;
}

const historyLabels = {
  likely_ours: 'Likely Ours', likely_not_ours: 'Likely Not Ours',
  conflicting: 'Conflicting History', insufficient: 'Insufficient History',
};
function paymentHistory(h) {
  if (!h) return '';
  const legacy = h.legacyDeleted ? ` (${h.legacyDeleted} legacy)` : '';
  return `<div class="payment-history"><span class="pill history-${safe(h.suggestion)}">${safe(historyLabels[h.suggestion])}</span>
    <span class="small">${h.accepted} accepted · ${h.notOurs} Not Ours${legacy}</span></div>`;
}
function paymentRow(p){const settled=p.settled,meta=p.status==='pending'?`Received ${stamp(p.receivedAt)} · Pending acceptance`:`Received ${stamp(p.receivedAt)} · Accepted by ${safe(p.acceptedBy)} at ${stamp(p.acceptedAt)}${settled?' · Settled':''}`;let action=p.status==='pending'?`<button class="btn danger" data-do="delete" data-id="${safe(p.id)}">Not Ours</button><button class="btn" data-do="accept" data-id="${safe(p.id)}">Accept</button>`:settled?'<span class="pill">Settled</span>':admin()?`<button class="btn light" data-do="settle" data-id="${safe(p.id)}">Settle</button>`:'';const statusClass=p.status==='pending'?'red':settled?'settled':'green';return `<div class="item ${statusClass}"><div class="details"><div class="name">${safe(p.method)} · ${safe(p.name)}</div><div class="small">${meta}</div>${paymentHistory(p.history)}${p.status==='accepted'?correctionButton('in',p):''}</div><b class="amount">${money(p.amountCents)}</b>${action}</div>`}
function payments(){return `<div class="panel"><div class="row"><div><h2>Incoming Payments</h2><div class="muted">Pending first · Accepted next · Settled last</div></div><span class="pill">${session.dataMode==='production'?'Live':'Demo'}</span></div>${view.payments.map(paymentRow).join('')||'<div class="empty">No payments</div>'}</div>`}
const DELIVERY={queued:'Queued',sending:'Sending',sent:'Sent',failed:'Failed'},REMOVAL={pending:'Removing group message…',removed:'Group message removed',failed:'Group message removal failed'};
function correctionButton(kind,item){
  if(!admin() || !session.gmailLive || item.isTest || item.adjustment || item.corrected) return '';
  return `<button class="btn light duplicate-review" data-do="correctduplicate" data-id="${kind}-${safe(item.id)}">Review duplicate</button>`;
}
const acceptingReceipts=new Set();
function updateReceiptControls(id){
  const busy=acceptingReceipts.has(id);
  const row=$('receipt-'+id)?.closest('.receipt');
  if(!row)return;
  row.querySelectorAll('button,select').forEach(control=>{control.disabled=busy;});
  row.querySelector('[data-do="acceptreceipt"]').textContent=busy?'Accepting…':'Accept';
}
function receiptRow(o){
  const id=safe(o.id),pending=o.status==='pending',done=o.status==='done';
  const actions=pending ? `<select id="receipt-${id}" aria-label="Game for ${safe(o.name)}" required>
    <option value="">Select game</option>${view.games.map(g=>`<option value="${safe(g.id)}">${safe(g.name)}</option>`).join('')}</select>
    <button class="btn danger" data-do="rejectreceipt" data-id="${id}">Not Ours</button>
    <button class="btn" data-do="acceptreceipt" data-id="${id}">Accept</button>`
    : done ? correctionButton('out',o) : admin()?`<button class="btn light" data-do="restorereceipt" data-id="${id}">Restore</button>`:'';
  return `<div class="item receipt ${pending?'red':done?o.settled?'settled':'green':''}"><div class="details">
    <div class="name">${safe(o.method)} · ${safe(o.name)}</div>
    <div class="small">Already sent · ${stamp(o.createdAt)} · ${pending?'Pending review':done?safe(o.gameName)+' · Accepted by '+safe(o.completedBy)+' · '+stamp(o.completedAt)+(o.settled?' · Settled':''):'Not Ours'}</div>
    </div><b>${money(o.amountCents)}</b>${actions}</div>`;
}
function cashoutRow(o){if(o.alreadySent)return receiptRow(o);const cls=o.status==='pending'?'red':o.status==='cancelled'?'':o.settled?'settled':'green',meta=o.status==='done'?` · Completed${o.completedBy?` by ${safe(o.completedBy)}`:''} ${stamp(o.completedAt)}`:o.status==='cancelled'?` · Cancelled by ${safe(o.cancelledBy)} at ${stamp(o.cancelledAt)}${o.telegramRemoval?` · ${REMOVAL[o.telegramRemoval]}`:''}`:` · Pending${o.deliveryStatus?` · Telegram: ${DELIVERY[o.deliveryStatus]}`:''}`,manual=session.cashoutCompletion==='dashboard',action=o.status==='pending'?`${admin()&&o.deliveryStatus==='failed'?`<button class="btn light" data-do="retrydelivery" data-id="${safe(o.id)}">Retry Delivery</button>`:''}${admin()?`<button class="btn danger" data-do="cancel" data-id="${safe(o.id)}">Cancel</button>`:''}${manual?`<button class="btn light" data-do="done" data-id="${safe(o.id)}">Demo: Mark Done</button>`:''}`:`${admin()&&o.telegramRemoval==='failed'?`<button class="btn light" data-do="retryremoval" data-id="${safe(o.id)}">Retry Removal</button>`:''}<span class="pill">${o.status==='cancelled'?'Cancelled':o.settled?'Settled':'Completed'}</span>`;return `<div class="item ${cls}"><div class="details"><div class="name">${o.isTest?'<span class="pill test-pill">TEST — $0.00</span> ':''}${safe(o.method)} · ${safe(o.name)} · ${safe(o.gameName || 'Game not recorded')}</div><div class="small">${o.requestId?`${safe(o.requestId)} · `:''}Created by ${safe(o.createdBy)} at ${stamp(o.createdAt)}${meta}</div>${o.status==='done'?correctionButton('out',o):''}</div><b>${o.isTest?'TEST — $0.00':money(o.amountCents)}</b>${action}</div>`}
function cashout(){const a=view.cashouts.slice().sort((a,b)=>(a.status==='pending'?0:1)-(b.status==='pending'?0:1)||new Date(b.createdAt)-new Date(a.createdAt));return `<div class="panel form"><h2>New Cash Out Request</h2><div class="field"><label for="cashout-game">Game Name</label><select id="cashout-game" required><option value="">Select Game</option>${(view.games || []).map(game=>`<option value="${safe(game.id)}">${safe(game.name)}</option>`).join('')}</select></div><div class="field"><label for="method">Payment Method</label><select id="method">${METHODS.map(m=>`<option>${m}</option>`).join('')}</select></div><div class="field"><label for="tag">Payment Name or Tag</label><input id="tag" maxlength="80"></div><div class="field"><label for="amount">Amount in USD</label><input id="amount" inputmode="decimal" placeholder="0.00"></div>${admin()?'<label><input id="test-cashout" type="checkbox" data-do="toggletest"> Test request (TEST — $0.00, never counted)</label><div class="field"></div>':''}<button class="btn" data-do="send">Send Request</button></div><div class="panel"><h2>Cash Out Requests</h2>${a.map(cashoutRow).join('')||'<div class="empty">No cash-out requests</div>'}</div>`}
function calculations(){return `${view.corrections?.length?`<details class="panel"><summary>Recent duplicate corrections</summary>${view.corrections.map(c=>`<p>${stamp(c.at)} · ${safe(c.actor)} · ${safe(c.original)} · ${safe(c.method)} ${money(c.effect)} · ${safe(c.reason)} ${c.adjustment_id?' · Adjustment '+safe(c.adjustment_id):''}</p>`).join('')}</details>`:''}<div class="grid">${METHODS.map(m=>{const t=view.totals[m];return `<div class="panel"><h2>${m}</h2><div class="name">Lifetime Totals</div><div class="row breakdown"><span>Accepted In</span><b>${money(t.acceptedIn)}</b></div><div class="row"><span>Completed Out</span><b>${money(t.completedOut)}</b></div><div class="row"><span>Total Settlements</span><b>${money(t.totalSettlements)}</b></div><div class="name breakdown">Current Running Period</div><div class="row"><span>Running In</span><b>${money(t.runningIn)}</b></div><div class="row"><span>Running Out</span><b>${money(t.runningOut)}</b></div><div class="muted breakdown">Running Balance · Running In − Running Out</div><div class="metric ${t.running<0?'negative':''}">${money(t.running)}</div></div>`}).join('')}</div>`}
function settlements(){return `<div class="panel"><h2>Settlement History</h2>${view.settlements.slice().reverse().map(s=>{const n=s.number,color=s.color;return `<div class="item report settlement-card" style="--settlement-color:${safe(color)}"><div class="details"><div class="name"><span class="pill settlement-badge">#${n}</span> ${safe(s.method)} · ${safe(s.id)}</div><div class="small">${stamp(s.createdAt)} · Admin ${safe(s.admin)} · Previous cutoff ${safe(s.previousCutoffPaymentId||'None')} · New cutoff ${safe(s.newCutoffPaymentId)}</div><div class="small">Incoming ${money(s.incomingCents)} · Outgoing ${money(s.outgoingCents)} · Net ${money(s.netCents)} · Remaining ${money(s.remainingCents)}</div><details><summary>Complete transaction breakdown</summary><div class="breakdown">${[...s.incoming.map(t=>`<div class="row"><span><b>Incoming · ${safe(t.name)}</b><span class="small">Accepted by: ${safe(t.acceptedBy||'Unknown')} · Accepted ${stamp(t.acceptedAt||t.timestamp)}</span></span><b>+${money(t.amountCents)}</b></div>`),...s.cashouts.map(t=>`<div class="row"><span><b>Cash-out · ${safe(t.name)}</b><span class="small">Requested by: ${safe(t.requestedBy||'Unknown')} · Requested ${stamp(t.timestamp)}</span></span><b>−${money(t.amountCents)}</b></div>`)].join('')||'<div class="small">No transactions</div>'}</div></details></div><strong>${money(s.netCents)}</strong></div>`}).join('')||'<div class="empty">No settlements yet</div>'}</div>`}
function staff(){return `<div class="panel form"><h2>Create Staff Account</h2><div class="muted field">Usernames are 3–32 characters (letters, numbers, dot, underscore, hyphen). Passwords must be at least 8 characters and are stored only as Argon2id hashes.</div><div class="field"><label for="staffname">Staff Username</label><input id="staffname" maxlength="32" required autocomplete="off" autocapitalize="none" spellcheck="false"></div><div class="field"><label for="staffpassword">Initial Password</label><input id="staffpassword" type="password" minlength="8" maxlength="128" required autocomplete="new-password"></div><label><input id="show-staff-password" type="checkbox" data-do="showstaffpassword"> Show Password</label><div class="field"></div><button class="btn" data-do="addstaff">Create Staff Account</button></div><div class="panel"><h2>Staff List</h2>${view.staff.map(u=>`<div class="item"><span class="details"><b>${safe(u.username)}</b><div class="small">${u.disabled?'Disabled':'Active'} · Created ${stamp(u.createdAt)} · Password is not displayed</div></span><span class="pill">${u.disabled?'Disabled':'Staff'}</span><button class="btn light" data-do="resetpassword" data-id="${safe(u.id)}">Reset Password</button><button class="btn ${u.disabled?'light':'danger'}" data-do="${u.disabled?'enablestaff':'disablestaff'}" data-id="${safe(u.id)}">${u.disabled?'Enable':'Disable'}</button></div>`).join('')||'<div class="empty">No staff accounts yet</div>'}</div><div class="panel form"><h2>Change Your Password</h2><div class="muted field">Signed in as ${safe(session.user.username)}. Changing your password signs out every other session.</div><div class="field"><label for="current-password">Current Password</label><input id="current-password" type="password" maxlength="128" autocomplete="current-password"></div><div class="field"><label for="new-password">New Password</label><input id="new-password" type="password" minlength="8" maxlength="128" autocomplete="new-password"></div><div class="field"><label for="confirm-password">Confirm New Password</label><input id="confirm-password" type="password" minlength="8" maxlength="128" autocomplete="new-password"></div><label><input id="show-own-password" type="checkbox" data-do="showownpassword"> Show Passwords</label><div class="field"></div><button class="btn" data-do="changepassword">Change Password</button></div>`}
const notOursFilters = { q: '', actor: '', method: '', date: '' };
const recoveryPages = [''];
let searchTimer, recoveryRequest;

function trash() {
  const { q, method, date } = notOursFilters;
  return `<div class="panel recovery"><h2>Payments Marked Not Ours</h2>
    <label for="recovery-query">Search payments</label>
    <div class="recovery-search"><input id="recovery-query" type="text" maxlength="100" autocomplete="off"
      placeholder="Sender, account, ID, staff, method or amount" value="${safe(q)}">
      <button class="btn light" data-recovery="clear">Clear</button></div>
    <div class="not-ours-filters">
      <label>Decided by <select id="recovery-actor" data-not-ours-filter="actor"><option value="">Everyone</option></select></label>
      <label>Method <select data-not-ours-filter="method"><option value="">All methods</option>${METHODS.map((m) => `<option ${method === m ? 'selected' : ''}>${safe(m)}</option>`).join('')}</select></label>
      <label>Decision date <input type="date" data-not-ours-filter="date" value="${safe(date)}"></label>
    </div>
    <div id="recovery-status" role="status"></div><div id="recovery-rows"></div></div>`;
}

function recoveryRows(payments) {
  return (
    payments
      .map(
        (
          p,
        ) => `<div class="item red"><span class="details"><strong>${safe(p.method)} · ${safe(p.name)}</strong>
      <span class="small">Receiving account ${safe(p.recipient || 'Unknown')} · Received ${stamp(p.receivedAt)}</span>
      <span class="small">${p.legacyDeleted ? 'Legacy deletion by' : 'Marked Not Ours by'} ${safe(p.deletedBy || 'Unknown')} · ${stamp(p.deletedAt)}</span>
      <span class="small">ID ${safe(p.id)}</span>
      </span><b>${money(p.amountCents)}</b><button class="btn light" data-do="restore" data-id="${safe(p.id)}">Restore</button></div>`,
      )
      .join('') || '<div class="empty">No matching payments</div>'
  );
}

async function renderRecovery(generation) {
  if (!$('recovery-query')) $('content').innerHTML = trash();
  if (searchTimer) return;
  recoveryRequest?.abort();
  recoveryRequest = new AbortController();
  const status = $('recovery-status'),
    rows = $('recovery-rows');
  const params = new URLSearchParams({ ...notOursFilters, limit: '50' });
  if (notOursFilters.date) {
    const midnight = new Date(notOursFilters.date + 'T00:00:00');
    params.set('start', midnight.toISOString());
    const next = new Date(midnight.getFullYear(), midnight.getMonth(), midnight.getDate() + 1);
    params.set('end', next.toISOString());
  }
  if (recoveryPages.at(-1)) params.set('cursor', recoveryPages.at(-1));
  status.textContent = 'Loading payments…';
  try {
    const data = await api('/api/trash?filters=header', {
      recoveryFilters: params,
      signal: recoveryRequest.signal,
    });
    if (generation !== renderGeneration || page !== 'trash') return;
    if (!data.payments.length && recoveryPages.length > 1) {
      recoveryPages.length = 1;
      return render();
    }
    view = data;
    const select = $('recovery-actor'),
      selected = notOursFilters.actor;
    const actors = new Map(data.actors.map((a) => [a.id, a.name]));
    if (selected && !actors.has(selected))
      actors.set(
        selected,
        select.value === selected ? select.selectedOptions[0].textContent : 'Unavailable staff',
      );
    const options =
      '<option value="">Everyone</option>' +
      [...actors].map(([id, name]) => `<option value="${safe(id)}">${safe(name)}</option>`).join('');
    if (select.dataset.options !== options) {
      select.innerHTML = options;
      select.value = selected;
      select.dataset.options = options;
    }
    status.innerHTML = `<strong>${data.total} matching payment${data.total === 1 ? '' : 's'}</strong>
      <span class="recovery-nav"><button class="btn light" data-recovery="prev" ${recoveryPages.length === 1 ? 'disabled' : ''}>Previous</button>
      Page ${recoveryPages.length} <button class="btn light" data-recovery="next" ${data.nextCursor ? '' : 'disabled'}>Next</button></span>`;
    rows.innerHTML = recoveryRows(data.payments);
  } catch (error) {
    if (generation !== renderGeneration || page !== 'trash') return;
    rows.textContent = '';
    status.innerHTML = `${safe(error.message)} <button class="btn light" data-recovery="retry">Retry</button>`;
  }
}

function resetRecovery(delay = 0) {
  clearTimeout(searchTimer);
  searchTimer = null;
  recoveryPages.length = 1;
  ++renderGeneration;
  recoveryRequest?.abort();
  $('recovery-rows').textContent = '';
  $('recovery-status').textContent = 'Loading payments…';
  if (!delay) return render();
  searchTimer = setTimeout(() => {
    searchTimer = null;
    if (page === 'trash') render();
  }, delay);
}

$('content').addEventListener('input', (e) => {
  if (page === 'trash' && e.target.id === 'recovery-query') {
    notOursFilters.q = e.target.value;
    resetRecovery(e.target.value ? 300 : 0);
  }
});
$('content').addEventListener('keydown', (e) => {
  if (page === 'trash' && e.target.id === 'recovery-query' && e.key === 'Enter' && !e.isComposing)
    resetRecovery();
});
$('content').addEventListener('click', (e) => {
  const action = e.target.dataset.recovery;
  if (!action || page !== 'trash') return;
  if (action === 'clear') {
    const input = $('recovery-query');
    input.value = notOursFilters.q = '';
    input.focus();
    return resetRecovery();
  }
  if (action === 'next' && view.nextCursor) recoveryPages.push(view.nextCursor);
  if (action === 'prev' && recoveryPages.length > 1) recoveryPages.pop();
  $('recovery-rows').textContent = '';
  render();
});

const ATTENTION_TYPES={total_in_adjustment:'Total In Adjustment',total_out_adjustment:'Total Out Adjustment',unrecognized_financial:'Unrecognized Financial Notification'},signed=c=>c===null||c===undefined?'Amount not recognized':(c<0?'−':'+')+money(Math.abs(c));
function setAttentionCount(n){const b=$('attention-count');if(b){b.textContent=n;b.classList.toggle('hidden',!n)}}
function attention(){setAttentionCount(view.pendingCount);return `<div class="panel"><div class="row"><div><h2>Admin Attention</h2><div class="muted">Notifications that need review · Ignoring only acknowledges; totals are never changed</div></div><span class="pill">${view.pendingCount} pending</span></div>${view.events.map(e=>{const pending=e.status==='pending';return `<div class="item report ${pending?'red':'settled'}"><div class="details"><div class="name">${safe(e.method)} · ${ATTENTION_TYPES[e.eventType]||'Notification'}</div><div class="small">Received ${stamp(e.messageAt)}${pending?' · Pending review':e.resolution==='reconciled_to_payment'?` · Reconciled to pending payment by ${safe(e.ignoredBy)} at ${stamp(e.ignoredAt)}`:` · Ignored by ${safe(e.ignoredBy)} at ${stamp(e.ignoredAt)}`}</div><details><summary>Original message</summary><div class="breakdown attention-text">${safe(e.originalText)}</div></details></div><b class="amount">${signed(e.amountCents)}</b>${pending?`<button class="btn light" data-do="ignoreattention" data-id="${safe(e.id)}">Ignore</button>`:'<span class="pill">Ignored</span>'}</div>`}).join('')||'<div class="empty">Nothing needs attention</div>'}</div>`}

const announcementPath = '/api/cashout-announcements';
let previewTimer, manualSubmission, announcementCursor, sendingManualAnnouncement;
let publicationDraft, savingPublicationSettings = false, renderGeneration = 0, announcementRefreshTimer;
const ANNOUNCEMENT_REFRESH_MS = 2000;

function readPublicationControls() {
  return { automatic: $('announcement-automatic').checked, manual: $('announcement-manual').checked };
}

function isPublicationControl(id) {
  return id === 'announcement-automatic' || id === 'announcement-manual';
}
function announcementFields() {
  return { gameId: $('announcement-game').value, amount: $('announcement-amount').value.trim() };
}
function showAnnouncementPreview(element, html) {
  // Only the shared template's bold tags may become DOM elements.
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  element.replaceChildren(...Array.from(parsed.body.childNodes, node => {
    if (node.nodeName !== 'B') return document.createTextNode(node.textContent);
    const bold = document.createElement('b');
    bold.textContent = node.textContent;
    return bold;
  }));
}
function announcementPreview() {
  clearTimeout(previewTimer);
  const element = $('announcement-preview');
  if (!element) return;
  const fields = announcementFields();
  if (!fields.gameId || !/^\d+(\.\d{1,2})?$/.test(fields.amount) || Number(fields.amount) <= 0) {
    element.textContent = 'Select a game and enter an amount to preview.';
    return;
  }
  previewTimer = setTimeout(async () => {
    try {
      const result = await post(announcementPath + '/preview', fields);
      if (element.isConnected && JSON.stringify(fields) === JSON.stringify(announcementFields())) showAnnouncementPreview(element, result.html);
    } catch (error) {
      if (element.isConnected) element.textContent = error.message;
    }
  }, 220);
}
let topCursor, topPreview, topDraft, topSaving = false;
const topStamp = value => value ? new Date(value).toLocaleString('en-US', {
  timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short'
}) : '—';
function readTopControls() {
  return { section: 'top-games', enabled: $('top-enabled').checked,
    intervalHours: Number($('top-interval').value), maxHours: Number($('top-limit').value) };
}
function topPanel() {
  const info = view.top;
  if (!Array.isArray(info?.rows)) return '<div class="panel small">Top 3 Games settings unavailable.</div>';
  const draft = topDraft || info;
  const options = (step, selected) => Array.from({ length: 24 }, (_, i) => {
    const h = step * (i + 1);
    return `<option value="${h}" ${selected === h ? 'selected' : ''}>${h} ${h === 1 ? 'hour' : 'hours'}</option>`;
  }).join('');
  const rows = info.rows.map(row => {
    const names = row.snapshot?.games.map(g => safe(g.name)).join(' · ');
    return `<div class="top-row"><span>${topStamp(row.scheduledAt)}</span><span class="pill">${safe(row.status)}</span>
      <span>${names || safe(row.errorCode?.replaceAll('_',' ').toLowerCase()) || '—'}</span>
      <span>${row.snapshot ? row.snapshot.hours + 'h' : row.status === 'skipped' ? row.maxHours + 'h' : ''}</span>
      ${row.status === 'unknown' ? '<button class="btn light" data-do="topreconcile" data-id="' + safe(row.id) + '">Reconcile</button>' : ''}
      ${names && row.errorCode ? '<span class="small">' + safe(row.errorCode.replaceAll('_',' ').toLowerCase()) + '</span>' : ''}</div>`;
  }).join('');
  return `<section class="panel top-games">
    <div class="top-line"><h2>Top 3 Games by Cash-out Announcement Activity</h2><span class="pill">${info.enabled ? 'Enabled' : 'Disabled'}</span></div>
    <div class="top-line"><label class="announcement-check"><input type="checkbox" id="top-enabled" ${draft.enabled ? 'checked' : ''}> Automatic publishing</label>
      <label>Interval <select id="top-interval">${options(1,draft.intervalHours)}</select></label>
      <label>Maximum lookback <select id="top-limit">${options(3,draft.maxHours)}</select></label>
      <button class="btn light" data-do="toppreview">Preview</button>
      <button class="btn" data-do="topsave" ${topSaving ? 'disabled' : ''}>Save settings</button></div>
    <div class="small top-line"><span>Last published · ${topStamp(info.lastPublished)}</span><span>Next evaluation · ${topStamp(info.nextRun)}</span></div>
    <div id="top-preview" aria-live="polite" class="announcement-preview" ${topPreview ? '' : 'hidden'}></div>
    <details id="top-history" ${$('top-history')?.open ? 'open' : ''}><summary>Publication history</summary>
    ${rows || '<p class="small">No evaluations yet.</p>'}
    ${topCursor ? '<button class="btn light" data-do="topnewest">Newest</button>' : ''}
    ${info.nextCursor ? '<button class="btn light" data-do="topolder">Older</button>' : ''}</details></section>`;
}
function announcements() {
  if (view.announcementLoadError) return '<div class="panel empty">' + safe(view.announcementLoadError) + '</div>';
  const settings = publicationDraft ?? view.settings;
  const options = view.games.map(game => `<option value="${safe(game.id)}">${safe(game.name)}</option>`).join('');
  const rows = view.announcements.map(row => {
    const controls = {
      held: [row.source === 'manual' || row.verifier ? 'release' : 'verify'],
      failed: ['retry'],
      unknown: ['reconcile'],
      published: ['correct','remove'],
    }[row.status] || [];
    const buttons = controls.map(command => `<button class="btn light" data-do="announcementaction" data-id="${safe(row.id)}:${command}">${command === 'release' && row.source === 'manual' ? 'Send to Channel' : command[0].toUpperCase() + command.slice(1)}</button>`).join('');
    return `<div class="item"><div class="details"><div class="name">${safe(row.gameName)} · ${money(row.amountCents)}</div>
      <div class="small">${safe(row.source)} · ${safe(row.reference)} · ${safe(row.actor)} · ${row.source === 'manual' ? 'Admin confirmed' : row.verifier ? 'Verified' : 'Review required'}</div>
      <details><summary>Details</summary><div class="small">Created ${stamp(row.createdAt)} · Published ${stamp(row.publishedAt)} · Telegram ID ${safe(row.telegramMessageId || '—')}</div></details></div>
      <span class="pill">${safe(row.status)}</span>${buttons}</div>`;
  }).join('');
  return `<div class="announcements-layout">${topPanel()}<div class="panel form"><h2>Send Cash-Out Announcement</h2>
    <div class="field"><label for="announcement-game">Game Name</label><select id="announcement-game"><option value="">Select Game</option>${options}</select></div>
    <div class="field"><label for="announcement-amount">Cash-out amount in USD</label><input id="announcement-amount" inputmode="decimal"></div>
    <pre id="announcement-preview" class="announcement-preview" aria-live="polite">Select a game and enter an amount to preview.</pre>
    <label class="announcement-check"><input type="checkbox" id="announcement-confirmed"> I confirm that the payment was completed.</label>
    <div class="field"></div><button class="btn" id="send-announcement" data-do="sendannouncement" ${sendingManualAnnouncement ? 'disabled' : ''}>Send to Channel</button>
    <p class="small">Confirm only completed payments. When manual publishing is enabled, Send to Channel queues the announcement for delivery.</p></div>
    <div class="panel form"><h2>Publication Settings</h2>${view.publicationApproved === false ? '<p class="small">Public publishing has not been approved. Automatic and manual publishing cannot be enabled yet.</p>' : ''}<div class="small" id="announcement-permissions">Destination ${safe(view.destination)} · ${safe(view.permissionStatus)}</div>
    <div class="field"><label class="announcement-check"><input id="announcement-automatic" type="checkbox" ${settings.automatic ? 'checked' : ''}> Enable automatic announcements</label></div>
    <div class="field"><label class="announcement-check"><input id="announcement-manual" type="checkbox" ${settings.manual ? 'checked' : ''}> Enable manual announcements</label></div>
    <button class="btn light" data-do="announcementssettings" ${savingPublicationSettings ? 'disabled' : ''}>Save Settings</button> <button class="btn light" data-do="announcementpermissions">Check Channel Permissions</button></div>
    <div class="panel announcement-history"><h2>Announcement History</h2>${rows || '<div class="empty">No announcements</div>'}${announcementCursor ? '<button class="btn light" data-do="announcementnewest">Newest</button>' : ''}
    ${view.nextCursor ? '<button class="btn light" data-do="announcementolder">Older</button>' : ''}</div></div>`;
}
const gmailBase = '/api/gmail/accounts';
let gmailEdit = null;
function detectedEmails() {
  return `<details id="gm-log" class="panel gm-log">
    <summary>Detected Emails <span class="small">Read-only activity</span></summary>
    <form class="gm-filters">
      <label>Received<select name="period">
        <option value="24">Last 24 hours</option><option value="today">Today</option>
        <option value="7">Last 7 days</option><option value="30">Last 30 days</option>
        <option value="custom">Custom dates</option></select></label>
      <label hidden>From<input type="date" name="start"></label>
      <label hidden>Through<input type="date" name="end"></label>
      <label>Account<select name="account"><option value="">All accounts</option>
        ${view.accounts.map(a=>`<option value="${safe(a.id)}">${safe(a.nickname)}</option>`).join('')}</select></label>
      <label>Show<select name="category"><option value="">All messages</option>
        <option value="cashin">Cash-in</option><option value="cashout">Cash-out</option>
        <option value="request">Payment requests</option><option value="unsupported">Unsupported</option>
        <option value="quarantine">Quarantined</option><option value="rejected">Rejected</option></select></label>
      <label>Customer<input name="search" type="search" maxlength="80" placeholder="Exact first or full name" autocomplete="off"></label>
      <button class="btn">Apply</button><button class="btn light" type="reset">Reset</button>
    </form>
    <div class="gm-line"><button class="btn light" type="button" name="refresh">Refresh activity</button>
      <span class="small" role="status"></span></div>
    <div class="gm-results"></div>
    <div class="gm-line"><button class="btn light" name="prev" disabled>Newer</button>
      <button class="btn light" name="next" disabled>Older</button></div>
    <p class="small">Newest receipts first · Local time · 25 per page. Authentication reflects the recorded processing outcome.</p>
  </details>`;
}

function logRow(r,refresh) {
  const classification={cashin:view.production?'Incoming payment':'Shadow payment',cashout:view.production?'Outgoing payment':'Shadow payment',request:'Payment request',
    unsupported:'Unsupported',quarantine:'Quarantined',rejected:'Rejected'};
  const value=(label,content)=>`<td data-label="${label}">${safe(content??'—')}</td>`;
  const tr=document.createElement('tr');
  tr.innerHTML=`<td data-label="Notification">${safe(stamp(r.notificationAt??r.received))}
    ${r.notificationAt==null?'<small>Receipt time</small>':''}</td>
    ${value('Account',r.nickname)}${value('Customer',r.customer)}
    ${value('Amount',r.amountCents==null?null:money(r.amountCents))}
    ${value('Direction',({cashin:'Cash-in',cashout:'Cash-out'})[r.direction])}
    <td data-label="Classification">${safe(classification[r.category])}${r.detail?`<small>${safe(r.detail)}</small>`:''}</td>
    <td data-label="Authentication"><span class="pill ${r.authentication==='Passed'?'gm-healthy':''}">${safe(r.authentication)}</span></td>`;
  if(r.projection?.ticket){
    const button=document.createElement('button');
    button.className='btn light gm-select-payment';
    button.textContent='Add to demo';
    button.onclick=async()=>{
      if(!confirm(`Add ${r.customer} · ${money(r.amountCents)} from ${r.nickname} to pending demo Payments? Staff must still accept it.`)) return;
      button.disabled=true;
      try {
        await post('/api/gmail/cashin/select',{ticket:r.projection.ticket});
        note('Added to pending demo Payments.');
      } catch(error){ note(error.message); }
      finally { refresh(); }
    };
    tr.cells[5].append(button);
  } else if(r.projection?.status) {
    const state=document.createElement('small');
    state.textContent='Demo · '+(r.projection.status==='deleted'?'Not Ours':r.projection.status);
    tr.cells[5].append(state);
  }
  return tr;
}

let stopActivity;
function bindActivity() {
  const panel=$('gm-log');
  const find=s=>panel.querySelector(s);
  const form=find('form'), fields=form.elements, status=find('[role=status]');
  const next=find('[name=next]'), prev=find('[name=prev]'), results=find('.gm-results');
  const table=document.createElement('table');
  table.innerHTML='<thead><tr><th>Notification</th><th>Account</th><th>Customer</th><th>Amount</th><th>Direction</th><th>Classification</th><th>Authentication</th></tr></thead><tbody></tbody>';
  const tbody=table.tBodies[0];
  let request,timer,filters,until,cursors=[],older=null,cache=new Map();
  function range(period) {
    const now=Date.now();
    const today=new Date(now); today.setHours(0,0,0,0);
    let from=now-86400000,end=now+1;
    if(period==='today') from=+today;
    if(period==='7'||period==='30') from=now-Number(period)*86400000;
    if(period==='custom'){
      const through=new Date(fields.end.value+'T00:00:00');
      through.setDate(through.getDate()+1);
      from=+new Date(fields.start.value+'T00:00:00');
      end=+through;
      if(!(from<end)) throw new Error('Choose a valid date range.');
    }
    return {from,until:end};
  }
  function custom() {
    for(const input of [fields.start,fields.end]){
      input.parentElement.hidden=fields.period.value!=='custom';
      input.required=!input.parentElement.hidden;
    }
  }
  function cancel() {
    request?.abort();
    clearTimeout(timer);
  }
  stopActivity=cancel;
  async function load(move='refresh') {
    cancel();
    if(!panel.open || !panel.isConnected) return;
    const controller=request=new AbortController();
    const stack=move==='next'?[...cursors,older]:move==='prev'?cursors.slice(0,-1):move==='apply'?[]:cursors;
    const pageFilters=move==='apply'?{period:fields.period.value,category:fields.category.value,
      account:fields.account.value,search:fields.search.value.trim()}:filters;
    next.disabled=prev.disabled=true;
    status.textContent='Checking activity…';
    try {
      const pinned=move!=='apply' && (stack.length || pageFilters.period==='custom');
      const bounds=pinned?until:range(pageFilters.period);
      const {category,account,search}=pageFilters;
      const data=await api('/api/gmail/activity',{method:'POST',body:{category,account,search,...bounds,cursor:stack.at(-1)??null,known:[...cache.keys()]},signal:controller.signal});
      if(controller.signal.aborted||!panel.isConnected||!panel.open) return;
      filters=pageFilters; until=bounds; cursors=stack; older=data.next;
      const nodes=new Map(cache);
      for(const row of data.changes) nodes.set(row.token,logRow(row,()=>load()));
      cache=new Map(data.order.map(token=>[token,nodes.get(token)]));
      if(!cache.size) results.textContent='No messages match these filters.';
      else {
        if(!results.contains(table)) results.replaceChildren(table);
        let i=0;
        for(const node of cache.values()){
          if(tbody.children[i]!==node) tbody.insertBefore(node,tbody.children[i]||null);
          i++;
        }
        while(tbody.children.length>i) tbody.lastChild.remove();
      }
      status.textContent='Page '+(stack.length+1)+' · '+cache.size+' shown · Updated '+new Date().toLocaleTimeString();
    } catch(e) {
      if(!controller.signal.aborted) status.textContent=e.message;
    } finally {
      if(!controller.signal.aborted){
        next.disabled=!older; prev.disabled=!cursors.length;
        if(panel.open && !cursors.length && filters) timer=setTimeout(poll,30000);
      }
    }
  }
  function poll(){
    if(!panel.open||!panel.isConnected) return;
    if(document.hidden) timer=setTimeout(poll,30000);
    else load();
  }
  panel.ontoggle=()=>{ if(panel.open) load('apply'); else cancel(); };
  fields.period.onchange=custom;
  form.onsubmit=e=>{ e.preventDefault(); load('apply'); };
  form.onreset=()=>queueMicrotask(()=>{custom();load('apply');});
  find('[name=refresh]').onclick=()=>load(filters?'refresh':'apply');
  next.onclick=()=>load('next'); prev.onclick=()=>load('prev');
}

function gmailVerification(button) {
  const v=view.verification;
  if(!v) return '';
  const fields=[
    ['Last key refresh',stamp(v.lastRefresh)],['Unknown selectors seen',v.unknown],['Failed lookups',v.failures],
    ['Quarantined',v.quarantined],['Pending retries',v.pending],['Permanently rejected',v.rejected],
    ['Last recovery',stamp(v.lastRecovery)],['Next retry',stamp(v.nextRetry)]
  ];
  return `<section class="panel gm-account"><div class="gm-line"><h2>Signing keys</h2>
    <span class="pill">${safe(v.status)}</span></div>
    <div class="gm-grid gm-stats">${fields.map(([label,value])=>`<div>${label}<strong>${safe(value)}</strong></div>`).join('')}</div>
    ${v.detail?`<p class="gm-error">Verification issue · ${safe(v.detail)}</p>`:''}
    <div class="gm-line">${button('retry','Retry verification','','light',!v.pending || !view.available)}
    <span class="small">Retries use encrypted copies. Disabled accounts stay paused.</span></div></section>`;
}
function ingestionStatus(s){
  if(!s)return '';
  const audit=s.mailbox;
  return `<div class="${s.alert?'gm-warning':'small'}">Payment ingestion · <strong>${safe(s.status)}</strong>
    <div>Last 24 hours${s.capped?' (latest 200 exceptions)':''} · ${s.verified} authenticated parsing failures · ${s.malformed} other malformed</div>
    <div>Clock · ${safe(s.clock?.reason|| (s.clock?.checked?'synchronized':'awaiting sample'))} · Checkpoint ${s.checkpoint??'—'}${s.syncError?' · Check mailbox synchronization':''}</div>
    ${audit?`<div>Mailbox audit · ${audit.stale?'heartbeat overdue':'worker online'} · ${audit.gaps.total} confirmed missing · ${audit.gaps.financial} verified payments</div>
      ${audit.jobs.map(j=>`<div>${j.kind==='rolling'?'48 hours':'30 days'} · Last completed ${stamp(j.last)} · ${j.checked!=null?j.checked+' folder entries checked this pass':'Next '+stamp(j.next)}
        ${j.error?' · '+safe(j.error)+' · retry '+stamp(j.next):''}${j.overdue?' · overdue':''}${j.changed?' · UID validity changed '+stamp(j.changed):''}</div>`).join('')}`:''}
    ${s.clock?.incident_at?'<div>Last clock alert · '+safe(s.clock.incident_reason)+' · '+stamp(s.clock.incident_at)+'</div>':''}
    <div>${s.authFailures||0} recent suspicious · ${s.quarantine||0} quarantined · ${s.rejected||0} unresolved rejections · ${s.exhausted||0} retry or retention limits</div>
    <div>Ledger reconciliation · ${s.reconciliationError?'Check projection and reconciliation logs':s.scanAt?stamp(s.scanAt):'waiting for first pass'} · ${s.scan?.checked||0} checked · ${s.scan?.unstaged||0} unstaged · ${s.scan?.absent||0} absent · ${s.scan?.mismatch||0} mismatched</div>
    <div>Recent payments · ${s.projected} projected · ${s.waiting} waiting · ${s.missing} missing (up to 25 checked)</div>
    <div>Latest eligible notification · ${stamp(s.latest)}</div></div>`;
}
async function monitorIngestion(){
  const banner=document.createElement('div');
  banner.setAttribute('role','alert');
  banner.className='gm-warning';
  banner.hidden=true;
  $('content').before(banner);
  async function check(){
    try{
      if(document.hidden)return;
      const {ingestion}=await api('/api/gmail/health');
      const issues=ingestion.filter(x=>x.alert);
      banner.hidden=!issues.length;
      banner.textContent=issues.length?'Gmail ingestion needs attention. '+issues.map(x=>
        [x.clock?.reason?'Server clock unreliable ('+x.clock.reason+'). Verify NTP and worker time':'',
          x.mailbox?.alert?(x.mailbox.gaps.total?x.mailbox.gaps.total+' confirmed mailbox gaps. Preview before recovery':'Check mailbox audit health and UID validity'):'',
          x.syncError?'Check synchronization and checkpoint':'',x.authFailures?x.authFailures+' suspicious notifications':'',
          x.clockReview?x.clockReview+' clock-related rejections awaiting review':'',
          x.timing?'Check signature time and quarantine':'',x.exhausted?'Review exhausted retries or retention limits':'',
          x.reconciliationError||x.scan?.unstaged||x.scan?.absent||x.scan?.mismatch?'Check ledger reconciliation':'',
          x.stale?'Worker heartbeat overdue':'',x.verified?x.verified+' authenticated notifications rejected':'',
          x.malformed?x.malformed+' malformed notifications':'',x.missing?x.missing+' missing projections':''].filter(Boolean).join(', ')
      ).join(' · ')+'. Check Gmail Management before relying on payment queues.':'';
      for(const s of ingestion){
        const el=$('ingestion-'+s.id);
        if(el)el.innerHTML=ingestionStatus(s);
      }
    }catch{
      banner.hidden=false;
      banner.textContent='Payment ingestion health unavailable. Check Gmail Management.';
    }finally{setTimeout(check,5000);}
  }
  await check();
}
let mailReview=null;
function reviewPanel(id,button){
  const report=mailReview?.id===id?mailReview:null;
  if(!report)return button('previewmail','Preview rejected mail',id)+button('previewgaps','Preview confirmed mailbox gaps',id);
  return `<section class="gm-review"><h3>Recovery preview · no changes made</h3>
    <p>${report.items.length} eligible · ${report.excluded.length} excluded. Review possible duplicates before approval.</p>
    ${report.items.map(i=>`<div class="panel"><strong>${safe(i.direction)} · ${money(i.cents)} · ${safe(i.name)}</strong>
      <div>${stamp(i.at)} · ${safe(i.ref)} · ${i.matchCount} possible overlaps</div>
      ${i.matches.map(m=>`<div class="small">${safe(m.id)} · ${safe(m.source)} · ${safe(m.status)} · ${stamp(m.at)}</div>`).join('')}</div>`).join('')}
    ${report.excluded.map(x=>`<div class="small">${safe(x.ref)} · ${safe(x.reason)}</div>`).join('')}
    <p>Manifest · ${safe(report.manifest||'None')}</p>
    ${report.canApply?button('applymail','Queue approved receipts',id,'danger'):''}
    ${report.next?button('nextmail','Next page',id):''}
    ${button('closemail','Close preview',id)}</section>`;
}
function gmail() {
  const edit = view.accounts.find(a => a.id === gmailEdit);
  const button = (action, label, id='', style='light', disabled=false) =>
    `<button class="btn ${style}" data-do="gm${action}" data-id="${id}" ${disabled ? 'disabled' : ''}>${label}</button>`;
  const toggle = (key,label) => `<label><input type="checkbox" id="gm-${key}" ${edit && !edit[key] ? '' : 'checked'}> ${label}</label>`;
  const start = new Date(edit?.startAt ?? Date.now());
  const local = new Date(+start-start.getTimezoneOffset()*60000).toISOString().slice(0,23);
  const form = gmailEdit !== null ? `<div class="panel gm-editor">
    <h2>${edit ? 'Edit account' : 'Add Gmail account'}</h2>
    <div class="gm-grid">
    <div class="field"><label for="gm-name">Nickname</label><input id="gm-name" maxlength="64" value="${safe(edit?.nickname)}"></div>
    <div class="field"><label for="gm-email">Gmail address</label><input id="gm-email" type="email" value="${safe(edit?.email)}" ${edit?'readonly':''}></div>
    <div class="field"><label for="gm-secret">${edit?'Replace App Password (optional)':'Google App Password'}</label><input type="password" id="gm-secret" autocomplete="new-password" maxlength="24"></div>
    <div class="field"><label for="gm-start">Sync from · local time</label><input type="datetime-local" step="0.001" id="gm-start" value="${local}"></div>
    </div>
    <div class="gm-line">${toggle('enabled','Enabled')}${toggle('cashin','Cash-in')}${toggle('cashout','Cash-out')}</div>
    <p class="small">Saving tests new credentials first. Moving the start date earlier rescans the inbox.</p>
    <div class="gm-line">${button('save','Save account',edit?.id,'')}${button('validate','Test connection',edit?.id)}${button('cancel','Cancel')}</div></div>` : '';
  const list = view.accounts.map(a => `<section class="panel gm-account">
    <div class="gm-line"><h2>${safe(a.nickname)}</h2><span>Mailbox · <span class="pill gm-${safe(a.status)}">${safe(a.status.replaceAll('_',' '))}</span></span></div>
    <div id="ingestion-${safe(a.id)}">${ingestionStatus(view.ingestion?.find(s=>s.id===a.id))}</div>
    <div class="small">${safe(a.email)}</div>
    <div class="gm-grid gm-stats">
      <div>Detection<strong>${[a.cashin && 'Cash-in', a.cashout && 'Cash-out'].filter(Boolean).join(' · ') || 'Off'}</strong></div>
      <div>Last successful sync<strong>${stamp(a.lastSuccess)}</strong></div>
      <div>Messages recorded<strong>${a.messages}</strong></div>
    </div>
    ${a.error ? `<p class="gm-error">Last error · ${safe(a.error.replaceAll('_',' '))}</p>` : ''}
    <div class="gm-line">${button('sync','Sync now',a.id,'',!a.enabled||!(a.cashin||a.cashout)||a.status==='syncing')}
    ${button('test','Test connection',a.id)}${button('open','Edit',a.id)}${button('switch',a.enabled?'Disable':'Enable',a.id)}
    ${button('remove','Remove',a.id,'danger')}</div>
    ${view.production&&a.enabled?reviewPanel(a.id,button):''}</section>`).join('');
  return `<div class="gm-wrap"><div class="gm-head"><div><b>${view.production?'Live Chime · '+(Date.now()-view.heartbeat<60000?'Worker online':'Check worker'):view.cashinMode==='off'?'Shadow mode · Read-only':'Demo cash-in · '+safe(view.cashinMode)}</b>
    <div class="small">${view.production?'Verified payments enter Payments and Cash Out for staff review.':view.cashinMode==='forward'?'New eligible Chime receipts enter pending demo Payments.':view.cashinMode==='selected'?'Select individual Chime cash-ins in Detected Emails to add them to demo Payments.':'Inbox checks cannot create transactions or publish announcements.'}</div></div>
    <div class="gm-line">${button('refresh','Refresh')}${button('open','Add account','','',!view.available)}</div></div>
    ${detectedEmails()}
    ${gmailVerification(button)}
    ${!view.available ? '<div class="panel">Gmail access is disabled. Local setup requires a separate encryption key and explicit network approval.</div>' : form + (list || '<div class="panel">No Gmail accounts connected.</div>')}</div>`;
}
function gmailFields() {
  return { nickname:$('gm-name').value.trim(),email:$('gm-email').value.trim(),password:$('gm-secret').value,
    enabled:$('gm-enabled').checked,cashin:$('gm-cashin').checked,cashout:$('gm-cashout').checked,
    startAt:new Date($('gm-start').value).toISOString() };
}
const gmailActions = {
  async gmpreviewgaps(id){await gmailActions.gmpreviewmail(id,0,true);},
  async gmpreviewmail(id,after=0,gaps=false){
    note('Checking original messages in read-only mode…');
    mailReview={id,after,gaps,...await post(gmailBase+'/'+id+'/recovery/preview',{after,gaps})};
  },
  async gmnextmail(id){await gmailActions.gmpreviewmail(id,mailReview.next,mailReview.gaps);},
  gmclosemail(){mailReview=null;},
  async gmapplymail(id){
    if(!mailReview?.canApply||mailReview.id!==id||!confirm('Have you reviewed all overlaps? Queue this approved set for pending review only?'))return;
    const {manifest,after,gaps}=mailReview;
    const result=await post(gmailBase+'/'+id+'/recovery/apply',{manifest,after,gaps,reviewed:true});
    mailReview=null;
    note(result.queued+' receipts queued for review.');
  },
  gmrefresh(){},
  async gmretry(){
    const {queued}=await post('/api/gmail/verification/retry');
    note(queued+(queued===1?' message':' messages')+' queued for verification.');
  },
  gmopen(id){ gmailEdit=id; },
  gmcancel(){ gmailEdit=null; },
  async gmvalidate(id){
    await post(gmailBase+(id?'/'+id:'')+'/test',gmailFields());
    note('Connected to the read-only inbox.');
  },
  async gmsave(id){
    await post(gmailBase+(id?'/'+id+'/edit':''),gmailFields());
    if ($('gm-secret')) $('gm-secret').value='';
    gmailEdit=null;
    note('Gmail account saved.');
  },
  async gmswitch(id){ await post(gmailBase+'/'+id+'/edit',{enabled:!view.accounts.find(a=>a.id===id).enabled}); },
  async gmtest(id){ await post(gmailBase+'/'+id+'/test'); note('Connection successful.'); },
  async gmsync(id){ await post(gmailBase+'/'+id+'/sync'); note('Sync queued. Refresh to check progress.'); },
  async gmremove(id){
    if (!confirm('Remove this account and its saved password? Recorded history will be retained.')) return;
    await post(gmailBase+'/'+id+'/remove');
    gmailEdit=null;
  }
};
const views={gmail,announcements,payments,cashout,calculations,settlements,staff,trash,attention},loaders={gmail:()=>api(gmailBase),announcements:async()=>{try{const [history,catalog,top]=await Promise.all([api(announcementPath+(announcementCursor?'?cursor='+encodeURIComponent(announcementCursor):'')),api('/api/cashout-games'),api(announcementPath+'?section=top-games'+(topCursor?'&cursor='+encodeURIComponent(topCursor):'')).catch(()=>null)]);return {...history,top,games:catalog.games}}catch(error){return {announcementLoadError:error.message}}},payments:()=>api('/api/payments'),cashout:async()=>{const [requests,catalog]=await Promise.all([api('/api/cashouts'),api('/api/cashout-games')]);return {...requests,games:catalog.games}},calculations:async()=>({...await api('/api/calculations'),...session.gmailLive?await api('/api/corrections'):{}}),settlements:()=>api('/api/settlements'),staff:()=>api('/api/staff'),attention:()=>api('/api/attention')},titles={gmail:'Gmail Management',announcements:'Cash-Out Announcements',payments:'Payments',cashout:'Cash Out',calculations:'Calculations',settlements:'Settlement History',staff:'Staff Management',trash:'Not Ours',attention:'Admin Attention'};
async function render(){stopActivity?.();stopActivity=null;if(restricted(page)&&!admin())page='payments';const current=page,generation=++renderGeneration;document.querySelectorAll('.nav').forEach(x=>x.classList.toggle('active',x.dataset.page===current));$('heading').textContent=titles[current];
  if (current==='trash') return renderRecovery(generation);
  clearTimeout(searchTimer);
  searchTimer=null;
  recoveryRequest?.abort();
  let data;try{data=await loaders[current]()}catch(e){return note(e.message)}if(current!==page||generation!==renderGeneration)return;view=data;
  // Live refreshes must not wipe what someone is typing.
  const kept=[...$('content').querySelectorAll('input[id],select[id]')].filter(x=>!x.id.startsWith('gm-')&&!isPublicationControl(x.id)&&!x.id.startsWith('top-')).map(x=>[x.id,x.type==='checkbox'?x.checked:x.value]),focused=document.activeElement?.id;
  $('content').innerHTML=views[current]();
  if(current==='gmail') bindActivity();
  if(current==='cashout') acceptingReceipts.forEach(updateReceiptControls);
  kept.forEach(([id,v])=>{const x=$(id);if(x){if(x.type==='checkbox')x.checked=v;else x.value=v}});if($('show-staff-password'))actions.showstaffpassword();if($('show-own-password'))actions.showownpassword();if(focused&&$(focused))$(focused).focus();if(current==='announcements'){announcementPreview();if(topPreview && $('top-preview'))showAnnouncementPreview($('top-preview'),topPreview)}scheduleAnnouncementRefresh()}

function scheduleAnnouncementRefresh() {
  clearTimeout(announcementRefreshTimer);
  announcementRefreshTimer = undefined;
  const waiting = page === 'announcements' && !view.announcementLoadError && Array.isArray(view.announcements) &&
    (view.announcements.some(row => row.status === 'pending' || row.status === 'dispatching') ||
      view.top?.rows?.some(row => ['queued','sending'].includes(row.status)));
  if (!waiting) return;
  announcementRefreshTimer = setTimeout(() => {
    if (page === 'announcements') void render();
  }, ANNOUNCEMENT_REFRESH_MS);
}

// Live updates: the stream only says what changed; data is reloaded through
// the normal authorized APIs. On (re)connect, reload authoritative state.
const LIVE={payments:['payments','settlements'],cashout:['cashouts','settlements'],calculations:['payments','cashouts','settlements'],settlements:['settlements'],trash:['payments'],attention:['attention']};
function connectLive(){const es=new EventSource('/api/events');let t;es.addEventListener('ready',()=>render());es.addEventListener('change',e=>{let topics=[];try{topics=JSON.parse(e.data).topics}catch{}if((LIVE[page]||[]).some(x=>topics.includes(x))){clearTimeout(t);t=setTimeout(render,250)}else if(topics.includes('attention'))refreshAttentionCount()});es.onerror=async()=>{if(es.readyState===EventSource.CLOSED){try{await api('/api/session');setTimeout(connectLive,3000)}catch{}}}}

const post=(path,body)=>api(path,{method:'POST',body});
const actions={...gmailActions,
  async acceptreceipt(id){
    if(acceptingReceipts.has(id))return;
    const game=$('receipt-'+id);
    if(!game.value){game.focus();note('Select a game before accepting.');return;}
    const gameId=game.value;
    acceptingReceipts.add(id);
    try{
      updateReceiptControls(id);
      await post('/api/cashouts/'+id+'/receipt-accept',{gameId});
      note('Cash-out accepted. Announcement queued.');
      if(page==='cashout')await render();
    }catch(err){
      if(err.status===409 && page==='cashout')await render();
      throw err;
    }finally{
      acceptingReceipts.delete(id);
      updateReceiptControls(id);
    }
  },
  async rejectreceipt(id){if(confirm('Mark this receipt Not Ours?')) await post('/api/cashouts/'+id+'/receipt-reject');},
  async restorereceipt(id){if(confirm('Restore this receipt for staff review?')) await post('/api/cashouts/'+id+'/receipt-restore');},
  async correctduplicate(key){
    const kind=key.split('-')[0],id=key.slice(kind.length+1);
    const item=(kind==='in'?view.payments:view.cashouts).find(r=>r.id===id);
    const effect=(kind==='in'?-1:1)*item.amountCents;
    if(kind==='out'&&!confirm('Review Announcement History for picasso:'+id+' first. Reconcile uncertain delivery and remove or correct published duplicates there. Have you reviewed publication?'))return;
    const reason=prompt('Duplicate '+id+' · '+item.method+' · '+item.name+' · '+money(item.amountCents)+'\n'+
      (item.settled?'Post an opposite adjustment in the current period.':'Exclude the duplicate from open totals.')+
      ' Balance change '+money(effect)+'. Enter the reason (5–300 characters).');
    if(reason && confirm('Record this audited correction? Balance change '+money(effect)+'. This cannot be undone here.'))
      await post('/api/corrections/'+kind+'/'+id,{reason,settled:item.settled,effect,reviewed:true});
  },
  async sendannouncement() {
    const button = $('send-announcement');
    if (sendingManualAnnouncement) return;
    if (!$('announcement-confirmed').checked) throw new Error('Confirm that the payment was completed.');
    const body = { ...announcementFields(), completed: true };
    const signature = JSON.stringify(body);
    if (!manualSubmission || manualSubmission.signature !== signature) manualSubmission = { signature, eventId: crypto.randomUUID() };
    sendingManualAnnouncement = button.disabled = true;
    try {
      const result = await post(announcementPath, { ...body, eventId: manualSubmission.eventId });
      manualSubmission = undefined;
      const confirmed = $('announcement-confirmed');
      if (confirmed) confirmed.checked = false;
      note(result.status === 'held' ? 'Payment confirmed. Announcement held because publishing is disabled.' :
        result.status === 'pending' || result.status === 'dispatching' ? 'Announcement queued for Telegram.' :
          'Announcement already recorded. Check Announcement History for delivery status.');
    } finally {
      sendingManualAnnouncement = false;
      const currentButton = $('send-announcement');
      if (currentButton) currentButton.disabled = false;
    }
  },
  topolder() { topCursor = view.top.nextCursor; },
  topnewest() { topCursor = undefined; },
  async toppreview() {
    const { maxHours } = readTopControls();
    const result = await post(announcementPath + '/preview', { section: 'top-games', maxHours });
    if (!$('top-limit') || readTopControls().maxHours !== maxHours) return;
    topPreview = result.html || 'Published cash-out announcements covered fewer than three qualifying games in the last ' + maxHours + ' hours. This slot would be skipped.';
    $('top-preview').hidden = false;
    showAnnouncementPreview($('top-preview'), topPreview);
  },
  async topsave() {
    if (topSaving) return;
    const settings = readTopControls();
    topSaving = true;
    try {
      await post(announcementPath + '/settings', settings);
      if (JSON.stringify(topDraft) === JSON.stringify(settings)) topDraft = undefined;
      note('Top 3 Games settings saved.');
    } finally { topSaving = false; }
  },
  async topreconcile(id) {
    const answer = prompt('Check the channel first. Enter the Telegram message ID, or ABSENT if you confirmed no post was delivered.');
    if (answer === null) return;
    if (answer !== 'ABSENT' && !/^[1-9]\d{0,18}$/.test(answer)) return note('Enter a valid message ID or ABSENT.');
    await post(announcementPath + '/' + encodeURIComponent(id) + '/actions', {
      section: 'top-games', messageId: answer === 'ABSENT' ? null : answer
    });
  },
  announcementnewest() { announcementCursor = undefined; },
  announcementolder() { announcementCursor = view.nextCursor; },
  async announcementpermissions() {
    const info = await api(announcementPath + '/permissions');
    $('announcement-permissions').textContent = 'Destination ' + view.destination +
      ' · Posting ' + (info.canPost ? 'allowed' : 'unavailable') +
      ' · Editing ' + (info.canEdit ? 'allowed' : 'unavailable') + ' · Deletion ' + (info.canDelete ? 'allowed' : 'unavailable');
  },
  async announcementssettings() {
    if (savingPublicationSettings) return;
    const requested = readPublicationControls();
    publicationDraft = requested;
    savingPublicationSettings = true;
    const button = document.querySelector('[data-do="announcementssettings"]');
    if (button) button.disabled = true;
    try {
      const saved = await post(announcementPath + '/settings', requested);
      if (saved?.automatic !== requested.automatic || saved?.manual !== requested.manual) {
        throw new Error('The server did not confirm the requested settings. Reload to check the saved values.');
      }
      if (page === 'announcements') {
        ++renderGeneration;
        if (view.settings) view.settings = saved;
      }
      if (publicationDraft === requested) publicationDraft = undefined;
      note('Publication settings saved.');
    } finally {
      savingPublicationSettings = false;
      const currentButton = document.querySelector('[data-do="announcementssettings"]');
      if (currentButton) currentButton.disabled = false;
    }
  },
  async announcementaction(key) {
    const [id, command] = key.split(':');
    const manualSend = command === 'release' && view.announcements.some(row => row.id === id && row.source === 'manual');
    const reason = manualSend ? 'Administrator confirmed completed payment and requested publication.' : prompt('Reason for ' + command);
    if (!reason) return;
    const data = { command, reason };
    if (command === 'verify') {
      data.payoutKey = prompt('Canonical payout identity from the payment system');
      data.verificationReference = prompt('Independent verification reference');
      if (!data.payoutKey || !data.verificationReference) return;
    }
    if (command === 'reconcile') {
      const messageId = prompt('Verified Telegram message ID. Leave blank only if you verified it was never sent.');
      if (messageId === null) return;
      data.messageId = messageId || undefined;
    }
    if (command === 'correct') {
      data.verificationReference = prompt("Reference for the verified correction");
      if (!data.verificationReference) return;
      data.correction = announcementFields();
      if (!data.correction.gameId || !data.correction.amount) throw new Error('Select the verified game and amount above first.');
    }
    await post(announcementPath + '/' + id + '/actions', data);
    note('Announcement action accepted.');
  },

  accept:i=>post(`/api/payments/${encodeURIComponent(i)}/accept`),
  delete:i=>post(`/api/payments/${encodeURIComponent(i)}/delete`),
  restore:i=>post(`/api/payments/${encodeURIComponent(i)}/restore`),
  done:i=>post(`/api/cashouts/${encodeURIComponent(i)}/complete`),
  ignoreattention:i=>post(`/api/attention/${encodeURIComponent(i)}/ignore`),
  retryremoval:i=>post(`/api/cashouts/${encodeURIComponent(i)}/retry-telegram-removal`),
  retrydelivery:i=>post(`/api/cashouts/${encodeURIComponent(i)}/retry-delivery`),
  async cancel(i){if(confirm('Cancel this pending cash-out request?')){await post(`/api/cashouts/${encodeURIComponent(i)}/cancel`);note('Cash-out request cancelled.')}},
  toggletest(){const t=$('test-cashout')?.checked;$('amount').value=t?'0.00':'';$('amount').disabled=!!t},
  async send(){const gameId=$('cashout-game').value;if(!gameId)return note('Select a game.');const name=$('tag').value.trim(),amount=$('amount').value.trim(),method=$('method').value,test=!!$('test-cashout')?.checked;if(test){if(!name)return note('Enter a name or tag for the test request.');await post('/api/cashouts',{method,name,amount:'0.00',test:true,gameId});return note('TEST — $0.00 cash-out created. It never counts toward totals or settlements.')}if(!name||!/^\d+(\.\d{1,2})?$/.test(amount)||Number(amount)<=0)return note('Enter a valid name and positive amount with no more than two decimals.');await post('/api/cashouts',{method,name,amount,gameId})},
  async settle(i){const p=await post('/api/settlements/preview',{paymentId:i});if(!p.ok)return note(p.error);pendingPreview=p;$('settlement-preview').innerHTML=`<div class="row"><span>Payment method</span><b>${safe(p.method)}</b></div><div class="row"><span>Selected cutoff</span><b>${safe(p.selected.name)} (${safe(p.selected.id)})</b></div><div class="row breakdown"><span>Eligible incoming</span><b>${money(p.incomingCents)}</b></div><div class="row"><span>Eligible cash-outs</span><b>${money(p.outgoingCents)}</b></div><div class="row"><span>Net settlement</span><b>${money(p.netCents)}</b></div><div class="row breakdown"><span>Remaining running balance</span><b>${money(p.remainingCents)}</b></div>`;$('settlement-dialog').showModal()},
  showstaffpassword(){$('staffpassword').type=$('show-staff-password').checked?'text':'password'},
  showownpassword(){const t=$('show-own-password').checked?'text':'password';['current-password','new-password','confirm-password'].forEach(x=>$(x).type=t)},
  async addstaff(){const username=$('staffname').value.trim(),password=$('staffpassword').value;if(!username)return note('Staff username is required.');if(password.length<8)return note('Staff password must be at least 8 characters.');await post('/api/staff',{username,password});note(`Staff account "${username}" created. The password is not stored or displayed.`)},
  async disablestaff(i){const u=view.staff.find(x=>x.id===i);if(u&&confirm(`Disable ${u.username}? They will be signed out immediately.`)){await post(`/api/staff/${encodeURIComponent(i)}/disable`);note(`${u.username} disabled and signed out.`)}},
  async enablestaff(i){const u=view.staff.find(x=>x.id===i);await post(`/api/staff/${encodeURIComponent(i)}/enable`);note(`${u?.username||'Account'} re-enabled.`)},
  resetpassword(i){resetTarget=view.staff.find(x=>x.id===i);if(!resetTarget)return;$('password-dialog-title').textContent=`Reset password for ${resetTarget.username}`;$('reset-password').value='';$('reset-password').type='password';$('password-dialog').showModal()},
  async changepassword(){const currentPassword=$('current-password').value,newPassword=$('new-password').value;if(newPassword.length<8)return note('New password must be at least 8 characters.');if(newPassword!==$('confirm-password').value)return note('New passwords do not match.');const r=await post('/api/account/password',{currentPassword,newPassword});session.csrfToken=r.csrfToken;note('Password changed. Other sessions have been signed out.')}
};

$('content').addEventListener('input', event => { if (['announcement-game','announcement-amount'].includes(event.target.id)) announcementPreview(); });
$('content').onclick=async e=>{const b=e.target.closest('[data-do]');if(!b||!actions[b.dataset.do])return;try{await actions[b.dataset.do](b.dataset.id);if(!['acceptreceipt','gmvalidate','settle','showstaffpassword','showownpassword','resetpassword','toggletest','announcementpermissions','toppreview'].includes(b.dataset.do))await render()}catch(err){
  note(err.message);
  if (b.dataset.do === 'restore' && err.status === 409 && page === 'trash') await render();
}};
$('content').addEventListener('change', event => {
  if (event.target.id.startsWith('top-')) {
    topDraft = readTopControls();
    if (event.target.id === 'top-limit') { topPreview = undefined; $('top-preview').hidden = true; }
  }
  if (isPublicationControl(event.target.id)) publicationDraft = readPublicationControls();
  const key = event.target.dataset.notOursFilter;
  if (page !== 'trash' || !Object.hasOwn(notOursFilters, key)) return;
  notOursFilters[key] = event.target.value;
  resetRecovery();
});
document.querySelectorAll('.nav').forEach(b=>b.onclick=()=>{gmailEdit=null;page=b.dataset.page;render()});
$('confirm-settlement').onclick=async e=>{e.preventDefault();$('settlement-dialog').close();const p=pendingPreview;pendingPreview=null;if(!p?.ok)return;try{await post('/api/settlements',{paymentId:p.selected.id})}catch(err){note(err.message)}render()};
$('confirm-reset-password').onclick=async e=>{e.preventDefault();const password=$('reset-password').value;if(password.length<8)return note('Password must be at least 8 characters.');const u=resetTarget;try{await post(`/api/staff/${encodeURIComponent(u.id)}/password`,{password});$('password-dialog').close();$('reset-password').value='';note(`Password reset for ${u.username}. Their active sessions were signed out.`)}catch(err){note(err.message)}};
document.querySelectorAll('[data-toggle-password]').forEach(b=>b.onclick=()=>{const input=$(b.dataset.togglePassword),show=input.type==='password';input.type=show?'text':'password';b.textContent=show?'Hide':'Show';b.setAttribute('aria-pressed',String(show))});
$('password-dialog').addEventListener('close',()=>{$('reset-password').value=''});
$('reset').onclick=async()=>{if(!admin()||!confirm('Reset all demo transaction data? Accounts are not affected.'))return;try{await post('/api/demo/reset');page='payments';await render();note('Demo data reset.')}catch(err){note(err.message)}};
$('logout').onclick=async()=>{try{await post('/api/auth/logout')}catch{}location.replace('/login')};

(async()=>{try{session=await api('/api/session')}catch{return}
  // Staff never receive admin-only navigation: it is removed, not just hidden.
  if(!admin())document.querySelectorAll('.admin-only').forEach(x=>x.remove());
  if(admin()&&session.gmailLive)monitorIngestion();
  const live=session.dataMode==='production';if(live){$('reset')?.remove();document.querySelector('header .muted').textContent='Live ledger';document.querySelector('.foot').textContent='Live ledger · Server-side authentication and authorization · Payments require staff/admin acceptance.'}
  $('session-label').textContent=`${session.user.username} · ${admin()?'Admin':'Staff'} · ${live?'Live':'Demo'}`;render();connectLive();refreshAttentionCount()})();
async function refreshAttentionCount(){if(!admin())return;try{setAttentionCount((await api('/api/attention')).pendingCount)}catch{}}
