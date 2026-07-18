import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_MIGRATIONS_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "../migrations");
const MIGRATION_LOCK_NAME = "auto-cut-control-plane-migrations-v1";

export async function runMigrations(pool, {
  migrationsPath = DEFAULT_MIGRATIONS_PATH,
  lockTimeoutMs = 10_000,
  statementTimeoutMs = 60_000
} = {}) {
  const client = await pool.connect();
  let locked = false;
  let previousSettings = null;
  try {
    const settings = await client.query(`
      SELECT current_setting('search_path') AS search_path,
             current_setting('lock_timeout') AS lock_timeout,
             current_setting('statement_timeout') AS statement_timeout
    `);
    previousSettings = settings.rows[0];
    await client.query("SELECT pg_catalog.set_config('search_path', 'public, pg_catalog', false)");
    await client.query("SELECT set_config('lock_timeout', $1, false)", [`${positiveInteger(lockTimeoutMs, "lockTimeoutMs")}ms`]);
    await client.query("SELECT set_config('statement_timeout', $1, false)", [`${positiveInteger(statementTimeoutMs, "statementTimeoutMs")}ms`]);
    await client.query("SELECT pg_catalog.pg_advisory_lock(pg_catalog.hashtextextended($1, 0))", [MIGRATION_LOCK_NAME]);
    locked = true;
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.control_plane_schema_migrations (
        name TEXT PRIMARY KEY,
        checksum TEXT NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const migrations = (await readdir(migrationsPath))
      .filter((name) => /^\d+_[a-z0-9_]+\.sql$/.test(name))
      .sort((left, right) => left.localeCompare(right));
    const migrationNames = new Set(migrations);
    const recorded = await client.query("SELECT name FROM public.control_plane_schema_migrations");
    for (const row of recorded.rows) {
      if (!migrationNames.has(row.name)) throw new Error(`Applied migration file is missing: ${row.name}`);
    }

    for (const name of migrations) {
      const source = await readFile(resolve(migrationsPath, name), "utf8");
      const checksum = createHash("sha256").update(source).digest("hex");
      const applied = await client.query(
        "SELECT checksum FROM public.control_plane_schema_migrations WHERE name = $1",
        [name]
      );
      if (applied.rowCount === 1) {
        if (applied.rows[0].checksum !== checksum) {
          throw new Error(`Applied migration checksum mismatch: ${name}`);
        }
        continue;
      }

      await client.query("BEGIN");
      try {
        await client.query(stripTransactionWrapper(source));
        await client.query(
          "INSERT INTO public.control_plane_schema_migrations(name, checksum) VALUES ($1, $2)",
          [name, checksum]
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    if (locked) {
      await client.query("SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended($1, 0))", [MIGRATION_LOCK_NAME]).catch(() => {});
    }
    if (previousSettings) {
      await client.query("SELECT pg_catalog.set_config('search_path', $1, false)", [previousSettings.search_path]).catch(() => {});
      await client.query("SELECT pg_catalog.set_config('lock_timeout', $1, false)", [previousSettings.lock_timeout]).catch(() => {});
      await client.query("SELECT pg_catalog.set_config('statement_timeout', $1, false)", [previousSettings.statement_timeout]).catch(() => {});
    }
    client.release();
  }
}

function stripTransactionWrapper(source) {
  return source
    .replace(/^\s*BEGIN;\s*$/gim, "")
    .replace(/^\s*COMMIT;\s*$/gim, "");
}

function positiveInteger(value, name) {
  if (!Number.isInteger(value) || value < 1) throw new TypeError(`${name} must be a positive integer`);
  return value;
}
