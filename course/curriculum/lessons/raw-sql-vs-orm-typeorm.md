## Prerequisites and Learning Objectives

Before starting this lesson, review [Controllers, Services, Repositories, and Exception Handling](/lesson/layered-architecture-errors) and [Connection Pooling, Schema Migrations, and Advisory Locks](/lesson/connection-pooling-migrations).

By the end of this lesson, you will be able to:

- Place database access cleanly behind a **Repository abstraction boundary** so business services remain decoupled from the persistence driver or ORM.
- Compare the three main persistence tiers in Node.js/TypeScript: **raw parameterized SQL (`pg`)**, **typed query builders (Knex / Kysely)**, and **full ORMs (TypeORM / Prisma)**.
- Distinguish the **Data Mapper** pattern from the **Active Record** pattern and explain why NestJS + TypeORM favors Data Mapper.
- Read and write **TypeORM** entities (`@Entity`, `@PrimaryColumn`, `@Column`, `@ManyToOne`, `@OneToMany`, `@Index`), configure a `DataSource`, and explain what TypeORM's `synchronize: true` does (and why it must **never** be enabled in production).
- Diagnose the **N+1 query problem**, compare **lazy vs eager vs explicit join loading**, and trace **transaction propagation** across both `pg` and TypeORM.

---

## The Motivating Engineering Problem: Abstraction Power vs Abstraction Leaks

Every Node.js backend team eventually faces the same architectural debate:

- Team member A argues: *"Writing raw SQL strings everywhere is tedious and error-prone—if you rename a column, TypeScript won't catch broken queries until runtime. Let's use TypeORM!"*
- Team member B replies: *"Last time we used an ORM, a single `.find()` call silently emitted 101 SQL queries, we couldn't express a PostgreSQL CTE or `SKIP LOCKED` cleanly, and nobody knew what SQL was actually hitting production!"*

Both engineers are right—about different failure modes. Rather than treating raw SQL vs ORM as an ideological war, a senior backend engineer understands **where the repository boundary sits**, **exactly what an ORM generates under the hood**, and **which trade-off fits each workload**.

---

## The Persistence Spectrum in TypeScript Backends

```mermaid
flowchart LR
    Svc["DocumentsService (Domain Logic)"] --> Repo["DocumentsRepository Interface (Contract)"]
    Repo --> Raw["Tier 1: Raw SQL Driver (pg) — Full SQL Control"]
    Repo --> QB["Tier 2: Typed Query Builder (Kysely / Knex) — Composable SQL"]
    Repo --> ORM["Tier 3: Full ORM (TypeORM / Prisma) — Object Graph Mapping"]
    Raw --> PG["PostgreSQL Wire Protocol"]
    QB --> PG
    ORM --> PG
```

Because DocuFlow follows the **Dependency Inversion Principle** from [Controllers, Services, Repositories, and Exception Handling](/lesson/layered-architecture-errors), `DocumentsService` only ever calls `DocumentsRepository`. Swapping `InMemoryDocumentsRepository` -> `PgDocumentsRepository` -> `TypeOrmDocumentsRepository` requires **zero changes** to `DocumentsController` or `DocumentsService`!

| Dimension | Raw Parameterized SQL (`pg`) | Typed Query Builder (`Kysely` / `Knex`) | Full ORM (`TypeORM`) |
| :--- | :--- | :--- | :--- |
| **SQL Transparency** | 100% — you see every byte sent to Postgres | High — thin 1:1 AST over SQL | Lower — ORM generates SQL (must enable logging to audit) |
| **Advanced Postgres Features** | Native (CTEs, `SKIP LOCKED`, `tsvector`, expression indexes, `RETURNING`) | Good (occasional raw fragments needed) | Awkward for CTEs, partial/expression indexes, `SKIP LOCKED` |
| **CRUD Boilerplate** | Higher — manual row-to-domain mapping | Medium | Low — decorators map columns & relations automatically |
| **Compile-Time Safety** | Manual TypeScript row interfaces + integration tests | Strong (generated schema types) | Strong for entity properties; weaker for raw QueryBuilder strings |
| **Hidden Performance Traps** | Rare (you wrote the exact query) | Rare | Common (N+1 queries, over-fetching `SELECT *`, unintended eager joins) |

