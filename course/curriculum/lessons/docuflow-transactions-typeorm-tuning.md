## Where DocuFlow Stands and Milestone 3 Part 2 Goals

In [DocuFlow Milestone 3: PostgreSQL Schema, Migrations, and Pooled Repository](/lesson/docuflow-postgres-schema-migrations), you moved DocuFlow onto PostgreSQL 17 with advisory-locked migrations, a pooled `DatabaseService`, and `PgDocumentsRepository`.

Notice one subtle gap in our Part 1 implementation of `PgDocumentsRepository.create()`: it executed two separate `this.db.query(...)` calls—one to ensure the workspace row exists and one to insert the document—potentially on **two different pooled connections** without an explicit transaction boundary. As DocuFlow grows in Modules 5–10 (updating `workspaces.used_bytes` atomically with document uploads, claiming jobs with `SKIP LOCKED`, and writing webhook outbox rows), we need a rock-solid, leak-proof **transaction helper**.

In **Milestone 3 (Part 2)**, you will complete Module 4 by building four high-leverage engineering artifacts:

1. **Reusable `withTransaction()` helper** on `DatabaseService` supporting optional isolation levels (`READ COMMITTED`, `REPEATABLE READ`, `SERIALIZABLE`), clean `ROLLBACK`, and broken-socket disposal—and refactor `PgDocumentsRepository.create()` to use it atomically.
2. **Concurrency proof tests** firing simultaneous duplicate-title `POST` requests (`"Q4 Plan"`, `"q4 plan"`, `"Q4 PLAN"`) via `Promise.all` to prove PostgreSQL serializes them into exactly **one `201 Created`** and **two `409 Conflict`**, plus a rollback-integrity test.
3. **Side-by-side TypeORM Comparison Adapter** (`src/documents/typeorm-comparison/`) implementing the exact same `DocumentsRepository` interface against the live PostgreSQL tables (`synchronize: false`) so you can inspect TypeORM's generated SQL and compare it directly against `PgDocumentsRepository`.
4. **Live `EXPLAIN (ANALYZE, BUFFERS)` verification script** (`scripts/verify-query-plans.mjs`) seeded with 25,000 synthetic documents proving PostgreSQL executes DocuFlow's feed query via `Index Scan using idx_documents_workspace_feed` instead of a sequential scan.

### Conceptual Prerequisites

This lab brings together [Query Execution, Cost Estimation, and EXPLAIN ANALYZE](/lesson/query-execution-explain-plans), [Isolation Levels, Concurrency Anomalies, Locks, and Deadlocks](/lesson/isolation-locking-deadlocks), [Connection Pooling, Schema Migrations, and Advisory Locks](/lesson/connection-pooling-migrations), and [Repository Abstractions: Raw SQL (pg) vs TypeORM Trade-Offs](/lesson/raw-sql-vs-orm-typeorm).

---

## Architecture: One Contract, Two Persistence Implementations

Notice how clean your repository boundary makes this comparison:

```mermaid
flowchart TD
    Contract["DocumentsRepository Interface"] --> PgAdapter["PgDocumentsRepository (Production: Raw SQL + CTE)"]
    Contract --> OrmAdapter["TypeOrmDocumentsRepository (Comparison Lab: Entity + QueryBuilder)"]
    PgAdapter --> DbSvc["DatabaseService (pg.Pool + withTransaction)"]
    OrmAdapter --> DS["TypeORM DataSource (synchronize: false, logging: true)"]
    DbSvc --> PG["PostgreSQL 17 (docuflow)"]
    DS --> PG
    Explain["scripts/verify-query-plans.mjs (EXPLAIN ANALYZE BUFFERS)"] --> PG
```

New and modified files in `docuflow/`:

```text
docuflow/
  scripts/
    verify-query-plans.mjs
    compare-pg-vs-typeorm.mjs
  src/
    database/
      database.service.ts                 # Updated: adds withTransaction()
    documents/
      pg-documents.repository.ts          # Updated: transactional create()
      typeorm-comparison/
        workspace.entity.ts
        document.entity.ts
        typeorm-documents.repository.ts
  test/
    documents-concurrency.e2e.spec.ts
```

---

## Step 1: Add `withTransaction` to `DatabaseService`

Update `src/database/database.service.ts` to add a production-grade `withTransaction` method:

**Assembly guide for `src/database/database.service.ts`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Replace the previous service with a version exposing an explicit isolation choice.**

```ts part=build-docuflow-transactions-typeorm-tuning-src-database-database-service-ts
import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import {
  Pool,
  type PoolClient,
  type QueryResult,
  type QueryResultRow,
} from 'pg';

export type IsolationLevel =
  | 'READ COMMITTED'
  | 'REPEATABLE READ'
  | 'SERIALIZABLE';

export interface TransactionOptions {
  isolationLevel?: IsolationLevel;
  readOnly?: boolean;
}

@Injectable()
export class DatabaseService implements OnApplicationShutdown {
  private readonly logger = new Logger(DatabaseService.name);
  public readonly pool: Pool;
```

Only accept known isolation constants from trusted code because SQL keywords cannot be value parameters. Verify that ordinary queries still have access to the shared pool.

**2 · Preserve bounded checkout, statement deadlines and idle error handling.**

```ts part=build-docuflow-transactions-typeorm-tuning-src-database-database-service-ts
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
```

A failed connection and a slow statement consume different budgets. Check that a missing URL still fails at boot and that callers retain the typed query interface.

**3 · Reserve a client and choose the transaction mode before invoking the callback.**

```ts part=build-docuflow-transactions-typeorm-tuning-src-database-database-service-ts
  async withTransaction<T>(
    fn: (client: PoolClient) => Promise<T>,
    options: TransactionOptions = {},
  ): Promise<T> {
    const client = await this.pool.connect();
    let released = false;

    const beginParts = ['BEGIN'];
    if (options.isolationLevel) {
      beginParts.push(`ISOLATION LEVEL ${options.isolationLevel}`);
    }
    if (options.readOnly) {
      beginParts.push('READ ONLY');
    }

    try {
      await client.query(beginParts.join(' '));
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
```

The callback must issue every statement through the supplied client. A pool-level query can autocommit independently. Verify BEGIN and COMMIT surround the awaited work.

