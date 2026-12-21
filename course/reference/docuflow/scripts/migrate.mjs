import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

const ADVISORY_LOCK_KEY = 84210;

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error(JSON.stringify({ event: 'migrate_error', message: 'DATABASE_URL is required' }));
  process.exit(1);
}

const scriptDir = dirname(fileURLToPath(import.meta.url));
const migrationsDir = process.env.MIGRATIONS_DIR ?? join(scriptDir, '..', 'migrations');

const client = new Client({
  connectionString: databaseUrl,
  connectionTimeoutMillis: 5_000,
});

await client.connect();

try {
  await client.query('BEGIN');
  // Serialize concurrent migration runs across multiple replicas during rollout.
  await client.query('SELECT pg_advisory_xact_lock($1)', [ADVISORY_LOCK_KEY]);
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  const files = (await readdir(migrationsDir))
    .filter((name) => name.endsWith('.sql'))
    .sort();

  const applied = [];

  for (const filename of files) {
    const inserted = await client.query(
      'INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING',
      [filename],
    );

    if (inserted.rowCount === 1) {
      const sql = await readFile(join(migrationsDir, filename), 'utf8');
      await client.query(sql);
      applied.push(filename);
    }
  }

  await client.query('COMMIT');
  console.log(
    JSON.stringify({
      event: 'migrations_complete',
      appliedCount: applied.length,
      applied,
    }),
  );
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  console.error(
    JSON.stringify({
      event: 'migrations_failed',
      message: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exitCode = 1;
} finally {
  await client.end();
}