---

## Understanding TypeORM from First Principles

**TypeORM** is the most widely adopted ORM in the NestJS ecosystem (via `@nestjs/typeorm`). Even though DocuFlow's primary production repository uses raw `pg` so you master PostgreSQL without a black box, you will encounter TypeORM across real-world NestJS codebases—so you will learn it thoroughly here and build a working side-by-side TypeORM adapter in Lesson 35.

### Data Mapper vs Active Record

TypeORM supports two classic Fowler enterprise patterns:

1. **Active Record:** Entity classes extend `BaseEntity` and contain static database methods directly (`await DocumentEntity.findOneBy({ id })`, `await doc.save()`).
   - *Trade-off:* Compact for tiny scripts, but tightly couples domain objects to a global database connection, making dependency injection and unit testing harder.
2. **Data Mapper (Recommended in NestJS):** Entity classes are pure data containers describing table columns. A separate **`Repository<T>`** object (`dataSource.getRepository(DocumentEntity)` or `@InjectRepository(DocumentEntity)`) executes all SQL operations.
   - *Trade-off:* Clean separation between data representation and persistence mechanics; integrates seamlessly with NestJS's DI container.

### TypeORM Entities, Decorators, and `DataSource`

TypeORM uses TypeScript decorators (and `reflect-metadata`, just like NestJS!) to map classes to database tables:

**Assembly guide for `labs/typeorm/entities.ts`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Define the parent table in a separate TypeORM experiment using decorator-enabled TypeScript.**

```ts part=build-raw-sql-vs-orm-typeorm-labs-typeorm-entities-ts
import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';

@Entity({ name: 'workspaces' })
export class WorkspaceEntity {
  @PrimaryColumn({ type: 'text' })
  id!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ name: 'quota_bytes', type: 'bigint', default: 104857600 })
  quotaBytes!: string; // Note: PostgreSQL bigint maps to string in pg/TypeORM to avoid JS 2^53 precision loss!

  @Column({ name: 'used_bytes', type: 'bigint', default: 0 })
  usedBytes!: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @OneToMany(() => DocumentEntity, (doc) => doc.workspace)
  documents?: DocumentEntity[];
}
```

Compare the mapped column names against the schema. An inverse collection describes navigation. Check which side actually owns the foreign key before writing queries.

**2 · Map document identity and its owning relationship.**

```ts part=build-raw-sql-vs-orm-typeorm-labs-typeorm-entities-ts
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
  mimeType!: string;

  @Column({ type: 'text', default: 'PENDING_UPLOAD' })
  status!: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
```

The join column connects a document to its workspace. Inspect the generated join condition for duplicate foreign keys. Keep synchronization disabled on real data. These mapping declarations need the DataSource below to query anything.

::::complete-implementation{id="build-raw-sql-vs-orm-typeorm-labs-typeorm-entities-ts" file="labs/typeorm/entities.ts" title="entities.ts" assembled="true"}
```ts
import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';

@Entity({ name: 'workspaces' })
export class WorkspaceEntity {
  @PrimaryColumn({ type: 'text' })
  id!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ name: 'quota_bytes', type: 'bigint', default: 104857600 })
  quotaBytes!: string; // Note: PostgreSQL bigint maps to string in pg/TypeORM to avoid JS 2^53 precision loss!

  @Column({ name: 'used_bytes', type: 'bigint', default: 0 })
  usedBytes!: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @OneToMany(() => DocumentEntity, (doc) => doc.workspace)
  documents?: DocumentEntity[];
}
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
  mimeType!: string;

  @Column({ type: 'text', default: 'PENDING_UPLOAD' })
  status!: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
```
::::