::::exercise{id="build-docuflow-transactions-typeorm-tuning-src-database-database-service-ts-4" type="your-turn" title="Handle a failed rollback"}

Continue `src/database/database.service.ts` at the current insertion point. Complete the failure path. Attempt ROLLBACK. If rollback fails, discard the client, mark released and log the failure. Propagate the original error. Release a healthy client exactly once.

:::hint
The outer catch must preserve err. Use a nested catch for rollbackErr.
:::

:::hint
Pass the rollback error to client.release and set released. Guard the ordinary release in finally.
:::

:::solution
```ts part=build-docuflow-transactions-typeorm-tuning-src-database-database-service-ts
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        // Socket is broken or timed out; destroy it so the pool never reuses a dirty client
        this.logger.error(
          `ROLLBACK failed; discarding pooled client: ${(rollbackErr as Error).message}`,
        );
        client.release(rollbackErr as Error);
        released = true;
      }
      throw err;
    } finally {
      if (!released) {
        client.release();
      }
    }
  }
```

Simulate a thrown callback and verify no record remains. With a mock rejecting rollback, verify exactly one release receives an error. Returning a dirty connection could contaminate a later request.
:::
::::

**5 · Drain the application pool on shutdown.**

```ts part=build-docuflow-transactions-typeorm-tuning-src-database-database-service-ts
  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
```

Wait for outstanding clients to finish. A teardown hang is a reason to inspect every earlier checkout path.

::::complete-implementation{id="build-docuflow-transactions-typeorm-tuning-src-database-database-service-ts" file="src/database/database.service.ts" title="database.service.ts" assembled="true"}
```ts
import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import {
  Pool,
  type PoolClient,
  type QueryResult,
  type QueryResultRow,
} from 'pg';

export type IsolationLevel =
  | 'READ COMMITTED'
  | 'REPEATABLE READ'
  | 'SERIALIZABLE';

export interface TransactionOptions {
  isolationLevel?: IsolationLevel;
  readOnly?: boolean;
}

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
  async withTransaction<T>(
    fn: (client: PoolClient) => Promise<T>,
    options: TransactionOptions = {},
  ): Promise<T> {
    const client = await this.pool.connect();
    let released = false;

    const beginParts = ['BEGIN'];
    if (options.isolationLevel) {
      beginParts.push(`ISOLATION LEVEL ${options.isolationLevel}`);
    }
    if (options.readOnly) {
      beginParts.push('READ ONLY');
    }

    try {
      await client.query(beginParts.join(' '));
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        // Socket is broken or timed out; destroy it so the pool never reuses a dirty client
        this.logger.error(
          `ROLLBACK failed; discarding pooled client: ${(rollbackErr as Error).message}`,
        );
        client.release(rollbackErr as Error);
        released = true;
      }
      throw err;
    } finally {
      if (!released) {
        client.release();
      }
    }
  }
  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
```
::::

### Why the `released` Guard Matters
If `ROLLBACK` fails because PostgreSQL restarted or the network dropped mid-transaction, calling `client.release(rollbackErr)` instructs `pg.Pool` to **destroy** that TCP connection rather than hand a broken/uncommitted socket to the next request. The `released` boolean guarantees `finally` never calls `client.release()` a second time (which `pg` treats as a programmer error).

Now refactor `create()` inside `src/documents/pg-documents.repository.ts` so ensuring the workspace row and inserting the document execute inside a single transaction on one dedicated `PoolClient`:

```ts
  async create(input: CreateDocumentRecordInput): Promise<DocumentRecord> {
    const id = `doc_${randomUUID()}`;
    const mimeType = input.mimeType ?? 'text/plain';

    try {
      return await this.db.withTransaction(async (client) => {
        await client.query(
          'INSERT INTO workspaces (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING',
          [input.workspaceId],
        );

        const result = await client.query<DocumentRow>(
          `INSERT INTO documents (id, workspace_id, title, mime_type)
           VALUES ($1, $2, $3, $4)
           RETURNING ${DOCUMENT_SELECT_COLUMNS}`,
          [id, input.workspaceId, input.title, mimeType],
        );

        return toDocumentRecord(result.rows[0]);
      });
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new DuplicateDocumentTitleError(input.workspaceId, input.title);
      }
      throw err;
    }
  }
```

---

## Step 2: Prove Concurrent Duplicate Serialization and Rollback Atomicity

Create `test/documents-concurrency.e2e.spec.ts` to test two critical production properties:
1. Firing 5 concurrent `POST` requests with case-variants of the same title (`"Q4 Launch Plan"`, `"q4 launch plan"`, etc.) produces **exactly one `201 Created`**, **four `409 Conflict`**, and **1 row** in `documents`.
2. Throwing an error inside `db.withTransaction()` rolls back earlier writes completely and returns the connection cleanly to the pool without leaking.

**Assembly guide for `test/documents-concurrency.e2e.spec.ts`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Start a real application with one isolated workspace for competing requests.**

```ts part=build-docuflow-transactions-typeorm-tuning-test-documents-concurrency-e2e-spec-ts
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../dist/app.module.js';
import { configureApp } from '../dist/app.setup.js';
import { DatabaseService } from '../dist/database/database.service.js';

describe('DocuFlow Milestone 3 — Concurrency, Serialization, and Rollback Safety', () => {
  const workspaceId = `ws_conc_${Date.now()}`;
  let app: INestApplication;
  let db: DatabaseService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
  await app.init();
    db = app.get(DatabaseService);
  });

  afterAll(async () => {
    try {
      await db.query('DELETE FROM workspaces WHERE id = $1', [workspaceId]);
    } finally {
      await app.close();
    }
  });
```

Install the global exception filter before initialization so duplicate SQL errors become conflicts. Verify cleanup closes the app even when a test fails.

**2 · Race five equivalent titles and verify database cardinality.**

