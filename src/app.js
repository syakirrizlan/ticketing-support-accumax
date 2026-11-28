'use strict';
const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { tx } = require('./db');
const auth = require('./auth');
const { computeSla, isOverdue, biz } = require('./sla');

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

const META = {
  statuses: ['open', 'in_progress', 'pending_client', 'resolved', 'closed'],
  priorities: ['low', 'medium', 'high', 'critical'],
  categories: ['Troubleshooting', 'Configuration', 'Installation / Update', 'Monitoring / Health check', 'Training', 'Other'],
  channels: ['Phone', 'WhatsApp', 'Email', 'On-site request', 'Other'],
  tools: ['AnyDesk', 'TeamViewer', 'RDP', 'VPN + RDP', 'RustDesk', 'Chrome Remote Desktop', 'SSH', 'Other'],
  outcomes: ['resolved', 'partially_resolved', 'follow_up_needed', 'unsuccessful'],
};
const CLOSED = ['resolved', 'closed'];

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
  if (!Number.isInteger(n) || n <= 0) throw bad(`${name} is invalid`);
  return n;
}
function isoTime(v, name) {
  const d = new Date(v);
  if (typeof v !== 'string' || Number.isNaN(d.getTime())) throw bad(`${name} is not a valid date/time`);
  if (d.getTime() > Date.now() + 5 * 60e3) throw bad(`${name} cannot be in the future`);
  return d.toISOString();
}
const ticketNo = (id) => `RS-${String(id).padStart(5, '0')}`;

const SESSION_SELECT = `
  SELECT s.*, u.name AS engineer_name, t.title AS ticket_title, c.name AS client_name, c.id AS client_id,
    CAST(strftime('%s', COALESCE(s.ended_at, 'now')) - strftime('%s', s.started_at) AS INTEGER) AS duration_seconds
  FROM remote_sessions s
  JOIN users u ON u.id = s.engineer_id
  JOIN tickets t ON t.id = s.ticket_id
  JOIN clients c ON c.id = t.client_id`;

const TICKET_SELECT = `
  SELECT t.*, c.name AS client_name, a.name AS assignee_name, cb.name AS created_by_name,
    (SELECT COUNT(*) FROM remote_sessions s WHERE s.ticket_id = t.id) AS session_count,
    (SELECT COUNT(*) FROM remote_sessions s WHERE s.ticket_id = t.id AND s.ended_at IS NULL) AS active_sessions,
    (SELECT COALESCE(SUM(strftime('%s', COALESCE(s.ended_at, 'now')) - strftime('%s', s.started_at)), 0)
       FROM remote_sessions s WHERE s.ticket_id = t.id) AS total_seconds
  FROM tickets t
  JOIN clients c ON c.id = t.client_id
  JOIN users cb ON cb.id = t.created_by
  LEFT JOIN users a ON a.id = t.assignee_id`;