Look closely at three real-world details in that snippet:
1. **`bigint` -> `string`:** JavaScript `number` loses integer precision above `Number.MAX_SAFE_INTEGER` ($2^{53} - 1$), so `node-postgres` (which TypeORM uses internally!) returns PostgreSQL `bigint` columns as strings.
2. **Explicit `name:` mapping:** PostgreSQL schemas use `snake_case` (`workspace_id`, `updated_at`), while TypeScript properties use `camelCase` (`workspaceId`, `updatedAt`).
3. **`DataSource` configuration (`synchronize: false`!):**

```ts
import { DataSource } from 'typeorm';

export const AppDataSource = new DataSource({
  type: 'postgres',
  url: process.env.DATABASE_URL,
  entities: [WorkspaceEntity, DocumentEntity],
  synchronize: false, // CRITICAL: NEVER set true in production!
  logging: ['error', 'warn'],
  extra: {
    max: 10,
    connectionTimeoutMillis: 2000,
    statement_timeout: 5000,
  },
});
```

Why is `synchronize: true` so dangerous? When enabled, TypeORM diffs your TypeScript decorators against live PostgreSQL tables on startup and **automatically executes `DROP COLUMN` / `ALTER TABLE`**! One typo in a `@Column({ name: '...' })` decorator silently drops a production column and wipes customer data. Always keep `synchronize: false` and evolve schemas via explicit SQL migrations.

---

## The Object-Relational Impedance Mismatch and Hidden ORM Traps

When working with any ORM, three subtle failure modes account for the majority of production performance and correctness bugs.

### 1. The N+1 Query Problem

Suppose you want to display 50 workspaces along with the titles of each workspace's documents.

```ts
// N+1 Anti-Pattern (51 SQL round trips!)
const workspaces = await workspaceRepo.find({ take: 50 }); // Query 1
for (const ws of workspaces) {
  // Queries 2..51 — ONE SEPARATE SQL QUERY PER WORKSPACE!
  ws.documents = await docRepo.find({ where: { workspaceId: ws.id } });
}
```

On a developer laptop with 3 workspaces and 0.2 ms localhost latency, N+1 looks instant (0.8 ms). In production with 200 workspaces and 3 ms network RTT to RDS, that single endpoint executes **201 sequential queries** taking **603 ms** and hammering your connection pool!

```mermaid
sequenceDiagram
    participant App as "Application Loop"
    participant PG as "PostgreSQL"
    Note over App,PG: "N+1 Anti-Pattern (1 + N round trips)"
    App->>PG: "1. SELECT * FROM workspaces LIMIT 50"
    PG-->>App: "50 workspaces"
    App->>PG: "2. SELECT * FROM documents WHERE workspace_id = ws_1"
    App->>PG: "3. SELECT * FROM documents WHERE workspace_id = ws_2"
    App->>PG: "... 48 more round trips ..."
    Note over App,PG: "Fixed: Explicit JOIN or Batched ANY($1) (1-2 queries total)"
    App->>PG: "1. SELECT w.*, d.* FROM workspaces w LEFT JOIN documents d ON d.workspace_id = w.id"
    PG-->>App: "All rows in 1 round trip"
```

**The Fix:**
- In **raw SQL**, use an explicit `LEFT JOIN` or a two-query batched fetch (`WHERE workspace_id = ANY($1::text[])`).
- In **TypeORM**, use explicit `relations: { documents: true }` or `createQueryBuilder('w').leftJoinAndSelect('w.documents', 'd')`—and **never** mark relations `eager: true` blindly on entities, because eager loading silently joins huge tables on *every* query, even endpoints that only need `workspace.name`!

### 2. Lazy Loading vs Eager Loading vs Explicit Loading

- **Lazy loading** (`documents: Promise<DocumentEntity[]>`) fires hidden SQL queries whenever application code accesses `await ws.documents`. It makes N+1 bugs invisible during code review. Avoid it in APIs.
- **Eager loading** (`{ eager: true }`) always emits `LEFT JOIN` on every `find*` call. If `Workspace` eagerly loads `Documents` which eagerly loads `WebhookDeliveries`, a simple auth check accidentally joins half the database.
- **Explicit loading** (the winner): Every repository method explicitly declares the exact columns and relations it fetches for that specific use case.