```ts part=build-docuflow-transactions-typeorm-tuning-test-documents-concurrency-e2e-spec-ts
  it('serializes concurrent duplicate-title POSTs into exactly one 201 and N-1 409s', async () => {
    const titles = [
      'Q4 Launch Plan',
      'q4 launch plan',
      'Q4 LAUNCH PLAN',
      'q4 Launch plan',
      'Q4 launch PLAN',
    ];

    const responses = await Promise.all(
      titles.map((title) =>
        request(app.getHttpServer())
          .post(`/api/v1/workspaces/${workspaceId}/documents`)
          .send({ title, mimeType: 'text/plain' }),
      ),
    );

    const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409, 409, 409, 409]);

    const dbCount = await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM documents WHERE workspace_id = $1',
      [workspaceId],
    );
    expect(dbCount.rows[0].count).toBe(1);
  });
```

Promise.all creates overlapping requests without imposing a winner. Sort statuses before comparison. A single success must correspond to exactly one database row.

::::exercise{id="build-docuflow-transactions-typeorm-tuning-test-documents-concurrency-e2e-spec-ts-3" type="testing-challenge" title="Prove atomic rollback independently of HTTP"}

Continue `test/documents-concurrency.e2e.spec.ts` at the current insertion point. Inside a new test insert a uniquely named workspace through db.withTransaction, then throw. Assert rejection and query the pool to prove the row is absent. Check pool state after the call. Close the suite.

:::hint
Use a unique fixture and bind its ID as $1. The verification query must run after the rejection.
:::

:::hint
Assert rejects.toThrow on the callback failure, then check rowCount and compare idle and total clients on the isolated pool.
:::

:::solution
```ts part=build-docuflow-transactions-typeorm-tuning-test-documents-concurrency-e2e-spec-ts
  it('rolls back all writes atomically when a transaction callback throws and leaks zero pool clients', async () => {
    const rollbackWs = `ws_rb_${Date.now()}`;

    await expect(
      db.withTransaction(async (client) => {
        await client.query('INSERT INTO workspaces (id, name) VALUES ($1, $2)', [
          rollbackWs,
          'Should Roll Back',
        ]);
        throw new Error('Simulated downstream failure');
      }),
    ).rejects.toThrow('Simulated downstream failure');

    // Verify workspace insert was completely rolled back
    const check = await db.query('SELECT id FROM workspaces WHERE id = $1', [rollbackWs]);
    expect(check.rowCount).toBe(0);

    // Verify pool has zero waiting/leaked clients
    expect(db.pool.waitingCount).toBe(0);
    expect(db.pool.idleCount).toBe(db.pool.totalCount);
  });
});
```

Run the test with the insert accidentally issued through db.query to see the leaked row. Restore client.query. Zero waiters alone cannot establish release because a checked-out connection might have no one waiting.
:::
::::

::::complete-implementation{id="build-docuflow-transactions-typeorm-tuning-test-documents-concurrency-e2e-spec-ts" file="test/documents-concurrency.e2e.spec.ts" title="documents-concurrency.e2e.spec.ts" assembled="true"}
```ts
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../dist/app.module.js';
import { configureApp } from '../dist/app.setup.js';
import { DatabaseService } from '../dist/database/database.service.js';

describe('DocuFlow Milestone 3 — Concurrency, Serialization, and Rollback Safety', () => {
  const workspaceId = `ws_conc_${Date.now()}`;
  let app: INestApplication;
  let db: DatabaseService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
  await app.init();
    db = app.get(DatabaseService);
  });

  afterAll(async () => {
    try {
      await db.query('DELETE FROM workspaces WHERE id = $1', [workspaceId]);
    } finally {
      await app.close();
    }
  });
  it('serializes concurrent duplicate-title POSTs into exactly one 201 and N-1 409s', async () => {
    const titles = [
      'Q4 Launch Plan',
      'q4 launch plan',
      'Q4 LAUNCH PLAN',
      'q4 Launch plan',
      'Q4 launch PLAN',
    ];

    const responses = await Promise.all(
      titles.map((title) =>
        request(app.getHttpServer())
          .post(`/api/v1/workspaces/${workspaceId}/documents`)
          .send({ title, mimeType: 'text/plain' }),
      ),
    );

    const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409, 409, 409, 409]);

    const dbCount = await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM documents WHERE workspace_id = $1',
      [workspaceId],
    );
    expect(dbCount.rows[0].count).toBe(1);
  });
  it('rolls back all writes atomically when a transaction callback throws and leaks zero pool clients', async () => {
    const rollbackWs = `ws_rb_${Date.now()}`;

    await expect(
      db.withTransaction(async (client) => {
        await client.query('INSERT INTO workspaces (id, name) VALUES ($1, $2)', [
          rollbackWs,
          'Should Roll Back',
        ]);
        throw new Error('Simulated downstream failure');
      }),
    ).rejects.toThrow('Simulated downstream failure');

    // Verify workspace insert was completely rolled back
    const check = await db.query('SELECT id FROM workspaces WHERE id = $1', [rollbackWs]);
    expect(check.rowCount).toBe(0);

    // Verify pool has zero waiting/leaked clients
    expect(db.pool.waitingCount).toBe(0);
    expect(db.pool.idleCount).toBe(db.pool.totalCount);
  });
});
```
::::

Run it:

```bash
npm run build && npx vitest run test/documents-concurrency.e2e.spec.ts
```

Expected output:

```text
 ✓ test/documents-concurrency.e2e.spec.ts (2)
   ✓ DocuFlow Milestone 3 — Concurrency, Serialization, and Rollback Safety (2)
     ✓ serializes concurrent duplicate-title POSTs into exactly one 201 and N-1 409s
     ✓ rolls back all writes atomically when a transaction callback throws and leaks zero pool clients

 Test Files  1 passed (1)
      Tests  2 passed (2)
```

---

## Step 3: Side-by-Side TypeORM Comparison Adapter

To gain real hands-on mastery of TypeORM (and see firsthand why DocuFlow keeps `pg` as its primary production adapter), install `typeorm` and build a parallel `TypeOrmDocumentsRepository` inside `src/documents/typeorm-comparison/`.

```bash
npm install typeorm@^0.3.20
```

### 3.1 Define the TypeORM Entities (`workspace.entity.ts` and `document.entity.ts`)

Create `src/documents/typeorm-comparison/workspace.entity.ts`:

