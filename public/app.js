'use strict';
/* Accumax Support Desk — single-page front end (no build step). */

const $ = (sel, root = document) => root.querySelector(sel);
const state = { me: null, meta: null };

// ---- helpers ---------------------------------------------------------------
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const label = (v) => String(v || '').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
const badge = (v) => (v ? `<span class="badge b-${esc(v)}">${esc(label(v))}</span>` : '');
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const pad = (n) => String(n).padStart(2, '0');
function fmtDuration(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  return h ? `${h}h ${pad(m)}m` : `${m}m`;
}
function fmtClock(sec) {
  sec = Math.max(0, Math.floor(sec));
  return `${pad(Math.floor(sec / 3600))}:${pad(Math.floor((sec % 3600) / 60))}:${pad(sec % 60)}`;
}
function fmtSpan(sec) {
  sec = Math.max(0, Math.floor(sec));
  // Office-hours time: shown in hours and minutes only, since a "day" is not 24 h here.
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  if (h) return `${h}h ${pad(m)}m`;
  return m ? `${m}m` : '<1m';
}
function fmtSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, '')} MB`;
}
// SLA chips. Running clocks carry data-due so the ticker below keeps them current.
const SLA_DONE = { met: 'Met', breached: 'Breached', paused: 'Paused' };
const slaRunningText = (remaining) => (remaining < 0 ? `Overdue ${fmtSpan(-remaining)}` : `${fmtSpan(remaining)} left`);
function slaChip(t, prefix = '') {
  if (!t) return '';
  if (SLA_DONE[t.state]) return `<span class="badge s-${t.state}">${esc(prefix)}${SLA_DONE[t.state]}</span>`;
  return `<span class="badge s-${t.state}" data-due="${esc(t.due_at)}" data-target="${t.target_minutes}" data-prefix="${esc(prefix)}">${esc(prefix)}${slaRunningText(t.remaining_seconds)}</span>`;
}
// One chip per ticket for lists: the response clock until someone picks it up, then the resolution clock.
const slaSummary = (sla) => (!sla ? '' : ['met', 'breached'].includes(sla.response.state)
  ? slaChip(sla.resolution) : slaChip(sla.response, 'Respond: '));
const options = (list, selected, { blank } = {}) =>
  (blank !== undefined ? `<option value="">${esc(blank)}</option>` : '') +
  list.map((o) => {
    const [value, text] = typeof o === 'object' ? [o.id, o.name] : [o, label(o)];
    return `<option value="${esc(value)}"${String(value) === String(selected ?? '') ? ' selected' : ''}>${esc(text)}</option>`;
  }).join('');
// <input type="datetime-local"> value for a Date, in local time
const localInput = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

async function api(method, url, body) {
  const isFile = body instanceof Blob;
  const res = await fetch(`/api${url}`, {
    method,
    headers: body ? { 'Content-Type': isFile ? 'application/octet-stream' : 'application/json' } : {},
    body: isFile ? body : body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.me) { state.me = null; renderLogin(); }
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status });
  return data;
}

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

/** Open a modal form. onSubmit gets the field values; throw to show an error. */
function openDialog(title, bodyHtml, submitLabel, onSubmit, { danger = false } = {}) {
  const dlg = $('#dialog');
  dlg.innerHTML = `
    <form class="form" method="dialog">
      <h2>${esc(title)}</h2>
      ${bodyHtml}
      <div class="error" role="alert"></div>
      <div class="actions">
        <button type="button" data-close>Cancel</button>
        <button type="submit" class="${danger ? 'danger' : 'primary'}">${esc(submitLabel)}</button>
      </div>
    </form>`;
  const form = $('form', dlg);
  $('[data-close]', dlg).onclick = () => dlg.close();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const btn = $('button[type=submit]', form);
    btn.disabled = true;
    $('.error', form).textContent = '';
    try {
      await onSubmit(Object.fromEntries(new FormData(form)));
      dlg.close();
    } catch (err) {
      $('.error', form).textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  };
  dlg.showModal();
}

// live timers for running sessions
setInterval(() => {
  for (const el of document.querySelectorAll('[data-since]')) {
    el.textContent = fmtClock((Date.now() - new Date(el.dataset.since).getTime()) / 1000);
  }
  for (const el of document.querySelectorAll('[data-due]')) {
    const remaining = BizHours.remainingSeconds(Date.now(), new Date(el.dataset.due).getTime());
    const state = remaining < 0 ? 'overdue' : remaining < Number(el.dataset.target) * 60 * 0.2 ? 'due_soon' : 'on_track';
    el.className = `badge s-${state}`;
    el.textContent = el.dataset.prefix + slaRunningText(remaining);
  }
}, 1000);
const timer = (iso) => `<span class="mono" data-since="${esc(iso)}">${fmtClock((Date.now() - new Date(iso).getTime()) / 1000)}</span>`;

async function loadMeta() {
  state.meta = await api('GET', '/meta');
  BizHours.setHolidays(state.meta.holidays);
  renderLicenseBanner();
}

// ---- shell + routing -------------------------------------------------------
const NAV = [['#/', 'Dashboard'], ['#/tickets', 'Tickets'], ['#/sessions', 'Remote sessions'], ['#/clients', 'Clients']];

function renderShell() {
  const nav = [...NAV, ...(state.me.role === 'admin' ? [['#/users', 'Admin']] : [])];
  $('#app').innerHTML = `
    <div class="shell">
      <nav class="side">
        <div class="brand"><span class="brand-mark">AS</span> Accumax Support Desk</div>
        ${nav.map(([href, text]) => `<a href="${href}" data-nav="${href}">${text}${href === '#/sessions' ? '<span class="pill hidden" id="live-count"></span>' : ''}</a>`).join('')}
        <div class="who">
          <div><b>${esc(state.me.name)}</b><span class="role">${esc(label(state.me.role))}</span></div>
          <div class="row">
            <button class="ghost" data-action="password">Password</button>
            <button class="ghost" data-action="logout">Sign out</button>
            <button class="ghost" data-action="theme" title="Switch between light, dark and automatic">${Theme.label()}</button>
          </div>
        </div>
      </nav>
      <div class="content">
        <div id="license-banner" class="banner hidden" role="status"></div>
        <main id="view"></main>
      </div>
    </div>`;
  renderLicenseBanner();
}

// Shown on every page while on trial, close to the end date, or read-only.
function renderLicenseBanner() {
  const el = $('#license-banner');
  const lic = state.meta && state.meta.license;
  if (!el || !lic) return;
  el.textContent = lic.message || '';
  el.classList.toggle('hidden', !lic.message);
  el.classList.toggle('stop', !lic.writable);
}

const routes = [
  [/^#\/$/, viewDashboard],
  [/^#\/tickets$/, viewTickets],
  [/^#\/tickets\/new$/, viewNewTicket],
  [/^#\/tickets\/(\d+)$/, viewTicket],
  [/^#\/sessions$/, viewSessions],
  [/^#\/clients$/, viewClients],
  [/^#\/users$/, viewUsers],
];

async function route() {
  if (!state.me) return renderLogin();
  if (!$('#view')) renderShell();
  const [pathPart, query = ''] = (location.hash || '#/').split('?');
  const section = '#/' + (pathPart.split('/')[1] || '');
  for (const a of document.querySelectorAll('[data-nav]')) a.classList.toggle('on', a.dataset.nav === section);
  const view = $('#view');
  view.onpaste = null;
  for (const [re, fn] of routes) {
    const m = re.exec(pathPart);
    if (!m) continue;
    try {
      await fn(view, ...m.slice(1), new URLSearchParams(query));
    } catch (err) {
      if (state.me) view.innerHTML = `<div class="card empty">${esc(err.message)}</div>`;
    }
    return;
  }
  location.hash = '#/';
}
window.addEventListener('hashchange', route);

function setLiveCount(n) {
  const el = $('#live-count');
  if (!el) return;
  el.textContent = n;
  el.classList.toggle('hidden', !n);
}

// ---- login -----------------------------------------------------------------
function renderLogin() {
  $('#app').innerHTML = `
    <div class="login">
      <form class="card form" id="login">
        <div>
          <h1>Accumax Support Desk</h1>
          <div class="muted">Sign in to log and track client remote sessions.</div>
        </div>
        <label>Username <input name="username" autocomplete="username" required autofocus></label>
        <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
        <div class="error" role="alert"></div>
        <button class="primary" type="submit">Sign in</button>
        <button class="theme" type="button" data-action="theme" title="Switch between light, dark and automatic">${Theme.label()}</button>
      </form>
    </div>`;
  $('#login').onsubmit = async (e) => {
    e.preventDefault();
    const form = e.target;
    try {
      state.me = await api('POST', '/auth/login', Object.fromEntries(new FormData(form)));
      await loadMeta();
      route();
    } catch (err) {
      $('.error', form).textContent = err.message;
    }
  };
}

// ---- shared pieces ---------------------------------------------------------
function ticketTable(tickets, emptyText) {
  if (!tickets.length) return `<div class="empty">${esc(emptyText)}</div>`;
  return `<div class="table-wrap"><table>
    <thead><tr><th>Ticket</th><th>Client</th><th>Status</th><th>Priority</th><th>SLA</th><th>Assignee</th><th class="nowrap">Remote time</th><th>Updated</th></tr></thead>
    <tbody>${tickets.map((t) => `
      <tr class="link" data-href="#/tickets/${t.id}">
        <td><a href="#/tickets/${t.id}"><b>${esc(t.number)}</b></a> ${t.active_sessions ? '<span class="live-dot small">LIVE</span>' : ''}<br>${esc(t.title)}</td>
        <td>${esc(t.client_name)}</td>
        <td>${badge(t.status)}</td>
        <td>${badge(t.priority)}</td>
        <td class="nowrap">${slaSummary(t.sla)}</td>
        <td>${t.assignee_name ? esc(t.assignee_name) : '<span class="muted">Unassigned</span>'}</td>
        <td class="nowrap">${t.session_count ? `${fmtDuration(t.total_seconds)} <span class="muted small">· ${t.session_count}</span>` : '<span class="muted">—</span>'}</td>
        <td class="nowrap muted">${fmtDate(t.updated_at)}</td>
      </tr>`).join('')}
    </tbody></table></div>`;
}

const SESSION_FIELDS = () => `
  <div class="grid2">
    <label>Remote tool <select name="tool" required>${options(state.meta.tools)}</select></label>
    <label>Machine / host <input name="target" maxlength="160" placeholder="e.g. SCADA-SRV-01"></label>
  </div>
  <div class="grid2">
    <label>Remote ID / address <input name="remote_id" maxlength="120" placeholder="ID or IP — never a password"></label>
    <label>Purpose <input name="purpose" maxlength="1000" placeholder="What are you connecting for?"></label>
  </div>`;

const OUTCOME_FIELDS = (ticketStatus) => `
  <label>Work done <textarea name="summary" required maxlength="5000" placeholder="What was checked, changed or fixed?"></textarea></label>
  <div class="grid2">
    <label>Outcome <select name="outcome" required>${options(state.meta.outcomes)}</select></label>
    ${ticketStatus ? `<label>Ticket status after <select name="ticket_status">${options(state.meta.statuses, ticketStatus)}</select></label>` : ''}
  </div>`;

function endSessionDialog(session, ticketStatus, done) {
  openDialog(`End remote session — ${session.tool}`, OUTCOME_FIELDS(ticketStatus), 'End session', async (f) => {
    await api('POST', `/sessions/${session.id}/end`, f);
    toast('Session ended and logged');
    done();
  }, { danger: true });
}

// ---- dashboard -------------------------------------------------------------
async function viewDashboard(view) {
  const d = await api('GET', '/dashboard');
  setLiveCount(d.active_sessions.length);
  const s = d.by_status;
  view.innerHTML = `
    <div class="head">
      <div class="grow"><h1>Dashboard</h1><div class="sub">Welcome back, ${esc(state.me.name)}</div></div>
      <a class="btn primary" href="#/tickets/new">+ New ticket</a>
    </div>
    <div class="stats">
      <div class="stat live"><div class="n">${d.active_sessions.length}</div><div class="l">Live sessions</div></div>
      <div class="stat"><div class="n">${s.open}</div><div class="l">Open</div></div>
      <div class="stat"><div class="n">${s.in_progress}</div><div class="l">In progress</div></div>
      <div class="stat"><div class="n">${s.pending_client}</div><div class="l">Pending client</div></div>
      <a class="stat${d.sla_overdue ? ' live' : ''}" href="#/tickets?status=active&sla=overdue"><div class="n">${d.sla_overdue}</div><div class="l">SLA overdue</div></a>
      <div class="stat"><div class="n">${d.unassigned}</div><div class="l">Unassigned</div></div>
      <div class="stat"><div class="n">${fmtDuration(d.month.seconds)}</div><div class="l">Remote time this month · ${d.month.sessions} sessions</div></div>
    </div>
    <div class="stack">
      <div class="card flush"><h2>Live remote sessions</h2>
        ${d.active_sessions.length ? `<div class="table-wrap"><table>
          <thead><tr><th>Elapsed</th><th>Engineer</th><th>Client</th><th>Ticket</th><th>Tool</th><th></th></tr></thead>
          <tbody>${d.active_sessions.map((x) => `
            <tr>
              <td class="nowrap"><span class="live-dot">${timer(x.started_at)}</span></td>
              <td>${esc(x.engineer_name)}</td>
              <td>${esc(x.client_name)}</td>
              <td><a href="#/tickets/${x.ticket_id}"><b>${esc(x.ticket_number)}</b></a> ${esc(x.ticket_title)}</td>
              <td>${esc(x.tool)}${x.target ? ` <span class="muted">· ${esc(x.target)}</span>` : ''}</td>
              <td class="right">${x.engineer_id === state.me.id || state.me.role === 'admin'
                ? `<button class="sm danger" data-end="${x.id}">End</button>` : ''}</td>
            </tr>`).join('')}
          </tbody></table></div>` : '<div class="empty">No remote session is running right now.</div>'}
      </div>
      <div class="card flush"><h2>My open tickets</h2>${ticketTable(d.my_tickets, 'Nothing assigned to you.')}</div>
      <div class="card flush"><h2>Recently created</h2>${ticketTable(d.recent_tickets, 'No tickets yet — create the first one.')}</div>
    </div>`;
  for (const btn of view.querySelectorAll('[data-end]')) {
    const session = d.active_sessions.find((x) => x.id === Number(btn.dataset.end));
    btn.onclick = () => endSessionDialog(session, null, route);
  }
}

// ---- tickets ---------------------------------------------------------------
async function viewTickets(view, params) {
  const f = {
    q: params.get('q') || '', status: params.get('status') ?? 'active',
    client_id: params.get('client_id') || '', assignee_id: params.get('assignee_id') || '', priority: params.get('priority') || '', sla: params.get('sla') || '',
  };
  const [tickets, clients] = await Promise.all([
    api('GET', `/tickets?${new URLSearchParams(Object.entries(f).filter(([, v]) => v))}`),
    api('GET', '/clients'),
  ]);
  view.innerHTML = `
    <div class="head">
      <div class="grow"><h1>Tickets</h1><div class="sub">${tickets.length} shown</div></div>
      <a class="btn primary" href="#/tickets/new">+ New ticket</a>
    </div>
    <form class="filters" id="filters">
      <input class="search" name="q" type="search" placeholder="Search title, client or RS-number" value="${esc(f.q)}">
      <select name="status" aria-label="Status">
        <option value="active"${f.status === 'active' ? ' selected' : ''}>All active</option>
        <option value=""${f.status === '' ? ' selected' : ''}>Any status</option>
        ${options(state.meta.statuses, f.status)}
      </select>
      <select name="client_id" aria-label="Client">${options(clients, f.client_id, { blank: 'All clients' })}</select>
      <select name="assignee_id" aria-label="Assignee">
        <option value="">Any assignee</option>
        <option value="none"${f.assignee_id === 'none' ? ' selected' : ''}>Unassigned</option>
        ${options(state.meta.engineers, f.assignee_id)}
      </select>
      <select name="priority" aria-label="Priority">${options(state.meta.priorities, f.priority, { blank: 'Any priority' })}</select>
      <select name="sla" aria-label="SLA"><option value="">Any SLA</option><option value="overdue"${f.sla === 'overdue' ? ' selected' : ''}>SLA overdue</option></select>
    </form>
    <div class="card flush">${ticketTable(tickets, 'No tickets match these filters.')}</div>`;
  const form = $('#filters');
  const apply = () => { location.hash = `#/tickets?${new URLSearchParams(new FormData(form))}`; };
  form.onchange = apply;
  form.onsubmit = (e) => { e.preventDefault(); apply(); };
}

