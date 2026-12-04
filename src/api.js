'use strict';
const express = require('express');
const path = require('node:path');
const auth = require('./auth');
const { computeSla, isOverdue, biz } = require('./sla');

// Cloud functions cap a request at 4.5 MB, so hosted uploads stop at 4 MB.
const license = require('./license');
const MAX_UPLOAD_BYTES = (Number(process.env.MAX_UPLOAD_MB) || (process.env.VERCEL ? 4 : 20)) * 1024 * 1024;
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
};

const META = {
  statuses: ['open', 'in_progress', 'pending_client', 'resolved', 'closed'],
  priorities: ['low', 'medium', 'high', 'critical'],
  categories: ['Troubleshooting', 'Configuration', 'Installation / Update', 'Monitoring / Health check', 'Training', 'Other'],
  channels: ['Phone', 'WhatsApp', 'Email', 'On-site request', 'Other'],
  tools: ['AnyDesk', 'TeamViewer', 'RDP', 'VPN + RDP', 'RustDesk', 'Chrome Remote Desktop', 'SSH', 'Other'],
  outcomes: ['resolved', 'partially_resolved', 'follow_up_needed', 'unsuccessful'],
};
const CLOSED = ['resolved', 'closed'];
const HOLIDAY_CACHE_MS = 60e3;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg) => new HttpError(400, msg);
const now = () => new Date().toISOString();

// ---- input helpers -------------------------------------------------------
function str(body, key, { required = false, max = 500 } = {}) {
  const v = body[key];
  if (v === undefined || v === null || v === '') {
    if (required) throw bad(`${key} is required`);
    return '';
  }
  if (typeof v !== 'string') throw bad(`${key} must be text`);
  const t = v.trim();
  if (required && !t) throw bad(`${key} is required`);
  if (t.length > max) throw bad(`${key} is too long (max ${max})`);
  return t;
}
function oneOf(body, key, list, { required = true } = {}) {
  const v = body[key];
  if (v === undefined || v === null || v === '') {
    if (required) throw bad(`${key} is required`);
    return '';
  }
  if (!list.includes(v)) throw bad(`${key} must be one of: ${list.join(', ')}`);
  return v;
}
function intId(v, name = 'id') {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0 || n > 2147483647) throw bad(`${name} is invalid`);
  return n;
}
function isoTime(v, name) {
  const d = new Date(v);
  if (typeof v !== 'string' || Number.isNaN(d.getTime())) throw bad(`${name} is not a valid date/time`);
  if (d.getTime() > Date.now() + 5 * 60e3) throw bad(`${name} cannot be in the future`);
  return d.toISOString();
}
const ticketNo = (id) => `RS-${String(id).padStart(5, '0')}`;

// Seconds a session has run (to now, if it is still live).
const SESSION_SECONDS = `EXTRACT(EPOCH FROM (COALESCE(s.ended_at::timestamptz, now()) - s.started_at::timestamptz))`;

const SESSION_SELECT = `
  SELECT s.*, u.name AS engineer_name, t.title AS ticket_title, c.name AS client_name, c.id AS client_id,
    (${SESSION_SECONDS})::int AS duration_seconds
  FROM remote_sessions s
  JOIN users u ON u.id = s.engineer_id
  JOIN tickets t ON t.id = s.ticket_id
  JOIN clients c ON c.id = t.client_id`;

const TICKET_SELECT = `
  SELECT t.*, c.name AS client_name, a.name AS assignee_name, cb.name AS created_by_name,
    (SELECT COUNT(*) FROM remote_sessions s WHERE s.ticket_id = t.id)::int AS session_count,
    (SELECT COUNT(*) FROM remote_sessions s WHERE s.ticket_id = t.id AND s.ended_at IS NULL)::int AS active_sessions,
    (SELECT COALESCE(SUM(${SESSION_SECONDS}), 0) FROM remote_sessions s WHERE s.ticket_id = t.id)::int AS total_seconds
  FROM tickets t
  JOIN clients c ON c.id = t.client_id
  JOIN users cb ON cb.id = t.created_by
  LEFT JOIN users a ON a.id = t.assignee_id`;

/**
 * @param ready async () => db. Called on every API request; it should cache.
 *   If it rejects with err.setup = true the message is shown to the visitor as
 *   a setup instruction (for example a missing environment variable).
 */
