#!/usr/bin/env node
'use strict';
// Vendor tool for license keys. The app can only CHECK keys; this tool CREATES them,
// using a private key file that must stay with the vendor and never go into the repo.
//
//   node tools/license.js keygen  --out private-key.pem
//   node tools/license.js issue   --key private-key.pem --licensee "Company Sdn Bhd" [--expires 2027-12-31] [--max-users 10]
//   node tools/license.js inspect "<license key>"
const fs = require('node:fs');
const crypto = require('node:crypto');
const license = require('../src/license');

const [command, ...rest] = process.argv.slice(2);
const opt = (name) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
const fail = (msg) => { console.error(msg); process.exit(1); };

if (command === 'keygen') {
  const out = opt('out') || fail('Give the file to write: --out private-key.pem');
  if (fs.existsSync(out)) fail(`${out} already exists. Keys issued with it would stop working if it were replaced.`);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(out, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  console.log(`Private key written to ${out}. Keep it secret and backed up.`);
  console.log('Public key for src/license.js:');
  console.log(publicKey.export({ type: 'spki', format: 'der' }).toString('base64'));
} else if (command === 'issue') {
  const keyFile = opt('key') || fail('Give the private key file: --key private-key.pem');
  const licensee = opt('licensee') || fail('Give the company name: --licensee "Company Sdn Bhd"');
  const expires = opt('expires') ?? null;
  if (expires !== null && (!/^\d{4}-\d{2}-\d{2}$/.test(expires) || Number.isNaN(Date.parse(expires)))) fail('--expires must be a date like 2027-12-31');
  const maxUsers = opt('max-users') === undefined ? null : Number(opt('max-users'));
  if (maxUsers !== null && !(Number.isInteger(maxUsers) && maxUsers > 0)) fail('--max-users must be a whole number above 0');
  const payload = {
    id: crypto.randomBytes(6).toString('hex'), licensee,
    issued: new Date().toISOString().slice(0, 10), expires, max_users: maxUsers,
  };
  const key = license.sign(payload, fs.readFileSync(keyFile));
  const check = license.parse(key);
  if (!check.ok) fail('This private key does not match the public key built into the app, so the app would reject the license.');
  console.error(`License for ${licensee} | ends: ${expires || 'never'} | users: ${maxUsers || 'unlimited'}\n`);
  console.log(key);
} else if (command === 'inspect') {
  const r = license.parse(rest[0]);
  if (!r.ok) fail(r.reason);
  console.log(r.payload);
} else {
  fail('Commands: keygen --out FILE | issue --key FILE --licensee NAME [--expires YYYY-MM-DD] [--max-users N] | inspect KEY');
}