```ts
import {
  Column,
  CreateDateColumn,
  Entity,
  OneToMany,
  PrimaryColumn,
} from 'typeorm';
import { DocumentEntity } from './document.entity.js';

@Entity({ name: 'workspaces' })
export class WorkspaceEntity {
  @PrimaryColumn({ type: 'text' })
  id!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ name: 'quota_bytes', type: 'bigint', default: 104857600 })
  quotaBytes!: string;

  @Column({ name: 'used_bytes', type: 'bigint', default: 0 })
  usedBytes!: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @OneToMany(() => DocumentEntity, (doc) => doc.workspace)
  documents?: DocumentEntity[];
}
```

Create `src/documents/typeorm-comparison/document.entity.ts`:

**Assembly guide for `src/documents/typeorm-comparison/document.entity.ts`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Declare the owning entity against the existing documents table.**

```ts part=build-docuflow-transactions-typeorm-tuning-src-documents-typeorm-comparison-document-entity-ts
import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';
import type { DocumentStatus } from '../documents.repository.js';
import { WorkspaceEntity } from './workspace.entity.js';

@Entity({ name: 'documents' })
@Index('idx_documents_workspace_feed', ['workspaceId', 'updatedAt', 'id'])
export class DocumentEntity {
  @PrimaryColumn({ type: 'text' })
  id!: string;

  @Column({ name: 'workspace_id', type: 'text' })
  workspaceId!: string;

  @ManyToOne(() => WorkspaceEntity, (ws) => ws.documents, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'workspace_id' })
  workspace?: WorkspaceEntity;
```

JoinColumn and the scalar workspaceId must name the same database column. Inspect the metadata and keep schema synchronization off because the migration owns the exact index definition.

**2 · Map document fields and the two lifecycle timestamps.**

```ts part=build-docuflow-transactions-typeorm-tuning-src-documents-typeorm-comparison-document-entity-ts
  @Column({ type: 'text' })
  title!: string;

  @Column({ name: 'mime_type', type: 'text', default: 'text/plain' })
  mimeType!: import('../document.types.js').DocumentMimeType;

  @Column({ type: 'text', default: 'PENDING_UPLOAD' })
  status!: DocumentStatus;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
```

The ORM distinguishes creation time from automatic update time. Verify that reading a migrated record produces dates compatible with the mapper below.

::::complete-implementation{id="build-docuflow-transactions-typeorm-tuning-src-documents-typeorm-comparison-document-entity-ts" file="src/documents/typeorm-comparison/document.entity.ts" title="document.entity.ts" assembled="true"}
```ts
import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';
import type { DocumentStatus } from '../documents.repository.js';
import { WorkspaceEntity } from './workspace.entity.js';

@Entity({ name: 'documents' })
@Index('idx_documents_workspace_feed', ['workspaceId', 'updatedAt', 'id'])
export class DocumentEntity {
  @PrimaryColumn({ type: 'text' })
  id!: string;

  @Column({ name: 'workspace_id', type: 'text' })
  workspaceId!: string;

  @ManyToOne(() => WorkspaceEntity, (ws) => ws.documents, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'workspace_id' })
  workspace?: WorkspaceEntity;
  @Column({ type: 'text' })
  title!: string;

  @Column({ name: 'mime_type', type: 'text', default: 'text/plain' })
  mimeType!: import('../document.types.js').DocumentMimeType;

  @Column({ type: 'text', default: 'PENDING_UPLOAD' })
  status!: DocumentStatus;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
```
::::

### 3.2 Implement `TypeOrmDocumentsRepository`

Create `src/documents/typeorm-comparison/typeorm-documents.repository.ts`:

**Assembly guide for `src/documents/typeorm-comparison/typeorm-documents.repository.ts`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Map TypeORM entities to the same service contract as the pg adapter.**

```ts part=build-docuflow-transactions-typeorm-tuning-src-documents-typeorm-comparison-typeorm-documents-repository-ts
import { randomUUID } from 'node:crypto';
import { DataSource, QueryFailedError } from 'typeorm';
import {
  type CreateDocumentRecordInput,
  DocumentNotFoundError,
  type DocumentRecord,
  type DocumentsRepository,
  DuplicateDocumentTitleError,
  type ListDocumentsOptions,
  type ListDocumentsResult,
} from '../documents.repository.js';
import { DocumentEntity } from './document.entity.js';
import { WorkspaceEntity } from './workspace.entity.js';

function mapEntity(entity: DocumentEntity): DocumentRecord {
  return {
    id: entity.id,
    workspaceId: entity.workspaceId,
    title: entity.title,
    mimeType: entity.mimeType,
    status: entity.status,
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

function isUniqueError(err: unknown): boolean {
  if (!(err instanceof QueryFailedError)) return false;
  const driverError = err.driverError as { code?: string } | undefined;
  return driverError?.code === '23505';
}
```

Serialize dates before returning. Compare DTOs for one seeded row. Error translation must unwrap the driver error or a duplicate can surface as a generic 500.

**2 · Start a manager-bound transaction and insert the parent.**

```ts part=build-docuflow-transactions-typeorm-tuning-src-documents-typeorm-comparison-typeorm-documents-repository-ts
export class TypeOrmDocumentsRepository implements DocumentsRepository {
  constructor(private readonly dataSource: DataSource) {}

  async create(input: CreateDocumentRecordInput): Promise<DocumentRecord> {
    const id = `doc_${randomUUID()}`;
    const mimeType = input.mimeType ?? 'text/plain';

    try {
      return await this.dataSource.transaction(async (manager) => {
        // Notice: MUST use manager (not global dataSource.getRepository) inside transaction!
        await manager
          .createQueryBuilder()
          .insert()
          .into(WorkspaceEntity)
          .values({ id: input.workspaceId, name: input.workspaceId })
          .orIgnore()
          .execute();
```

Using the global repository here could commit independently. Verify both statements use the callback manager and the same workspace ID.

**3 · Capture the inserted document and handle an integrity failure.**

