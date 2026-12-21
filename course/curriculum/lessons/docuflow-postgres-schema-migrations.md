## Where DocuFlow Stands and Milestone 3 Goals

At the end of [DocuFlow Milestone 2: Pagination, Filtering, ETags, and Idempotency](/lesson/docuflow-pagination-etags-tests), your `docuflow/` NestJS 12 application supports full workspace-scoped CRUD (`/api/v1/workspaces/:workspaceId/documents`), strict runtime DTO validation, pagination and status filtering, SHA-256 ETags with `304 Not Modified`, `Idempotency-Key` protection, and consistent RFC 9457 Problem Details error envelopes.

However, every document still lives inside `InMemoryDocumentsRepository`'s volatile JavaScript `Map`. Restarting the server erases every document.

In **Milestone 3 (Part 1)**, you will replace that in-memory map with a durable, pooled **PostgreSQL 17** persistence layer without modifying a single line of `DocumentsController` or `DocumentsService`:

1. Provision a local **PostgreSQL 17** instance via Docker Compose (`compose.yaml`) bound to `127.0.0.1:56432`.
2. Author our first forward-only SQL schema migration (`migrations/001_workspaces_and_documents.sql`) defining `workspaces`, `documents`, integrity `CHECK` constraints, the case-insensitive expression unique index `(workspace_id, lower(title))`, and the composite feed index `(workspace_id, updated_at DESC, id)`.
3. Build an idempotent, advisory-locked migration runner (`scripts/migrate.mjs`).
4. Implement `DatabaseModule` and `DatabaseService` wrapping a configured `pg.Pool` with timeouts and clean `OnApplicationShutdown` draining.
5. Implement `PgDocumentsRepository` using parameterized SQL, a single-snapshot CTE pagination query, `RETURNING`, and PostgreSQL `23505` -> `DuplicateDocumentTitleError` (`409 Conflict`) translation.
6. Prove persistence across full NestJS application restarts with automated Vitest + Supertest integration tests.

### Conceptual Prerequisites

This lab directly applies [Relationships, Integrity Constraints, and Normalization](/lesson/constraints-relationships-normalization), [Database Storage Engines, WAL, and B-Tree Indexes](/lesson/storage-pages-wal-btrees), and [Connection Pooling, Schema Migrations, and Advisory Locks](/lesson/connection-pooling-migrations).

---

## Architecture and Directory Structure

Because Module 3 wired `DocumentsService` against the `DOCUMENTS_REPOSITORY` injection token rather than a concrete class, swapping storage is purely a dependency-injection binding change:

```mermaid
flowchart TD
    Ctrl["DocumentsController (/api/v1/workspaces/:workspaceId/documents)"] --> Svc["DocumentsService (Domain Logic)"]
    Svc --> Token["DOCUMENTS_REPOSITORY Token (Interface)"]
    Token --> PgRepo["PgDocumentsRepository (New Adapter)"]
    PgRepo --> DbSvc["DatabaseService (Global pg.Pool + Shutdown Hook)"]
    DbSvc --> PG["PostgreSQL 17 (127.0.0.1:56432 / docuflow)"]
    Migrator["scripts/migrate.mjs (Advisory Lock 84210)"] --> PG
```

Your updated `docuflow/` workspace structure after this lesson:

```text
docuflow/
  compose.yaml
  migrations/
    001_workspaces_and_documents.sql
  scripts/
    migrate.mjs
  src/
    app.module.ts
    main.ts
    database/
      database.module.ts
      database.service.ts
    documents/
      documents.controller.ts
      documents.module.ts
      documents.repository.ts
      documents.service.ts
      in-memory-documents.repository.ts
      pg-documents.repository.ts
  test/
    documents-persistence.e2e.spec.ts
```

---

## Dependencies and Environment Configuration

Install the `node-postgres` (`pg`) driver and its TypeScript type definitions inside your `docuflow/` directory:

```bash
npm install pg@^8.13.1
npm install -D @types/pg@^8.11.10
```

Also add a convenience migration script to `package.json`:

```json
{
  "scripts": {
    "db:up": "docker compose up -d db",
    "db:migrate": "node scripts/migrate.mjs"
  }
}
```

Ensure you have Docker Engine (or Docker Desktop / OrbStack / Colima) installed so `docker compose` can run the PostgreSQL 17 container locally.

---

## Step 1: Provision PostgreSQL 17 with `compose.yaml`

Create `compose.yaml` at the root of `docuflow/`:

```yaml
services:
  db:
    image: postgres:17-alpine
    environment:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: localonly
      POSTGRES_DB: docuflow
    ports:
      - "127.0.0.1:56432:5432"
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres -d docuflow"]
      interval: 2s
      timeout: 3s
      retries: 20

volumes:
  pgdata:
```

### Non-Obvious Design Decisions
- **Bound strictly to `127.0.0.1:56432:5432`:** Binding to loopback (`127.0.0.1`) ensures your local development database is never accidentally exposed on public Wi-Fi or LAN interfaces, and using port `56432` avoids colliding with any system PostgreSQL already using `5432`.
- **Named volume `pgdata`:** Container filesystems are ephemeral; mounting `/var/lib/postgresql/data` on a named Docker volume preserves your database across `docker compose stop` / `docker compose up`.
- **Healthcheck (`pg_isready`):** Lets `docker compose up -d --wait db` block until PostgreSQL is genuinely accepting SQL connections, not merely started as a container.

Start PostgreSQL now:

```bash
docker compose up -d --wait db
```

Export `DATABASE_URL` in your shell for local commands:

```bash
export DATABASE_URL="postgres://postgres:localonly@127.0.0.1:56432/docuflow"
```

---

## Step 2: Author Migration `001_workspaces_and_documents.sql`

Create `migrations/001_workspaces_and_documents.sql`:

```sql
CREATE TABLE workspaces (
  id          text PRIMARY KEY,
  name        text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  quota_bytes bigint NOT NULL DEFAULT 104857600 CHECK (quota_bytes > 0),
  used_bytes  bigint NOT NULL DEFAULT 0 CHECK (used_bytes >= 0 AND used_bytes <= quota_bytes),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE documents (
  id           text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title        text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 160),
  mime_type    text NOT NULL DEFAULT 'text/plain'
               CHECK (mime_type IN ('application/pdf', 'text/plain')),
  status       text NOT NULL DEFAULT 'PENDING_UPLOAD'
               CHECK (status IN ('PENDING_UPLOAD', 'QUEUED', 'PROCESSING', 'INDEXED', 'FAILED')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- Enforce case-insensitive unique document titles within each workspace
CREATE UNIQUE INDEX idx_documents_workspace_lower_title
  ON documents (workspace_id, lower(title));

-- Accelerate workspace-scoped paginated feeds sorted by updated_at DESC, id ASC
CREATE INDEX idx_documents_workspace_feed
  ON documents (workspace_id, updated_at DESC, id);
```

### Why Every Line Exists
- **`workspaces` table upfront:** Even though formal user sign-up and workspace RBAC arrive in Module 5, introducing `workspaces` with `quota_bytes` and `used_bytes` now establishes proper 3NF foreign-key integrity from day one.
- **`idx_documents_workspace_lower_title`:** Enforces case-insensitive per-workspace uniqueness atomically inside PostgreSQL's B-tree index (`"Q4 Plan"` and `"q4 plan"` collide with SQLSTATE `23505`).
- **`idx_documents_workspace_feed`:** Matches the exact `WHERE workspace_id = $1 ORDER BY updated_at DESC, id ASC` query shape from DocuFlow's list endpoint—and because `workspace_id` is the leftmost column, it also acts as the index for foreign-key deletes on `workspaces(id)`.

---

## Step 3: Build the Advisory-Locked Migration Runner (`scripts/migrate.mjs`)

Create `scripts/migrate.mjs`:

**Assembly guide for `scripts/migrate.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Resolve the migrations directory relative to the module and require an explicit database URL.**

```js part=build-docuflow-postgres-schema-migrations-scripts-migrate-mjs
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

const MIGRATION_ADVISORY_LOCK_KEY = 84210;
const __dirname = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(__dirname, '..', 'migrations');

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('Error: DATABASE_URL environment variable is required.');
  process.exit(1);
}

const client = new Client({ connectionString: databaseUrl });
await client.connect();
```

Check that the script stops before connecting when configuration is absent. Using one client preserves transaction and advisory lock ownership across statements.

**2 · Open one transaction and serialize competing runners before creating the ledger.**

```js part=build-docuflow-postgres-schema-migrations-scripts-migrate-mjs
try {
  await client.query('BEGIN');
  // Serialize concurrent migration runs across multiple booting containers
  await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);

  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename   text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
```

The transaction-scoped advisory lock disappears on commit or rollback. Launch a second runner during a migration and observe it wait. Every deployment must use the same key.

**3 · Claim each filename before applying its SQL.**

```js part=build-docuflow-postgres-schema-migrations-scripts-migrate-mjs
  const files = (await readdir(migrationsDir))
    .filter((name) => name.endsWith('.sql'))
    .sort();

  let appliedCount = 0;
  for (const filename of files) {
    const inserted = await client.query(
      'INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING',
      [filename],
    );

    if (inserted.rowCount === 1) {
      const sql = await readFile(join(migrationsDir, filename), 'utf8');
      await client.query(sql);
      appliedCount += 1;
      console.log(`[migrate] Applied ${filename}`);
    }
  }
```

Sorting assumes zero-padded filenames. The ledger row shares the migration transaction so a failed statement cannot leave a false success. A second run should report zero applications. Use a new file for corrections.

::::exercise{id="build-docuflow-postgres-schema-migrations-scripts-migrate-mjs-4" type="your-turn" title="Finish the transaction and report failure to automation"}

Continue `scripts/migrate.mjs` at the current insertion point. Commit the successful batch and report appliedCount. On failure roll back, log the error and set a failing exit code. Close client regardless of outcome.

:::hint
Attach catch and finally to the outer try. Do not call process.exit before cleanup.
:::

:::hint
Await client.end in finally. Assign process.exitCode = 1 on failure.
:::

:::solution
```js part=build-docuflow-postgres-schema-migrations-scripts-migrate-mjs
  await client.query('COMMIT');
  console.log(`[migrate] Done. Applied ${appliedCount} new migration(s).`);
} catch (err) {
  await client.query('ROLLBACK');
  console.error('[migrate] Failed and rolled back:', err);
  process.exitCode = 1;
} finally {
  await client.end();
}
```

Use a disposable database and add a failing statement in a throwaway migration. Verify both schema and ledger remain unchanged, then remove that fixture. This batch design requires transactional SQL.
:::
::::

::::complete-implementation{id="build-docuflow-postgres-schema-migrations-scripts-migrate-mjs" file="scripts/migrate.mjs" title="migrate.mjs" assembled="true"}
```js
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

const MIGRATION_ADVISORY_LOCK_KEY = 84210;
const __dirname = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(__dirname, '..', 'migrations');

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('Error: DATABASE_URL environment variable is required.');
  process.exit(1);
}

const client = new Client({ connectionString: databaseUrl });
await client.connect();
try {
  await client.query('BEGIN');
  // Serialize concurrent migration runs across multiple booting containers
  await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);

  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename   text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  const files = (await readdir(migrationsDir))
    .filter((name) => name.endsWith('.sql'))
    .sort();

  let appliedCount = 0;
  for (const filename of files) {
    const inserted = await client.query(
      'INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING',
      [filename],
    );

    if (inserted.rowCount === 1) {
      const sql = await readFile(join(migrationsDir, filename), 'utf8');
      await client.query(sql);
      appliedCount += 1;
      console.log(`[migrate] Applied ${filename}`);
    }
  }
  await client.query('COMMIT');
  console.log(`[migrate] Done. Applied ${appliedCount} new migration(s).`);
} catch (err) {
  await client.query('ROLLBACK');
  console.error('[migrate] Failed and rolled back:', err);
  process.exitCode = 1;
} finally {
  await client.end();
}
```
::::

Run it **twice** to prove idempotency:

```bash
npm run db:migrate
npm run db:migrate
```

Expected output:

```text
[migrate] Applied 001_workspaces_and_documents.sql
[migrate] Done. Applied 1 new migration(s).
[migrate] Done. Applied 0 new migration(s).
```

---

## Step 4: Build `DatabaseService` and `DatabaseModule`

Create `src/database/database.service.ts`:

```ts
import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { Pool, type QueryResult, type QueryResultRow } from 'pg';

