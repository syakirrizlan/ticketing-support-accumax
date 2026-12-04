'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { hashPassword } = require('../src/auth');
const { createApp } = require('../src/api');

let server, base, db;
// Office time is Malaysia time (UTC+8) whatever zone the tests run in.
const myt = (y, mo, d, h = 0, mi = 0) => new Date(Date.UTC(y, mo, d, h - 8, mi));
const jars = { admin: '', eng: '' };

async function call(who, method, url, body) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: jars[who] || '' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie && who) jars[who] = setCookie.split(';')[0];
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, body: json, text };
}

before(async () => {
  // In-memory Postgres by default; set TEST_DATABASE_URL to run against a real (empty, throwaway) server.
  db = await openDb(process.env.TEST_DATABASE_URL ? { url: process.env.TEST_DATABASE_URL } : {});
  const add = (...v) => db.run('INSERT INTO users (username, name, role, password_hash, created_at) VALUES (?,?,?,?,?)', ...v);
  await add('admin', 'Admin', 'admin', hashPassword('admin-pass-1'), new Date().toISOString());
  await add('eng', 'Engineer One', 'engineer', hashPassword('eng-pass-12'), new Date().toISOString());
  server = createApp(async () => db).listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await call('admin', 'POST', '/api/auth/login', { username: 'admin', password: 'admin-pass-1' })).status, 200);
  assert.equal((await call('eng', 'POST', '/api/auth/login', { username: 'eng', password: 'eng-pass-12' })).status, 200);
});
after(async () => { server.close(); await db.close(); });

test('rejects unauthenticated and bad logins', async () => {
  assert.equal((await call(null, 'GET', '/api/tickets')).status, 401);
  assert.equal((await call(null, 'POST', '/api/auth/login', { username: 'admin', password: 'nope' })).status, 401);
});

test('engineers cannot manage users', async () => {
  assert.equal((await call('eng', 'GET', '/api/users')).status, 403);
  const r = await call('admin', 'POST', '/api/users', { username: 'new.eng', name: 'New', role: 'engineer', password: 'password12' });
  assert.equal(r.status, 201);
});

test('full remote support flow', async () => {
  const client = await call('eng', 'POST', '/api/clients', { name: 'Acme Plant', contact_name: 'Lee' });
  assert.equal(client.status, 201);
  assert.equal((await call('eng', 'POST', '/api/clients', { name: 'acme plant' })).status, 409);

  const t = await call('eng', 'POST', '/api/tickets', {
    client_id: client.body.id, title: 'HMI not updating', category: 'Troubleshooting', priority: 'high',
  });
  assert.equal(t.status, 201);
  assert.equal(t.body.number, 'RS-00001');
  assert.equal(t.body.status, 'open');
  const id = t.body.id;

  assert.equal((await call('eng', 'POST', '/api/tickets', { client_id: client.body.id, title: 'x', category: 'Nope', priority: 'high' })).status, 400);

  // starting a session picks the ticket up and assigns it
  const s = await call('eng', 'POST', `/api/tickets/${id}/sessions`, { tool: 'AnyDesk', target: 'HMI-PC-01' });
  assert.equal(s.status, 201);
  assert.equal(s.body.ended_at, null);
  let detail = (await call('eng', 'GET', `/api/tickets/${id}`)).body;
  assert.equal(detail.status, 'in_progress');
  assert.equal(detail.assignee_name, 'Engineer One');
  assert.equal(detail.active_sessions, 1);

  // cannot resolve while a session is live
  assert.equal((await call('eng', 'PATCH', `/api/tickets/${id}`, { status: 'resolved' })).status, 409);

  // summary is mandatory when ending
  assert.equal((await call('eng', 'POST', `/api/sessions/${s.body.id}/end`, { outcome: 'resolved' })).status, 400);
  const end = await call('eng', 'POST', `/api/sessions/${s.body.id}/end`,
    { summary: 'Restarted OPC service', outcome: 'resolved', ticket_status: 'resolved' });
  assert.equal(end.status, 200);
  assert.ok(end.body.ended_at);
  assert.equal((await call('eng', 'POST', `/api/sessions/${s.body.id}/end`, { summary: 'x', outcome: 'resolved' })).status, 409);

  detail = (await call('eng', 'GET', `/api/tickets/${id}`)).body;
  assert.equal(detail.status, 'resolved');
  assert.ok(detail.closed_at);
  assert.equal(detail.sessions.length, 1);
  assert.ok(detail.activity.some((a) => a.type === 'session_end'));

  // closed tickets need reopening before a new live session
  assert.equal((await call('eng', 'POST', `/api/tickets/${id}/sessions`, { tool: 'RDP' })).status, 409);

  // but a past session can still be logged
  const past = await call('eng', 'POST', `/api/tickets/${id}/sessions`, {
    tool: 'RDP', started_at: new Date(Date.now() - 3600e3).toISOString(), ended_at: new Date(Date.now() - 1800e3).toISOString(),
    summary: 'Follow-up check', outcome: 'resolved',
  });
  assert.equal(past.status, 201);
  assert.equal(past.body.duration_seconds, 1800);

  const csv = await call('eng', 'GET', '/api/sessions.csv');
  assert.equal(csv.status, 200);
  assert.match(csv.text, /RS-00001/);

  const dash = await call('eng', 'GET', '/api/dashboard');
  assert.equal(dash.body.by_status.resolved, 1);
  assert.equal(dash.body.month.sessions, 2);
});