function createApp(ready) {
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    next();
  });
  app.use(express.json({ limit: '100kb' }));
  app.get('/bizhours.js', (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.type('application/javascript').send(biz.BROWSER_SOURCE); // same office-hours maths as the server
  });
  // Local runs serve the UI from here; on Vercel the CDN serves public/ itself.
  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.get('/', (req, res) => res.redirect('/index.html'));

  const api = express.Router();
  app.use('/api', api);

  let db;
  api.use(async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      db = await ready();
    } catch (e) {
      if (!e.setup) console.error('Database is not available:', e);
      return next(new HttpError(503, e.setup ? `Setup needed: ${e.message}` : 'The database is not reachable right now. Try again in a moment.'));
    }
    // State-changing requests must be JSON: together with the SameSite=Strict
    // cookie this blocks cross-site form posts.
    const upload = req.method === 'POST' && /^\/tickets\/\d+\/attachments$/.test(req.path)
      && req.is('application/octet-stream');
    if (!['GET', 'HEAD'].includes(req.method) && !req.is('application/json') && !upload) {
      return next(new HttpError(415, 'Content-Type must be application/json'));
    }
    next();
  });

  // ---- shared data helpers (q = the database or an open transaction) ------
  let holidaysLoadedAt = 0;
  async function loadHolidays(force = false) {
    if (!force && Date.now() - holidaysLoadedAt < HOLIDAY_CACHE_MS) return;
    biz.setHolidays((await db.all('SELECT date FROM holidays')).map((h) => h.date));
    holidaysLoadedAt = Date.now();
  }
  /** Everything needed to put SLA clocks on tickets: targets + a fresh holiday calendar. */
  async function slaDecorator() {
    await loadHolidays();
    const policy = Object.fromEntries((await db.all('SELECT * FROM sla_policy')).map((p) => [p.priority, p]));
    return (t) => ({ ...t, number: ticketNo(t.id), sla: computeSla(t, policy) });
  }
  const addActivity = (q, ticketId, userId, type, body = '') =>
    q.run('INSERT INTO activity (ticket_id, user_id, type, body, created_at) VALUES (?,?,?,?,?)', ticketId, userId, type, body, now());
  async function getTicket(id, q = db) {
    const t = await q.get(`${TICKET_SELECT} WHERE t.id = ?`, id);
    if (!t) throw new HttpError(404, 'Ticket not found');
    return t;
  }
  const ticketOut = async (id) => (await slaDecorator())(await getTicket(id));
  async function activeUser(id) {
    const u = await db.get('SELECT id, name FROM users WHERE id = ? AND active = 1', id);
    if (!u) throw bad('engineer not found');
    return u;
  }
  // The response clock stops the first time an engineer acts on the ticket.
  const markResponded = (q, ticketId) =>
    q.run('UPDATE tickets SET first_response_at = COALESCE(first_response_at, ?) WHERE id = ?', now(), ticketId);
  /** Changes status and keeps closed_at and the SLA pause clock in step. Call inside a transaction. */
  async function setStatus(q, ticketId, nextStatus, userId) {
    const t = await q.get('SELECT status, closed_at, paused_at, paused_seconds FROM tickets WHERE id = ?', ticketId);
    if (t.status === nextStatus) return;
    const ts = now();
    let pausedAt = t.paused_at, pausedSeconds = t.paused_seconds;
    if (pausedAt && nextStatus !== 'pending_client') {
      pausedSeconds += Math.round(biz.between(Date.parse(pausedAt), Date.parse(ts)) / 1000); // office time only
      pausedAt = null;
    } else if (!pausedAt && nextStatus === 'pending_client') pausedAt = ts;
    const closedAt = CLOSED.includes(nextStatus) ? (t.closed_at || ts) : null;
    await q.run(`UPDATE tickets SET status = ?, closed_at = ?, paused_at = ?, paused_seconds = ?,
      first_response_at = COALESCE(first_response_at, ?), updated_at = ? WHERE id = ?`,
    nextStatus, closedAt, pausedAt, pausedSeconds, ts, ts, ticketId);
    await addActivity(q, ticketId, userId, 'status', `${t.status} → ${nextStatus}`);
  }

  // ---- auth --------------------------------------------------------------
  api.post('/auth/login', async (req, res) => {
    const username = str(req.body, 'username', { required: true, max: 60 });
    const password = str(req.body, 'password', { required: true, max: 200 });
    const key = auth.limiter.key(req.ip, username);
    if (await auth.limiter.blocked(db, key)) throw new HttpError(429, 'Too many failed attempts. Try again in 15 minutes.');
    const user = await db.get('SELECT * FROM users WHERE lower(username) = lower(?) AND active = 1', username);
    if (!user || !auth.verifyPassword(password, user.password_hash)) {
      await auth.limiter.fail(db, key);
      throw new HttpError(401, 'Wrong username or password');
    }
    await auth.limiter.reset(db, key);
    auth.setCookie(res, await auth.createSession(db, user.id));
    res.json({ id: user.id, username: user.username, name: user.name, role: user.role });
  });

  api.post('/auth/logout', async (req, res) => {
    await auth.destroySession(db, req);
    auth.setCookie(res, null);
    res.json({ ok: true });
  });

  api.use(async (req, res, next) => {
    req.user = await auth.userFromRequest(db, req);
    if (!req.user) return next(new HttpError(401, 'Please sign in'));
    next();
  });
  const adminOnly = (req, res, next) =>
    next(req.user.role === 'admin' ? undefined : new HttpError(403, 'Admins only'));

  api.get('/auth/me', (req, res) => res.json(req.user));

  // ---- license -----------------------------------------------------------
  // The key is kept in the database (entered under Admin); LICENSE_KEY in the
  // environment is used when none has been entered.
  let licenseCache = null;
  async function licenseStatus(q = db) {
    if (licenseCache && Date.now() - licenseCache.at < 30000 && q === db) return licenseCache.status;
    const rows = await q.all("SELECT key, value FROM app_meta WHERE key IN ('license_key', 'installed_at')");
    const meta = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    const status = license.evaluate(meta.license_key || process.env.LICENSE_KEY || null, meta.installed_at || null);
    status.active_users = (await q.get('SELECT COUNT(*)::int AS n FROM users WHERE active = 1')).n;
    if (q === db) licenseCache = { at: Date.now(), status };
    return status;
  }
  async function checkUserLimit(q) {
    const s = await licenseStatus(q);
    if (s.max_users && s.active_users > s.max_users) {
      throw new HttpError(403, `The license allows ${s.max_users} active user${s.max_users === 1 ? '' : 's'}. Deactivate a user or ask for a larger license.`);
    }
  }

  // Without a working license the system is read-only: people can still sign in,
  // look things up and export, and an admin can enter a new key.
  api.use(async (req, res, next) => {
    if (['GET', 'HEAD'].includes(req.method) || req.path.startsWith('/auth/') || req.path === '/license') return next();
    const s = await licenseStatus();
    next(s.writable ? undefined : new HttpError(403, s.message));
  });

  api.get('/license', async (req, res) => res.json(await licenseStatus()));

  api.put('/license', adminOnly, async (req, res) => {
    const key = str(req.body, 'key', { required: true, max: 4000 }).replace(/\s+/g, '');
    const checked = license.parse(key);
    if (!checked.ok) throw bad(checked.reason);
    const status = license.evaluate(key, null);
    if (!status.writable) throw bad(status.message);
    await db.run(`INSERT INTO app_meta (key, value) VALUES ('license_key', ?)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, key);
    licenseCache = null;
    res.json(await licenseStatus());
  });

  api.post('/auth/password', async (req, res) => {
    const current = str(req.body, 'current_password', { required: true, max: 200 });
    const next = str(req.body, 'new_password', { required: true, max: 200 });
    if (next.length < 10) throw bad('New password must be at least 10 characters');
    const row = await db.get('SELECT password_hash FROM users WHERE id = ?', req.user.id);
    if (!auth.verifyPassword(current, row.password_hash)) throw bad('Current password is wrong');
    await db.run('UPDATE users SET password_hash = ? WHERE id = ?', auth.hashPassword(next), req.user.id);
    res.json({ ok: true });
  });

  api.get('/meta', async (req, res) => {
    const engineers = await db.all('SELECT id, name FROM users WHERE active = 1 ORDER BY name');
    const holidays = (await db.all('SELECT date FROM holidays ORDER BY date')).map((h) => h.date);
    res.json({ ...META, engineers, office_hours: biz.CONFIG.label, holidays, max_upload_bytes: MAX_UPLOAD_BYTES, license: await licenseStatus() });
  });

  // ---- users (admin) -----------------------------------------------------
  api.get('/users', adminOnly, async (req, res) => {
    res.json(await db.all('SELECT id, username, name, role, active, created_at FROM users ORDER BY name'));
  });

  api.post('/users', adminOnly, async (req, res) => {
    const username = str(req.body, 'username', { required: true, max: 60 });
    const name = str(req.body, 'name', { required: true, max: 120 });
    const role = oneOf(req.body, 'role', ['admin', 'engineer']);
    const password = str(req.body, 'password', { required: true, max: 200 });
    if (!/^[a-z0-9._-]{3,}$/i.test(username)) throw bad('username: 3+ letters, digits, dot, dash or underscore');
    if (password.length < 10) throw bad('Password must be at least 10 characters');
    if (await db.get('SELECT 1 AS x FROM users WHERE lower(username) = lower(?)', username)) throw new HttpError(409, 'Username already exists');
    const r = await db.tx(async (q) => {
      const row = await q.run('INSERT INTO users (username, name, role, password_hash, created_at) VALUES (?,?,?,?,?) RETURNING id',
        username, name, role, auth.hashPassword(password), now());
      await checkUserLimit(q); // over the license's user limit: the insert is rolled back
      return row;
    });
    licenseCache = null;
    res.status(201).json({ id: r.rows[0].id, username, name, role, active: 1 });
  });

  api.patch('/users/:id', adminOnly, async (req, res) => {
    const id = intId(req.params.id);
    const user = await db.get('SELECT * FROM users WHERE id = ?', id);
    if (!user) throw new HttpError(404, 'User not found');
    const b = req.body;
    const name = b.name !== undefined ? str(b, 'name', { required: true, max: 120 }) : user.name;
    const role = b.role !== undefined ? oneOf(b, 'role', ['admin', 'engineer']) : user.role;
    const active = b.active !== undefined ? (b.active ? 1 : 0) : user.active;
    if (id === req.user.id && (role !== 'admin' || !active)) throw bad('You cannot demote or deactivate yourself');
    let passwordHash = null;
    if (b.password !== undefined) {
      const password = str(b, 'password', { required: true, max: 200 });
      if (password.length < 10) throw bad('Password must be at least 10 characters');
      passwordHash = auth.hashPassword(password);
    }
    await db.tx(async (q) => {
      await q.run('UPDATE users SET name = ?, role = ?, active = ? WHERE id = ?', name, role, active, id);
      if (passwordHash) await q.run('UPDATE users SET password_hash = ? WHERE id = ?', passwordHash, id);
      // A reset password or deactivation signs the user out everywhere.
      if (passwordHash || !active) await q.run('DELETE FROM auth_sessions WHERE user_id = ?', id);
      if (active && !user.active) await checkUserLimit(q);
    });
    licenseCache = null;
    res.json({ id, username: user.username, name, role, active });
  });

  // ---- clients -----------------------------------------------------------
  const clientFields = (b) => ({
    name: str(b, 'name', { required: true, max: 160 }),
    contact_name: str(b, 'contact_name', { max: 120 }),
    contact_phone: str(b, 'contact_phone', { max: 60 }),
    contact_email: str(b, 'contact_email', { max: 160 }),
    site: str(b, 'site', { max: 200 }),
    notes: str(b, 'notes', { max: 2000 }),
  });

  api.get('/clients', async (req, res) => {
    res.json(await db.all(`
      SELECT c.*,
        (SELECT COUNT(*) FROM tickets t WHERE t.client_id = c.id)::int AS ticket_count,
        (SELECT COUNT(*) FROM tickets t WHERE t.client_id = c.id AND t.status NOT IN ('resolved','closed'))::int AS open_tickets
      FROM clients c ORDER BY c.active DESC, lower(c.name)`));
  });

  api.post('/clients', async (req, res) => {
    const f = clientFields(req.body);
    if (await db.get('SELECT 1 AS x FROM clients WHERE lower(name) = lower(?)', f.name)) throw new HttpError(409, 'A client with this name already exists');
    const r = await db.run(`INSERT INTO clients (name, contact_name, contact_phone, contact_email, site, notes, created_at)
      VALUES (?,?,?,?,?,?,?) RETURNING id`, f.name, f.contact_name, f.contact_phone, f.contact_email, f.site, f.notes, now());
    res.status(201).json({ id: r.rows[0].id, ...f, active: 1 });
  });

  api.patch('/clients/:id', async (req, res) => {
    const id = intId(req.params.id);
    const cur = await db.get('SELECT * FROM clients WHERE id = ?', id);
    if (!cur) throw new HttpError(404, 'Client not found');
    const f = clientFields({ ...cur, ...req.body });
    const active = req.body.active !== undefined ? (req.body.active ? 1 : 0) : cur.active;
    if (await db.get('SELECT 1 AS x FROM clients WHERE lower(name) = lower(?) AND id <> ?', f.name, id)) throw new HttpError(409, 'A client with this name already exists');
    await db.run('UPDATE clients SET name=?, contact_name=?, contact_phone=?, contact_email=?, site=?, notes=?, active=? WHERE id=?',
      f.name, f.contact_name, f.contact_phone, f.contact_email, f.site, f.notes, active, id);
    res.json({ id, ...f, active });
  });

  // ---- tickets -----------------------------------------------------------
  api.get('/tickets', async (req, res) => {
    const where = [];
    const args = [];
    const q = req.query;
    if (q.status === 'active') where.push(`t.status NOT IN ('resolved','closed')`);
    else if (q.status) { where.push('t.status = ?'); args.push(String(q.status)); }
    if (q.client_id) { where.push('t.client_id = ?'); args.push(intId(q.client_id, 'client_id')); }
    if (q.assignee_id === 'none') where.push('t.assignee_id IS NULL');
    else if (q.assignee_id) { where.push('t.assignee_id = ?'); args.push(intId(q.assignee_id, 'assignee_id')); }
    if (q.priority) { where.push('t.priority = ?'); args.push(String(q.priority)); }
    if (q.q) {
      const term = String(q.q).trim().slice(0, 200);
      const m = /^RS-0*(\d{1,9})$/i.exec(term);
      // An exact ticket number finds the ticket whatever the other filters say.
      if (m) { where.length = 0; args.length = 0; where.push('t.id = ?'); args.push(Number(m[1])); }
      else {
        const like = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
        where.push(`(t.title ILIKE ? ESCAPE '\\' OR t.description ILIKE ? ESCAPE '\\' OR c.name ILIKE ? ESCAPE '\\')`);
        args.push(like, like, like);
      }
    }
    const sql = `${TICKET_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY t.updated_at DESC LIMIT 500`;
    let rows = (await db.all(sql, ...args)).map(await slaDecorator());
    if (q.sla === 'overdue') rows = rows.filter((t) => isOverdue(t.sla));
    res.json(rows);
  });

  api.post('/tickets', async (req, res) => {
    const b = req.body;
    const clientId = intId(b.client_id, 'client_id');
    if (!await db.get('SELECT 1 AS x FROM clients WHERE id = ? AND active = 1', clientId)) throw bad('client not found');
    const assigneeId = b.assignee_id ? (await activeUser(intId(b.assignee_id, 'assignee_id'))).id : null;
    const f = {
      title: str(b, 'title', { required: true, max: 200 }),
      description: str(b, 'description', { max: 5000 }),
      category: oneOf(b, 'category', META.categories),
      priority: oneOf(b, 'priority', META.priorities),
      requested_by: str(b, 'requested_by', { max: 120 }),
      request_channel: oneOf(b, 'request_channel', META.channels, { required: false }),
    };
    const id = await db.tx(async (q) => {
      const t = now();
      const r = await q.run(`INSERT INTO tickets
        (client_id, title, description, category, priority, requested_by, request_channel, assignee_id, created_by, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?) RETURNING id`, clientId, f.title, f.description, f.category, f.priority,
      f.requested_by, f.request_channel, assigneeId, req.user.id, t, t);
      await addActivity(q, r.rows[0].id, req.user.id, 'created');
      return r.rows[0].id;
    });
    res.status(201).json(await ticketOut(id));
  });

  api.get('/tickets/:id', async (req, res) => {
    const id = intId(req.params.id);
    const ticket = await ticketOut(id);
    ticket.client = await db.get('SELECT * FROM clients WHERE id = ?', ticket.client_id);
    ticket.sessions = await db.all(`${SESSION_SELECT} WHERE s.ticket_id = ? ORDER BY s.started_at DESC`, id);
    ticket.attachments = await db.all(`SELECT a.id, a.filename, a.size, a.created_at, a.user_id, u.name AS user_name
      FROM attachments a JOIN users u ON u.id = a.user_id WHERE a.ticket_id = ? ORDER BY a.id DESC`, id);
    ticket.activity = await db.all(`SELECT a.*, u.name AS user_name FROM activity a JOIN users u ON u.id = a.user_id
      WHERE a.ticket_id = ? ORDER BY a.id DESC`, id);
    res.json(ticket);
  });

  api.patch('/tickets/:id', async (req, res) => {
    const id = intId(req.params.id);
    const cur = await getTicket(id);
    const b = req.body;
    const next = {
      title: b.title !== undefined ? str(b, 'title', { required: true, max: 200 }) : cur.title,
      description: b.description !== undefined ? str(b, 'description', { max: 5000 }) : cur.description,
      category: b.category !== undefined ? oneOf(b, 'category', META.categories) : cur.category,
      priority: b.priority !== undefined ? oneOf(b, 'priority', META.priorities) : cur.priority,
      status: b.status !== undefined ? oneOf(b, 'status', META.statuses) : cur.status,
      requested_by: b.requested_by !== undefined ? str(b, 'requested_by', { max: 120 }) : cur.requested_by,
      request_channel: b.request_channel !== undefined ? oneOf(b, 'request_channel', META.channels, { required: false }) : cur.request_channel,
      assignee_id: cur.assignee_id,
    };
    let assigneeName = cur.assignee_name;
    if (b.assignee_id !== undefined) {
      if (b.assignee_id) {
        const u = await activeUser(intId(b.assignee_id, 'assignee_id'));
        next.assignee_id = u.id; assigneeName = u.name;
      } else { next.assignee_id = null; assigneeName = null; }
    }
    if (CLOSED.includes(next.status) && !CLOSED.includes(cur.status) && cur.active_sessions > 0) {
      throw new HttpError(409, 'End the active remote session before resolving or closing this ticket');
    }
    await loadHolidays(); // setStatus measures office time
    await db.tx(async (q) => {
      await q.run(`UPDATE tickets SET title=?, description=?, category=?, priority=?, requested_by=?,
        request_channel=?, assignee_id=?, updated_at=? WHERE id=?`, next.title, next.description,
      next.category, next.priority, next.requested_by, next.request_channel, next.assignee_id, now(), id);
      await setStatus(q, id, next.status, req.user.id);
      if (next.priority !== cur.priority) await addActivity(q, id, req.user.id, 'priority', `${cur.priority} → ${next.priority}`);
      if (next.assignee_id !== cur.assignee_id) await addActivity(q, id, req.user.id, 'assigned', assigneeName || 'Unassigned');
      if (next.title !== cur.title || next.description !== cur.description || next.category !== cur.category) {
        await addActivity(q, id, req.user.id, 'edited');
      }
    });
    res.json(await ticketOut(id));
  });

  api.post('/tickets/:id/comments', async (req, res) => {
    const id = intId(req.params.id);
    await getTicket(id);
    const body = str(req.body, 'body', { required: true, max: 5000 });
    await db.tx(async (q) => {
      await addActivity(q, id, req.user.id, 'comment', body);
      await markResponded(q, id);
      await q.run('UPDATE tickets SET updated_at = ? WHERE id = ?', now(), id);
    });
    res.status(201).json({ ok: true });
  });

  // ---- remote sessions ---------------------------------------------------
  // Start a live session (no ended_at) or log a finished one after the fact
  // (started_at + ended_at + summary).
  api.post('/tickets/:id/sessions', async (req, res) => {
    const ticketId = intId(req.params.id);
    const ticket = await getTicket(ticketId);
    const b = req.body;
    const f = {
      tool: oneOf(b, 'tool', META.tools),
      target: str(b, 'target', { max: 160 }),
      remote_id: str(b, 'remote_id', { max: 120 }),
      purpose: str(b, 'purpose', { max: 1000 }),
    };
    const past = b.ended_at !== undefined && b.ended_at !== null && b.ended_at !== '';
    let startedAt = now(), endedAt = null, summary = '', outcome = '';
    if (past) {
      startedAt = isoTime(b.started_at, 'started_at');
      endedAt = isoTime(b.ended_at, 'ended_at');
      if (endedAt <= startedAt) throw bad('ended_at must be after started_at');
      summary = str(b, 'summary', { required: true, max: 5000 });
      outcome = oneOf(b, 'outcome', META.outcomes);
    } else if (CLOSED.includes(ticket.status)) {
      throw new HttpError(409, 'Reopen the ticket before starting a remote session');
    }
    await loadHolidays();
    const sid = await db.tx(async (q) => {
      const r = await q.run(`INSERT INTO remote_sessions
        (ticket_id, engineer_id, tool, target, remote_id, purpose, started_at, ended_at, summary, outcome)
        VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING id`, ticketId, req.user.id, f.tool, f.target, f.remote_id, f.purpose,
      startedAt, endedAt, summary, outcome);
      const label = [f.tool, f.target].filter(Boolean).join(' · ');
      await addActivity(q, ticketId, req.user.id, past ? 'session_logged' : 'session_start', label);
      await q.run('UPDATE tickets SET assignee_id = COALESCE(assignee_id, ?), updated_at = ? WHERE id = ?', req.user.id, now(), ticketId);
      await markResponded(q, ticketId);
      // The first remote session picks the ticket up.
      if (!past && ticket.status === 'open') await setStatus(q, ticketId, 'in_progress', req.user.id);
      return r.rows[0].id;
    });
    res.status(201).json(await db.get(`${SESSION_SELECT} WHERE s.id = ?`, sid));
  });

  api.post('/sessions/:id/end', async (req, res) => {
    const id = intId(req.params.id);
    const summary = str(req.body, 'summary', { required: true, max: 5000 });
    const outcome = oneOf(req.body, 'outcome', META.outcomes);
    const ticketStatus = oneOf(req.body, 'ticket_status', META.statuses, { required: false });
    await loadHolidays();
    await db.tx(async (q) => {
      const s = await q.get('SELECT * FROM remote_sessions WHERE id = ? FOR UPDATE', id);
      if (!s) throw new HttpError(404, 'Session not found');
      if (s.ended_at) throw new HttpError(409, 'Session has already ended');
      if (s.engineer_id !== req.user.id && req.user.role !== 'admin') {
        throw new HttpError(403, 'Only the engineer who started this session (or an admin) can end it');
      }
      await q.run('UPDATE remote_sessions SET ended_at = ?, summary = ?, outcome = ? WHERE id = ?', now(), summary, outcome, id);
      await addActivity(q, s.ticket_id, req.user.id, 'session_end', outcome.replace(/_/g, ' '));
      const t = await q.get('SELECT status FROM tickets WHERE id = ?', s.ticket_id);
      if (ticketStatus && ticketStatus !== t.status) {
        const others = (await q.get('SELECT COUNT(*)::int AS n FROM remote_sessions WHERE ticket_id = ? AND ended_at IS NULL', s.ticket_id)).n;
        if (CLOSED.includes(ticketStatus) && others > 0) {
          throw new HttpError(409, 'Another remote session is still active on this ticket');
        }
        await setStatus(q, s.ticket_id, ticketStatus, req.user.id);
      }
      await q.run('UPDATE tickets SET updated_at = ? WHERE id = ?', now(), s.ticket_id);
    });
    res.json(await db.get(`${SESSION_SELECT} WHERE s.id = ?`, id));
  });

  async function querySessions(q) {
    const where = [];
    const args = [];
    if (q.active === '1') where.push('s.ended_at IS NULL');
    if (q.engineer_id) { where.push('s.engineer_id = ?'); args.push(intId(q.engineer_id, 'engineer_id')); }
    if (q.client_id) { where.push('c.id = ?'); args.push(intId(q.client_id, 'client_id')); }
    if (q.from) { where.push('s.started_at >= ?'); args.push(isoTime(String(q.from), 'from')); }
    if (q.to) {
      const to = new Date(String(q.to));
      if (Number.isNaN(to.getTime())) throw bad('to is not a valid date/time');
      where.push('s.started_at < ?'); args.push(to.toISOString());
    }
    const rows = await db.all(`${SESSION_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY s.started_at DESC LIMIT 2000`, ...args);
    return rows.map((s) => ({ ...s, ticket_number: ticketNo(s.ticket_id) }));
  }

  api.get('/sessions', async (req, res) => res.json(await querySessions(req.query)));

  api.get('/sessions.csv', async (req, res) => {
    const cell = (v) => {
      let s = v === null || v === undefined ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // stop spreadsheet formula injection
      return `"${s.replace(/"/g, '""')}"`;
    };
    const cols = ['ticket_number', 'client_name', 'ticket_title', 'engineer_name', 'tool', 'target', 'remote_id',
      'purpose', 'started_at', 'ended_at', 'duration_minutes', 'outcome', 'summary'];
    const rows = (await querySessions(req.query)).map((s) => ({ ...s, duration_minutes: Math.round(s.duration_seconds / 60) }));
    const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="remote-sessions-${now().slice(0, 10)}.csv"`);
    res.send('﻿' + csv);
  });

  // ---- dashboard ---------------------------------------------------------
  api.get('/dashboard', async (req, res) => {
    const decorate = await slaDecorator();
    const active = (await db.all(`${TICKET_SELECT} WHERE t.status NOT IN ('resolved','closed')`)).map(decorate);
    const byStatus = Object.fromEntries(META.statuses.map((s) => [s, 0]));
    for (const r of await db.all('SELECT status, COUNT(*)::int AS n FROM tickets GROUP BY status')) byStatus[r.status] = r.n;
    // "This month" in office time, not the server's.
    const offset = biz.CONFIG.utcOffsetMinutes * 60e3;
    const local = new Date(Date.now() + offset);
    const monthStart = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - offset).toISOString();
    const month = await db.get(`SELECT COUNT(*)::int AS sessions, COALESCE(SUM(${SESSION_SECONDS}), 0)::int AS seconds
      FROM remote_sessions s WHERE s.started_at >= ?`, monthStart);
    res.json({
      by_status: byStatus,
      sla_overdue: active.filter((t) => isOverdue(t.sla)).length,
      unassigned: active.filter((t) => t.assignee_id === null).length,
      month,
      active_sessions: await querySessions({ active: '1' }),
      my_tickets: (await db.all(`${TICKET_SELECT} WHERE t.assignee_id = ? AND t.status NOT IN ('resolved','closed')
        ORDER BY CASE t.priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, t.updated_at DESC
        LIMIT 20`, req.user.id)).map(decorate),
      recent_tickets: (await db.all(`${TICKET_SELECT} ORDER BY t.created_at DESC LIMIT 8`)).map(decorate),
    });
  });

  // ---- attachments ------------------------------------------------------
  // The browser sends the raw file as the request body; the name travels in ?name=.
  api.post('/tickets/:id/attachments', express.raw({ type: 'application/octet-stream', limit: MAX_UPLOAD_BYTES }), async (req, res) => {
    const ticketId = intId(req.params.id);
    await getTicket(ticketId);
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw bad('The file is empty');
    // Keep only the base name and drop control characters.
    const filename = String(req.query.name || '').split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 200);
    if (!filename) throw bad('File name is required');
    const id = await db.tx(async (q) => {
      const r = await q.run('INSERT INTO attachments (ticket_id, user_id, filename, size, data, created_at) VALUES (?,?,?,?,?,?) RETURNING id',
        ticketId, req.user.id, filename, req.body.length, req.body, now());
      await addActivity(q, ticketId, req.user.id, 'attachment', filename);
      await q.run('UPDATE tickets SET updated_at = ? WHERE id = ?', now(), ticketId);
      return r.rows[0].id;
    });
    res.status(201).json({ id, filename, size: req.body.length });
  });

  api.get('/attachments/:id', async (req, res) => {
    const a = await db.get('SELECT filename, data FROM attachments WHERE id = ?', intId(req.params.id));
    if (!a) throw new HttpError(404, 'Attachment not found');
    // Always served as a download, never rendered in the app's own origin.
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(a.filename)}`);
    res.end(Buffer.from(a.data));
  });

  api.delete('/attachments/:id', async (req, res) => {
    const a = await db.get('SELECT id, ticket_id, user_id, filename FROM attachments WHERE id = ?', intId(req.params.id));
    if (!a) throw new HttpError(404, 'Attachment not found');
    if (a.user_id !== req.user.id && req.user.role !== 'admin') {
      throw new HttpError(403, 'Only the person who uploaded this file (or an admin) can delete it');
    }
    await db.tx(async (q) => {
      await q.run('DELETE FROM attachments WHERE id = ?', a.id);
      await addActivity(q, a.ticket_id, req.user.id, 'attachment_removed', a.filename);
    });
    res.json({ ok: true });
  });

  // ---- SLA targets -------------------------------------------------------
  const getPolicy = async () => Object.fromEntries((await db.all('SELECT * FROM sla_policy')).map((p) => [p.priority, p]));
  api.get('/sla', async (req, res) => res.json(await getPolicy()));

  api.put('/sla', adminOnly, async (req, res) => {
    const minutes = (v, name) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1 || n > 60 * 24 * 365) throw bad(`${name} must be a whole number of minutes (1 or more)`);
      return n;
    };
    const rows = META.priorities.map((p) => {
      const e = req.body[p];
      if (!e || typeof e !== 'object') throw bad(`Targets for ${p} are missing`);
      const response = minutes(e.response_minutes, `${p} response target`);
      const resolution = minutes(e.resolution_minutes, `${p} resolution target`);
      if (resolution < response) throw bad(`${p}: resolution target cannot be shorter than the response target`);
      return [p, response, resolution];
    });
    await db.tx(async (q) => {
      for (const [p, response, resolution] of rows) {
        await q.run('UPDATE sla_policy SET response_minutes = ?, resolution_minutes = ? WHERE priority = ?', response, resolution, p);
      }
    });
    res.json(await getPolicy());
  });

  // ---- public holidays (no SLA time counts on these days) ----------------
  const holidayDate = (v) => {
    const ok = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`))
      && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
    if (!ok) throw bad('date must be a real date in YYYY-MM-DD form');
    return v;
  };

  api.get('/holidays', async (req, res) => res.json(await db.all('SELECT date, name FROM holidays ORDER BY date')));

  api.post('/holidays', adminOnly, async (req, res) => {
    const date = holidayDate(req.body.date);
    const name = str(req.body, 'name', { required: true, max: 120 });
    if (await db.get('SELECT 1 AS x FROM holidays WHERE date = ?', date)) throw new HttpError(409, 'There is already a holiday on that date');
    await db.run('INSERT INTO holidays (date, name) VALUES (?,?)', date, name);
    await loadHolidays(true);
    res.status(201).json({ date, name });
  });

  api.delete('/holidays/:date', adminOnly, async (req, res) => {
    const r = await db.run('DELETE FROM holidays WHERE date = ?', holidayDate(req.params.date));
    if (!r.changes) throw new HttpError(404, 'Holiday not found');
    await loadHolidays(true);
    res.json({ ok: true });
  });

  api.use((req, res, next) => next(new HttpError(404, 'Not found')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    let status = err.status || err.statusCode || 500;
    let message = err.message;
    if (err.type === 'entity.too.large') message = `File is too large (max ${MAX_UPLOAD_BYTES / 1024 / 1024} MB)`;
    else if (err.code === '23505') { status = 409; message = 'That already exists'; } // unique constraint, lost a race
    else if (status >= 500 && status !== 503) { console.error(err); message = 'Server error'; }
    res.status(status).json({ error: message });
  });

  return app;
}

module.exports = { createApp, META, MAX_UPLOAD_BYTES, SECURITY_HEADERS };