@Injectable()
export class DatabaseService implements OnApplicationShutdown {
  private readonly logger = new Logger(DatabaseService.name);
  public readonly pool: Pool;

  constructor() {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error('DATABASE_URL environment variable is required to boot DatabaseService');
    }

    this.pool = new Pool({
      connectionString,
      max: Number(process.env.DB_POOL_MAX ?? 10),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 2_000,
      statement_timeout: 5_000,
    });

    // Prevent unhandled 'error' events on idle pooled sockets from crashing Node.js
    this.pool.on('error', (err) => {
      this.logger.error(`Unexpected idle PostgreSQL pool error: ${err.message}`);
    });
  }

  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<T>> {
    return this.pool.query<T>(text, params as unknown[] | undefined);
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
```

Create `src/database/database.module.ts`:

```ts
import { Global, Module } from '@nestjs/common';
import { DatabaseService } from './database.service.js';

@Global()
@Module({
  providers: [DatabaseService],
  exports: [DatabaseService],
})
export class DatabaseModule {}
```

Notice two crucial details:
1. **`@Global()`:** Every feature module (`DocumentsModule`, `AuthModule`, `HealthModule`) needs `DatabaseService`. Marking `DatabaseModule` as `@Global()` lets you import it once in `AppModule` without repeating boilerplate imports in every feature module.
2. **`OnApplicationShutdown`:** When NestJS executes `app.close()` (in tests or on `SIGTERM` in production), `this.pool.end()` closes all idle TCP sockets cleanly so the Node.js process exits immediately instead of hanging. Remember to call `app.enableShutdownHooks()` in `src/main.ts` so `SIGTERM`/`SIGINT` triggers NestJS shutdown hooks in production!

---

## Step 5: Implement `PgDocumentsRepository`

First, verify your `src/documents/documents.repository.ts` contract (established in Milestone 2) matches these exact domain types and error classes:

**Review and update `src/documents/documents.repository.ts`.** Keep its existing token and interface. Replace the type imports with the corresponding definitions below or re-export those same types from document.types.ts while retaining the imports. Add the domain error re-export once. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Review the token and lifecycle values already provided by the document module.**

```ts part=build-docuflow-postgres-schema-migrations-src-documents-documents-repository-ts
// src/documents/documents.repository.ts (contract reference)
export const DOCUMENTS_REPOSITORY = Symbol('DOCUMENTS_REPOSITORY');

export type DocumentStatus =
  | 'PENDING_UPLOAD'
  | 'QUEUED'
  | 'PROCESSING'
  | 'INDEXED'
  | 'FAILED';
```

Compare the string literals with the migration CHECK. A new state must reach both the database and the TypeScript union. The runtime symbol must have exactly one definition.

**2 · Compare the stored, creation and list shapes with the earlier contracts.**

```ts part=build-docuflow-postgres-schema-migrations-src-documents-documents-repository-ts
export interface DocumentRecord {
  id: string;
  workspaceId: string;
  title: string;
  mimeType: import('./document.types.js').DocumentMimeType;
  status: DocumentStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDocumentRecordInput {
  workspaceId: string;
  title: string;
  mimeType: import('./document.types.js').DocumentMimeType;
}

export interface ListDocumentsOptions {
  limit: number;
  offset: number;
  status?: DocumentStatus;
}

export interface ListDocumentsResult {
  total: number;
  items: DocumentRecord[];
}
```

Preserve the narrow MIME type from the DTO. A PostgreSQL timestamp needs normalization before entering the public record. Check that total represents all matching records.

**3 · Expose the existing domain errors through the repository module.**

```ts part=build-docuflow-postgres-schema-migrations-src-documents-documents-repository-ts
export { DuplicateDocumentTitleError, DocumentNotFoundError } from '../common/errors/domain-errors.js';
```

Re-exporting retains the prototype checked by the global filter. A second error class with the same name would escape that mapping. Check a duplicate title still produces 409.

**4 · Verify the interface used by both persistence adapters.**

```ts part=build-docuflow-postgres-schema-migrations-src-documents-documents-repository-ts
export interface DocumentsRepository {
  create(input: CreateDocumentRecordInput): Promise<DocumentRecord>;
  findById(workspaceId: string, documentId: string): Promise<DocumentRecord | null>;
  listByWorkspace(
    workspaceId: string,
    options: ListDocumentsOptions,
  ): Promise<ListDocumentsResult>;
  updateTitle(
    workspaceId: string,
    documentId: string,
    title: string,
  ): Promise<DocumentRecord>;
  delete(workspaceId: string, documentId: string): Promise<boolean>;
}
```

Compare each workspace argument and absence signal against the service. The module binding should be the only place that chooses an implementation.

::::complete-implementation{id="build-docuflow-postgres-schema-migrations-src-documents-documents-repository-ts" file="src/documents/documents.repository.ts" title="documents.repository.ts" assembled="true"}
```ts
// src/documents/documents.repository.ts (contract reference)
export const DOCUMENTS_REPOSITORY = Symbol('DOCUMENTS_REPOSITORY');

export type DocumentStatus =
  | 'PENDING_UPLOAD'
  | 'QUEUED'
  | 'PROCESSING'
  | 'INDEXED'
  | 'FAILED';
export interface DocumentRecord {
  id: string;
  workspaceId: string;
  title: string;
  mimeType: import('./document.types.js').DocumentMimeType;
  status: DocumentStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDocumentRecordInput {
  workspaceId: string;
  title: string;
  mimeType: import('./document.types.js').DocumentMimeType;
}

export interface ListDocumentsOptions {
  limit: number;
  offset: number;
  status?: DocumentStatus;
}

export interface ListDocumentsResult {
  total: number;
  items: DocumentRecord[];
}
export { DuplicateDocumentTitleError, DocumentNotFoundError } from '../common/errors/domain-errors.js';
export interface DocumentsRepository {
  create(input: CreateDocumentRecordInput): Promise<DocumentRecord>;
  findById(workspaceId: string, documentId: string): Promise<DocumentRecord | null>;
  listByWorkspace(
    workspaceId: string,
    options: ListDocumentsOptions,
  ): Promise<ListDocumentsResult>;
  updateTitle(
    workspaceId: string,
    documentId: string,
    title: string,
  ): Promise<DocumentRecord>;
  delete(workspaceId: string, documentId: string): Promise<boolean>;
}
```
::::

Now create `src/documents/pg-documents.repository.ts`:

**Assembly guide for `src/documents/pg-documents.repository.ts`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Introduce a database row type that accounts for driver conversion.**

```ts part=build-docuflow-postgres-schema-migrations-src-documents-pg-documents-repository-ts
import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../database/database.service.js';
import {
  type CreateDocumentRecordInput,
  DocumentNotFoundError,
  type DocumentRecord,
  type DocumentsRepository,
  type DocumentStatus,
  DuplicateDocumentTitleError,
  type ListDocumentsOptions,
  type ListDocumentsResult,
} from './documents.repository.js';

interface DocumentRow {
  id: string;
  workspaceId: string;
  title: string;
  mimeType: import('./document.types.js').DocumentMimeType;
  status: DocumentStatus;
  createdAt: Date | string;
  updatedAt: Date | string;
}
```

A direct timestamp and a JSON timestamp can have different JavaScript representations. Check that all aliases match this interface exactly. The query generic alone cannot validate a result.

**2 · Share the projected columns and convert both timestamp shapes to ISO strings.**

```ts part=build-docuflow-postgres-schema-migrations-src-documents-pg-documents-repository-ts
const DOCUMENT_SELECT_COLUMNS = `
  id,
  workspace_id AS "workspaceId",
  title,
  mime_type AS "mimeType",
  status,
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`;

function toDocumentRecord(row: DocumentRow): DocumentRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    title: row.title,
    mimeType: row.mimeType,
    status: row.status,
    createdAt:
      row.createdAt instanceof Date ? row.createdAt.toISOString() : new Date(row.createdAt).toISOString(),
    updatedAt:
      row.updatedAt instanceof Date ? row.updatedAt.toISOString() : new Date(row.updatedAt).toISOString(),
  };
}
```

Quoted aliases preserve case. Compare a list item with a direct lookup. Mismatched date formats can change validators for the same document.

**3 · Bind the database provider and provision a parent for this teaching milestone.**

```ts part=build-docuflow-postgres-schema-migrations-src-documents-pg-documents-repository-ts
function isPgUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505';
}