async function viewNewTicket(view, params) {
  const clients = (await api('GET', '/clients')).filter((c) => c.active);
  if (!clients.length) {
    view.innerHTML = `<div class="head"><h1>New ticket</h1></div>
      <div class="card empty">Add a client first, then you can open tickets for them.<br><br><a class="btn primary" href="#/clients">Go to clients</a></div>`;
    return;
  }
  view.innerHTML = `
    <div class="head"><h1>New ticket</h1></div>
    <form class="card form" id="new-ticket">
      <div class="grid2">
        <label>Client <select name="client_id" required>${options(clients, params.get('client_id'), { blank: 'Select client…' })}</select></label>
        <label>Assign to <select name="assignee_id">${options(state.meta.engineers, state.me.id, { blank: 'Unassigned' })}</select></label>
      </div>
      <label>Issue title <input name="title" required maxlength="200" placeholder="Short summary of the problem"></label>
      <label>Details <textarea name="description" maxlength="5000" placeholder="Symptoms, affected machine, error messages…"></textarea></label>
      <div class="grid2">
        <label>Category <select name="category" required>${options(state.meta.categories)}</select></label>
        <label>Priority <select name="priority" required>${options(state.meta.priorities, 'medium')}</select></label>
      </div>
      <div class="grid2">
        <label>Requested by <input name="requested_by" maxlength="120" placeholder="Client contact name"></label>
        <label>Requested via <select name="request_channel">${options(state.meta.channels, '', { blank: '—' })}</select></label>
      </div>
      <div class="error" role="alert"></div>
      <div class="actions">
        <a class="btn" href="#/tickets">Cancel</a>
        <button class="primary" type="submit">Create ticket</button>
      </div>
    </form>`;
  $('#new-ticket').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const t = await api('POST', '/tickets', Object.fromEntries(new FormData(e.target)));
      toast(`${t.number} created`);
      location.hash = `#/tickets/${t.id}`;
    } catch (err) {
      $('.error', e.target).textContent = err.message;
    }
  };
}