### 3. Transaction Propagation Across Repositories

Suppose creating an uploaded document must update `documents` AND increment `workspaces.used_bytes` inside **one atomic transaction**:

- **In raw `pg`:** Pass an optional `client: QueryExecutor` (`Pool | PoolClient`) into repository methods, or run both queries on the `PoolClient` yielded by `db.withTransaction(async (client) => { ... })`.
- **In TypeORM:** A common bug is calling `dataSource.transaction(async (manager) => { await this.documentsRepo.save(...); })`! Look closely: `this.documentsRepo` is bound to the *global* `DataSource` pool, **not** the transactional `manager`! Queries executed on `this.documentsRepo` run **outside** the transaction on a different connection! You must use `manager.getRepository(DocumentEntity)` (or `manager.save(...)`) for every operation inside the transaction.

### 4. Subtle Pagination Snapshot Difference (`findAndCount` vs Single CTE)

Look at what TypeORM's convenient `repo.findAndCount({ where: { workspaceId }, take: 20, skip: 0 })` actually sends over the wire:
- Query 1: `SELECT ... FROM documents WHERE workspace_id = $1 ORDER BY ... LIMIT 20 OFFSET 0`
- Query 2: `SELECT COUNT(DISTINCT "id") FROM documents WHERE workspace_id = $1`

That is **two separate round trips** running in **two separate `READ COMMITTED` snapshots**! By contrast, DocuFlow's raw SQL CTE in Lesson 34 returns both `total` and `items` in **one round trip and one atomic snapshot**.

---

## Executable Local Experiment: Measuring N+1 Queries vs Batched Fetching

Run this standalone Node.js benchmark simulating a realistic 2 ms network round-trip latency between your API container and PostgreSQL, comparing an N+1 loop against a single batched `ANY($1)` / `JOIN` query across 100 workspaces.

- **Filename:** `n-plus-one-bench.mjs`
- **Dependencies:** Node.js 24 built-ins only (`node:perf_hooks`)
- **Command:** `node n-plus-one-bench.mjs`

**Assembly guide for `n-plus-one-bench.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Generate mock parent and child tables and charge one delay per query.**

```js part=build-raw-sql-vs-orm-typeorm-n-plus-one-bench-mjs
import { performance } from 'node:perf_hooks';

const NETWORK_RTT_MS = 2; // Typical VPC latency between App and PostgreSQL
const WORKSPACE_COUNT = 60;
const DOCS_PER_WORKSPACE = 5;

// Seed mock database tables
const workspaces = Array.from({ length: WORKSPACE_COUNT }, (_, i) => ({
  id: `ws_${String(i + 1).padStart(3, '0')}`,
  name: `Workspace ${i + 1}`,
}));

const documents = [];
for (const ws of workspaces) {
  for (let j = 1; j <= DOCS_PER_WORKSPACE; j += 1) {
    documents.push({ id: `${ws.id}_doc_${j}`, workspaceId: ws.id, title: `Doc ${j}` });
  }
}

let queryCounter = 0;