test('only the owner or an admin can end a session', async () => {
  const c = await call('admin', 'POST', '/api/clients', { name: 'Beta Works' });
  const t = await call('admin', 'POST', '/api/tickets', { client_id: c.body.id, title: 'VPN', category: 'Configuration', priority: 'low' });
  const s = await call('admin', 'POST', `/api/tickets/${t.body.id}/sessions`, { tool: 'VPN + RDP' });
  assert.equal((await call('eng', 'POST', `/api/sessions/${s.body.id}/end`, { summary: 'x', outcome: 'resolved' })).status, 403);
  assert.equal((await call('admin', 'POST', `/api/sessions/${s.body.id}/end`, { summary: 'done', outcome: 'follow_up_needed' })).status, 200);
});

test('non-JSON writes are refused', async () => {
  const res = await fetch(base + '/api/auth/logout', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'x' });
  assert.equal(res.status, 415);
});

test('office-hours arithmetic (Mon–Fri 09:00–18:00 Malaysia time)', async () => {
  const { biz, computeSla } = require('../src/sla');
  const at = (day, h, m = 0) => myt(2026, 10, day, h, m).getTime(); // Nov 2026: 27 = Fri, 28 = Sat, 30 = Mon
  const H = 3600e3;
  assert.equal(biz.add(at(27, 17), 2 * H), at(30, 10));        // rolls over the weekend
  assert.equal(biz.add(at(28, 12), 15 * 60e3), at(30, 9, 15)); // opened on Saturday
  assert.equal(biz.add(at(25, 20), H), at(26, 10));            // opened after hours
  assert.equal(biz.add(at(30, 9), 9 * H), at(30, 18));         // a full day ends at closing time
  assert.equal(biz.between(at(27, 17), at(30, 10)), 2 * H);
  assert.equal(biz.between(at(28, 0), at(29, 23)), 0);         // weekend counts nothing
  assert.equal(biz.remainingSeconds(at(30, 10), at(27, 17)), -2 * 3600);

  // public holidays count as no time: Christmas 2026 is a Friday
  const dec = (day, h, m = 0) => myt(2026, 11, day, h, m).getTime();
  biz.setHolidays([]);
  assert.equal(biz.add(dec(24, 17), 2 * H), dec(25, 10));
  biz.setHolidays(['2026-12-25']);
  assert.equal(biz.add(dec(24, 17), 2 * H), dec(28, 10)); // skips Friday holiday and the weekend
  assert.equal(biz.between(dec(25, 0), dec(26, 0)), 0);
  // put back the calendar the running app loaded from its database
  biz.setHolidays((await db.all('SELECT date FROM holidays')).map((h) => h.date));

  const policy = { critical: { response_minutes: 15, resolution_minutes: 240 } };
  const ticket = { priority: 'critical', created_at: new Date(at(27, 17, 50)).toISOString(), paused_seconds: 0 };
  // 10 min on Friday + 5 min on Monday
  let sla = computeSla(ticket, policy, at(28, 14));
  assert.equal(sla.response.due_at, new Date(at(30, 9, 5)).toISOString());
  assert.equal(sla.response.state, 'on_track');          // the weekend used none of it
  assert.equal(sla.response.remaining_seconds, 5 * 60);
  assert.equal(computeSla(ticket, policy, at(30, 9, 3)).response.state, 'due_soon');
  assert.equal(computeSla(ticket, policy, at(30, 9, 6)).response.state, 'overdue');
  // paused since Friday 17:55: by Monday 11:00 that is 5 min + 2 h of office time not counted
  sla = computeSla({ ...ticket, paused_at: new Date(at(27, 17, 55)).toISOString() }, policy, at(30, 11));
  assert.equal(sla.resolution.state, 'paused');
  assert.equal(sla.resolution.remaining_seconds, 235 * 60);
});

