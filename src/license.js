'use strict';
// License keys. A key is a small signed note: who it is for, when it ends and how many
// user accounts it allows. Keys are signed with a private key that only the vendor holds
// (see tools/license.js); the app carries the matching public key and can only check them.
//
//   no key      -> 30-day trial from first start, everything works
//   valid key   -> everything works, up to the key's user limit
//   otherwise   -> read-only: data can be viewed and exported, nothing can be changed
const crypto = require('node:crypto');

const PREFIX = 'ASD1';
const TRIAL_DAYS = 30;
const WARN_DAYS = 30;
const DAY = 86400000;

// Ed25519 public key (SPKI, base64). Safe to publish: it cannot create keys.
const PUBLIC_KEY = 'MCowBQYDK2VwAyEAEzJl3eaaNIxQafgypEnpYNBsqZG1GvUzP08lQ2h/94Q=';
let publicKey = crypto.createPublicKey({ key: Buffer.from(PUBLIC_KEY, 'base64'), format: 'der', type: 'spki' });

const b64 = (buf) => Buffer.from(buf).toString('base64url');

/** Signs a license. Used by tools/license.js with the vendor's private key. */
function sign(payload, privateKeyPem) {
  const body = b64(JSON.stringify(payload));
  const sig = crypto.sign(null, Buffer.from(`${PREFIX}.${body}`), crypto.createPrivateKey(privateKeyPem));
  return `${PREFIX}.${body}.${b64(sig)}`;
}

/** Checks the signature and shape of a key. Returns { ok, payload } or { ok: false, reason }. */
function parse(key) {
  const parts = String(key || '').replace(/\s+/g, '').split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) return { ok: false, reason: 'This is not an Accumax Support Desk license key.' };
  let good = false;
  try {
    good = crypto.verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), publicKey, Buffer.from(parts[2], 'base64url'));
  } catch { /* malformed signature */ }
  if (!good) return { ok: false, reason: 'The license key is not valid. Check that it was copied completely.' };
  let p;
  try { p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch { p = null; }
  const damaged = { ok: false, reason: 'The license key is damaged.' };
  if (!p || typeof p.licensee !== 'string') return damaged;
  if (p.expires != null && !/^\d{4}-\d{2}-\d{2}$/.test(p.expires)) return damaged;
  if (p.max_users != null && !(Number.isInteger(p.max_users) && p.max_users > 0)) return damaged;
  return { ok: true, payload: { id: p.id || null, licensee: p.licensee, issued: p.issued || null, expires: p.expires ?? null, max_users: p.max_users ?? null } };
}

// A license dated 2027-12-31 works through the end of that day in the office (UTC+8).
const endOfDay = (date) => Date.parse(`${date}T23:59:59+08:00`);
const days = (n) => `${n} day${n === 1 ? '' : 's'}`;

/**
 * Works out what the app may do right now.
 * @param {string|null} key          the stored license key, if any
 * @param {string|null} installedAt  ISO time the app first started (for the trial)
 */
function evaluate(key, installedAt, now = Date.now()) {
  if (key) {
    const r = parse(key);
    if (!r.ok) return { state: 'invalid', writable: false, max_users: null, message: r.reason };
    const p = r.payload;
    if (p.expires && now > endOfDay(p.expires)) {
      return { state: 'expired', writable: false, ...p,
        message: `The license for ${p.licensee} ended on ${p.expires}. The system is read-only until a new license key is entered.` };
    }
    const daysLeft = p.expires ? Math.ceil((endOfDay(p.expires) - now) / DAY) : null;
    return { state: 'valid', writable: true, ...p, days_left: daysLeft,
      message: daysLeft !== null && daysLeft <= WARN_DAYS ? `The license ends in ${days(daysLeft)} (${p.expires}).` : null };
  }
  const started = Date.parse(installedAt || '') || now;
  const daysLeft = Math.ceil((started + TRIAL_DAYS * DAY - now) / DAY);
  if (daysLeft > 0) {
    return { state: 'trial', writable: true, max_users: null, days_left: daysLeft,
      message: `Trial: ${days(daysLeft)} left. Enter a license key under Admin to keep using the system.` };
  }
  return { state: 'unlicensed', writable: false, max_users: null,
    message: 'The trial has ended. The system is read-only until a license key is entered under Admin.' };
}

module.exports = {
  PREFIX, TRIAL_DAYS, sign, parse, evaluate,
  /** Tests only: check keys against a different public key. */
  _usePublicKey(pem) { publicKey = crypto.createPublicKey(pem); },
};
