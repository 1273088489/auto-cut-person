import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "../migrations");
const LOCK_NAME = "auto-cut-media-worker-migrations-v1";

export async function runWorkerMigrations(pool, { migrationsPath = DEFAULT_PATH } = {}) {
  const client = await pool.connect();
  let locked = false;
  let previousSearchPath;
  try {
    const settings = await client.query("SELECT current_setting('search_path') AS search_path");
    previousSearchPath = settings.rows[0].search_path;
    await client.query("SELECT set_config('search_path', 'public, pg_catalog', false)");
    await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [LOCK_NAME]);
    locked = true;
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.worker_schema_migrations (
        name TEXT PRIMARY KEY,
        checksum TEXT NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    const names = (await readdir(migrationsPath))
      .filter((name) => /^\d+_[a-z0-9_]+\.sql$/.test(name))
      .sort((left, right) => left.localeCompare(right));
    const known = new Set(names);
    const recorded = await client.query("SELECT name FROM public.worker_schema_migrations");
    for (const row of recorded.rows) {
      if (!known.has(row.name)) throw new Error(`Applied worker migration is missing: ${row.name}`);
    }
    for (const name of names) {
      const source = await readFile(resolve(migrationsPath, name), "utf8");
      const checksum = createHash("sha256").update(source).digest("hex");
      const applied = await client.query("SELECT checksum FROM public.worker_schema_migrations WHERE name = $1", [name]);
      if (applied.rowCount === 1) {
        if (applied.rows[0].checksum !== checksum) throw new Error(`Worker migration checksum mismatch: ${name}`);
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(source);
        await client.query("INSERT INTO public.worker_schema_migrations(name, checksum) VALUES ($1, $2)", [name, checksum]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    if (locked) await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [LOCK_NAME]).catch(() => {});
    if (previousSearchPath) {
      await client.query("SELECT set_config('search_path', $1, false)", [previousSearchPath]).catch(() => {});
    }
    client.release();
  }
}