test('SLA over the API: overdue, pause while pending client, met/breached', async () => {
  const c = await call('eng', 'POST', '/api/clients', { name: 'SLA Co' });
  const mk = async () => (await call('eng', 'POST', '/api/tickets',
    { client_id: c.body.id, title: 'sla', category: 'Other', priority: 'critical' })).body;
  const daysAgo = (n) => new Date(Date.now() - n * 86400e3).toISOString();
  const age = (id, days) => db.run('UPDATE tickets SET created_at = ? WHERE id = ?', daysAgo(days), id);
  const get = async (id) => (await call('eng', 'GET', `/api/tickets/${id}`)).body.sla;

  // critical = respond in 15 office minutes, resolve in 4 office hours.
  // Two weeks always contain 10 working days, whatever day the test runs on.
  const a = await mk();
  assert.equal(a.sla.response.state, 'on_track');
  assert.equal(a.sla.resolution.target_minutes, 240);
  await age(a.id, 14);
  assert.equal((await get(a.id)).response.state, 'overdue');
  const overdue = await call('eng', 'GET', '/api/tickets?sla=overdue');
  assert.deepEqual(overdue.body.map((t) => t.id), [a.id]);
  assert.equal((await call('eng', 'GET', '/api/dashboard')).body.sla_overdue, 1);
  await call('eng', 'POST', `/api/tickets/${a.id}/comments`, { body: 'on it' });
  assert.equal((await get(a.id)).response.state, 'breached'); // answered, but late

  // pending client stops the resolution clock
  const b = await mk();
  await call('eng', 'PATCH', `/api/tickets/${b.id}`, { status: 'pending_client' });
  let sla = await get(b.id);
  assert.equal(sla.response.state, 'met');
  assert.equal(sla.resolution.state, 'paused');
  // pretend it was opened two weeks ago and has been waiting on the client the whole time
  await age(b.id, 14);
  await db.run('UPDATE tickets SET paused_at = ? WHERE id = ?', daysAgo(14), b.id);
  await call('eng', 'PATCH', `/api/tickets/${b.id}`, { status: 'resolved' });
  assert.equal((await get(b.id)).resolution.state, 'met');

  const d = await mk();
  await age(d.id, 14);
  await call('eng', 'PATCH', `/api/tickets/${d.id}`, { status: 'resolved' });
  assert.equal((await get(d.id)).resolution.state, 'breached');

  // only admins change targets
  const policy = (await call('eng', 'GET', '/api/sla')).body;
  assert.equal((await call('eng', 'PUT', '/api/sla', policy)).status, 403);
  policy.critical.resolution_minutes = 60 * 200; // 200 office hours > 10 working days
  assert.equal((await call('admin', 'PUT', '/api/sla', policy)).status, 200);
  assert.equal((await get(d.id)).resolution.state, 'met');
  policy.critical.resolution_minutes = 5;
  assert.equal((await call('admin', 'PUT', '/api/sla', policy)).status, 400);
});

