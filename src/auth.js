'use strict';
const crypto = require('node:crypto');

const COOKIE = 'sid';
const SESSION_HOURS = 12;

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  const [saltHex, hashHex] = String(stored).split(':');
  if (!saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function createSession(db, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_HOURS * 3600e3).toISOString();
  db.prepare('DELETE FROM auth_sessions WHERE expires_at < ?').run(new Date().toISOString());
  db.prepare('INSERT INTO auth_sessions (token_hash, user_id, expires_at) VALUES (?,?,?)')
    .run(sha256(token), userId, expires);
  return token;
}

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function setCookie(res, token) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  const age = token ? SESSION_HOURS * 3600 : 0;
  res.setHeader('Set-Cookie',
    `${COOKIE}=${token || ''}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${secure}`);
}

function userFromRequest(db, req) {
  const token = readCookie(req, COOKIE);
  if (!token) return null;
  return db.prepare(`
    SELECT u.id, u.username, u.name, u.role
    FROM auth_sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1
  `).get(sha256(token), new Date().toISOString()) || null;
}

function destroySession(db, req) {
  const token = readCookie(req, COOKIE);
  if (token) db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(sha256(token));
}

/** Creates the first admin account when the users table is empty. */
function ensureAdmin(db, log = console.log) {
  if (db.prepare('SELECT COUNT(*) n FROM users').get().n > 0) return;
  const username = process.env.ADMIN_USERNAME || 'admin';
  const generated = !process.env.ADMIN_PASSWORD;
  const password = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
  db.prepare('INSERT INTO users (username, name, role, password_hash, created_at) VALUES (?,?,?,?,?)')
    .run(username, 'Administrator', 'admin', hashPassword(password), new Date().toISOString());
  if (generated) {
    log(`\n  First run: created admin account\n    username: ${username}\n    password: ${password}\n  Change it after signing in (shown only once).\n`);
  } else {
    log(`Created admin account "${username}" from ADMIN_PASSWORD.`);
  }
}

/** Tiny in-memory limiter for failed logins: max attempts per window per key. */
function loginLimiter(max = 8, windowMs = 15 * 60e3) {
  const hits = new Map();
  return {
    blocked(key) {
      const h = hits.get(key);
      if (h && Date.now() - h.first > windowMs) hits.delete(key);
      return (hits.get(key)?.count || 0) >= max;
    },
    fail(key) {
      const h = hits.get(key) || { count: 0, first: Date.now() };
      h.count++;
      hits.set(key, h);
    },
    reset(key) { hits.delete(key); },
  };
}

module.exports = {
  hashPassword, verifyPassword, createSession, setCookie,
  userFromRequest, destroySession, ensureAdmin, loginLimiter,
};
