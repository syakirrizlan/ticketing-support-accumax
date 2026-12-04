'use strict';

const isPostgresUrl = (v) => typeof v === 'string' && /^postgres(ql)?:\/\//.test(v);

/**
 * Finds the Postgres connection string among the environment variables.
 * Integrations name it differently: DATABASE_URL (Neon, Prisma), POSTGRES_URL
 * (Supabase, older Vercel Postgres), or either with a custom prefix such as
 * STORAGE_DATABASE_URL. Pooled URLs are preferred: they suit serverless.
 */
function findDatabaseUrl(env) {
  for (const name of ['DATABASE_URL', 'POSTGRES_URL']) if (isPostgresUrl(env[name])) return env[name];
  const candidates = Object.keys(env)
    .filter((k) => /(^|_)(DATABASE_URL|POSTGRES_URL)$/.test(k) && isPostgresUrl(env[k]))
    .sort();
  // Last resort: direct (non-pooled) connection strings.
  const direct = Object.keys(env)
    .filter((k) => /(DATABASE_URL_UNPOOLED|POSTGRES_URL_NON_POOLING)$/.test(k) && isPostgresUrl(env[k]))
    .sort();
  const pick = candidates[0] || direct[0];
  return pick ? env[pick] : '';
}

module.exports = { findDatabaseUrl };