```ts part=build-docuflow-transactions-typeorm-tuning-src-documents-typeorm-comparison-typeorm-documents-repository-ts
        const inserted = await manager
          .createQueryBuilder()
          .insert()
          .into(DocumentEntity)
          .values({
            id,
            workspaceId: input.workspaceId,
            title: input.title,
            mimeType,
          })
          .returning('*')
          .execute();

        const raw = inserted.raw[0];
        const entity = await manager
          .getRepository(DocumentEntity)
          .findOneByOrFail({ id: raw.id, workspaceId: input.workspaceId });
        return mapEntity(entity);
      });
    } catch (err) {
      if (isUniqueError(err)) {
        throw new DuplicateDocumentTitleError(input.workspaceId, input.title);
      }
      throw err;
    }
  }
```

Inspect the generated query and returned values before mapping. A rejected insert should unwind the manager transaction and become a domain conflict only for a recognized uniqueness error.

**4 · Express tenant lookup and pagination through the query builder.**

```ts part=build-docuflow-transactions-typeorm-tuning-src-documents-typeorm-comparison-typeorm-documents-repository-ts
  async findById(workspaceId: string, documentId: string): Promise<DocumentRecord | null> {
    const entity = await this.dataSource.getRepository(DocumentEntity).findOne({
      where: { workspaceId, id: documentId },
    });
    return entity ? mapEntity(entity) : null;
  }

  async listByWorkspace(
    workspaceId: string,
    options: ListDocumentsOptions,
  ): Promise<ListDocumentsResult> {
    const qb = this.dataSource
      .getRepository(DocumentEntity)
      .createQueryBuilder('d')
      .where('d.workspace_id = :workspaceId', { workspaceId })
      .orderBy('d.updated_at', 'DESC')
      .addOrderBy('d.id', 'ASC')
      .take(options.limit)
      .skip(options.offset);

    if (options.status) {
      qb.andWhere('d.status = :status', { status: options.status });
    }

    // Observe in SQL logs: getManyAndCount() issues TWO separate SQL queries!
    const [entities, total] = await qb.getManyAndCount();
    return {
      total,
      items: entities.map(mapEntity),
    };
  }
```

Check both predicates and the generated limit. Compare the number of SQL statements with the earlier single-statement CTE. Separate count and page statements can observe different commits.

**5 · Scope the update before applying a title change.**

```ts part=build-docuflow-transactions-typeorm-tuning-src-documents-typeorm-comparison-typeorm-documents-repository-ts
  async updateTitle(
    workspaceId: string,
    documentId: string,
    title: string,
  ): Promise<DocumentRecord> {
    try {
      const result = await this.dataSource
        .createQueryBuilder()
        .update(DocumentEntity)
        .set({ title, updatedAt: () => 'now()' })
        .where('workspace_id = :workspaceId AND id = :documentId', {
          workspaceId,
          documentId,
        })
        .returning('*')
        .execute();
```

Inspect the affected count. A zero count cannot be treated as a successful write. Test with a valid ID under another tenant.

**6 · Read back the changed entity and translate failures.**

```ts part=build-docuflow-transactions-typeorm-tuning-src-documents-typeorm-comparison-typeorm-documents-repository-ts
      if (!result.affected) {
        throw new DocumentNotFoundError(workspaceId, documentId);
      }

      const entity = await this.dataSource
        .getRepository(DocumentEntity)
        .findOneByOrFail({ workspaceId, id: documentId });
      return mapEntity(entity);
    } catch (err) {
      if (isUniqueError(err)) {
        throw new DuplicateDocumentTitleError(workspaceId, title);
      }
      throw err;
    }
  }
```

A second read can observe a concurrent deletion. Handle that absence and compare this two-step approach with UPDATE RETURNING.

**7 · Convert affected rows into a deletion result.**

```ts part=build-docuflow-transactions-typeorm-tuning-src-documents-typeorm-comparison-typeorm-documents-repository-ts
  async delete(workspaceId: string, documentId: string): Promise<boolean> {
    const result = await this.dataSource
      .getRepository(DocumentEntity)
      .delete({ workspaceId, id: documentId });
    return (result.affected ?? 0) > 0;
  }
}
```

Delete under both tenant and ID. Verify a second attempt yields false. Run the same cases against the pg implementation before changing any DI binding.