const ACTIVITY_TEXT = {
  created: () => 'opened the ticket',
  comment: () => 'added a note',
  status: (a) => `changed status: ${a.body}`,
  priority: (a) => `changed priority: ${a.body}`,
  assigned: (a) => `assigned to ${a.body}`,
  edited: () => 'edited the ticket details',
  session_start: (a) => `started a remote session (${a.body})`,
  session_end: (a) => `ended the remote session — ${a.body}`,
  session_logged: (a) => `logged a past remote session (${a.body})`,
  attachment: (a) => `attached ${a.body}`,
  attachment_removed: (a) => `removed attachment ${a.body}`,
};

async function viewTicket(view, id) {
  const t = await api('GET', `/tickets/${id}`);
  const reload = () => viewTicket(view, id);
  const closed = ['resolved', 'closed'].includes(t.status);
  const canEnd = (s) => s.engineer_id === state.me.id || state.me.role === 'admin';

  view.innerHTML = `
    <div class="head">
      <div class="grow">
        <div class="sub"><a href="#/tickets">Tickets</a> / ${esc(t.number)}</div>
        <h1>${esc(t.title)}</h1>
      </div>
      <button data-action="edit">Edit</button>
      <button data-action="log-past">Log past session</button>
      <button class="primary" data-action="start"${closed ? ' disabled title="Reopen the ticket first"' : ''}>▶ Start remote session</button>
    </div>
    <div class="cols">
      <div class="stack">
        ${t.description ? `<div class="card"><h2>Details</h2><div class="pre">${esc(t.description)}</div></div>` : ''}
        <div class="card">
          <h2>Remote sessions <span class="muted">· ${t.session_count} · ${fmtDuration(t.total_seconds)} total</span></h2>
          ${t.sessions.length ? t.sessions.map((s) => `
            <div class="session${s.ended_at ? '' : ' is-live'}">
              <div class="row">
                <b>${esc(s.tool)}</b>${s.target ? `<span class="muted">${esc(s.target)}</span>` : ''}
                <span class="grow"></span>
                ${s.ended_at ? `${badge(s.outcome)} <b>${fmtDuration(s.duration_seconds)}</b>`
                  : `<span class="live-dot timer">${timer(s.started_at)}</span>
                     ${canEnd(s) ? `<button class="sm danger" data-end="${s.id}">■ End session</button>` : ''}`}
              </div>
              <div class="muted small">${esc(s.engineer_name)} · ${fmtDate(s.started_at)}${s.ended_at ? ` → ${fmtDate(s.ended_at)}` : ''}${s.remote_id ? ` · ID ${esc(s.remote_id)}` : ''}</div>
              ${s.purpose ? `<div><span class="muted">Purpose:</span> ${esc(s.purpose)}</div>` : ''}
              ${s.summary ? `<div class="pre">${esc(s.summary)}</div>` : ''}
            </div>`).join('') : '<div class="empty">No remote session yet. Press “Start remote session” when you connect.</div>'}
        </div>
        <div class="card">
          <h2>Attachments <span class="muted">· ${t.attachments.length}</span></h2>
          ${t.attachments.length ? `<ul class="files">${t.attachments.map((a) => `
            <li>
              <a href="/api/attachments/${a.id}" download="${esc(a.filename)}">${esc(a.filename)}</a>
              <span class="muted small">${fmtSize(a.size)} · ${esc(a.user_name)} · ${fmtDate(a.created_at)}</span>
              <span class="grow"></span>
              ${a.user_id === state.me.id || state.me.role === 'admin' ? `<button class="sm" data-remove="${a.id}">Remove</button>` : ''}
            </li>`).join('')}</ul>` : ''}
          <label class="drop" id="drop">
            <input type="file" id="files" multiple class="hidden">
            <span><b>Choose files</b>, drop them here, or paste a screenshot (Ctrl+V)</span>
            <span class="muted small">Screenshots, logs, small files — up to ${fmtSize(state.meta.max_upload_bytes)} each</span>
          </label>
        </div>
        <div class="card">
          <h2>Activity</h2>
          <form class="form" id="comment">
            <textarea name="body" required maxlength="5000" placeholder="Add a note — call with client, findings, next step…"></textarea>
            <div class="actions"><button type="submit">Add note</button></div>
          </form>
          <br>
          <ul class="timeline">${t.activity.map((a) => `
            <li class="t-${esc(a.type)}"><span class="dot"></span>
              <div><b>${esc(a.user_name)}</b> ${esc((ACTIVITY_TEXT[a.type] || (() => a.type))(a))}
                <span class="muted small">· ${fmtDate(a.created_at)}</span>
                ${a.type === 'comment' ? `<div class="body pre">${esc(a.body)}</div>` : ''}
              </div></li>`).join('')}
          </ul>
        </div>
      </div>
      <div class="stack">
        <div class="card form">
          <label>Status <select data-field="status">${options(state.meta.statuses, t.status)}</select></label>
          <label>Priority <select data-field="priority">${options(state.meta.priorities, t.priority)}</select></label>
          <label>Assignee <select data-field="assignee_id">${options(state.meta.engineers, t.assignee_id, { blank: 'Unassigned' })}</select></label>
        </div>
        <div class="card">
          <h2>SLA <span class="muted small">· office hours ${esc(state.meta.office_hours)}</span></h2>
          <dl class="kv">
            <dt>First response</dt><dd>${slaChip(t.sla.response)}<br><span class="muted small">target ${fmtSpan(t.sla.response.target_minutes * 60)} · due ${fmtDate(t.sla.response.due_at)}</span></dd>
            <dt>Resolution</dt><dd>${slaChip(t.sla.resolution)}<br><span class="muted small">target ${fmtSpan(t.sla.resolution.target_minutes * 60)} · ${t.sla.resolution.state === 'paused' ? 'clock stopped while pending client' : `due ${fmtDate(t.sla.resolution.due_at)}`}</span></dd>
          </dl>
        </div>
        <div class="card">
          <h2>Ticket</h2>
          <dl class="kv">
            <dt>Number</dt><dd class="mono">${esc(t.number)}</dd>
            <dt>Category</dt><dd>${esc(t.category)}</dd>
            <dt>Requested by</dt><dd>${esc(t.requested_by) || '—'}${t.request_channel ? ` <span class="muted">via ${esc(t.request_channel)}</span>` : ''}</dd>
            <dt>Opened</dt><dd>${fmtDate(t.created_at)}<br><span class="muted small">by ${esc(t.created_by_name)}</span></dd>
            ${t.closed_at ? `<dt>Closed</dt><dd>${fmtDate(t.closed_at)}</dd>` : ''}
          </dl>
        </div>
        <div class="card">
          <h2>Client</h2>
          <dl class="kv">
            <dt>Company</dt><dd><a href="#/tickets?status=&client_id=${t.client.id}">${esc(t.client.name)}</a></dd>
            <dt>Contact</dt><dd>${esc(t.client.contact_name) || '—'}</dd>
            <dt>Phone</dt><dd>${esc(t.client.contact_phone) || '—'}</dd>
            <dt>Email</dt><dd>${esc(t.client.contact_email) || '—'}</dd>
            <dt>Site</dt><dd>${esc(t.client.site) || '—'}</dd>
            ${t.client.notes ? `<dt>Notes</dt><dd class="pre">${esc(t.client.notes)}</dd>` : ''}
          </dl>
        </div>
      </div>
    </div>`;

  for (const sel of view.querySelectorAll('[data-field]')) {
    sel.onchange = async () => {
      try {
        await api('PATCH', `/tickets/${id}`, { [sel.dataset.field]: sel.value });
        toast('Ticket updated');
      } catch (err) { toast(err.message); }
      reload();
    };
  }
  // attachments: file picker, drag and drop, or paste
  const uploadFiles = async (files) => {
    if (!files.length) return;
    let done = 0;
    for (const file of files) {
      try {
        if (file.size > state.meta.max_upload_bytes) throw new Error(`${file.name} is larger than ${fmtSize(state.meta.max_upload_bytes)}`);
        const name = file.name || `pasted-${Date.now()}.png`;
        await api('POST', `/tickets/${id}/attachments?name=${encodeURIComponent(name)}`, file);
        done++;
      } catch (err) { toast(err.message); }
    }
    if (done) toast(done === 1 ? 'File attached' : `${done} files attached`);
    reload();
  };
  const drop = $('#drop');
  $('#files').onchange = (e) => uploadFiles([...e.target.files]);
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); uploadFiles([...e.dataTransfer.files]); };
  view.onpaste = (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { e.preventDefault(); uploadFiles(files); }
  };
  for (const btn of view.querySelectorAll('[data-remove]')) {
    const a = t.attachments.find((x) => x.id === Number(btn.dataset.remove));
    btn.onclick = () => openDialog('Remove attachment', `<p>Remove <b>${esc(a.filename)}</b> from this ticket? The file is deleted.</p>`,
      'Remove', async () => { await api('DELETE', `/attachments/${a.id}`, {}); toast('Attachment removed'); reload(); }, { danger: true });
  }
  $('#comment').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('POST', `/tickets/${id}/comments`, Object.fromEntries(new FormData(e.target)));
      reload();
    } catch (err) { toast(err.message); }
  };
  for (const btn of view.querySelectorAll('[data-end]')) {
    const s = t.sessions.find((x) => x.id === Number(btn.dataset.end));
    btn.onclick = () => endSessionDialog(s, t.status, reload);
  }
  $('[data-action=start]', view).onclick = () => openDialog('Start remote session', SESSION_FIELDS(), 'Start session', async (f) => {
    await api('POST', `/tickets/${id}/sessions`, f);
    toast('Session started — timer is running');
    reload();
  });
  $('[data-action=log-past]', view).onclick = () => {
    const end = new Date(), start = new Date(end.getTime() - 30 * 60e3);
    openDialog('Log a past remote session', `
      ${SESSION_FIELDS()}
      <div class="grid2">
        <label>Started <input type="datetime-local" name="started_at" required value="${localInput(start)}"></label>
        <label>Ended <input type="datetime-local" name="ended_at" required value="${localInput(end)}"></label>
      </div>
      ${OUTCOME_FIELDS(null)}`, 'Save session', async (f) => {
      await api('POST', `/tickets/${id}/sessions`, {
        ...f, started_at: new Date(f.started_at).toISOString(), ended_at: new Date(f.ended_at).toISOString(),
      });
      toast('Session logged');
      reload();
    });
  };
  $('[data-action=edit]', view).onclick = () => openDialog(`Edit ${t.number}`, `
    <label>Issue title <input name="title" required maxlength="200" value="${esc(t.title)}"></label>
    <label>Details <textarea name="description" maxlength="5000">${esc(t.description)}</textarea></label>
    <div class="grid2">
      <label>Category <select name="category">${options(state.meta.categories, t.category)}</select></label>
      <label>Requested via <select name="request_channel">${options(state.meta.channels, t.request_channel, { blank: '—' })}</select></label>
    </div>
    <label>Requested by <input name="requested_by" maxlength="120" value="${esc(t.requested_by)}"></label>`, 'Save', async (f) => {
    await api('PATCH', `/tickets/${id}`, f);
    reload();
  });
}

