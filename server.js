'use strict';
const path = require('node:path');
const os = require('node:os');
const { openDb } = require('./src/db');
const { ensureAdmin } = require('./src/auth');
const { createApp } = require('./src/app');

const PORT = Number(process.env.PORT) || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data', 'support.db');

const db = openDb(DB_FILE);
ensureAdmin(db);

// Attachments are stored as files next to the database unless UPLOAD_DIR says otherwise.
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(path.dirname(DB_FILE), 'uploads');

const app = createApp(db, { uploadDir: UPLOAD_DIR });
// Set TRUST_PROXY=1 when running behind a reverse proxy so client IPs are correct.
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || 1);

app.listen(PORT, () => {
  console.log(`Remote support ticketing running at http://localhost:${PORT}`);
  // Addresses colleagues on the same office network can use.
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) console.log(`  on the office network: http://${a.address}:${PORT}`);
  }
});