@Injectable()
export class PgDocumentsRepository implements DocumentsRepository {
  constructor(private readonly db: DatabaseService) {}

  async create(input: CreateDocumentRecordInput): Promise<DocumentRecord> {
    const id = `doc_${randomUUID()}`;
    const mimeType = input.mimeType ?? 'text/plain';

    // Ensure workspace row exists during Milestone 3; Module 5 will move
    // workspace provisioning behind authenticated admin RBAC.
    await this.db.query(
      'INSERT INTO workspaces (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING',
      [input.workspaceId],
    );
```

The foreign key requires a workspace. This temporary convenience leaves an orphan workspace if the following write fails. The next lesson will group them in one transaction.

**4 · Insert a document with bound values and return the actual stored row.**

```ts part=build-docuflow-postgres-schema-migrations-src-documents-pg-documents-repository-ts
    try {
      const result = await this.db.query<DocumentRow>(
        `INSERT INTO documents (id, workspace_id, title, mime_type)
         VALUES ($1, $2, $3, $4)
         RETURNING ${DOCUMENT_SELECT_COLUMNS}`,
        [id, input.workspaceId, input.title, mimeType],
      );
      return toDocumentRecord(result.rows[0]);
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new DuplicateDocumentTitleError(input.workspaceId, input.title);
      }
      throw err;
    }
  }
