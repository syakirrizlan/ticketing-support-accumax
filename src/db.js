'use strict';
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_POLICY } = require('./sla');
const { MALAYSIA_NATIONAL } = require('./holidays');

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'engineer' CHECK (role IN ('admin','engineer')),
  password_hash TEXT NOT NULL,
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS clients (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL UNIQUE COLLATE NOCASE,
  contact_name  TEXT NOT NULL DEFAULT '',
  contact_phone TEXT NOT NULL DEFAULT '',
  contact_email TEXT NOT NULL DEFAULT '',
  site          TEXT NOT NULL DEFAULT '',
  notes         TEXT NOT NULL DEFAULT '',
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tickets (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id       INTEGER NOT NULL REFERENCES clients(id),
  title           TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  category        TEXT NOT NULL,
  priority        TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'open',
  requested_by    TEXT NOT NULL DEFAULT '',
  request_channel TEXT NOT NULL DEFAULT '',
  assignee_id     INTEGER REFERENCES users(id),
  created_by      INTEGER NOT NULL REFERENCES users(id),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  closed_at       TEXT,
  first_response_at TEXT,
  paused_at       TEXT,
  paused_seconds  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);
CREATE INDEX IF NOT EXISTS idx_tickets_client ON tickets(client_id);

CREATE TABLE IF NOT EXISTS remote_sessions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id   INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  engineer_id INTEGER NOT NULL REFERENCES users(id),
  tool        TEXT NOT NULL,
  target      TEXT NOT NULL DEFAULT '',
  remote_id   TEXT NOT NULL DEFAULT '',
  purpose     TEXT NOT NULL DEFAULT '',
  started_at  TEXT NOT NULL,
  ended_at    TEXT,
  summary     TEXT NOT NULL DEFAULT '',
  outcome     TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_sessions_ticket ON remote_sessions(ticket_id);
CREATE INDEX IF NOT EXISTS idx_sessions_started ON remote_sessions(started_at);

CREATE TABLE IF NOT EXISTS activity (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id  INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  type       TEXT NOT NULL,
  body       TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_ticket ON activity(ticket_id);

CREATE TABLE IF NOT EXISTS attachments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id   INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  filename    TEXT NOT NULL,
  size        INTEGER NOT NULL,
  stored_name TEXT NOT NULL UNIQUE,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_ticket ON attachments(ticket_id);

CREATE TABLE IF NOT EXISTS holidays (
  date TEXT PRIMARY KEY,   -- local date, YYYY-MM-DD
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sla_policy (
  priority           TEXT PRIMARY KEY,
  response_minutes   INTEGER NOT NULL,
  resolution_minutes INTEGER NOT NULL
);
`;

/** Adds columns introduced after the first release to databases created before them. */
function migrate(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(tickets)').all().map((c) => c.name));
  if (!cols.has('first_response_at')) db.exec('ALTER TABLE tickets ADD COLUMN first_response_at TEXT');
  if (!cols.has('paused_at')) db.exec('ALTER TABLE tickets ADD COLUMN paused_at TEXT');
  if (!cols.has('paused_seconds')) db.exec('ALTER TABLE tickets ADD COLUMN paused_seconds INTEGER NOT NULL DEFAULT 0');
}

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  migrate(db);
  const seed = db.prepare('INSERT OR IGNORE INTO sla_policy (priority, response_minutes, resolution_minutes) VALUES (?,?,?)');
  for (const [priority, p] of Object.entries(DEFAULT_POLICY)) seed.run(priority, p.response_minutes, p.resolution_minutes);
  // Preload the national holiday list once; after that the admin's edits are the truth.
  if (!db.prepare("SELECT 1 FROM app_meta WHERE key = 'holidays_seeded'").get()) {
    const add = db.prepare('INSERT OR IGNORE INTO holidays (date, name) VALUES (?,?)');
    for (const [date, name] of MALAYSIA_NATIONAL) add.run(date, name);
    db.prepare("INSERT INTO app_meta (key, value) VALUES ('holidays_seeded', '1')").run();
  }
  return db;
}

/** Run fn inside a transaction; rolls back if it throws. */
function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

module.exports = { openDb, tx };
