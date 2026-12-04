'use strict';
const { DEFAULT_POLICY } = require('./sla');
const { MALAYSIA_NATIONAL } = require('./holidays');

// Timestamps are stored as ISO-8601 UTC text (always written by toISOString()),
// which sorts correctly as text and casts cleanly to timestamptz for arithmetic.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  username      TEXT NOT NULL,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'engineer' CHECK (role IN ('admin','engineer')),
  password_hash TEXT NOT NULL,
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS users_username_key ON users (lower(username));

CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS login_failures (
  key      TEXT PRIMARY KEY,
  count    INTEGER NOT NULL,
  first_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS clients (
  id            SERIAL PRIMARY KEY,
  name          TEXT NOT NULL,
  contact_name  TEXT NOT NULL DEFAULT '',
  contact_phone TEXT NOT NULL DEFAULT '',
  contact_email TEXT NOT NULL DEFAULT '',
  site          TEXT NOT NULL DEFAULT '',
  notes         TEXT NOT NULL DEFAULT '',
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS clients_name_key ON clients (lower(name));

CREATE TABLE IF NOT EXISTS tickets (
  id                SERIAL PRIMARY KEY,
  client_id         INTEGER NOT NULL REFERENCES clients(id),
  title             TEXT NOT NULL,
  description       TEXT NOT NULL DEFAULT '',
  category          TEXT NOT NULL,
  priority          TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'open',
  requested_by      TEXT NOT NULL DEFAULT '',
  request_channel   TEXT NOT NULL DEFAULT '',
  assignee_id       INTEGER REFERENCES users(id),
  created_by        INTEGER NOT NULL REFERENCES users(id),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  closed_at         TEXT,
  first_response_at TEXT,
  paused_at         TEXT,
  paused_seconds    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);
CREATE INDEX IF NOT EXISTS idx_tickets_client ON tickets(client_id);

CREATE TABLE IF NOT EXISTS remote_sessions (
  id          SERIAL PRIMARY KEY,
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
  id         SERIAL PRIMARY KEY,
  ticket_id  INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  type       TEXT NOT NULL,
  body       TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_ticket ON activity(ticket_id);

-- File contents live in the database: cloud hosting has no permanent disk.
CREATE TABLE IF NOT EXISTS attachments (
  id         SERIAL PRIMARY KEY,
  ticket_id  INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  filename   TEXT NOT NULL,
  size       INTEGER NOT NULL,
  data       BYTEA NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_ticket ON attachments(ticket_id);

CREATE TABLE IF NOT EXISTS holidays (
  date TEXT PRIMARY KEY,   -- office-local date, YYYY-MM-DD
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

const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;

/** One script that creates the schema and first-run data. Safe to run on every start. */
function setupSql() {
  const policy = Object.entries(DEFAULT_POLICY)
    .map(([p, v]) => `(${lit(p)}, ${Number(v.response_minutes)}, ${Number(v.resolution_minutes)})`).join(', ');
  const holidays = MALAYSIA_NATIONAL.map(([d, n]) => `(${lit(d)}, ${lit(n)})`).join(', ');
  return `
BEGIN;
SELECT pg_advisory_xact_lock(726100101); -- two servers starting at once take turns
${SCHEMA}
INSERT INTO sla_policy (priority, response_minutes, resolution_minutes) VALUES ${policy} ON CONFLICT DO NOTHING;
-- Preload the national holiday list once; after that the admin's edits are the truth.
INSERT INTO holidays (date, name)
  SELECT v.d, v.n FROM (VALUES ${holidays}) AS v(d, n)
  WHERE NOT EXISTS (SELECT 1 FROM app_meta WHERE key = 'holidays_seeded')
  ON CONFLICT DO NOTHING;
INSERT INTO app_meta (key, value) VALUES ('holidays_seeded', '1') ON CONFLICT DO NOTHING;
-- When this installation first started: the license trial counts from here.
INSERT INTO app_meta (key, value)
  VALUES ('installed_at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')) ON CONFLICT DO NOTHING;
COMMIT;`;
}

// SQL in this app is written with ? placeholders; Postgres wants $1, $2, …
function numbered(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

/** The query helpers every caller uses, over a pool, a client or a transaction. */
function queryable(run) {
  return {
    all: async (sql, ...params) => (await run(numbered(sql), params)).rows,
    get: async (sql, ...params) => (await run(numbered(sql), params)).rows[0] || null,
    run: async (sql, ...params) => {
      const r = await run(numbered(sql), params);
      return { changes: r.count, rows: r.rows };
    },
  };
}

/** Hosted Postgres (Neon, Supabase, …) through a small connection pool. */
function openPostgres(url) {
  const { Pool } = require('pg');
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
  const pool = new Pool({ connectionString: url, max: 3, idleTimeoutMillis: 10000, ssl: local ? false : undefined });
  pool.on('error', (e) => console.error('Database connection error:', e.message));
  const exec = (q) => (sql, params) => q.query(sql, params).then((r) => ({ rows: r.rows, count: r.rowCount }));
  return {
    ...queryable(exec(pool)),
    exec: (sql) => pool.query(sql),
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn(queryable(exec(client)));
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/**
 * Postgres running inside this process (PGlite): used for local runs and tests
 * so no database server is needed. dataDir = folder to keep data in; omit for
 * a throwaway in-memory database.
 */
function openEmbedded(dataDir) {
  // Loaded by variable name so cloud bundlers leave this dev-only package out.
  const pkg = '@electric-sql/pglite';
  const { PGlite } = require(pkg);
  if (dataDir) require('node:fs').mkdirSync(dataDir, { recursive: true });
  const pg = new PGlite(dataDir);
  const exec = (q) => (sql, params) => q.query(sql, params).then((r) => ({ rows: r.rows, count: r.affectedRows || 0 }));
  return {
    ...queryable(exec(pg)),
    exec: (sql) => pg.exec(sql),
    tx: (fn) => pg.transaction((t) => fn(queryable(exec(t)))),
    close: () => pg.close(),
  };
}

/** Opens the database and makes sure the schema exists. */
async function openDb({ url, dataDir } = {}) {
  const db = url ? openPostgres(url) : openEmbedded(dataDir);
  await db.exec(setupSql());
  return db;
}

module.exports = { openDb };