```

RETURNING includes defaults. Use the driver error code to translate uniqueness violations. If more unique constraints are added, inspect the constraint name before assuming a title collision.

::::exercise{id="build-docuflow-postgres-schema-migrations-src-documents-pg-documents-repository-ts-5" type="your-turn" title="Enforce tenant isolation in SQL"}

Continue `src/documents/pg-documents.repository.ts` at the current insertion point. Implement async findById(workspaceId: string, documentId: string) returning a DocumentRecord or null. Reuse DOCUMENT_SELECT_COLUMNS, this.db.query and toDocumentRecord. Bind both IDs.

:::hint
Use the document row generic for the result. Keep user values out of the SQL string.
:::

:::hint
The predicate needs workspace_id = $1 AND id = $2. Handle a zero row count before mapping.
:::

:::solution
```ts part=build-docuflow-postgres-schema-migrations-src-documents-pg-documents-repository-ts
  async findById(workspaceId: string, documentId: string): Promise<DocumentRecord | null> {
    const result = await this.db.query<DocumentRow>(
      `SELECT ${DOCUMENT_SELECT_COLUMNS}
       FROM documents
       WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, documentId],
    );
    if (!result.rowCount) {
      return null;
    }
    return toDocumentRecord(result.rows[0]);
  }
```

Probe an existing ID under a second tenant. The database should return zero rows, producing the same 404 as an unknown ID. Fetching by ID alone would let a missed application check expose another workspace.
:::
::::

**6 · Compute total and page from one filtered relation in one statement.**

```ts part=build-docuflow-postgres-schema-migrations-src-documents-pg-documents-repository-ts
  async listByWorkspace(
    workspaceId: string,
    options: ListDocumentsOptions,
  ): Promise<ListDocumentsResult> {
    const result = await this.db.query<{ total: number; items: DocumentRow[] }>(
      `WITH filtered AS (
         SELECT ${DOCUMENT_SELECT_COLUMNS}
         FROM documents
         WHERE workspace_id = $1
           AND ($2::text IS NULL OR status = $2)
       )
       SELECT
         (SELECT count(*)::int FROM filtered) AS total,
         COALESCE(
           ARRAY(
             SELECT row_to_json(f)
             FROM filtered AS f
             ORDER BY f."updatedAt" DESC, f.id ASC
             LIMIT $3 OFFSET $4
           ),
           ARRAY[]::json[]
         ) AS items`,
      [workspaceId, options.status ?? null, options.limit, options.offset],
    );

    const row = result.rows[0];
    return {
      total: row.total,
      items: row.items.map(toDocumentRecord),
    };
  }
```

The optional status needs a concrete parameter type. Compare an offset beyond the last item with an empty workspace. Both give empty arrays but their totals differ.

**7 · Scope the update and translate write failures.**

```ts part=build-docuflow-postgres-schema-migrations-src-documents-pg-documents-repository-ts
  async updateTitle(
    workspaceId: string,
    documentId: string,
    title: string,
  ): Promise<DocumentRecord> {
    try {
      const result = await this.db.query<DocumentRow>(
        `UPDATE documents
         SET title = $3, updated_at = now()
         WHERE workspace_id = $1 AND id = $2
         RETURNING ${DOCUMENT_SELECT_COLUMNS}`,
        [workspaceId, documentId, title],
      );
      if (!result.rowCount) {
        throw new DocumentNotFoundError(workspaceId, documentId);
      }
      return toDocumentRecord(result.rows[0]);
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new DuplicateDocumentTitleError(workspaceId, title);
      }
      throw err;
    }
  }
```

A zero-row update indicates absence for this tenant. A unique violation indicates conflict. Verify both paths using an unknown ID and a title already in use.

**8 · Return deletion as an existence signal.**

```ts part=build-docuflow-postgres-schema-migrations-src-documents-pg-documents-repository-ts
  async delete(workspaceId: string, documentId: string): Promise<boolean> {
    const result = await this.db.query(
      'DELETE FROM documents WHERE workspace_id = $1 AND id = $2',
      [workspaceId, documentId],
    );
    return (result.rowCount ?? 0) > 0;
  }
}
```

A bound workspace prevents cross-tenant mutation. Repeat deletion and check the second result is false so the service can report absence.

::::complete-implementation{id="build-docuflow-postgres-schema-migrations-src-documents-pg-documents-repository-ts" file="src/documents/pg-documents.repository.ts" title="pg-documents.repository.ts" assembled="true"}
```ts
import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../database/database.service.js';
import {
  type CreateDocumentRecordInput,
  DocumentNotFoundError,
  type DocumentRecord,
  type DocumentsRepository,
  type DocumentStatus,
  DuplicateDocumentTitleError,
  type ListDocumentsOptions,
  type ListDocumentsResult,
} from './documents.repository.js';

interface DocumentRow {
  id: string;
  workspaceId: string;
  title: string;
  mimeType: import('./document.types.js').DocumentMimeType;
  status: DocumentStatus;
  createdAt: Date | string;
  updatedAt: Date | string;
}
const DOCUMENT_SELECT_COLUMNS = `
  id,
  workspace_id AS "workspaceId",
  title,
  mime_type AS "mimeType",
  status,
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`;

function toDocumentRecord(row: DocumentRow): DocumentRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    title: row.title,
    mimeType: row.mimeType,
    status: row.status,
    createdAt:
      row.createdAt instanceof Date ? row.createdAt.toISOString() : new Date(row.createdAt).toISOString(),
    updatedAt:
      row.updatedAt instanceof Date ? row.updatedAt.toISOString() : new Date(row.updatedAt).toISOString(),
  };
}
function isPgUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505';
}

@Injectable()
export class PgDocumentsRepository implements DocumentsRepository {
  constructor(private readonly db: DatabaseService) {}

  async create(input: CreateDocumentRecordInput): Promise<DocumentRecord> {
    const id = `doc_${randomUUID()}`;
    const mimeType = input.mimeType ?? 'text/plain';

    // Ensure workspace row exists during Milestone 3; Module 5 will move
    // workspace provisioning behind authenticated admin RBAC.
    await this.db.query(
      'INSERT INTO workspaces (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING',
      [input.workspaceId],
    );
    try {
      const result = await this.db.query<DocumentRow>(
        `INSERT INTO documents (id, workspace_id, title, mime_type)
         VALUES ($1, $2, $3, $4)
         RETURNING ${DOCUMENT_SELECT_COLUMNS}`,
        [id, input.workspaceId, input.title, mimeType],
      );
      return toDocumentRecord(result.rows[0]);
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new DuplicateDocumentTitleError(input.workspaceId, input.title);
      }
      throw err;
    }
  }
  async findById(workspaceId: string, documentId: string): Promise<DocumentRecord | null> {
    const result = await this.db.query<DocumentRow>(
      `SELECT ${DOCUMENT_SELECT_COLUMNS}
       FROM documents
       WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, documentId],
    );
    if (!result.rowCount) {
      return null;
    }
    return toDocumentRecord(result.rows[0]);
  }
  async listByWorkspace(
    workspaceId: string,
    options: ListDocumentsOptions,
  ): Promise<ListDocumentsResult> {
    const result = await this.db.query<{ total: number; items: DocumentRow[] }>(
      `WITH filtered AS (
         SELECT ${DOCUMENT_SELECT_COLUMNS}
         FROM documents
         WHERE workspace_id = $1
           AND ($2::text IS NULL OR status = $2)
       )
       SELECT
         (SELECT count(*)::int FROM filtered) AS total,
         COALESCE(
           ARRAY(
             SELECT row_to_json(f)
             FROM filtered AS f
             ORDER BY f."updatedAt" DESC, f.id ASC
             LIMIT $3 OFFSET $4
           ),
           ARRAY[]::json[]
         ) AS items`,
      [workspaceId, options.status ?? null, options.limit, options.offset],
    );

    const row = result.rows[0];
    return {
      total: row.total,
      items: row.items.map(toDocumentRecord),
    };
  }
  async updateTitle(
    workspaceId: string,
    documentId: string,
    title: string,
  ): Promise<DocumentRecord> {
    try {
      const result = await this.db.query<DocumentRow>(
        `UPDATE documents
         SET title = $3, updated_at = now()
         WHERE workspace_id = $1 AND id = $2
         RETURNING ${DOCUMENT_SELECT_COLUMNS}`,
        [workspaceId, documentId, title],
      );
      if (!result.rowCount) {
        throw new DocumentNotFoundError(workspaceId, documentId);
      }
      return toDocumentRecord(result.rows[0]);
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new DuplicateDocumentTitleError(workspaceId, title);
      }
      throw err;
    }
  }
  async delete(workspaceId: string, documentId: string): Promise<boolean> {
    const result = await this.db.query(
      'DELETE FROM documents WHERE workspace_id = $1 AND id = $2',
      [workspaceId, documentId],
    );
    return (result.rowCount ?? 0) > 0;
  }
}
```
::::

### Line-by-Line Walkthrough of Non-Obvious Details
- **Why `($2::text IS NULL OR status = $2)` needs an explicit `::text` cast:** When `options.status` is `undefined` (passed as `null`), PostgreSQL's parser needs to know the type of `$2` to evaluate `$2 IS NULL` cleanly inside the prepared parameter plan. Adding `$2::text` eliminates ambiguous type inference errors.
- **Why `toDocumentRecord` normalizes `Date | string`:** Plain `SELECT` queries return `timestamptz` columns as JS `Date` objects via `pg`, whereas `row_to_json(f)` inside the CTE serializes them as ISO-8601 strings. Normalizing both to `.toISOString()` keeps every response DTO and ETag hash 100% consistent!
- **Why every single query filters on `workspace_id = $1`:** Even though `documents.id` is globally unique, filtering on `workspace_id = $1 AND id = $2` enforces defense-in-depth multi-tenant isolation at the SQL boundary.

---

## Step 6: Wire `DatabaseModule` and `PgDocumentsRepository`

Update `src/app.module.ts`:

```ts
import { Module } from '@nestjs/common';
import { DatabaseModule } from './database/database.module.js';
import { DocumentsModule } from './documents/documents.module.js';
import { HealthModule } from './health/health.module.js';

