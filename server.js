'use strict';
const path = require('node:path');
const { openDb } = require('./src/db');
const { ensureAdmin } = require('./src/auth');
const { createApp } = require('./src/app');

const PORT = Number(process.env.PORT) || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data', 'support.db');

const db = openDb(DB_FILE);
ensureAdmin(db);

const app = createApp(db);
// Set TRUST_PROXY=1 when running behind a reverse proxy so client IPs are correct.
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || 1);

app.listen(PORT, () => console.log(`Remote support ticketing running at http://localhost:${PORT}`));