// ---- remote sessions log ---------------------------------------------------
async function viewSessions(view, params) {
  const f = { engineer_id: params.get('engineer_id') || '', client_id: params.get('client_id') || '', from: params.get('from') || '', to: params.get('to') || '' };
  const q = new URLSearchParams();
  if (f.engineer_id) q.set('engineer_id', f.engineer_id);
  if (f.client_id) q.set('client_id', f.client_id);
  if (f.from) q.set('from', new Date(`${f.from}T00:00`).toISOString());
  if (f.to) { const d = new Date(`${f.to}T00:00`); d.setDate(d.getDate() + 1); q.set('to', d.toISOString()); }
  const [sessions, clients] = await Promise.all([api('GET', `/sessions?${q}`), api('GET', '/clients')]);
  setLiveCount(sessions.filter((s) => !s.ended_at).length);
  const total = sessions.reduce((n, s) => n + s.duration_seconds, 0);
  view.innerHTML = `
    <div class="head">
      <div class="grow"><h1>Remote sessions</h1><div class="sub">${sessions.length} sessions · ${fmtDuration(total)} total</div></div>
      <a class="btn" href="/api/sessions.csv?${esc(q)}" download>Export CSV</a>
    </div>
    <form class="filters" id="filters">
      <select name="engineer_id" aria-label="Engineer">${options(state.meta.engineers, f.engineer_id, { blank: 'All engineers' })}</select>
      <select name="client_id" aria-label="Client">${options(clients, f.client_id, { blank: 'All clients' })}</select>
      <label class="row">From <input type="date" name="from" value="${esc(f.from)}"></label>
      <label class="row">To <input type="date" name="to" value="${esc(f.to)}"></label>
    </form>
    <div class="card flush">
      ${sessions.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Started</th><th>Duration</th><th>Engineer</th><th>Client</th><th>Ticket</th><th>Tool</th><th>Outcome</th><th>Work done</th></tr></thead>
        <tbody>${sessions.map((s) => `
          <tr class="link" data-href="#/tickets/${s.ticket_id}">
            <td class="nowrap">${fmtDate(s.started_at)}</td>
            <td class="nowrap">${s.ended_at ? fmtDuration(s.duration_seconds) : `<span class="live-dot">${timer(s.started_at)}</span>`}</td>
            <td>${esc(s.engineer_name)}</td>
            <td>${esc(s.client_name)}</td>
            <td><a href="#/tickets/${s.ticket_id}"><b>${esc(s.ticket_number)}</b></a><br><span class="muted small">${esc(s.ticket_title)}</span></td>
            <td>${esc(s.tool)}${s.target ? `<br><span class="muted small">${esc(s.target)}</span>` : ''}</td>
            <td>${s.ended_at ? badge(s.outcome) : '<span class="muted">In progress</span>'}</td>
            <td class="pre">${esc(s.summary)}</td>
          </tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">No remote sessions in this range.</div>'}
    </div>`;
  const form = $('#filters');
  form.onchange = () => { location.hash = `#/sessions?${new URLSearchParams(new FormData(form))}`; };
}