@Module({
  imports: [DatabaseModule, HealthModule, DocumentsModule],
})
export class AppModule {}
```

Update `src/documents/documents.module.ts` to bind `DOCUMENTS_REPOSITORY` to `PgDocumentsRepository`:

```ts
import { Module } from '@nestjs/common';
import { IdempotencyStore } from './idempotency.store.js';
import { DocumentsController } from './documents.controller.js';
import { DOCUMENTS_REPOSITORY } from './documents.repository.js';
import { DocumentsService } from './documents.service.js';
import { PgDocumentsRepository } from './pg-documents.repository.js';

@Module({
  controllers: [DocumentsController],
  providers: [
    DocumentsService,
    IdempotencyStore,
    {
      provide: DOCUMENTS_REPOSITORY,
      useClass: PgDocumentsRepository,
    },
  ],
  exports: [DocumentsService, DOCUMENTS_REPOSITORY],
})
export class DocumentsModule {}
```

Keep `app.enableShutdownHooks()` in the shared setup called by `src/main.ts` so `SIGTERM` triggers `DatabaseService.onApplicationShutdown()`.

---

## Step 7: Automated Persistence and Restart-Durability Tests

Create `test/documents-persistence.e2e.spec.ts` to verify that documents survive a complete NestJS application teardown and cold reboot, that case-insensitive uniqueness maps `23505` -> `409 Conflict`, and that workspace isolation holds across queries.

**Assembly guide for `test/documents-persistence.e2e.spec.ts`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Rebuild the Nest application for each phase while holding the database constant.**

```ts part=build-docuflow-postgres-schema-migrations-test-documents-persistence-e2e-spec-ts
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../dist/app.module.js';
import { configureApp } from '../dist/app.setup.js';
import { DatabaseService } from '../dist/database/database.service.js';

async function bootApp() {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app = moduleRef.createNestApplication();
  // Apply the exact same global pipes/filters configured in your Milestone 2 bootstrap
  configureApp(app);
  await app.init();
  return app;
}