function createApp(db, { uploadDir } = {}) {
  if (!uploadDir) throw new Error('uploadDir is required');
  fs.mkdirSync(uploadDir, { recursive: true });
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'");
    next();
  });
  app.use(express.json({ limit: '100kb' }));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  const api = express.Router();
  app.use('/api', api);

  // State-changing requests must be JSON: together with the SameSite=Strict
  // cookie this blocks cross-site form posts.
  api.use((req, res, next) => {
    const upload = req.method === 'POST' && /^\/tickets\/\d+\/attachments$/.test(req.path)
      && req.is('application/octet-stream');
    if (!['GET', 'HEAD'].includes(req.method) && !req.is('application/json') && !upload) {
      return next(new HttpError(415, 'Content-Type must be application/json'));
    }
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  const addActivity = (ticketId, userId, type, body = '') =>
    db.prepare('INSERT INTO activity (ticket_id, user_id, type, body, created_at) VALUES (?,?,?,?,?)')
      .run(ticketId, userId, type, body, now());
  const holidayDates = () => db.prepare('SELECT date FROM holidays ORDER BY date').all().map((h) => h.date);
  const loadHolidays = () => biz.setHolidays(holidayDates());
  loadHolidays();
  const getPolicy = () => Object.fromEntries(db.prepare('SELECT * FROM sla_policy').all().map((p) => [p.priority, p]));
  const decorate = (policy) => (t) => t && { ...t, number: ticketNo(t.id), sla: computeSla(t, policy) };
  const withNo = (t) => decorate(getPolicy())(t);
  // The response clock stops the first time an engineer acts on the ticket.
  const markResponded = (ticketId) =>
    db.prepare('UPDATE tickets SET first_response_at = COALESCE(first_response_at, ?) WHERE id = ?').run(now(), ticketId);
  /** Changes status and keeps closed_at and the SLA pause clock in step. Call inside a transaction. */
  function setStatus(ticketId, nextStatus, userId) {
    const t = db.prepare('SELECT status, closed_at, paused_at, paused_seconds FROM tickets WHERE id = ?').get(ticketId);
    if (t.status === nextStatus) return;
    const ts = now();
    let pausedAt = t.paused_at, pausedSeconds = t.paused_seconds;
    if (pausedAt && nextStatus !== 'pending_client') {
      pausedSeconds += Math.round(biz.between(Date.parse(pausedAt), Date.parse(ts)) / 1000); // office time only
      pausedAt = null;
    } else if (!pausedAt && nextStatus === 'pending_client') pausedAt = ts;
    const closedAt = CLOSED.includes(nextStatus) ? (t.closed_at || ts) : null;
    db.prepare(`UPDATE tickets SET status = ?, closed_at = ?, paused_at = ?, paused_seconds = ?,
      first_response_at = COALESCE(first_response_at, ?), updated_at = ? WHERE id = ?`)
      .run(nextStatus, closedAt, pausedAt, pausedSeconds, ts, ts, ticketId);
    addActivity(ticketId, userId, 'status', `${t.status} → ${nextStatus}`);
  }
  const getTicket = (id) => {
    const t = db.prepare(`${TICKET_SELECT} WHERE t.id = ?`).get(id);
    if (!t) throw new HttpError(404, 'Ticket not found');
    return withNo(t);
  };
  const activeUser = (id) => {
    const u = db.prepare('SELECT id, name FROM users WHERE id = ? AND active = 1').get(id);
    if (!u) throw bad('engineer not found');
    return u;
  };

  // ---- auth --------------------------------------------------------------
  const limiter = auth.loginLimiter();
  api.post('/auth/login', (req, res) => {
    const username = str(req.body, 'username', { required: true, max: 60 });
    const password = str(req.body, 'password', { required: true, max: 200 });
    const key = `${req.ip}|${username.toLowerCase()}`;
    if (limiter.blocked(key)) throw new HttpError(429, 'Too many failed attempts. Try again in 15 minutes.');
    const user = db.prepare('SELECT * FROM users WHERE username = ? AND active = 1').get(username);
    if (!user || !auth.verifyPassword(password, user.password_hash)) {
      limiter.fail(key);
      throw new HttpError(401, 'Wrong username or password');
    }
    limiter.reset(key);
    auth.setCookie(res, auth.createSession(db, user.id));
    res.json({ id: user.id, username: user.username, name: user.name, role: user.role });
  });

  api.post('/auth/logout', (req, res) => {
    auth.destroySession(db, req);
    auth.setCookie(res, null);
    res.json({ ok: true });
  });

  api.use((req, res, next) => {
    req.user = auth.userFromRequest(db, req);
    if (!req.user) return next(new HttpError(401, 'Please sign in'));
    next();
  });
  const adminOnly = (req, res, next) =>
    next(req.user.role === 'admin' ? undefined : new HttpError(403, 'Admins only'));

  api.get('/auth/me', (req, res) => res.json(req.user));

  api.post('/auth/password', (req, res) => {
    const current = str(req.body, 'current_password', { required: true, max: 200 });
    const next = str(req.body, 'new_password', { required: true, max: 200 });
    if (next.length < 8) throw bad('New password must be at least 8 characters');
    const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    if (!auth.verifyPassword(current, row.password_hash)) throw bad('Current password is wrong');
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(auth.hashPassword(next), req.user.id);
    res.json({ ok: true });
  });

  api.get('/meta', (req, res) => {
    const engineers = db.prepare('SELECT id, name FROM users WHERE active = 1 ORDER BY name').all();
    res.json({ ...META, engineers, office_hours: biz.CONFIG.label, holidays: holidayDates() });
  });

  // ---- users (admin) -----------------------------------------------------
  api.get('/users', adminOnly, (req, res) => {
    res.json(db.prepare('SELECT id, username, name, role, active, created_at FROM users ORDER BY name').all());
  });

  api.post('/users', adminOnly, (req, res) => {
    const username = str(req.body, 'username', { required: true, max: 60 });
    const name = str(req.body, 'name', { required: true, max: 120 });
    const role = oneOf(req.body, 'role', ['admin', 'engineer']);
    const password = str(req.body, 'password', { required: true, max: 200 });
    if (!/^[a-z0-9._-]{3,}$/i.test(username)) throw bad('username: 3+ letters, digits, dot, dash or underscore');
    if (password.length < 8) throw bad('Password must be at least 8 characters');
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) throw new HttpError(409, 'Username already exists');
    const r = db.prepare('INSERT INTO users (username, name, role, password_hash, created_at) VALUES (?,?,?,?,?)')
      .run(username, name, role, auth.hashPassword(password), now());
    res.status(201).json({ id: Number(r.lastInsertRowid), username, name, role, active: 1 });
  });

  api.patch('/users/:id', adminOnly, (req, res) => {
    const id = intId(req.params.id);
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    if (!user) throw new HttpError(404, 'User not found');
    const b = req.body;
    const name = b.name !== undefined ? str(b, 'name', { required: true, max: 120 }) : user.name;
    const role = b.role !== undefined ? oneOf(b, 'role', ['admin', 'engineer']) : user.role;
    const active = b.active !== undefined ? (b.active ? 1 : 0) : user.active;
    if (id === req.user.id && (role !== 'admin' || !active)) throw bad('You cannot demote or deactivate yourself');
    tx(db, () => {
      db.prepare('UPDATE users SET name = ?, role = ?, active = ? WHERE id = ?').run(name, role, active, id);
      if (b.password !== undefined) {
        const password = str(b, 'password', { required: true, max: 200 });
        if (password.length < 8) throw bad('Password must be at least 8 characters');
        db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(auth.hashPassword(password), id);
      }
      // A reset password or deactivation signs the user out everywhere.
      if (b.password !== undefined || !active) db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(id);
    });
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

  api.get('/clients', (req, res) => {
    res.json(db.prepare(`
      SELECT c.*,
        (SELECT COUNT(*) FROM tickets t WHERE t.client_id = c.id) AS ticket_count,
        (SELECT COUNT(*) FROM tickets t WHERE t.client_id = c.id AND t.status NOT IN ('resolved','closed')) AS open_tickets
      FROM clients c ORDER BY c.active DESC, c.name`).all());
  });

  api.post('/clients', (req, res) => {
    const f = clientFields(req.body);
    if (db.prepare('SELECT 1 FROM clients WHERE name = ?').get(f.name)) throw new HttpError(409, 'A client with this name already exists');
    const r = db.prepare(`INSERT INTO clients (name, contact_name, contact_phone, contact_email, site, notes, created_at)
      VALUES (?,?,?,?,?,?,?)`).run(f.name, f.contact_name, f.contact_phone, f.contact_email, f.site, f.notes, now());
    res.status(201).json({ id: Number(r.lastInsertRowid), ...f, active: 1 });
  });

  api.patch('/clients/:id', (req, res) => {
    const id = intId(req.params.id);
    const cur = db.prepare('SELECT * FROM clients WHERE id = ?').get(id);
    if (!cur) throw new HttpError(404, 'Client not found');
    const f = clientFields({ ...cur, ...req.body });
    const active = req.body.active !== undefined ? (req.body.active ? 1 : 0) : cur.active;
    if (db.prepare('SELECT 1 FROM clients WHERE name = ? AND id <> ?').get(f.name, id)) throw new HttpError(409, 'A client with this name already exists');
    db.prepare(`UPDATE clients SET name=?, contact_name=?, contact_phone=?, contact_email=?, site=?, notes=?, active=? WHERE id=?`)
      .run(f.name, f.contact_name, f.contact_phone, f.contact_email, f.site, f.notes, active, id);
    res.json({ id, ...f, active });
  });

  // ---- tickets -----------------------------------------------------------
  api.get('/tickets', (req, res) => {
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
      const term = String(q.q).trim();
      const m = /^RS-0*(\d+)$/i.exec(term);
      // An exact ticket number finds the ticket whatever the other filters say.
      if (m) { where.length = 0; args.length = 0; where.push('t.id = ?'); args.push(Number(m[1])); }
      else {
        const like = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
        where.push(`(t.title LIKE ? ESCAPE '\\' OR t.description LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\')`);
        args.push(like, like, like);
      }
    }
    const sql = `${TICKET_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY t.updated_at DESC LIMIT 500`;
    let rows = db.prepare(sql).all(...args).map(decorate(getPolicy()));
    if (q.sla === 'overdue') rows = rows.filter((t) => isOverdue(t.sla));
    res.json(rows);
  });

  api.post('/tickets', (req, res) => {
    const b = req.body;
    const clientId = intId(b.client_id, 'client_id');
    if (!db.prepare('SELECT 1 FROM clients WHERE id = ? AND active = 1').get(clientId)) throw bad('client not found');
    const assigneeId = b.assignee_id ? activeUser(intId(b.assignee_id, 'assignee_id')).id : null;
    const f = {
      title: str(b, 'title', { required: true, max: 200 }),
      description: str(b, 'description', { max: 5000 }),
      category: oneOf(b, 'category', META.categories),
      priority: oneOf(b, 'priority', META.priorities),
      requested_by: str(b, 'requested_by', { max: 120 }),
      request_channel: oneOf(b, 'request_channel', META.channels, { required: false }),
    };
    const id = tx(db, () => {
      const t = now();
      const r = db.prepare(`INSERT INTO tickets
        (client_id, title, description, category, priority, requested_by, request_channel, assignee_id, created_by, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(clientId, f.title, f.description, f.category, f.priority,
        f.requested_by, f.request_channel, assigneeId, req.user.id, t, t);
      const newId = Number(r.lastInsertRowid);
      addActivity(newId, req.user.id, 'created');
      return newId;
    });
    res.status(201).json(getTicket(id));
  });

  api.get('/tickets/:id', (req, res) => {
    const id = intId(req.params.id);
    const ticket = getTicket(id);
    ticket.client = db.prepare('SELECT * FROM clients WHERE id = ?').get(ticket.client_id);
    ticket.sessions = db.prepare(`${SESSION_SELECT} WHERE s.ticket_id = ? ORDER BY s.started_at DESC`).all(id);
    ticket.attachments = db.prepare(`SELECT a.id, a.filename, a.size, a.created_at, a.user_id, u.name AS user_name
      FROM attachments a JOIN users u ON u.id = a.user_id WHERE a.ticket_id = ? ORDER BY a.id DESC`).all(id);
    ticket.activity = db.prepare(`SELECT a.*, u.name AS user_name FROM activity a JOIN users u ON u.id = a.user_id
      WHERE a.ticket_id = ? ORDER BY a.id DESC`).all(id);
    res.json(ticket);
  });

  api.patch('/tickets/:id', (req, res) => {
    const id = intId(req.params.id);
    const cur = getTicket(id);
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
        const u = activeUser(intId(b.assignee_id, 'assignee_id'));
        next.assignee_id = u.id; assigneeName = u.name;
      } else { next.assignee_id = null; assigneeName = null; }
    }
    if (CLOSED.includes(next.status) && !CLOSED.includes(cur.status) && cur.active_sessions > 0) {
      throw new HttpError(409, 'End the active remote session before resolving or closing this ticket');
    }
    tx(db, () => {
      db.prepare(`UPDATE tickets SET title=?, description=?, category=?, priority=?, requested_by=?,
        request_channel=?, assignee_id=?, updated_at=? WHERE id=?`).run(next.title, next.description,
        next.category, next.priority, next.requested_by, next.request_channel, next.assignee_id, now(), id);
      setStatus(id, next.status, req.user.id);
      if (next.priority !== cur.priority) addActivity(id, req.user.id, 'priority', `${cur.priority} → ${next.priority}`);
      if (next.assignee_id !== cur.assignee_id) addActivity(id, req.user.id, 'assigned', assigneeName || 'Unassigned');
      if (next.title !== cur.title || next.description !== cur.description || next.category !== cur.category) {
        addActivity(id, req.user.id, 'edited');
      }
    });
    res.json(getTicket(id));
  });

  api.post('/tickets/:id/comments', (req, res) => {
    const id = intId(req.params.id);
    getTicket(id);
    const body = str(req.body, 'body', { required: true, max: 5000 });
    tx(db, () => {
      addActivity(id, req.user.id, 'comment', body);
      markResponded(id);
      db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(now(), id);
    });
    res.status(201).json({ ok: true });
  });

  // ---- remote sessions ---------------------------------------------------
  // Start a live session (no ended_at) or log a finished one after the fact
  // (started_at + ended_at + summary).
  api.post('/tickets/:id/sessions', (req, res) => {
    const ticketId = intId(req.params.id);
    const ticket = getTicket(ticketId);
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
    const sid = tx(db, () => {
      const r = db.prepare(`INSERT INTO remote_sessions
        (ticket_id, engineer_id, tool, target, remote_id, purpose, started_at, ended_at, summary, outcome)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(ticketId, req.user.id, f.tool, f.target, f.remote_id, f.purpose,
        startedAt, endedAt, summary, outcome);
      const label = [f.tool, f.target].filter(Boolean).join(' · ');
      addActivity(ticketId, req.user.id, past ? 'session_logged' : 'session_start', label);
      // The first remote session picks the ticket up.
      db.prepare('UPDATE tickets SET assignee_id = COALESCE(assignee_id, ?), updated_at = ? WHERE id = ?')
        .run(req.user.id, now(), ticketId);
      markResponded(ticketId);
      if (!past && ticket.status === 'open') setStatus(ticketId, 'in_progress', req.user.id);
      return Number(r.lastInsertRowid);
    });
    res.status(201).json(db.prepare(`${SESSION_SELECT} WHERE s.id = ?`).get(sid));
  });

  api.post('/sessions/:id/end', (req, res) => {
    const id = intId(req.params.id);
    const s = db.prepare('SELECT * FROM remote_sessions WHERE id = ?').get(id);
    if (!s) throw new HttpError(404, 'Session not found');
    if (s.ended_at) throw new HttpError(409, 'Session has already ended');
    if (s.engineer_id !== req.user.id && req.user.role !== 'admin') {
      throw new HttpError(403, 'Only the engineer who started this session (or an admin) can end it');
    }
    const summary = str(req.body, 'summary', { required: true, max: 5000 });
    const outcome = oneOf(req.body, 'outcome', META.outcomes);
    const ticketStatus = oneOf(req.body, 'ticket_status', META.statuses, { required: false });
    tx(db, () => {
      db.prepare('UPDATE remote_sessions SET ended_at = ?, summary = ?, outcome = ? WHERE id = ?')
        .run(now(), summary, outcome, id);
      addActivity(s.ticket_id, req.user.id, 'session_end', outcome.replace(/_/g, ' '));
      const t = db.prepare('SELECT status FROM tickets WHERE id = ?').get(s.ticket_id);
      const others = db.prepare('SELECT COUNT(*) n FROM remote_sessions WHERE ticket_id = ? AND ended_at IS NULL').get(s.ticket_id).n;
      if (ticketStatus && ticketStatus !== t.status) {
        if (CLOSED.includes(ticketStatus) && others > 0) {
          throw new HttpError(409, 'Another remote session is still active on this ticket');
        }
        setStatus(s.ticket_id, ticketStatus, req.user.id);
      }
      db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(now(), s.ticket_id);
    });
    res.json(db.prepare(`${SESSION_SELECT} WHERE s.id = ?`).get(id));
  });

  function querySessions(q) {
    const where = [];
    const args = [];
    if (q.active === '1') where.push('s.ended_at IS NULL');
    if (q.engineer_id) { where.push('s.engineer_id = ?'); args.push(intId(q.engineer_id, 'engineer_id')); }
    if (q.client_id) { where.push('c.id = ?'); args.push(intId(q.client_id, 'client_id')); }
    if (q.from) { where.push('s.started_at >= ?'); args.push(isoTime(String(q.from), 'from')); }
    if (q.to) { where.push('s.started_at < ?'); args.push(new Date(String(q.to)).toISOString()); }
    return db.prepare(`${SESSION_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY s.started_at DESC LIMIT 2000`).all(...args).map((s) => ({ ...s, ticket_number: ticketNo(s.ticket_id) }));
  }

  api.get('/sessions', (req, res) => res.json(querySessions(req.query)));

  api.get('/sessions.csv', (req, res) => {
    const cell = (v) => {
      let s = v === null || v === undefined ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // stop spreadsheet formula injection
      return `"${s.replace(/"/g, '""')}"`;
    };
    const cols = ['ticket_number', 'client_name', 'ticket_title', 'engineer_name', 'tool', 'target', 'remote_id',
      'purpose', 'started_at', 'ended_at', 'duration_minutes', 'outcome', 'summary'];
    const rows = querySessions(req.query).map((s) => ({ ...s, duration_minutes: Math.round(s.duration_seconds / 60) }));
    const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="remote-sessions-${now().slice(0, 10)}.csv"`);
    res.send('﻿' + csv);
  });

  // ---- dashboard ---------------------------------------------------------
  api.get('/dashboard', (req, res) => {
    const policy = getPolicy();
    const active = db.prepare(`${TICKET_SELECT} WHERE t.status NOT IN ('resolved','closed')`).all().map(decorate(policy));
    const byStatus = Object.fromEntries(META.statuses.map((s) => [s, 0]));
    for (const r of db.prepare('SELECT status, COUNT(*) n FROM tickets GROUP BY status').all()) byStatus[r.status] = r.n;
    const d = new Date();
    const monthStart = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
    const month = db.prepare(`SELECT COUNT(*) AS sessions,
        COALESCE(SUM(strftime('%s', COALESCE(ended_at, 'now')) - strftime('%s', started_at)), 0) AS seconds
      FROM remote_sessions WHERE started_at >= ?`).get(monthStart);
    res.json({
      by_status: byStatus,
      sla_overdue: active.filter((t) => isOverdue(t.sla)).length,
      unassigned: db.prepare(`SELECT COUNT(*) n FROM tickets WHERE assignee_id IS NULL AND status NOT IN ('resolved','closed')`).get().n,
      month,
      active_sessions: querySessions({ active: '1' }),
      my_tickets: db.prepare(`${TICKET_SELECT} WHERE t.assignee_id = ? AND t.status NOT IN ('resolved','closed')
        ORDER BY CASE t.priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, t.updated_at DESC
        LIMIT 20`).all(req.user.id).map(decorate(policy)),
      recent_tickets: db.prepare(`${TICKET_SELECT} ORDER BY t.created_at DESC LIMIT 8`).all().map(decorate(policy)),
    });
  });

  // ---- attachments ------------------------------------------------------
  // The browser sends the raw file as the request body; the name travels in ?name=.
  api.post('/tickets/:id/attachments', express.raw({ type: 'application/octet-stream', limit: MAX_UPLOAD_BYTES }), (req, res) => {
    const ticketId = intId(req.params.id);
    getTicket(ticketId);
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw bad('The file is empty');
    // Keep only the base name and drop control characters.
    const filename = String(req.query.name || '').split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 200);
    if (!filename) throw bad('File name is required');
    const storedName = crypto.randomBytes(16).toString('hex');
    const file = path.join(uploadDir, storedName);
    fs.writeFileSync(file, req.body, { flag: 'wx' });
    try {
      const id = tx(db, () => {
        const r = db.prepare('INSERT INTO attachments (ticket_id, user_id, filename, size, stored_name, created_at) VALUES (?,?,?,?,?,?)')
          .run(ticketId, req.user.id, filename, req.body.length, storedName, now());
        addActivity(ticketId, req.user.id, 'attachment', filename);
        db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(now(), ticketId);
        return Number(r.lastInsertRowid);
      });
      res.status(201).json({ id, filename, size: req.body.length });
    } catch (e) {
      fs.rmSync(file, { force: true });
      throw e;
    }
  });

  api.get('/attachments/:id', (req, res, next) => {
    const a = db.prepare('SELECT * FROM attachments WHERE id = ?').get(intId(req.params.id));
    if (!a) throw new HttpError(404, 'Attachment not found');
    // Always served as a download, never rendered in the app's own origin.
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(a.filename)}`);
    fs.createReadStream(path.join(uploadDir, a.stored_name))
      .on('error', () => next(new HttpError(404, 'The file is missing from storage')))
      .pipe(res);
  });

  api.delete('/attachments/:id', (req, res) => {
    const a = db.prepare('SELECT * FROM attachments WHERE id = ?').get(intId(req.params.id));
    if (!a) throw new HttpError(404, 'Attachment not found');
    if (a.user_id !== req.user.id && req.user.role !== 'admin') {
      throw new HttpError(403, 'Only the person who uploaded this file (or an admin) can delete it');
    }
    tx(db, () => {
      db.prepare('DELETE FROM attachments WHERE id = ?').run(a.id);
      addActivity(a.ticket_id, req.user.id, 'attachment_removed', a.filename);
    });
    fs.rmSync(path.join(uploadDir, a.stored_name), { force: true });
    res.json({ ok: true });
  });

  // ---- SLA targets -------------------------------------------------------
  api.get('/sla', (req, res) => res.json(getPolicy()));

  api.put('/sla', adminOnly, (req, res) => {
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
    tx(db, () => {
      const up = db.prepare('UPDATE sla_policy SET response_minutes = ?, resolution_minutes = ? WHERE priority = ?');
      for (const [p, response, resolution] of rows) up.run(response, resolution, p);
    });
    res.json(getPolicy());
  });

  // ---- public holidays (no SLA time counts on these days) ----------------
  const holidayDate = (v) => {
    const ok = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`))
      && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
    if (!ok) throw bad('date must be a real date in YYYY-MM-DD form');
    return v;
  };

  api.get('/holidays', (req, res) => res.json(db.prepare('SELECT date, name FROM holidays ORDER BY date').all()));

  api.post('/holidays', adminOnly, (req, res) => {
    const date = holidayDate(req.body.date);
    const name = str(req.body, 'name', { required: true, max: 120 });
    if (db.prepare('SELECT 1 FROM holidays WHERE date = ?').get(date)) throw new HttpError(409, 'There is already a holiday on that date');
    db.prepare('INSERT INTO holidays (date, name) VALUES (?,?)').run(date, name);
    loadHolidays();
    res.status(201).json({ date, name });
  });

  api.delete('/holidays/:date', adminOnly, (req, res) => {
    const r = db.prepare('DELETE FROM holidays WHERE date = ?').run(holidayDate(req.params.date));
    if (!r.changes) throw new HttpError(404, 'Holiday not found');
    loadHolidays();
    res.json({ ok: true });
  });

  api.use((req, res, next) => next(new HttpError(404, 'Not found')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error(err);
    const message = err.type === 'entity.too.large' ? `File is too large (max ${MAX_UPLOAD_BYTES / 1024 / 1024} MB)`
      : status >= 500 ? 'Server error' : err.message;
    res.status(status).json({ error: message });
  });

  return app;
}

module.exports = { createApp, META, MAX_UPLOAD_BYTES };