async function simulatedPgQuery(fn) {
  queryCounter += 1;
  await new Promise((r) => setTimeout(r, NETWORK_RTT_MS));
  return fn();
}
```

The counter measures round trips. Changing the latency constant should affect elapsed time without changing the count. Keep the same fixture for both strategies.

::::exercise{id="build-raw-sql-vs-orm-typeorm-n-plus-one-bench-mjs-2" type="predict-output" title="Count round trips before optimizing"}

Continue `n-plus-one-bench.mjs` at the current insertion point. Implement fetchWithNPlusOne() using simulatedPgQuery. Load workspaces once and fetch matching documents separately for each parent. Return rows, queries and elapsedMs.

:::hint
Reset queryCounter and record performance.now() at entry.
:::

:::hint
Await each child query in the loop and attach its rows to the workspace. Count resulting parents.
:::

:::solution
```js part=build-raw-sql-vs-orm-typeorm-n-plus-one-bench-mjs
// Anti-pattern: N+1 (1 query for workspaces + N queries for documents)
async function fetchWithNPlusOne() {
  queryCounter = 0;
  const start = performance.now();

  const wsRows = await simulatedPgQuery(() => workspaces.slice());
  const result = [];
  for (const ws of wsRows) {
    const docs = await simulatedPgQuery(() =>
      documents.filter((d) => d.workspaceId === ws.id),
    );
    result.push({ ...ws, documents: docs });
  }

  return {
    rows: result.length,
    queries: queryCounter,
    elapsedMs: performance.now() - start,
  };
}
```

Expect one plus the workspace count. Parallel requests could reduce latency but would still occupy the same number of checkouts. Compare query counts even if your timer is noisy.
:::
::::

**3 · Fetch children for all selected parent IDs in one operation.**

```js part=build-raw-sql-vs-orm-typeorm-n-plus-one-bench-mjs
// Fix: Two-query batched fetch using WHERE workspace_id = ANY($1::text[])
async function fetchBatched() {
  queryCounter = 0;
  const start = performance.now();

  const wsRows = await simulatedPgQuery(() => workspaces.slice());
  const wsIds = new Set(wsRows.map((w) => w.id));
  const docRows = await simulatedPgQuery(() =>
    documents.filter((d) => wsIds.has(d.workspaceId)),
  );
```

A set models the SQL membership condition. Inspect that only children of selected workspaces survive. The result is still flat, so grouping is needed for the original shape.

::::exercise{id="build-raw-sql-vs-orm-typeorm-n-plus-one-bench-mjs-4" type="refactoring" title="Restore the nested shape without more queries"}

Continue `n-plus-one-bench.mjs` at the current insertion point. Group docRows by workspaceId in a map. Attach documents to every entry in wsRows, including empty workspaces. Return the same measurements and close fetchBatched.

:::hint
Allocate a bucket on first encounter of each ID.
:::

:::hint
Map over parents when building the result. Fall back to an empty array when the map misses.
:::

:::solution
```js part=build-raw-sql-vs-orm-typeorm-n-plus-one-bench-mjs
  // Group in memory in O(N)
  const docsByWs = new Map();
  for (const doc of docRows) {
    if (!docsByWs.has(doc.workspaceId)) docsByWs.set(doc.workspaceId, []);
    docsByWs.get(doc.workspaceId).push(doc);
  }
  const result = wsRows.map((ws) => ({
    ...ws,
    documents: docsByWs.get(ws.id) ?? [],
  }));

  return {
    rows: result.length,
    queries: queryCounter,
    elapsedMs: performance.now() - start,
  };
}
```

Verify two queries and equal parent counts. Add a workspace without children to expose accidental inner-join semantics. The map trades memory for fewer round trips.
:::
::::

**5 · Measure both implementations in sequence.**

```js part=build-raw-sql-vs-orm-typeorm-n-plus-one-bench-mjs
const nPlusOne = await fetchWithNPlusOne();
const batched = await fetchBatched();

console.log(`N+1 Pattern : ${nPlusOne.queries} SQL queries, ${nPlusOne.elapsedMs.toFixed(1)} ms (${nPlusOne.rows} workspaces)`);
console.log(`Batched Fix : ${batched.queries} SQL queries, ${batched.elapsedMs.toFixed(1)} ms (${batched.rows} workspaces)`);
console.log(`Speedup     : ${(nPlusOne.elapsedMs / batched.elapsedMs).toFixed(1)}x faster, ${(nPlusOne.queries / batched.queries).toFixed(1)}x fewer queries`);
```

The shared counter makes concurrent measurements unreliable. Compare the query counts first. The simulated network delay cannot predict the cost of a large real result.

::::complete-implementation{id="build-raw-sql-vs-orm-typeorm-n-plus-one-bench-mjs" file="n-plus-one-bench.mjs" title="n-plus-one-bench.mjs" assembled="true"}
```js
import { performance } from 'node:perf_hooks';

