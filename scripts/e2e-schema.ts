/**
 * Per-run Postgres schema isolation for the shared E2E database (#773).
 *
 * `E2E_SCHEMA` unset → everything runs against `public` (local default).
 * `E2E_SCHEMA` set → every connection in the run is pinned to that schema, so
 * blocking, advisory, and staging E2E jobs stop writing each other's tables.
 *
 * The Supabase session pooler silently drops `?options=-csearch_path=…` from the
 * connection string and rejects node-postgres `options`, so `search_path` has to
 * be set with a query right after connect.
 */
import pg from "pg";

export const E2E_SCHEMA_PATTERN = /^e2e_[a-z0-9_]+$/;

export type E2eClient = pg.Client;

/** Validated run schema, or null when running against `public`. */
export function e2eSchema(): string | null {
  const schema = process.env.E2E_SCHEMA?.trim();
  if (!schema) return null;
  if (!E2E_SCHEMA_PATTERN.test(schema)) {
    throw new Error(
      `Refusing to use E2E_SCHEMA "${schema}": must match ${E2E_SCHEMA_PATTERN} (never "public").`,
    );
  }
  return schema;
}

/** True when two connection strings target the same host + database path. */
export function sameDatabase(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.hostname === ub.hostname && ua.pathname === ub.pathname;
  } catch {
    return a === b;
  }
}

/**
 * E2E database URL, or null when none is configured.
 *
 * E2E mode is selected only by an explicit `E2E_DATABASE_URL` — never by
 * falling back to a generic `DATABASE_URL`. Refuses to return a URL that
 * targets the same database as `PROD_DATABASE_URL`, so reset/mutating helpers
 * cannot accidentally hit production.
 */
export function resolveE2eDatabaseUrl(): string | null {
  const url = process.env.E2E_DATABASE_URL?.trim();
  if (!url) return null;
  const prod = process.env.PROD_DATABASE_URL?.trim();
  if (prod && sameDatabase(url, prod)) {
    throw new Error(
      "Refusing to use E2E_DATABASE_URL: it points at the production database.",
    );
  }
  return url;
}

/** Connected `pg.Client` pinned to the run schema. */
export async function connectE2eClient(
  connectionString: string,
): Promise<E2eClient> {
  const schema = e2eSchema();
  const client = new pg.Client({ connectionString });
  await client.connect();
  if (schema) await client.query(`SET search_path TO ${schema}`);
  return client;
}