test('attachments: upload, download, delete', async () => {
  const c = await call('eng', 'POST', '/api/clients', { name: 'Files Co' });
  const t = await call('eng', 'POST', '/api/tickets', { client_id: c.body.id, title: 'f', category: 'Other', priority: 'low' });
  const send = (who, name, body) => fetch(`${base}/api/tickets/${t.body.id}/attachments?name=${encodeURIComponent(name)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Cookie: jars[who] || '' }, body,
  });
  assert.equal((await send(null, 'x.txt', 'hi')).status, 401);
  assert.equal((await send('eng', 'x.txt', '')).status, 400);
  const bytes = Buffer.from([0, 1, 2, 250, 251, 252]);
  const up = await send('eng', '../../evil/error log.bin', bytes);
  assert.equal(up.status, 201);
  const meta = await up.json();
  assert.equal(meta.filename, 'error log.bin'); // path stripped
  const stored = () => db.get('SELECT COUNT(*)::int AS n, COALESCE(SUM(length(data)), 0)::int AS bytes FROM attachments');
  assert.deepEqual(await stored(), { n: 1, bytes: 6 });

  const detail = (await call('eng', 'GET', `/api/tickets/${t.body.id}`)).body;
  assert.equal(detail.attachments.length, 1);
  assert.equal(detail.attachments[0].size, 6);

  const dl = await fetch(`${base}/api/attachments/${meta.id}`, { headers: { Cookie: jars.eng } });
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition'), /^attachment/);
  assert.deepEqual(Buffer.from(await dl.arrayBuffer()), bytes);
  assert.equal((await fetch(`${base}/api/attachments/${meta.id}`)).status, 401);

  const big = await send('eng', 'big.bin', Buffer.alloc(21 * 1024 * 1024));
  assert.equal(big.status, 413);

  assert.equal((await call('eng', 'DELETE', `/api/attachments/${meta.id}`, {})).status, 200);
  assert.deepEqual(await stored(), { n: 0, bytes: 0 });
  assert.equal((await call('eng', 'DELETE', `/api/attachments/${meta.id}`, {})).status, 404);
});

test('holiday calendar: preloaded, admin-only edits, changes due dates', async () => {
  const list = (await call('eng', 'GET', '/api/holidays')).body;
  assert.ok(list.some((h) => h.date === '2027-08-31' && h.name === 'National Day'));
  assert.ok(list.some((h) => h.date === '2027-10-28'));
  assert.ok((await call('eng', 'GET', '/api/meta')).body.holidays.includes('2026-12-25'));

  assert.equal((await call('eng', 'POST', '/api/holidays', { date: '2027-01-22', name: 'Thaipusam' })).status, 403);
  assert.equal((await call('admin', 'POST', '/api/holidays', { date: '2027-02-30', name: 'x' })).status, 400);
  assert.equal((await call('admin', 'POST', '/api/holidays', { date: '2027-08-31', name: 'dup' })).status, 409);

  // A ticket opened Thu 21 Jan 2027 17:30 with a 1 h target is due Fri 09:30 ... unless Friday is a holiday.
  const { computeSla } = require('../src/sla');
  const policy = { high: { response_minutes: 60, resolution_minutes: 540 } };
  const ticket = { priority: 'high', created_at: myt(2027, 0, 21, 17, 30).toISOString(), paused_seconds: 0 };
  const due = () => computeSla(ticket, policy, myt(2027, 0, 21, 17, 31).getTime()).response.due_at;
  assert.equal(due(), myt(2027, 0, 22, 9, 30).toISOString());
  assert.equal((await call('admin', 'POST', '/api/holidays', { date: '2027-01-22', name: 'Thaipusam' })).status, 201);
  assert.equal(due(), myt(2027, 0, 25, 9, 30).toISOString()); // Monday
  assert.equal((await call('eng', 'DELETE', '/api/holidays/2027-01-22', {})).status, 403);
  assert.equal((await call('admin', 'DELETE', '/api/holidays/2027-01-22', {})).status, 200);
  assert.equal(due(), myt(2027, 0, 22, 9, 30).toISOString());
});

test('failed logins are limited per address and username', async () => {
  const attempt = () => call(null, 'POST', '/api/auth/login', { username: 'eng', password: 'wrong-password' });
  for (let i = 0; i < 8; i++) assert.equal((await attempt()).status, 401);
  assert.equal((await attempt()).status, 429);
  // even the right password is refused while blocked
  assert.equal((await call(null, 'POST', '/api/auth/login', { username: 'eng', password: 'eng-pass-12' })).status, 429);
  await db.run('DELETE FROM login_failures');
  assert.equal((await call(null, 'POST', '/api/auth/login', { username: 'ENG', password: 'eng-pass-12' })).status, 200);
});

test('a missing database shows a setup message instead of crashing', async () => {
  const err = Object.assign(new Error('No database is connected.'), { setup: true });
  const s = createApp(async () => { throw err; }).listen(0);
  const res = await fetch(`http://127.0.0.1:${s.address().port}/api/auth/me`);
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /^Setup needed: No database is connected/);
  const page = await fetch(`http://127.0.0.1:${s.address().port}/`);
  assert.equal(page.status, 200); // the UI itself still loads
  // the browser copy of the office-hours maths is real, runnable code
  const js = await (await fetch(`http://127.0.0.1:${s.address().port}/bizhours.js`)).text();
  const win = {};
  new Function('window', js)(win);
  assert.equal(win.BizHours.between(myt(2026, 10, 27, 17).getTime(), myt(2026, 10, 30, 10).getTime()), 2 * 3600e3);
  s.close();
});