const NETWORK_RTT_MS = 2; // Typical VPC latency between App and PostgreSQL
const WORKSPACE_COUNT = 60;
const DOCS_PER_WORKSPACE = 5;

// Seed mock database tables
const workspaces = Array.from({ length: WORKSPACE_COUNT }, (_, i) => ({
  id: `ws_${String(i + 1).padStart(3, '0')}`,
  name: `Workspace ${i + 1}`,
}));

const documents = [];
for (const ws of workspaces) {
  for (let j = 1; j <= DOCS_PER_WORKSPACE; j += 1) {
    documents.push({ id: `${ws.id}_doc_${j}`, workspaceId: ws.id, title: `Doc ${j}` });
  }
}

let queryCounter = 0;

async function simulatedPgQuery(fn) {
  queryCounter += 1;
  await new Promise((r) => setTimeout(r, NETWORK_RTT_MS));
  return fn();
}
// Anti-pattern: N+1 (1 query for workspaces + N queries for documents)
async function fetchWithNPlusOne() {
  queryCounter = 0;
  const start = performance.now();

  const wsRows = await simulatedPgQuery(() => workspaces.slice());
  const result = [];
  for (const ws of wsRows) {
    const docs = await simulatedPgQuery(() =>
      documents.filter((d) => d.workspaceId === ws.id),
    );
    result.push({ ...ws, documents: docs });
  }

  return {
    rows: result.length,
    queries: queryCounter,
    elapsedMs: performance.now() - start,
  };
}
// Fix: Two-query batched fetch using WHERE workspace_id = ANY($1::text[])
async function fetchBatched() {
  queryCounter = 0;
  const start = performance.now();

  const wsRows = await simulatedPgQuery(() => workspaces.slice());
  const wsIds = new Set(wsRows.map((w) => w.id));
  const docRows = await simulatedPgQuery(() =>
    documents.filter((d) => wsIds.has(d.workspaceId)),
  );
  // Group in memory in O(N)
  const docsByWs = new Map();
  for (const doc of docRows) {
    if (!docsByWs.has(doc.workspaceId)) docsByWs.set(doc.workspaceId, []);
    docsByWs.get(doc.workspaceId).push(doc);
  }
  const result = wsRows.map((ws) => ({
    ...ws,
    documents: docsByWs.get(ws.id) ?? [],
  }));

  return {
    rows: result.length,
    queries: queryCounter,
    elapsedMs: performance.now() - start,
  };
}
const nPlusOne = await fetchWithNPlusOne();
const batched = await fetchBatched();

