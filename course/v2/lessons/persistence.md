## Replace the store without changing the caller's vocabulary

A repository is the boundary that translates application operations into storage operations. An ORM such as TypeORM can map classes and relationships to SQL. It reduces repetitive mapping while making it easier to overlook extra queries or an unexpected transaction boundary. Here the SQL is short enough to inspect directly.

## Trace one parameterized lookup

Work in `docuflow-lab`. Use Docker Compose v2, Node 24 and Bash. Install the PostgreSQL driver and its types. Add compose.yaml, local.sh, migrate.mjs and migrations/001.sql using the panel. Read local.sh before sourcing it. It sets local-only variables for the current shell.

```bash
npm install pg@8.23.1 @types/pg@8.23.1
docker compose up -d --wait
source local.sh
node migrate.mjs
node migrate.mjs
```

Expect healthy PostgreSQL and two quiet migration runs. The runner sorts filenames, takes a transaction-scoped advisory lock and records each applied name in the same transaction as its SQL. A second run skips recorded names. Never edit applied migrations. Append a new numbered file.

Save `probe.mjs` at the project root and run `node probe.mjs` in that shell.

```js
import { Pool } from 'pg'
const pool = new Pool({ connectionString: process.env.DATABASE_URL })
try {
  const sql = 'SELECT count(*)::int AS n FROM documents WHERE workspace=$1'
  console.log((await pool.query(sql, ['acme'])).rows[0].n)
} finally { await pool.end() }
```

Expect zero on a fresh database. The server treats the value supplied for $1 as data. A pool reuses sessions instead of opening a new connection per query. For a multi-statement transaction borrow one client and release it in finally. Independent pool.query calls can use different sessions.

## Complete the migration

Create `src/db.ts`. Register the shutdown provider, replace store operations with scoped queries, await their promises in the controller and map unique violations to 409. Inspect the returning fields for accidental disclosures. The source uses one statement for page data and total so both share a snapshot.

Run `npm test`. Expect three passing tests including simultaneous creates with statuses 201 and 409. Restart the app twice and check that created rows survive. If connections fail verify port 56432 is free and source local.sh again. Keep this project and database for subsequent lessons. Why avoid reporting a 409 for every SQL error? A lost connection needs diagnosis and may leave the result unknown.