::::complete-implementation{id="build-docuflow-transactions-typeorm-tuning-src-documents-typeorm-comparison-typeorm-documents-repository-ts" file="src/documents/typeorm-comparison/typeorm-documents.repository.ts" title="typeorm-documents.repository.ts" assembled="true"}
```ts
import { randomUUID } from 'node:crypto';
import { DataSource, QueryFailedError } from 'typeorm';
import {
  type CreateDocumentRecordInput,
  DocumentNotFoundError,
  type DocumentRecord,
  type DocumentsRepository,
  DuplicateDocumentTitleError,
  type ListDocumentsOptions,
  type ListDocumentsResult,
} from '../documents.repository.js';
import { DocumentEntity } from './document.entity.js';
import { WorkspaceEntity } from './workspace.entity.js';

function mapEntity(entity: DocumentEntity): DocumentRecord {
  return {
    id: entity.id,
    workspaceId: entity.workspaceId,
    title: entity.title,
    mimeType: entity.mimeType,
    status: entity.status,
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

function isUniqueError(err: unknown): boolean {
  if (!(err instanceof QueryFailedError)) return false;
  const driverError = err.driverError as { code?: string } | undefined;
  return driverError?.code === '23505';
}
export class TypeOrmDocumentsRepository implements DocumentsRepository {
  constructor(private readonly dataSource: DataSource) {}

  async create(input: CreateDocumentRecordInput): Promise<DocumentRecord> {
    const id = `doc_${randomUUID()}`;
    const mimeType = input.mimeType ?? 'text/plain';

    try {
      return await this.dataSource.transaction(async (manager) => {
        // Notice: MUST use manager (not global dataSource.getRepository) inside transaction!
        await manager
          .createQueryBuilder()
          .insert()
          .into(WorkspaceEntity)
          .values({ id: input.workspaceId, name: input.workspaceId })
          .orIgnore()
          .execute();
        const inserted = await manager
          .createQueryBuilder()
          .insert()
          .into(DocumentEntity)
          .values({
            id,
            workspaceId: input.workspaceId,
            title: input.title,
            mimeType,
          })
          .returning('*')
          .execute();

        const raw = inserted.raw[0];
        const entity = await manager
          .getRepository(DocumentEntity)
          .findOneByOrFail({ id: raw.id, workspaceId: input.workspaceId });
        return mapEntity(entity);
      });
    } catch (err) {
      if (isUniqueError(err)) {
        throw new DuplicateDocumentTitleError(input.workspaceId, input.title);
      }
      throw err;
    }
  }
  async findById(workspaceId: string, documentId: string): Promise<DocumentRecord | null> {
    const entity = await this.dataSource.getRepository(DocumentEntity).findOne({
      where: { workspaceId, id: documentId },
    });
    return entity ? mapEntity(entity) : null;
  }

  async listByWorkspace(
    workspaceId: string,
    options: ListDocumentsOptions,
  ): Promise<ListDocumentsResult> {
    const qb = this.dataSource
      .getRepository(DocumentEntity)
      .createQueryBuilder('d')
      .where('d.workspace_id = :workspaceId', { workspaceId })
      .orderBy('d.updated_at', 'DESC')
      .addOrderBy('d.id', 'ASC')
      .take(options.limit)
      .skip(options.offset);

    if (options.status) {
      qb.andWhere('d.status = :status', { status: options.status });
    }

    // Observe in SQL logs: getManyAndCount() issues TWO separate SQL queries!
    const [entities, total] = await qb.getManyAndCount();
    return {
      total,
      items: entities.map(mapEntity),
    };
  }
  async updateTitle(
    workspaceId: string,
    documentId: string,
    title: string,
  ): Promise<DocumentRecord> {
    try {
      const result = await this.dataSource
        .createQueryBuilder()
        .update(DocumentEntity)
        .set({ title, updatedAt: () => 'now()' })
        .where('workspace_id = :workspaceId AND id = :documentId', {
          workspaceId,
          documentId,
        })
        .returning('*')
        .execute();
      if (!result.affected) {
        throw new DocumentNotFoundError(workspaceId, documentId);
      }

      const entity = await this.dataSource
        .getRepository(DocumentEntity)
        .findOneByOrFail({ workspaceId, id: documentId });
      return mapEntity(entity);
    } catch (err) {
      if (isUniqueError(err)) {
        throw new DuplicateDocumentTitleError(workspaceId, title);
      }
      throw err;
    }
  }
  async delete(workspaceId: string, documentId: string): Promise<boolean> {
    const result = await this.dataSource
      .getRepository(DocumentEntity)
      .delete({ workspaceId, id: documentId });
    return (result.affected ?? 0) > 0;
  }
}
```
::::

### Side-by-Side Comparison: What You Just Observed

Compare `PgDocumentsRepository` vs `TypeOrmDocumentsRepository` honestly:

| Operation | `PgDocumentsRepository` (`pg`) | `TypeOrmDocumentsRepository` (`TypeORM`) |
| :--- | :--- | :--- |
| **`listByWorkspace`** | **1 SQL round trip** (single-snapshot CTE returning `total` + `items`) | **2 SQL round trips** (`SELECT ... LIMIT/OFFSET` + `SELECT COUNT(DISTINCT "d"."id")`) across two separate `READ COMMITTED` snapshots |
| **`create`** | **2 statements** inside 1 transaction (`INSERT workspace` + `INSERT document RETURNING`) | **3 statements** inside 1 transaction (`INSERT workspace` + `INSERT document` + `findOneByOrFail` to hydrate typed entity) |
| **Expression unique index** | Declared cleanly in `001_workspaces_and_documents.sql` | Cannot be cleanly expressed via standard `@Index` decorators—still relies on our SQL migration! |
| **Entity boilerplate** | Zero decorators; simple `toDocumentRecord()` mapper | Two decorated entity classes + `DataSource` initialization (`synchronize: false`) |

TypeORM shines when you want rapid CRUD across dozens of standard tables with object graphs, whereas raw parameterized `pg` shines for DocuFlow because we want single-snapshot CTE pagination, `SKIP LOCKED` queues, GIN full-text search, and zero hidden round trips.

---

## Step 4: Verify Index Usage with `EXPLAIN (ANALYZE, BUFFERS)`

Never assume PostgreSQL is using your index—**prove it against realistic data volume**. Create `scripts/verify-query-plans.mjs`:

**Assembly guide for `scripts/verify-query-plans.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Reserve a dedicated connection and identify the synthetic tenant.**

```js part=build-docuflow-transactions-typeorm-tuning-scripts-verify-query-plans-mjs
import { Client } from 'pg';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('Error: DATABASE_URL environment variable is required.');
  process.exit(1);
}

const client = new Client({ connectionString: databaseUrl });
await client.connect();

const SEED_PREFIX = 'ws_bench_';