console.log(`N+1 Pattern : ${nPlusOne.queries} SQL queries, ${nPlusOne.elapsedMs.toFixed(1)} ms (${nPlusOne.rows} workspaces)`);
console.log(`Batched Fix : ${batched.queries} SQL queries, ${batched.elapsedMs.toFixed(1)} ms (${batched.rows} workspaces)`);
console.log(`Speedup     : ${(nPlusOne.elapsedMs / batched.elapsedMs).toFixed(1)}x faster, ${(nPlusOne.queries / batched.queries).toFixed(1)}x fewer queries`);
```
::::

### Expected Output

```text
N+1 Pattern : 61 SQL queries, 152.4 ms (60 workspaces)
Batched Fix : 2 SQL queries, 5.1 ms (60 workspaces)
Speedup     : 29.9x faster, 30.5x fewer queries
```

Even with only 60 workspaces and a tiny 2 ms network RTT, eliminating N+1 cuts database query load by **30x** and drops latency from ~152 ms down to ~5 ms!

---

## Honest Engineering Trade-Offs: When to Choose Each Tool

- **Choose Raw Parameterized SQL (`pg`)** when your team knows SQL well, your domain relies heavily on PostgreSQL-specific capabilities (CTEs, `SKIP LOCKED` queues, expression/partial indexes, `tsvector` full-text search, transactional outbox triggers), and you want zero hidden query overhead. **This is why DocuFlow uses `pg` for its primary repositories.**
- **Choose a Typed Query Builder (`Kysely`)** when you have many dynamic search/filter combinations (optional filters, dynamic projections) and want SQL transparency *plus* compile-time column checking without ORM entity lifecycle magic.
- **Choose an ORM (`TypeORM` / `Prisma`)** when your application has 80+ straightforward CRUD tables, your team benefits from standardized entity/DTO scaffolding across many developers, AND you enforce strict rules: `synchronize: false`, SQL query logging in dev/CI, zero lazy loading, and dropping down to raw SQL (`dataSource.query(...)`) whenever a complex query needs PostgreSQL-native power.

Remember: **an ORM never exempts you from learning SQL.** Every line of ORM code compiles down to SQL running on PostgreSQL's planner, indexes, MVCC engine, and locks.

---

## Common Mistakes and Production Failure Scenarios

1. **Enabling `synchronize: true` outside throwaway local prototypes.** One accidental entity rename drops a production column irreversibly.
2. **Using `this.repo.save()` inside `dataSource.transaction(async (manager) => ...)` instead of `manager.getRepository(...)`.** The write silently executes outside the transaction and will not roll back on error!
3. **Leaking TypeORM `@Entity` classes directly out of HTTP controllers.** Returning an entity directly exposes internal columns (`passwordHash`, `salt`) and couples your public REST contract to your database schema. Always map entities to explicit domain objects or response DTOs inside the repository/service layer.
4. **Relying on `repo.save()` for partial updates.** TypeORM's `save()` often issues a hidden `SELECT` first and then an `UPDATE` of all columns, creating lost-update races. Prefer explicit `update()` or `QueryBuilder.update()` with `RETURNING`.
5. **Forgetting to log generated SQL during development.** Always inspect the exact SQL an ORM emits on your key endpoints before shipping to production.

---

## Exercises and Knowledge Checks

1. **Transaction Leak Bug Spotter:** In the TypeORM code below, if step 2 throws an error, is step 1 rolled back? Why or why not?
   ```ts
   await this.dataSource.transaction(async (manager) => {
     await this.documentsRepository.insert(doc); // injected repo!
     await manager.increment(WorkspaceEntity, { id: wsId }, 'usedBytes', size);
   });
   ```
   *Verifiable outcome:* **No!** `this.documentsRepository` uses the default non-transactional pool connection, so `insert(doc)` auto-commits immediately and is NOT rolled back when `manager.increment(...)` throws. Fix by using `manager.getRepository(DocumentEntity).insert(doc)`.
2. **SQL Translation Exercise:** Given `docRepo.find({ where: { workspaceId: 'ws_1', status: 'INDEXED' }, order: { updatedAt: 'DESC', id: 'ASC' }, take: 20, skip: 40 })`, write out the exact parameterized PostgreSQL `SELECT` query TypeORM generates.
   *Verifiable outcome:* `SELECT ... FROM "documents" WHERE "workspace_id" = $1 AND "status" = $2 ORDER BY "updated_at" DESC, "id" ASC LIMIT 20 OFFSET 40` with params `['ws_1', 'INDEXED']`.
3. **Architecture Boundary Check:** Why should `DocumentsService` import `DocumentsRepository` (interface) rather than `PgDocumentsRepository` or `Repository<DocumentEntity>` directly?
   *Verifiable outcome:* Keeping `DocumentsService` dependent only on the narrow repository interface lets you swap persistence engines (in-memory for fast unit tests, `pg` for production, TypeORM for comparison) without changing a single line of business logic.

---

## References and Further Reading

- [TypeORM Documentation: Entities, DataSource, and QueryBuilder](https://typeorm.io/)
- [NestJS Documentation: Database Integration](https://docs.nestjs.com/techniques/database)
- [Martin Fowler: Patterns of Enterprise Application Architecture (Data Mapper & Active Record)](https://martinfowler.com/eaaCatalog/)
- [PostgreSQL SQL Reference](https://www.postgresql.org/docs/current/sql.html)