describe('DocuFlow Milestone 3 — PostgreSQL Persistence & Restart Durability', () => {
  const workspaceA = `ws_persist_a_${Date.now()}`;
  const workspaceB = `ws_persist_b_${Date.now()}`;

  beforeAll(() => {
    if (!process.env.DATABASE_URL) {
      throw new Error('Set DATABASE_URL and run `npm run db:migrate` before running persistence tests.');
    }
  });
```

Apply the same HTTP setup before init. Use unique fixtures in a migrated test database. Reject a missing connection string before any write.

**2 · Clean up the two workspaces even if the scenario fails.**

```ts part=build-docuflow-postgres-schema-migrations-test-documents-persistence-e2e-spec-ts
  afterAll(async () => {
    const app = await bootApp();
    try {
      const db = app.get(DatabaseService);
      await db.query('DELETE FROM workspaces WHERE id = ANY($1::text[])', [
        [workspaceA, workspaceB],
      ]);
    } finally {
      await app.close();
    }
  });
```

Use a bound array so cleanup cannot touch unrelated tenants. Verify foreign key cascading removes their documents. Close the cleanup app even on failure.

**3 · Write the first document through HTTP and save only its identifier.**

```ts part=build-docuflow-postgres-schema-migrations-test-documents-persistence-e2e-spec-ts
  it('persists documents across full NestJS process teardown and restart', async () => {
    // 1. Boot Instance 1 and create a document
    const app1 = await bootApp();
    let createdId: string;
    try {
      const createRes = await request(app1.getHttpServer())
        .post(`/api/v1/workspaces/${workspaceA}/documents`)
        .send({ title: 'Architecture Decision Record', mimeType: 'text/plain' })
        .expect(201);

      createdId = createRes.body.id;
      expect(createdId).toMatch(/^doc_/);
      expect(createRes.body.status).toBe('PENDING_UPLOAD');
```

A successful create should include the generated prefix and initial status. Hold the ID outside the first app’s lifetime so no in-process object can satisfy the later read.

**4 · Test title constraints across two tenants before closing the first pool.**

```ts part=build-docuflow-postgres-schema-migrations-test-documents-persistence-e2e-spec-ts
      // Case-insensitive duplicate in the same workspace must return 409 Conflict
      await request(app1.getHttpServer())
        .post(`/api/v1/workspaces/${workspaceA}/documents`)
        .send({ title: 'architecture decision record', mimeType: 'text/plain' })
        .expect(409);

      // Same title in a DIFFERENT workspace must succeed (201 Created)
      await request(app1.getHttpServer())
        .post(`/api/v1/workspaces/${workspaceB}/documents`)
        .send({ title: 'architecture decision record', mimeType: 'text/plain' })
        .expect(201);
    } finally {
      // Completely destroy Instance 1 and its pg.Pool
      await app1.close();
    }
```

Case changes within a workspace should conflict. A second workspace should succeed. Check the close runs before the next bootstrap.

**5 · Open a second application and compare read paths.**

```ts part=build-docuflow-postgres-schema-migrations-test-documents-persistence-e2e-spec-ts
    // 2. Boot a brand-new Instance 2 and prove data survived!
    const app2 = await bootApp();
    try {
      const getRes = await request(app2.getHttpServer())
        .get(`/api/v1/workspaces/${workspaceA}/documents/${createdId}`)
        .expect(200);

      expect(getRes.body.title).toBe('Architecture Decision Record');

      // Cross-workspace GET must return 404 Not Found
      await request(app2.getHttpServer())
        .get(`/api/v1/workspaces/${workspaceB}/documents/${createdId}`)
        .expect(404);

      // Paginated list returns consistent single-snapshot total + items
      const listRes = await request(app2.getHttpServer())
        .get(`/api/v1/workspaces/${workspaceA}/documents?limit=10&offset=0`)
        .expect(200);

      expect(listRes.body.pagination.total).toBe(1);
      expect(listRes.body.data).toHaveLength(1);
      expect(listRes.body.data[0].id).toBe(createdId);
```

The new pool must see the saved document, hide it from the other workspace and return a matching page count. This exercises application restart while PostgreSQL stays live.

**6 · Finish with a persisted mutation and removal.**

```ts part=build-docuflow-postgres-schema-migrations-test-documents-persistence-e2e-spec-ts
      // Update and delete persist cleanly
      await request(app2.getHttpServer())
        .patch(`/api/v1/workspaces/${workspaceA}/documents/${createdId}`)
        .send({ title: 'ADR 001 Updated' })
        .expect(200);

      await request(app2.getHttpServer())
        .delete(`/api/v1/workspaces/${workspaceA}/documents/${createdId}`)
        .expect(204);

      await request(app2.getHttpServer())
        .get(`/api/v1/workspaces/${workspaceA}/documents/${createdId}`)
        .expect(404);
    } finally {
      await app2.close();
    }
  });
});
```

Inspect the updated response and the negative read after deletion. Failure after a successful creation often points to inconsistent SQL scoping or timestamp mapping.

::::complete-implementation{id="build-docuflow-postgres-schema-migrations-test-documents-persistence-e2e-spec-ts" file="test/documents-persistence.e2e.spec.ts" title="documents-persistence.e2e.spec.ts" assembled="true"}
```ts
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../dist/app.module.js';
import { configureApp } from '../dist/app.setup.js';
import { DatabaseService } from '../dist/database/database.service.js';

async function bootApp() {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app = moduleRef.createNestApplication();
  // Apply the exact same global pipes/filters configured in your Milestone 2 bootstrap
  configureApp(app);
  await app.init();
  return app;
}

