'use strict';
const crypto = require('node:crypto');

const COOKIE = 'sid';
const SESSION_HOURS = 12;
const LOGIN_MAX_FAILS = 8;
const LOGIN_WINDOW_MS = 15 * 60e3;
// Hosted over HTTPS (Vercel sets VERCEL=1): cookies must be Secure.
const HOSTED = Boolean(process.env.VERCEL) || process.env.NODE_ENV === 'production';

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

async function createSession(db, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_HOURS * 3600e3).toISOString();
  await db.run('DELETE FROM auth_sessions WHERE expires_at < ?', new Date().toISOString());
  await db.run('INSERT INTO auth_sessions (token_hash, user_id, expires_at) VALUES (?,?,?)', sha256(token), userId, expires);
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
  const age = token ? SESSION_HOURS * 3600 : 0;
  res.setHeader('Set-Cookie',
    `${COOKIE}=${token || ''}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${HOSTED ? '; Secure' : ''}`);
}

async function userFromRequest(db, req) {
  const token = readCookie(req, COOKIE);
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  return db.get(`
    SELECT u.id, u.username, u.name, u.role
    FROM auth_sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1`, sha256(token), new Date().toISOString());
}

async function destroySession(db, req) {
  const token = readCookie(req, COOKIE);
  if (token) await db.run('DELETE FROM auth_sessions WHERE token_hash = ?', sha256(token));
}

/**
 * Creates the first admin account when there are no users yet.
 * Hosted: the password must come from ADMIN_PASSWORD (nobody reads a console there).
 * Local: a password is generated and printed once.
 */
async function ensureAdmin(db, log = console.log) {
  if ((await db.get('SELECT COUNT(*)::int AS n FROM users')).n > 0) return;
  const username = process.env.ADMIN_USERNAME || 'admin';
  let password = process.env.ADMIN_PASSWORD;
  const generated = !password;
  if (generated) {
    if (HOSTED) {
      const e = new Error('Set the ADMIN_PASSWORD environment variable (10+ characters) to create the first admin account, then redeploy.');
      e.setup = true;
      throw e;
    }
    password = crypto.randomBytes(9).toString('base64url');
  } else if (password.length < 10) {
    const e = new Error('ADMIN_PASSWORD must be at least 10 characters.');
    e.setup = true;
    throw e;
  }
  const r = await db.run(`INSERT INTO users (username, name, role, password_hash, created_at) VALUES (?,?,?,?,?)
    ON CONFLICT DO NOTHING`, username, 'Administrator', 'admin', hashPassword(password), new Date().toISOString());
  if (!r.changes) return; // another server instance created it first
  if (generated) {
    log(`\n  First run: created admin account\n    username: ${username}\n    password: ${password}\n  Change it after signing in (shown only once).\n`);
  } else {
    log(`Created admin account "${username}" from ADMIN_PASSWORD.`);
  }
}

/** Failed-login limiter kept in the database, so it holds across server instances. */
const limiter = {
  key: (ip, username) => sha256(`${ip}|${String(username).toLowerCase()}`),
  async blocked(db, key) {
    const row = await db.get('SELECT count, first_at FROM login_failures WHERE key = ?', key);
    if (!row) return false;
    if (Date.now() - Date.parse(row.first_at) > LOGIN_WINDOW_MS) {
      await db.run('DELETE FROM login_failures WHERE key = ?', key);
      return false;
    }
    return row.count >= LOGIN_MAX_FAILS;
  },
  async fail(db, key) {
    const ts = new Date().toISOString();
    await db.run(`INSERT INTO login_failures (key, count, first_at) VALUES (?, 1, ?)
      ON CONFLICT (key) DO UPDATE SET count = login_failures.count + 1`, key, ts);
    // keep the table small
    await db.run('DELETE FROM login_failures WHERE first_at < ?', new Date(Date.now() - LOGIN_WINDOW_MS).toISOString());
  },
  reset: (db, key) => db.run('DELETE FROM login_failures WHERE key = ?', key),
};

module.exports = {
  HOSTED, hashPassword, verifyPassword, createSession, setCookie,
  userFromRequest, destroySession, ensureAdmin, limiter,
};
