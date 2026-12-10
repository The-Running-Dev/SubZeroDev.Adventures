import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { migrateOnStart } from "../../src/migrate-on-start.js";

const migrations = fileURLToPath(new URL("../../migrations/", import.meta.url));

export async function withBenchmarkDatabase<T>(
  run: (pool: Pool, settings: Record<string, string>) => Promise<T>,
): Promise<T> {
  assert.ok(
    process.env.BENCH_DATABASE_URL,
    "Set BENCH_DATABASE_URL for a disposable PostgreSQL instance",
  );
  const url = new URL(process.env.BENCH_DATABASE_URL);
  const controlName = decodeURIComponent(url.pathname.slice(1));
  assert.match(
    controlName,
    /^adventures_d05_[a-z0-9_]+$/,
    "Use a dedicated adventures_d05_* control database",
  );
  assert.ok(
    !url.searchParams.has("dbname") && !url.searchParams.has("database"),
    "Specify the database name in the URL path only",
  );
  const poolSize = Number(process.env.BENCH_POOL_MAX ?? "10");
  assert.ok(
    Number.isSafeInteger(poolSize) && poolSize > 0,
    "BENCH_POOL_MAX must be a positive integer",
  );

  const admin = new Pool({ connectionString: url.href, max: 1 });
  const name = `adventures_d05_run_${randomBytes(12).toString("hex")}`;
  try {
    const {
      rows: [control],
    } = await admin.query("select current_database() as name");
    assert.equal(control?.name, controlName);
    await admin.query(`create database "${name}"`);
    try {
      url.pathname = `/${name}`;
      const pool = new Pool({ connectionString: url.href, max: poolSize });
      try {
        const {
          rows: [db],
        } = await pool.query("select current_database() as name");
        assert.equal(db?.name, name);
        const { rows } = await pool.query<{ name: string; setting: string }>(
          "select name, setting from pg_settings where name = any($1)",
          [
            [
              "server_version",
              "server_version_num",
              "fsync",
              "synchronous_commit",
              "full_page_writes",
              "shared_buffers",
              "max_connections",
              "checkpoint_timeout",
              "max_wal_size",
              "autovacuum",
              "default_transaction_isolation",
              "server_encoding",
            ],
          ],
        );
        const settings: Record<string, string> = {
          ...Object.fromEntries(
            rows.map(({ name, setting }) => [name, setting]),
          ),
          poolSize: String(poolSize),
        };
        assert.match(settings.server_version_num ?? "", /^17\d{4}$/);
        for (const key of [
          "fsync",
          "synchronous_commit",
          "full_page_writes",
          "autovacuum",
        ]) {
          assert.equal(settings[key], "on", `Benchmark requires ${key}=on`);
        }
        await migrateOnStart(pool, { dir: migrations, log: () => {} });
        return await run(pool, settings);
      } finally {
        await pool.end();
      }
    } finally {
      // Only our successfully created database can reach this cleanup.
      await admin.query(`drop database "${name}"`);
    }
  } finally {
    await admin.end();
  }
}