describe('DocuFlow Milestone 3 — PostgreSQL Persistence & Restart Durability', () => {
  const workspaceA = `ws_persist_a_${Date.now()}`;
  const workspaceB = `ws_persist_b_${Date.now()}`;

  beforeAll(() => {
    if (!process.env.DATABASE_URL) {
      throw new Error('Set DATABASE_URL and run `npm run db:migrate` before running persistence tests.');
    }
  });
  afterAll(async () => {
    const app = await bootApp();
    try {
      const db = app.get(DatabaseService);
      await db.query('DELETE FROM workspaces WHERE id = ANY($1::text[])', [
        [workspaceA, workspaceB],
      ]);
    } finally {
      await app.close();
    }
  });
  it('persists documents across full NestJS process teardown and restart', async () => {
    // 1. Boot Instance 1 and create a document
    const app1 = await bootApp();
    let createdId: string;
    try {
      const createRes = await request(app1.getHttpServer())
        .post(`/api/v1/workspaces/${workspaceA}/documents`)
        .send({ title: 'Architecture Decision Record', mimeType: 'text/plain' })
        .expect(201);

      createdId = createRes.body.id;
      expect(createdId).toMatch(/^doc_/);
      expect(createRes.body.status).toBe('PENDING_UPLOAD');
      // Case-insensitive duplicate in the same workspace must return 409 Conflict
      await request(app1.getHttpServer())
        .post(`/api/v1/workspaces/${workspaceA}/documents`)
        .send({ title: 'architecture decision record', mimeType: 'text/plain' })
        .expect(409);

      // Same title in a DIFFERENT workspace must succeed (201 Created)
      await request(app1.getHttpServer())
        .post(`/api/v1/workspaces/${workspaceB}/documents`)
        .send({ title: 'architecture decision record', mimeType: 'text/plain' })
        .expect(201);
    } finally {
      // Completely destroy Instance 1 and its pg.Pool
      await app1.close();
    }
    // 2. Boot a brand-new Instance 2 and prove data survived!
    const app2 = await bootApp();
    try {
      const getRes = await request(app2.getHttpServer())
        .get(`/api/v1/workspaces/${workspaceA}/documents/${createdId}`)
        .expect(200);

      expect(getRes.body.title).toBe('Architecture Decision Record');

      // Cross-workspace GET must return 404 Not Found
      await request(app2.getHttpServer())
        .get(`/api/v1/workspaces/${workspaceB}/documents/${createdId}`)
        .expect(404);

      // Paginated list returns consistent single-snapshot total + items
      const listRes = await request(app2.getHttpServer())
        .get(`/api/v1/workspaces/${workspaceA}/documents?limit=10&offset=0`)
        .expect(200);

      expect(listRes.body.pagination.total).toBe(1);
      expect(listRes.body.data).toHaveLength(1);
      expect(listRes.body.data[0].id).toBe(createdId);
      // Update and delete persist cleanly
      await request(app2.getHttpServer())
        .patch(`/api/v1/workspaces/${workspaceA}/documents/${createdId}`)
        .send({ title: 'ADR 001 Updated' })
        .expect(200);

      await request(app2.getHttpServer())
        .delete(`/api/v1/workspaces/${workspaceA}/documents/${createdId}`)
        .expect(204);

      await request(app2.getHttpServer())
        .get(`/api/v1/workspaces/${workspaceA}/documents/${createdId}`)
        .expect(404);
    } finally {
      await app2.close();
    }
  });
});
```
::::

Run the full workflow:

```bash
docker compose up -d --wait db
export DATABASE_URL="postgres://postgres:localonly@127.0.0.1:56432/docuflow"
npm run db:migrate
npm run build && npx vitest run test/documents-persistence.e2e.spec.ts
```

Expected test summary:

```text
 ✓ test/documents-persistence.e2e.spec.ts (1)
   ✓ DocuFlow Milestone 3 — PostgreSQL Persistence & Restart Durability (1)
     ✓ persists documents across full NestJS process teardown and restart

 Test Files  1 passed (1)
      Tests  1 passed (1)
```

---

## Troubleshooting and Debugging Guide

| Symptom | Root Cause | Fix |
| :--- | :--- | :--- |
| `ECONNREFUSED 127.0.0.1:56432` | PostgreSQL container is not running or still initializing. | Run `docker compose up -d --wait db` and verify with `docker compose ps`. |
| `relation "documents" does not exist` | Migration script was not run against the target DB. | Run `DATABASE_URL=... npm run db:migrate`. |
| `Vitest hangs after tests pass` | `app.close()` was not called in `finally`, leaving `pg.Pool` sockets open. | Always close NestJS test apps inside `finally` and verify `DatabaseService.onApplicationShutdown()` calls `this.pool.end()`. |
| `error: could not determine data type of parameter $2` | Missing explicit type cast when passing `null` for an optional filter parameter. | Cast nullable SQL parameters explicitly (`$2::text IS NULL OR status = $2`). |
| `500` instead of `409` on duplicate title | Global exception filter does not map `DuplicateDocumentTitleError` to `409 Conflict`. | Ensure your Milestone 2 domain exception filter catches `DuplicateDocumentTitleError` and returns `409` Problem Details. |

---

## Independent Challenges and Acceptance Criteria

### Independent Challenges
1. **Inspect Live Data with `psql`:** Connect directly to your container with `docker compose exec db psql -U postgres -d docuflow` and run `\dt`, `\d documents`, and `SELECT * FROM schema_migrations;` to inspect the tables, `CHECK` constraints, and B-tree indexes PostgreSQL created.
2. **Prove Migration Atomicity:** Temporarily create a test migration `099_broken.sql` containing a valid `CREATE TABLE temp_ok (id int);` followed by invalid SQL `THIS IS INVALID;`. Run `npm run db:migrate`, observe it fail, verify `temp_ok` was rolled back and does NOT exist in `\dt`, then delete `099_broken.sql`.

### Acceptance Criteria Checklist
- [ ] `compose.yaml` starts PostgreSQL 17 on `127.0.0.1:56432` with healthcheck and persistent volume.
- [ ] `migrations/001_workspaces_and_documents.sql` creates `workspaces`, `documents`, `CHECK` constraints, `(workspace_id, lower(title))` unique index, and `(workspace_id, updated_at DESC, id)` feed index.
- [ ] `npm run db:migrate` uses `pg_advisory_xact_lock`, tracks files in `schema_migrations`, and is safe to run repeatedly.
- [ ] `DatabaseService` configures `pg.Pool` with `max`, `connectionTimeoutMillis`, `statement_timeout`, `'error'` handler, and `onApplicationShutdown()`.
- [ ] `PgDocumentsRepository` replaces `InMemoryDocumentsRepository` behind `DOCUMENTS_REPOSITORY` with zero changes to `DocumentsController` or `DocumentsService`.
- [ ] `test/documents-persistence.e2e.spec.ts` passes, proving restart durability, `23505` -> `409`, and workspace isolation.

---

## References and Further Reading

- [PostgreSQL 17 Documentation](https://www.postgresql.org/docs/17/index.html)
- [node-postgres (`pg`) Pool & Client Reference](https://node-postgres.com/)
- [NestJS Lifecycle Events (`OnApplicationShutdown`)](https://docs.nestjs.com/fundamentals/lifecycle-events)
- [Docker Compose Healthcheck Specification](https://docs.docker.com/reference/compose-file/services/#healthcheck)