try {
  console.log('[plan] Seeding 50 workspaces and 25,000 synthetic documents...');
  await client.query(`
    INSERT INTO workspaces (id, name)
    SELECT $1 || lpad(g::text, 3, '0'), 'Benchmark Workspace ' || g
    FROM generate_series(1, 50) AS g
    ON CONFLICT (id) DO NOTHING
  `, [SEED_PREFIX]);
```

Use a disposable database because the script writes a large fixture. Confirm the target and cleanup scope before running. A failed setup should still release the connection.

**2 · Populate representative rows and refresh statistics.**

```js part=build-docuflow-transactions-typeorm-tuning-scripts-verify-query-plans-mjs
  await client.query(`
    INSERT INTO documents (id, workspace_id, title, mime_type, status, updated_at)
    SELECT
      'doc_bench_' || lpad(g::text, 6, '0'),
      $1 || lpad(((g % 50) + 1)::text, 3, '0'),
      'Synthetic Benchmark Document ' || g,
      CASE WHEN g % 2 = 0 THEN 'application/pdf' ELSE 'text/plain' END,
      CASE WHEN g % 20 = 0 THEN 'FAILED' ELSE 'INDEXED' END,
      now() - (g || ' seconds')::interval
    FROM generate_series(1, 25000) AS g
    ON CONFLICT (id) DO NOTHING
  `, [SEED_PREFIX]);

  await client.query('ANALYZE documents');
```

The planner must see the new cardinality before a comparison. Check estimated and actual rows. A tiny dataset can make a sequential scan cheaper.

**3 · Inspect the ordered feed query for its composite index.**

```js part=build-docuflow-transactions-typeorm-tuning-scripts-verify-query-plans-mjs
  console.log('\n=== 1. DocuFlow Feed Query (MUST use idx_documents_workspace_feed) ===');
  const feedPlan = await client.query(`
    EXPLAIN (ANALYZE, BUFFERS)
    SELECT id, workspace_id, title, mime_type, status, updated_at
    FROM documents
    WHERE workspace_id = $1
    ORDER BY updated_at DESC, id ASC
    LIMIT 20 OFFSET 0
  `, [`${SEED_PREFIX}017`]);
  const feedLines = feedPlan.rows.map((r) => r['QUERY PLAN']);
  for (const line of feedLines) console.log(line);

  const usedFeedIndex = feedLines.some((l) => l.includes('idx_documents_workspace_feed'));
  if (!usedFeedIndex) {
    throw new Error('Expected PostgreSQL to use idx_documents_workspace_feed!');
  }
```

Compare the ORDER BY with index column directions. A remaining sort indicates extra work. Even a matching index does not guarantee a specific plan under different statistics.

**4 · Test the expression index with the same normalization as uniqueness enforcement.**

```js part=build-docuflow-transactions-typeorm-tuning-scripts-verify-query-plans-mjs
  console.log('\n=== 2. Case-Insensitive Title Lookup (MUST use idx_documents_workspace_lower_title) ===');
  const titlePlan = await client.query(`
    EXPLAIN (ANALYZE, BUFFERS)
    SELECT id, title
    FROM documents
    WHERE workspace_id = $1 AND lower(title) = lower($2)
  `, [`${SEED_PREFIX}017`, 'SYNTHETIC BENCHMARK DOCUMENT 16']);
  const titleLines = titlePlan.rows.map((r) => r['QUERY PLAN']);
  for (const line of titleLines) console.log(line);

  const usedTitleIndex = titleLines.some((l) =>
    l.includes('idx_documents_workspace_lower_title'),
  );
  if (!usedTitleIndex) {
    throw new Error('Expected PostgreSQL to use idx_documents_workspace_lower_title!');
  }
```

Compare the exact lower expression with the migration. The check is sensitive to fixture distribution and planner settings. Inspect the plan before assuming an index is missing.

**5 · Clean up the fixture after plan assertions.**

```js part=build-docuflow-transactions-typeorm-tuning-scripts-verify-query-plans-mjs
  console.log('\n[plan] PASS: Both critical indexes verified by EXPLAIN (ANALYZE, BUFFERS).');
} finally {
  // Always clean up synthetic benchmark data
  await client.query('DELETE FROM workspaces WHERE id LIKE $1', [`${SEED_PREFIX}%`]);
  await client.query('ANALYZE documents');
  await client.end();
}
```

Check the synthetic tenant is gone and the connection closes even when a plan assertion throws. Production plans require measurement against the target data distribution.

::::complete-implementation{id="build-docuflow-transactions-typeorm-tuning-scripts-verify-query-plans-mjs" file="scripts/verify-query-plans.mjs" title="verify-query-plans.mjs" assembled="true"}
```js
import { Client } from 'pg';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('Error: DATABASE_URL environment variable is required.');
  process.exit(1);
}

const client = new Client({ connectionString: databaseUrl });
await client.connect();

const SEED_PREFIX = 'ws_bench_';

try {
  console.log('[plan] Seeding 50 workspaces and 25,000 synthetic documents...');
  await client.query(`
    INSERT INTO workspaces (id, name)
    SELECT $1 || lpad(g::text, 3, '0'), 'Benchmark Workspace ' || g
    FROM generate_series(1, 50) AS g
    ON CONFLICT (id) DO NOTHING
  `, [SEED_PREFIX]);
  await client.query(`
    INSERT INTO documents (id, workspace_id, title, mime_type, status, updated_at)
    SELECT
      'doc_bench_' || lpad(g::text, 6, '0'),
      $1 || lpad(((g % 50) + 1)::text, 3, '0'),
      'Synthetic Benchmark Document ' || g,
      CASE WHEN g % 2 = 0 THEN 'application/pdf' ELSE 'text/plain' END,
      CASE WHEN g % 20 = 0 THEN 'FAILED' ELSE 'INDEXED' END,
      now() - (g || ' seconds')::interval
    FROM generate_series(1, 25000) AS g
    ON CONFLICT (id) DO NOTHING
  `, [SEED_PREFIX]);

  await client.query('ANALYZE documents');
  console.log('\n=== 1. DocuFlow Feed Query (MUST use idx_documents_workspace_feed) ===');
  const feedPlan = await client.query(`
    EXPLAIN (ANALYZE, BUFFERS)
    SELECT id, workspace_id, title, mime_type, status, updated_at
    FROM documents
    WHERE workspace_id = $1
    ORDER BY updated_at DESC, id ASC
    LIMIT 20 OFFSET 0
  `, [`${SEED_PREFIX}017`]);
  const feedLines = feedPlan.rows.map((r) => r['QUERY PLAN']);
  for (const line of feedLines) console.log(line);

  const usedFeedIndex = feedLines.some((l) => l.includes('idx_documents_workspace_feed'));
  if (!usedFeedIndex) {
    throw new Error('Expected PostgreSQL to use idx_documents_workspace_feed!');
  }
  console.log('\n=== 2. Case-Insensitive Title Lookup (MUST use idx_documents_workspace_lower_title) ===');
  const titlePlan = await client.query(`
    EXPLAIN (ANALYZE, BUFFERS)
    SELECT id, title
    FROM documents
    WHERE workspace_id = $1 AND lower(title) = lower($2)
  `, [`${SEED_PREFIX}017`, 'SYNTHETIC BENCHMARK DOCUMENT 16']);
  const titleLines = titlePlan.rows.map((r) => r['QUERY PLAN']);
  for (const line of titleLines) console.log(line);

  const usedTitleIndex = titleLines.some((l) =>
    l.includes('idx_documents_workspace_lower_title'),
  );
  if (!usedTitleIndex) {
    throw new Error('Expected PostgreSQL to use idx_documents_workspace_lower_title!');
  }
  console.log('\n[plan] PASS: Both critical indexes verified by EXPLAIN (ANALYZE, BUFFERS).');
} finally {
  // Always clean up synthetic benchmark data
  await client.query('DELETE FROM workspaces WHERE id LIKE $1', [`${SEED_PREFIX}%`]);
  await client.query('ANALYZE documents');
  await client.end();
}
```
::::

Run the plan verifier:

```bash
export DATABASE_URL="postgres://postgres:localonly@127.0.0.1:56432/docuflow"
node scripts/verify-query-plans.mjs
```

### Expected Output

```text
[plan] Seeding 50 workspaces and 25,000 synthetic documents...

