'use strict';
// All data comes from the server and is authorized there. The CSRF token is
// held in memory only and never persisted in browser storage.
const METHODS=['Venmo','Chime'],$=id=>document.getElementById(id),money=c=>new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'}).format(c/100),stamp=x=>x?new Date(x).toLocaleString([],{dateStyle:'medium',timeStyle:'short'}):'—',safe=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const frontendRelease = new URL(document.currentScript.src).pathname.split('/')[2];
let session=null,page='payments',view={},pendingPreview=null,resetTarget=null;
const admin=()=>session?.user.role==='admin',restricted=p=>['calculations','settlements','staff','trash','attention','announcements'].includes(p);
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
function paymentRow(p){const settled=p.settled,meta=p.status==='pending'?`Received ${stamp(p.receivedAt)} · Pending acceptance`:`Received ${stamp(p.receivedAt)} · Accepted by ${safe(p.acceptedBy)} at ${stamp(p.acceptedAt)}${settled?' · Settled':''}`;let action=p.status==='pending'?`<button class="btn danger" data-do="delete" data-id="${safe(p.id)}">Not Ours</button><button class="btn" data-do="accept" data-id="${safe(p.id)}">Accept</button>`:settled?'<span class="pill">Settled</span>':admin()?`<button class="btn light" data-do="settle" data-id="${safe(p.id)}">Settle</button>`:'';const statusClass=p.status==='pending'?'red':settled?'settled':'green';return `<div class="item ${statusClass}"><div class="details"><div class="name">${safe(p.method)} · ${safe(p.name)}</div><div class="small">${meta}</div>${paymentHistory(p.history)}</div><b class="amount">${money(p.amountCents)}</b>${action}</div>`}
function payments(){return `<div class="panel"><div class="row"><div><h2>Incoming Payments</h2><div class="muted">Pending first · Accepted next · Settled last</div></div><span class="pill">${session.dataMode==='production'?'Live':'Demo'}</span></div>${view.payments.map(paymentRow).join('')||'<div class="empty">No payments</div>'}</div>`}
const DELIVERY={queued:'Queued',sending:'Sending',sent:'Sent',failed:'Failed'},REMOVAL={pending:'Removing group message…',removed:'Group message removed',failed:'Group message removal failed'};
function cashoutRow(o){const cls=o.status==='pending'?'red':o.status==='cancelled'?'':o.settled?'settled':'green',meta=o.status==='done'?` · Completed${o.completedBy?` by ${safe(o.completedBy)}`:''} ${stamp(o.completedAt)}`:o.status==='cancelled'?` · Cancelled by ${safe(o.cancelledBy)} at ${stamp(o.cancelledAt)}${o.telegramRemoval?` · ${REMOVAL[o.telegramRemoval]}`:''}`:` · Pending${o.deliveryStatus?` · Telegram: ${DELIVERY[o.deliveryStatus]}`:''}`,manual=session.cashoutCompletion==='dashboard',action=o.status==='pending'?`${admin()&&o.deliveryStatus==='failed'?`<button class="btn light" data-do="retrydelivery" data-id="${safe(o.id)}">Retry Delivery</button>`:''}${admin()?`<button class="btn danger" data-do="cancel" data-id="${safe(o.id)}">Cancel</button>`:''}${manual?`<button class="btn light" data-do="done" data-id="${safe(o.id)}">Demo: Mark Done</button>`:''}`:`${admin()&&o.telegramRemoval==='failed'?`<button class="btn light" data-do="retryremoval" data-id="${safe(o.id)}">Retry Removal</button>`:''}<span class="pill">${o.status==='cancelled'?'Cancelled':o.settled?'Settled':'Completed'}</span>`;return `<div class="item ${cls}"><div class="details"><div class="name">${o.isTest?'<span class="pill test-pill">TEST — $0.00</span> ':''}${safe(o.method)} · ${safe(o.name)} · ${safe(o.gameName || 'Game not recorded')}</div><div class="small">${o.requestId?`${safe(o.requestId)} · `:''}Created by ${safe(o.createdBy)} at ${stamp(o.createdAt)}${meta}</div></div><b>${o.isTest?'TEST — $0.00':money(o.amountCents)}</b>${action}</div>`}
function cashout(){const a=view.cashouts.slice().sort((a,b)=>(a.status==='pending'?0:1)-(b.status==='pending'?0:1)||new Date(b.createdAt)-new Date(a.createdAt));return `<div class="panel form"><h2>New Cash Out Request</h2><div class="field"><label for="cashout-game">Game Name</label><select id="cashout-game" required><option value="">Select Game</option>${(view.games || []).map(game=>`<option value="${safe(game.id)}">${safe(game.name)}</option>`).join('')}</select></div><div class="field"><label for="method">Payment Method</label><select id="method">${METHODS.map(m=>`<option>${m}</option>`).join('')}</select></div><div class="field"><label for="tag">Payment Name or Tag</label><input id="tag" maxlength="80"></div><div class="field"><label for="amount">Amount in USD</label><input id="amount" inputmode="decimal" placeholder="0.00"></div>${admin()?'<label><input id="test-cashout" type="checkbox" data-do="toggletest"> Test request (TEST — $0.00, never counted)</label><div class="field"></div>':''}<button class="btn" data-do="send">Send Request</button></div><div class="panel"><h2>Cash Out Requests</h2>${a.map(cashoutRow).join('')||'<div class="empty">No cash-out requests</div>'}</div>`}
function calculations(){return `<div class="grid">${METHODS.map(m=>{const t=view.totals[m];return `<div class="panel"><h2>${m}</h2><div class="name">Lifetime Totals</div><div class="row breakdown"><span>Accepted In</span><b>${money(t.acceptedIn)}</b></div><div class="row"><span>Completed Out</span><b>${money(t.completedOut)}</b></div><div class="row"><span>Total Settlements</span><b>${money(t.totalSettlements)}</b></div><div class="name breakdown">Current Running Period</div><div class="row"><span>Running In</span><b>${money(t.runningIn)}</b></div><div class="row"><span>Running Out</span><b>${money(t.runningOut)}</b></div><div class="muted breakdown">Running Balance · Running In − Running Out</div><div class="metric ${t.running<0?'negative':''}">${money(t.running)}</div></div>`}).join('')}</div>`}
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
const views={announcements,payments,cashout,calculations,settlements,staff,trash,attention},loaders={announcements:async()=>{try{const [history,catalog,top]=await Promise.all([api(announcementPath+(announcementCursor?'?cursor='+encodeURIComponent(announcementCursor):'')),api('/api/cashout-games'),api(announcementPath+'?section=top-games'+(topCursor?'&cursor='+encodeURIComponent(topCursor):'')).catch(()=>null)]);return {...history,top,games:catalog.games}}catch(error){return {announcementLoadError:error.message}}},payments:()=>api('/api/payments'),cashout:async()=>{const [requests,catalog]=await Promise.all([api('/api/cashouts'),api('/api/cashout-games')]);return {...requests,games:catalog.games}},calculations:()=>api('/api/calculations'),settlements:()=>api('/api/settlements'),staff:()=>api('/api/staff'),attention:()=>api('/api/attention')},titles={announcements:'Cash-Out Announcements',payments:'Payments',cashout:'Cash Out',calculations:'Calculations',settlements:'Settlement History',staff:'Staff Management',trash:'Not Ours',attention:'Admin Attention'};
async function render(){if(restricted(page)&&!admin())page='payments';const current=page,generation=++renderGeneration;document.querySelectorAll('.nav').forEach(x=>x.classList.toggle('active',x.dataset.page===current));$('heading').textContent=titles[current];
  if (current==='trash') return renderRecovery(generation);
  clearTimeout(searchTimer);
  searchTimer=null;
  recoveryRequest?.abort();
  let data;try{data=await loaders[current]()}catch(e){return note(e.message)}if(current!==page||generation!==renderGeneration)return;view=data;
  // Live refreshes must not wipe what someone is typing.
  const kept=[...$('content').querySelectorAll('input[id],select[id]')].filter(x=>!isPublicationControl(x.id)&&!x.id.startsWith('top-')).map(x=>[x.id,x.type==='checkbox'?x.checked:x.value]),focused=document.activeElement?.id;
  $('content').innerHTML=views[current]();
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
const actions={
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
$('content').onclick=async e=>{const b=e.target.closest('[data-do]');if(!b||!actions[b.dataset.do])return;try{await actions[b.dataset.do](b.dataset.id);if(!['settle','showstaffpassword','showownpassword','resetpassword','toggletest','announcementpermissions','toppreview'].includes(b.dataset.do))await render()}catch(err){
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
document.querySelectorAll('.nav').forEach(b=>b.onclick=()=>{page=b.dataset.page;render()});
$('confirm-settlement').onclick=async e=>{e.preventDefault();$('settlement-dialog').close();const p=pendingPreview;pendingPreview=null;if(!p?.ok)return;try{await post('/api/settlements',{paymentId:p.selected.id})}catch(err){note(err.message)}render()};
$('confirm-reset-password').onclick=async e=>{e.preventDefault();const password=$('reset-password').value;if(password.length<8)return note('Password must be at least 8 characters.');const u=resetTarget;try{await post(`/api/staff/${encodeURIComponent(u.id)}/password`,{password});$('password-dialog').close();$('reset-password').value='';note(`Password reset for ${u.username}. Their active sessions were signed out.`)}catch(err){note(err.message)}};
document.querySelectorAll('[data-toggle-password]').forEach(b=>b.onclick=()=>{const input=$(b.dataset.togglePassword),show=input.type==='password';input.type=show?'text':'password';b.textContent=show?'Hide':'Show';b.setAttribute('aria-pressed',String(show))});
$('password-dialog').addEventListener('close',()=>{$('reset-password').value=''});
$('reset').onclick=async()=>{if(!admin()||!confirm('Reset all demo transaction data? Accounts are not affected.'))return;try{await post('/api/demo/reset');page='payments';await render();note('Demo data reset.')}catch(err){note(err.message)}};
$('logout').onclick=async()=>{try{await post('/api/auth/logout')}catch{}location.replace('/login')};

(async()=>{try{session=await api('/api/session')}catch{return}
  // Staff never receive admin-only navigation: it is removed, not just hidden.
  if(!admin())document.querySelectorAll('.admin-only').forEach(x=>x.remove());
  const live=session.dataMode==='production';if(live){$('reset')?.remove();document.querySelector('header .muted').textContent='Live ledger';document.querySelector('.foot').textContent='Live ledger · Server-side authentication and authorization · Payments require staff/admin acceptance.'}
  $('session-label').textContent=`${session.user.username} · ${admin()?'Admin':'Staff'} · ${live?'Live':'Demo'}`;render();connectLive();refreshAttentionCount()})();
async function refreshAttentionCount(){if(!admin())return;try{setAttentionCount((await api('/api/attention')).pendingCount)}catch{}}