// ---- clients ---------------------------------------------------------------
async function viewClients(view) {
  const clients = await api('GET', '/clients');
  const dialog = (c) => openDialog(c ? `Edit ${c.name}` : 'New client', `
    <label>Company name <input name="name" required maxlength="160" value="${esc(c?.name)}"></label>
    <div class="grid2">
      <label>Contact person <input name="contact_name" maxlength="120" value="${esc(c?.contact_name)}"></label>
      <label>Phone <input name="contact_phone" maxlength="60" value="${esc(c?.contact_phone)}"></label>
    </div>
    <div class="grid2">
      <label>Email <input name="contact_email" type="email" maxlength="160" value="${esc(c?.contact_email)}"></label>
      <label>Site / location <input name="site" maxlength="200" value="${esc(c?.site)}"></label>
    </div>
    <label>Notes <textarea name="notes" maxlength="2000" placeholder="Remote access window, who to call first… (no passwords)">${esc(c?.notes)}</textarea></label>
    ${c ? `<label>Status <select name="active"><option value="1"${c.active ? ' selected' : ''}>Active</option><option value=""${c.active ? '' : ' selected'}>Inactive</option></select></label>` : ''}`,
  c ? 'Save' : 'Add client', async (f) => {
    if (c) await api('PATCH', `/clients/${c.id}`, { ...f, active: Boolean(f.active) });
    else await api('POST', '/clients', f);
    toast(c ? 'Client saved' : 'Client added');
    viewClients(view);
  });
  view.innerHTML = `
    <div class="head">
      <div class="grow"><h1>Clients</h1><div class="sub">${clients.length} clients</div></div>
      <button class="primary" data-action="new">+ New client</button>
    </div>
    <div class="card flush">
      ${clients.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Client</th><th>Contact</th><th>Phone</th><th>Email</th><th>Open</th><th>All tickets</th><th></th></tr></thead>
        <tbody>${clients.map((c) => `
          <tr>
            <td><b>${esc(c.name)}</b>${c.active ? '' : ' <span class="badge">Inactive</span>'}${c.site ? `<br><span class="muted small">${esc(c.site)}</span>` : ''}</td>
            <td>${esc(c.contact_name) || '—'}</td>
            <td class="nowrap">${esc(c.contact_phone) || '—'}</td>
            <td>${esc(c.contact_email) || '—'}</td>
            <td>${c.open_tickets}</td>
            <td><a href="#/tickets?status=&client_id=${c.id}">${c.ticket_count} tickets</a></td>
            <td class="right nowrap">
              ${c.active ? `<a class="btn sm" href="#/tickets/new?client_id=${c.id}">+ Ticket</a>` : ''}
              <button class="sm" data-edit="${c.id}">Edit</button>
            </td>
          </tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">No clients yet. Add the first client to start opening tickets.</div>'}
    </div>`;
  $('[data-action=new]', view).onclick = () => dialog(null);
  for (const btn of view.querySelectorAll('[data-edit]')) {
    btn.onclick = () => dialog(clients.find((c) => c.id === Number(btn.dataset.edit)));
  }
}

// ---- users (admin) ---------------------------------------------------------
async function viewUsers(view) {
  const [users, sla] = await Promise.all([api('GET', '/users'), api('GET', '/sla')]);
  const refresh = async () => { await loadMeta(); viewUsers(view); };
  const holidays = await api('GET', '/holidays');
  const today = localInput(new Date()).slice(0, 10);
  const upcoming = holidays.filter((h) => h.date >= today);
  const holidayDay = (date) => new Date(`${date}T00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  view.innerHTML = `
    <div class="head">
      <div class="grow"><h1>Admin</h1><div class="sub">Engineers who can sign in, SLA targets, license, and public holidays</div></div>
      <button class="primary" data-action="new">+ New user</button>
    </div>
    <div class="card flush"><div class="table-wrap"><table>
      <thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Status</th><th></th></tr></thead>
      <tbody>${users.map((u) => `
        <tr>
          <td><b>${esc(u.name)}</b></td><td class="mono">${esc(u.username)}</td>
          <td>${esc(label(u.role))}</td>
          <td>${u.active ? '<span class="badge b-resolved">Active</span>' : '<span class="badge">Disabled</span>'}</td>
          <td class="right"><button class="sm" data-edit="${u.id}">Edit</button></td>
        </tr>`).join('')}
      </tbody></table></div></div>
    <br>
    <form class="card form" id="sla">
      <div><h2>SLA targets</h2>
        <div class="muted">Counted in office hours only (${esc(state.meta.office_hours)}, excluding public holidays), from when the ticket is opened. A working day is ${BizHours.CONFIG.endHour - BizHours.CONFIG.startHour} hours. The resolution clock stops while a ticket is pending client.</div></div>
      <div class="table-wrap"><table>
        <thead><tr><th>Priority</th><th>First response within (office minutes)</th><th>Resolved within (office hours)</th></tr></thead>
        <tbody>${state.meta.priorities.slice().reverse().map((p) => `
          <tr><td>${badge(p)}</td>
            <td><input class="num" type="number" min="1" step="1" required name="${p}.response" aria-label="${p} response minutes" value="${sla[p].response_minutes}"></td>
            <td><input class="num" type="number" min="0.25" step="0.25" required name="${p}.resolution" aria-label="${p} resolution hours" value="${sla[p].resolution_minutes / 60}"></td>
          </tr>`).join('')}
        </tbody></table></div>
      <div class="error" role="alert"></div>
      <div class="actions"><button class="primary" type="submit">Save SLA targets</button></div>
    </form>`;
  const lic = state.meta.license;
  const licState = { valid: ['b-resolved', 'Licensed'], trial: ['b-pending_client', 'Trial'], expired: ['b-critical', 'Expired'],
    invalid: ['b-critical', 'Invalid key'], unlicensed: ['b-critical', 'No license'] }[lic.state];
  view.insertAdjacentHTML('beforeend', `
    <br>
    <form class="card form" id="license">
      <div><h2>License <span class="badge ${licState[0]}">${licState[1]}</span></h2>
        <div class="muted">${lic.licensee ? `Licensed to <b>${esc(lic.licensee)}</b>.` : 'No license key has been entered.'}
          ${lic.licensee ? `Valid until <b>${lic.expires ? esc(lic.expires) : 'no end date'}</b>.` : ''}
          Active users: <b>${lic.active_users}</b>${lic.max_users ? ` of ${lic.max_users} allowed` : ' (no limit)'}.
          ${lic.message ? `<br>${esc(lic.message)}` : ''}</div></div>
      <label>${lic.licensee ? 'Replace license key' : 'License key'}
        <textarea name="key" rows="3" required spellcheck="false" class="mono" placeholder="ASD1...."></textarea></label>
      <div class="error" role="alert"></div>
      <div class="actions"><button class="primary" type="submit">Apply license key</button></div>
    </form>`);
  $('#license').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('PUT', '/license', { key: new FormData(e.target).get('key') });
      await loadMeta();
      toast('License applied');
      refresh();
    } catch (err) { $('.error', e.target).textContent = err.message; }
  };
  view.insertAdjacentHTML('beforeend', `
    <br>
    <div class="card form">
      <div><h2>Public holidays</h2>
        <div class="muted">No SLA time is counted on these days. Malaysia's national holidays are preloaded for 2026 and 2027.
          Add your state's holidays, and each new year's list when it is announced.
          ${holidays.length ? `Last holiday on file: <b>${esc(holidayDay(holidays[holidays.length - 1].date))}</b>.` : ''}</div></div>
      <form class="filters" id="holiday-add">
        <input type="date" name="date" required aria-label="Holiday date">
        <input class="search" name="name" required maxlength="120" placeholder="Holiday name, e.g. Thaipusam" aria-label="Holiday name">
        <button class="primary" type="submit">Add holiday</button>
      </form>
      <div class="error" role="alert" id="holiday-error"></div>
      ${upcoming.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Date</th><th>Holiday</th><th></th></tr></thead>
        <tbody>${upcoming.map((h) => `
          <tr><td class="nowrap">${esc(holidayDay(h.date))}</td><td>${esc(h.name)}</td>
            <td class="right"><button class="sm" data-holiday="${esc(h.date)}">Remove</button></td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">No upcoming holidays on file.</div>'}
      ${holidays.length > upcoming.length ? `<div class="muted small">${holidays.length - upcoming.length} past holidays are kept on file so older tickets stay correct.</div>` : ''}
    </div>`);
  $('#holiday-add').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('POST', '/holidays', Object.fromEntries(new FormData(e.target)));
      toast('Holiday added');
      refresh();
    } catch (err) { $('#holiday-error').textContent = err.message; }
  };
  for (const btn of view.querySelectorAll('[data-holiday]')) {
    btn.onclick = async () => {
      try { await api('DELETE', `/holidays/${btn.dataset.holiday}`, {}); toast('Holiday removed'); refresh(); }
      catch (err) { toast(err.message); }
    };
  }
  $('#sla').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    const body = Object.fromEntries(state.meta.priorities.map((p) => [p, {
      response_minutes: Math.round(Number(f[`${p}.response`])),
      resolution_minutes: Math.round(Number(f[`${p}.resolution`]) * 60),
    }]));
    try {
      await api('PUT', '/sla', body);
      $('.error', e.target).textContent = '';
      toast('SLA targets saved');
    } catch (err) { $('.error', e.target).textContent = err.message; }
  };
  $('[data-action=new]', view).onclick = () => openDialog('New user', `
    <div class="grid2">
      <label>Full name <input name="name" required maxlength="120"></label>
      <label>Username <input name="username" required maxlength="60" autocomplete="off"></label>
    </div>
    <div class="grid2">
      <label>Role <select name="role">${options(['engineer', 'admin'])}</select></label>
      <label>Initial password <input name="password" type="password" required minlength="10" autocomplete="new-password"></label>
    </div>`, 'Create user', async (f) => { await api('POST', '/users', f); toast('User created'); refresh(); });
  for (const btn of view.querySelectorAll('[data-edit]')) {
    const u = users.find((x) => x.id === Number(btn.dataset.edit));
    btn.onclick = () => openDialog(`Edit ${u.username}`, `
      <label>Full name <input name="name" required maxlength="120" value="${esc(u.name)}"></label>
      <div class="grid2">
        <label>Role <select name="role">${options(['engineer', 'admin'], u.role)}</select></label>
        <label>Status <select name="active"><option value="1"${u.active ? ' selected' : ''}>Active</option><option value=""${u.active ? '' : ' selected'}>Disabled</option></select></label>
      </div>
      <label>Reset password <input name="password" type="password" minlength="10" autocomplete="new-password" placeholder="Leave blank to keep the current one"></label>`,
    'Save', async (f) => {
      const body = { name: f.name, role: f.role, active: Boolean(f.active) };
      if (f.password) body.password = f.password;
      await api('PATCH', `/users/${u.id}`, body);
      toast('User saved');
      refresh();
    });
  }
}

// ---- global actions --------------------------------------------------------
document.addEventListener('click', async (e) => {
  const action = e.target.closest('[data-action]')?.dataset.action;
  if (action === 'theme') {
    const text = Theme.next();
    for (const b of document.querySelectorAll('[data-action=theme]')) b.textContent = text;
    return;
  }
  if (action === 'logout') {
    await api('POST', '/auth/logout', {}).catch(() => {});
    state.me = null;
    location.hash = '#/';
    renderLogin();
    return;
  }
  if (action === 'password') {
    openDialog('Change password', `
      <label>Current password <input name="current_password" type="password" required autocomplete="current-password"></label>
      <label>New password <input name="new_password" type="password" required minlength="10" autocomplete="new-password"></label>`,
    'Change password', async (f) => { await api('POST', '/auth/password', f); toast('Password changed'); });
    return;
  }
  // whole-row navigation, unless a link or button inside the row was clicked
  const row = e.target.closest('tr[data-href]');
  if (row && !e.target.closest('a, button')) location.hash = row.dataset.href;
});

(async function boot() {
  try {
    state.me = await api('GET', '/auth/me');
    await loadMeta();
  } catch (err) {
    state.me = null;
    // 503 = the server is up but not usable yet (no database, or first-run setup missing).
    if (err.status === 503) {
      $('#app').innerHTML = `<div class="login"><div class="card form"><h1>Almost there</h1><div class="pre">${esc(err.message)}</div>
        <a class="btn primary" href="/">Try again</a></div></div>`;
      return;
    }
  }
  route();
})();