=== 1. DocuFlow Feed Query (MUST use idx_documents_workspace_feed) ===
Limit  (cost=0.41..26.95 rows=20 width=86) (actual time=0.041..0.079 rows=20 loops=1)
  Buffers: shared hit=23
  ->  Index Scan using idx_documents_workspace_feed on documents  (cost=0.41..663.91 rows=500 width=86) (actual time=0.040..0.075 rows=20 loops=1)
        Index Cond: (workspace_id = 'ws_bench_017'::text)
        Buffers: shared hit=23
Planning Time: 0.142 ms
Execution Time: 0.098 ms

=== 2. Case-Insensitive Title Lookup (MUST use idx_documents_workspace_lower_title) ===
Index Scan using idx_documents_workspace_lower_title on documents  (cost=0.41..8.43 rows=1 width=45) (actual time=0.019..0.020 rows=1 loops=1)
  Index Cond: ((workspace_id = 'ws_bench_017'::text) AND (lower(title) = 'synthetic benchmark document 16'::text))
  Buffers: shared hit=4
Planning Time: 0.092 ms
Execution Time: 0.032 ms

[plan] PASS: Both critical indexes verified by EXPLAIN (ANALYZE, BUFFERS).
```

Look at those numbers on 25,000 rows:
- Feed query: **`Index Scan using idx_documents_workspace_feed`**, **zero `Sort`**, **23 buffers**, **0.098 ms**!
- Case-insensitive lookup: **`Index Scan using idx_documents_workspace_lower_title`**, **4 buffers**, **0.032 ms**!

---

## Troubleshooting and Debugging Guide

| Symptom | Root Cause | Fix |
| :--- | :--- | :--- |
| `TypeORM` throws `ColumnTypeUndefinedError` | Missing `import 'reflect-metadata'` or explicit `{ type: 'text' }` on columns in ESM/NodeNext builds. | Always pass explicit `type` options in `@Column({ type: 'text' })` and keep `reflect-metadata` imported first. |
| `EXPLAIN` shows `Seq Scan` instead of `Index Scan` | `ANALYZE documents` did not run after bulk seeding, or too few rows exist in the table. | Ensure `ANALYZE documents` runs right after seeding 25,000+ rows. |
| Concurrent duplicate test gets `500` instead of `409` | A `23505` error happened inside `create()` on `workspaces` instead of `documents`, or `isPgUniqueViolation` wasn't caught outside `withTransaction()`. | Confirm `INSERT INTO workspaces ... ON CONFLICT (id) DO NOTHING` is used and `try/catch (23505)` wraps the entire `withTransaction()` call. |
| `pool.waitingCount > 0` after error | Missing `client.release()` on an error path. | Verify every transaction uses `DatabaseService.withTransaction()` rather than manual `pool.connect()`. |

---

## Independent Challenges and Acceptance Criteria

### Independent Challenges
1. **Run the TypeORM Adapter Under Logging:** Write a quick script `scripts/compare-pg-vs-typeorm.mjs` (or a Vitest test) that initializes a `DataSource({ type: 'postgres', url: process.env.DATABASE_URL, entities: [WorkspaceEntity, DocumentEntity], synchronize: false, logging: true })`, instantiates `TypeOrmDocumentsRepository`, runs `create()`, `listByWorkspace()`, `updateTitle()`, and `delete()`, and prints every SQL statement TypeORM emitted to stdout.
2. **Add Retry-on-Serialization-Failure (`40001`):** Extend `DatabaseService` with a `withSerializableRetry(fn, maxRetries = 3)` wrapper that runs `withTransaction(fn, { isolationLevel: 'SERIALIZABLE' })` and retries with small randomized jitter whenever PostgreSQL throws SQLSTATE `40001` or `40P01`.
3. **Measure `EXPLAIN` for the Full Single-Snapshot CTE:** Add a third check to `scripts/verify-query-plans.mjs` running `EXPLAIN (ANALYZE, BUFFERS)` on `PgDocumentsRepository.listByWorkspace()`'s exact `WITH filtered AS (...)` query and observe how PostgreSQL executes both the `count(*)` and the `LIMIT 20` page!

### Acceptance Criteria Checklist
- [ ] `DatabaseService.withTransaction()` handles `BEGIN`, optional isolation level, `COMMIT`, `ROLLBACK`, broken-socket disposal, and single-release guarantees.
- [ ] `PgDocumentsRepository.create()` runs workspace ensure + document insert inside one `withTransaction()` block.
- [ ] `test/documents-concurrency.e2e.spec.ts` proves 5 concurrent duplicate-title `POST`s yield exactly one `201` + four `409`s and 1 DB row, and proves rollback leaves zero rows and zero leaked connections.
- [ ] `src/documents/typeorm-comparison/` implements `WorkspaceEntity`, `DocumentEntity`, and `TypeOrmDocumentsRepository` (`synchronize: false`) adhering to `DocumentsRepository`.
- [ ] `node scripts/verify-query-plans.mjs` exits `0`, proving PostgreSQL uses both `idx_documents_workspace_feed` and `idx_documents_workspace_lower_title` under realistic row counts.

---

## References and Further Reading

- [TypeORM Documentation: Transactions and QueryRunner/EntityManager](https://typeorm.io/transactions)
- [PostgreSQL Documentation: Using EXPLAIN](https://www.postgresql.org/docs/current/using-explain.html)
- [PostgreSQL Documentation: Transaction Isolation & Retry Loops (`40001`)](https://www.postgresql.org/docs/current/transaction-iso.html)
- [node-postgres (`pg`): Transactions Best Practices](https://node-postgres.com/features/transactions)