test('finds the database connection string under the names integrations use', () => {
  const { findDatabaseUrl } = require('../src/config');
  const u = (n) => `postgres://user:pw@host-${n}/db`;
  assert.equal(findDatabaseUrl({}), '');
  assert.equal(findDatabaseUrl({ DATABASE_URL: u(1), POSTGRES_URL: u(2) }), u(1));
  assert.equal(findDatabaseUrl({ POSTGRES_URL: u(2) }), u(2));
  assert.equal(findDatabaseUrl({ STORAGE_DATABASE_URL: u(3), STORAGE_DATABASE_URL_UNPOOLED: u(4) }), u(3)); // custom prefix
  assert.equal(findDatabaseUrl({ DATABASE_URL_UNPOOLED: u(4) }), u(4));
  assert.equal(findDatabaseUrl({ POSTGRES_URL_NON_POOLING: u(5), POSTGRES_PRISMA_URL: u(6) }), u(5));
  assert.equal(findDatabaseUrl({ DATABASE_URL: 'prisma+postgres://accelerate/x', POSTGRES_URL: u(7) }), u(7)); // not a plain Postgres URL
  assert.equal(findDatabaseUrl({ STORAGE_URL_UNPOOLED: u(8), STORAGE_URL: u(9), OTHER: 'https://x' }), u(9)); // prefix + _URL
});

// ---- licensing -------------------------------------------------------------
const crypto = require('node:crypto');
const license = require('../src/license');
// Tests sign with their own throwaway key pair; the real private key never enters the repo.
const testKeys = crypto.generateKeyPairSync('ed25519');
const testPrivate = testKeys.privateKey.export({ type: 'pkcs8', format: 'pem' });
const issue = (fields) => license.sign({ id: 't', licensee: 'Test Co', issued: '2026-01-01', expires: null, max_users: null, ...fields }, testPrivate);

test('license keys: signature, expiry and trial', () => {
  const realKeyRejectsTestKeys = license.parse(issue({})).ok;
  assert.equal(realKeyRejectsTestKeys, false, 'a key signed by someone else must be refused');

  license._usePublicKey(testKeys.publicKey.export({ type: 'spki', format: 'pem' }));
  const key = issue({ expires: '2027-06-30', max_users: 5 });
  assert.deepEqual(license.parse(key).payload, { id: 't', licensee: 'Test Co', issued: '2026-01-01', expires: '2027-06-30', max_users: 5 });
  assert.equal(license.parse(`  ${key.slice(0, 40)}\n${key.slice(40)} `).ok, true, 'line breaks from copy and paste are fine');

  // Changing the end date without the private key breaks the signature.
  const [prefix, body, sig] = key.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), expires: '2099-01-01' })).toString('base64url');
  assert.equal(license.parse(`${prefix}.${forged}.${sig}`).ok, false);
  assert.equal(license.parse('hello').ok, false);

  const on = (y, mo, d, h) => myt(y, mo, d, h).getTime();
  assert.equal(license.evaluate(key, null, on(2027, 5, 30, 23)).state, 'valid', 'works through its last day');
  assert.equal(license.evaluate(key, null, on(2027, 6, 1, 1)).state, 'expired');
  assert.equal(license.evaluate(key, null, on(2027, 6, 1, 1)).writable, false);
  assert.match(license.evaluate(key, null, on(2027, 5, 20, 9)).message, /ends in 11 days/);
  assert.equal(license.evaluate(key, null, on(2027, 0, 5, 9)).message, null);
  assert.equal(license.evaluate(issue({}), null).days_left, null, 'no end date');

  const installed = myt(2026, 0, 1, 9).toISOString();
  assert.equal(license.evaluate(null, installed, on(2026, 0, 20, 9)).state, 'trial');
  assert.equal(license.evaluate(null, installed, on(2026, 0, 20, 9)).days_left, 11);
  const ended = license.evaluate(null, installed, on(2026, 1, 5, 9));
  assert.deepEqual([ended.state, ended.writable], ['unlicensed', false]);
});

