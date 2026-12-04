'use strict';

const isPostgresUrl = (v) => typeof v === 'string' && /^postgres(ql)?:\/\//.test(v);

/**
 * Finds the Postgres connection string among the environment variables.
 * Integrations name it differently: DATABASE_URL (Neon, Prisma), POSTGRES_URL
 * (Supabase, older Vercel Postgres), or a custom prefix chosen when connecting
 * the database (STORAGE_URL, STORAGE_DATABASE_URL, ...). So: the two standard
 * names first, then any variable holding a postgres:// URL. Pooled URLs are
 * preferred over direct ones: they suit serverless.
 */
function findDatabaseUrl(env) {
  for (const name of ['DATABASE_URL', 'POSTGRES_URL']) if (isPostgresUrl(env[name])) return env[name];
  const names = Object.keys(env).filter((k) => isPostgresUrl(env[k])).sort();
  const direct = (k) => /UNPOOLED|NON_POOLING|DIRECT/.test(k);
  const plain = names.filter((k) => !/PRISMA/.test(k)); // Prisma-specific URLs carry extra options; use them last
  const pick = plain.find((k) => /_URL$/.test(k) && !direct(k)) || plain.find((k) => !direct(k)) || plain[0] || names[0];
  return pick ? env[pick] : '';
}

module.exports = { findDatabaseUrl };
