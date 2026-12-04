'use strict';
const express = require('express');
const path = require('node:path');
const os = require('node:os');
const { openDb } = require('./src/db');
const { ensureAdmin } = require('./src/auth');
const { createApp } = require('./src/api');

const { findDatabaseUrl } = require('./src/config');

// Vercel's database integrations provide the connection string, usually as DATABASE_URL.
const DATABASE_URL = findDatabaseUrl(process.env);
const ON_VERCEL = Boolean(process.env.VERCEL);

// Names only, never values: enough to tell a missing setting from a stale deployment.
function diagnosis() {
  const names = Object.keys(process.env).filter((k) => /POSTGRES|DATABASE|NEON|^PG/i.test(k)).sort();
  const build = (process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 7) || 'unknown';
  const id = (process.env.VERCEL_DEPLOYMENT_ID || '').slice(-6) || 'unknown';
  return `[Database settings seen: ${names.length ? names.join(', ') : 'none'}. Environment: ${process.env.VERCEL_ENV || 'unknown'}. Build ${build}, deployment ${id}.]`;
}

async function start() {
  if (!DATABASE_URL && ON_VERCEL) {
    const e = new Error('No database is connected. In Vercel, open this project → Storage → add a Neon Postgres database '
      + 'and connect it to this project for the Production environment, then redeploy. '
      + '(The app looks for a DATABASE_URL or POSTGRES_URL environment variable.) ' + diagnosis());
    e.setup = true;
    throw e;
  }
  // No DATABASE_URL on your own PC: keep the data in ./data using the built-in database.
  const db = await openDb(DATABASE_URL
    ? { url: DATABASE_URL }
    : { dataDir: process.env.DATA_DIR || path.join(__dirname, 'data', 'pgdata') });
  await ensureAdmin(db);
  return db;
}

// Connect once per server instance; if it fails, try again on the next request.
let pending = null;
function ready() {
  if (!pending) pending = start().catch((e) => { pending = null; throw e; });
  return pending;
}

// The Express app Vercel looks for in this file; all routes live in src/api.js.
const app = express();
const routes = createApp(ready);
app.disable('x-powered-by');
// Behind Vercel's proxy the visitor's address arrives in X-Forwarded-For.
if (ON_VERCEL || process.env.TRUST_PROXY) {
  for (const a of [app, routes]) a.set('trust proxy', Number(process.env.TRUST_PROXY) || 1);
}
app.use(routes);

// Vercel imports this file and calls the app itself; run directly, it listens.
if (require.main === module) {
  const PORT = Number(process.env.PORT) || 3000;
  app.listen(PORT, () => {
    console.log(`Remote support ticketing running at http://localhost:${PORT}`);
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) if (a.family === 'IPv4' && !a.internal) console.log(`  on the office network: http://${a.address}:${PORT}`);
    }
  });
  // Connect now so a first-run admin password is printed straight away. A failure
  // here never stops the server: the site explains what is missing instead.
  ready().catch((e) => console.error(e.setup ? e.message : e));
}

module.exports = app;