test('license over the API: trial, user limit, read-only without a license', async () => {
  // Each app instance caches the license briefly; a fresh one sees database changes at once.
  const fresh = () => { const s = createApp(async () => db).listen(0); return { s, url: `http://127.0.0.1:${s.address().port}` }; };
  const callOn = async (url, ...args) => { const keep = base; base = url; try { return await call(...args); } finally { base = keep; } };

  const meta = await call('eng', 'GET', '/api/meta');
  assert.equal(meta.body.license.state, 'trial');
  assert.equal(meta.body.license.days_left, license.TRIAL_DAYS);

  assert.equal((await call('eng', 'PUT', '/api/license', { key: issue({}) })).status, 403, 'admins only');
  assert.equal((await call('admin', 'PUT', '/api/license', { key: 'ASD1.nope.nope' })).status, 400);
  assert.equal((await call('admin', 'PUT', '/api/license', { key: issue({ expires: '2020-01-01' }) })).status, 400, 'already ended');

  // A license for exactly the people already active: no room for one more.
  const activeNow = (await call('admin', 'GET', '/api/license')).body.active_users;
  const applied = await call('admin', 'PUT', '/api/license', { key: issue({ max_users: activeNow }) });
  assert.equal(applied.status, 200);
  assert.deepEqual([applied.body.state, applied.body.licensee, applied.body.max_users], ['valid', 'Test Co', activeNow]);
  const extra = await call('admin', 'POST', '/api/users', { username: 'one.too.many', name: 'Extra', role: 'engineer', password: 'password12' });
  assert.equal(extra.status, 403);
  assert.match(extra.body.error, /license allows/);
  const users = (await call('admin', 'GET', '/api/users')).body;
  assert.equal(users.some((u) => u.username === 'one.too.many'), false, 'the refused user was not created');

  // Disabling someone frees a place; enabling them again when it is taken is refused.
  const someone = users.find((u) => u.username === 'new.eng');
  assert.equal((await call('admin', 'PATCH', `/api/users/${someone.id}`, { active: false })).status, 200);
  assert.equal((await call('admin', 'POST', '/api/users', { username: 'replacement', name: 'Repl', role: 'engineer', password: 'password12' })).status, 201);
  assert.equal((await call('admin', 'PATCH', `/api/users/${someone.id}`, { active: true })).status, 403);

  // Trial over and no key: reading and signing in still work, changes do not.
  await db.run("DELETE FROM app_meta WHERE key = 'license_key'");
  await db.run("UPDATE app_meta SET value = ? WHERE key = 'installed_at'", new Date(Date.now() - 40 * 86400000).toISOString());
  const locked = fresh();
  try {
    assert.equal((await callOn(locked.url, 'eng', 'GET', '/api/meta')).body.license.state, 'unlicensed');
    assert.equal((await callOn(locked.url, 'eng', 'GET', '/api/tickets')).status, 200);
    const refused = await callOn(locked.url, 'eng', 'POST', '/api/clients', { name: 'Blocked Client' });
    assert.equal(refused.status, 403);
    assert.match(refused.body.error, /read-only/);
    assert.equal((await callOn(locked.url, null, 'POST', '/api/auth/login', { username: 'eng', password: 'eng-pass-12' })).status, 200);
    // Entering a key brings it straight back.
    assert.equal((await callOn(locked.url, 'admin', 'PUT', '/api/license', { key: issue({}) })).status, 200);
    assert.equal((await callOn(locked.url, 'eng', 'POST', '/api/clients', { name: 'Allowed Again' })).status, 201);
  } finally { locked.s.close(); }
});
