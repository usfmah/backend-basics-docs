## What We Are Building in This Lesson & Why

**Where We Left Off:** In Lesson 22, you organized DocuFlow into clean NestJS layers with an in-memory `DocumentRepository` backed by a JavaScript `Map`. That was great for learning, but it has one giant flaw: **every time you stop and restart your server, all of Acme Legal's and Globex Finance's documents vanish into thin air!**

In [Lesson 23 — Concepts](/lesson/23-concepts), Sriniously explained why real production backends store data in a disk-based relational database like **PostgreSQL**—complete with strict data types, version-controlled migrations, foreign keys, indexes, transactions, and automatic `updated_at` triggers.

Today, you will **upgrade DocuFlow from an in-memory `Map` to real PostgreSQL + TypeORM** without breaking any of the API endpoints you already built! Don't worry if you have never installed PostgreSQL, written SQL, or touched TypeORM before—we will walk through every single piece in plain English, one step at a time:

1. Start your very first local **PostgreSQL 16** server using Docker Compose and explore it with `psql`.
2. Model DocuFlow's tables (`workspaces`, `documents`, `ingestion_jobs`) with PostgreSQL best practices (`UUID`, `TEXT`, `TIMESTAMPTZ`, `JSONB`, custom `ENUM`, and foreign keys).
3. Create and roll back your schema safely using **versioned migrations** (`synchronize: false`), complete with composite tenant indexes and an `updated_at` trigger.
4. Swap your in-memory store for a real **TypeORM repository** and add an **atomic transaction** for queueing documents (`PENDING_UPLOAD -> QUEUED`).

> [!IMPORTANT]
> **Stay on Schedule:** Do **not** add Redis caching (Lesson 26), BullMQ background queues (Lesson 28), or Elasticsearch (Lesson 30) yet. Today is all about getting rock-solid PostgreSQL persistence working cleanly.

---

## Plain-English Primer: PostgreSQL, `psql`, and TypeORM

If you have never used a relational database or an ORM before, here is the simple mental model for the new tools you will meet today:

1. **PostgreSQL (Port `5432`):** Think of PostgreSQL as a heavy-duty, fireproof filing cabinet running as its own separate program on your computer. Unlike a JavaScript `Map` in RAM, everything you save in PostgreSQL is written safely to disk—so restarting NestJS never loses your data.
2. **`psql` (PostgreSQL's Terminal Client):** Just like `curl` lets you talk to your web server from the terminal, `psql` lets you step directly inside PostgreSQL to list tables (`\dt`), inspect columns (`\d documents`), and run SQL queries yourself.
3. **TypeORM (Your TypeScript-to-SQL Translator):** TypeORM connects NestJS to PostgreSQL. Beginners often mix up its three main building blocks, so keep them separate in your head:
   - **Entity (`*.entity.ts`):** A TypeScript class with `@Entity()` and `@Column()` decorators that describes what **one row** in a table looks like in your code.
   - **Migration (`src/database/migrations/*.ts`):** A version-controlled recipe with `up()` (make the change) and `down()` (undo the change) SQL commands that actually creates or alters your tables in PostgreSQL.
   - **Repository:** Your Data Access Layer ("Filing Cabinet") class that runs safe, parameterized SQL queries (`SELECT`, `INSERT`, `UPDATE`, `DELETE`) for your services.
4. **Why `synchronize: false` Matters:** TypeORM has a shortcut called `synchronize: true` that automatically edits your database tables whenever you save a TypeScript entity file. **Never use it in real projects!** Renaming a single property in TypeScript can make TypeORM drop the old column and permanently wipe live customer data. Keeping `synchronize: false` and using migrations gives you full control and safe rollbacks.
5. **Database Transactions (`dataSource.transaction`):** Think of a transaction as an **"all-or-nothing" envelope**. When queueing a document, we must both update `documents.status = 'QUEUED'` *and* insert a row into `ingestion_jobs`. Putting both inside one transaction guarantees that if step 2 fails, PostgreSQL automatically undoes step 1 so your data never gets stuck half-finished.

> [!TIP]
> **Read the Official Docs (5–10 minutes):** Bookmark and skim these official guides before you start coding:
> - [PostgreSQL Official Tutorial](https://www.postgresql.org/docs/current/tutorial.html) — Friendly introduction to `psql`, tables, and SQL.
> - [NestJS Database Techniques (TypeORM)](https://docs.nestjs.com/techniques/database) — How NestJS wires TypeORM into modules and dependency injection.
> - [TypeORM Migrations Guide](https://typeorm.io/migrations) — How `up()` and `down()` migrations work.

---

## Requirements & Expected Behavior

By the end of this lesson, your DocuFlow backend must satisfy these requirements:

| Area | Requirement |
|---|---|
| **Persistence** | Zero in-memory `Map` fallback—creating a document and restarting NestJS still returns that document (`200 OK`). |
| **Table & Type Discipline** | Lowercase `snake_case` plural tables (`workspaces`, `documents`, `ingestion_jobs`, `webhook_endpoints`) using `UUID` PKs, `TEXT`, `TIMESTAMPTZ`, `JSONB`, `document_status` `ENUM`, `NOT NULL`, `CHECK`, and `FOREIGN KEY` constraints. |
| **Migrations Only** | `synchronize: false` is set in TypeORM. Migrations cleanly run (`up`), revert (`down`), and re-run (`up`). |
| **Targeted Indexes** | Composite index `idx_documents_workspace_status_created` on `documents (workspace_id, status, created_at DESC)` plus explicit indexes on foreign key columns. |
| **Automatic `updated_at`** | A PostgreSQL `BEFORE UPDATE` trigger (`set_updated_at()`) automatically refreshes `updated_at` whenever a row changes. |
| **Transactional Enqueue** | `POST /api/v1/workspaces/:workspaceId/documents/:id/enqueue` atomically flips `documents.status` from `PENDING_UPLOAD` to `QUEUED` and creates an `ingestion_jobs` row in one PostgreSQL transaction. |

---

## Step-by-Step Implementation Guidance

### Step 1 — Launch PostgreSQL 16 with Docker Compose & Meet `psql`

Create a `docker-compose.yml` file in your `docuflow/` project root so anyone on your team can spin up the exact same PostgreSQL 16 database with one command:

```yaml
services:
  postgres:
    image: postgres:16-alpine
    container_name: docuflow-postgres
    environment:
      POSTGRES_USER: docuflow
      POSTGRES_PASSWORD: docuflow_dev_password
      POSTGRES_DB: docuflow
    ports:
      - "5432:5432"
    volumes:
      - docuflow_pgdata:/var/lib/postgresql/data

volumes:
  docuflow_pgdata:
```

Start the container and install TypeORM plus the `pg` PostgreSQL driver:

```bash
docker compose up -d postgres
npm install @nestjs/typeorm typeorm pg
```

*(Prefer a local install without Docker? Install PostgreSQL 16 via `brew install postgresql@16` on macOS or `sudo apt install postgresql` on Ubuntu, create a `docuflow` user/database, and set `DATABASE_URL` in your `.env`.)*

Now step inside PostgreSQL with **`psql`** to verify it's alive:

```bash
docker exec -it docuflow-postgres psql -U docuflow -d docuflow
```

Try these three commands inside the `docuflow=#` prompt:
- `SELECT version();` — prints your PostgreSQL 16 version.
- `\dt` — lists all tables (it will say *"Did not find any relations."* because we haven't run our migration yet!).
- `\q` — exits `psql` back to your normal terminal.

### Step 2 — Configure TypeORM (`synchronize: false`)

Create `src/database/data-source.ts`. Keeping one shared `AppDataSource` file lets both NestJS and the TypeORM migration CLI talk to the exact same database:

```typescript
import 'reflect-metadata';
import { DataSource } from 'typeorm';

export const AppDataSource = new DataSource({
  type: 'postgres',
  url:
    process.env.DATABASE_URL ??
    'postgresql://docuflow:docuflow_dev_password@localhost:5432/docuflow',
  entities: ['dist/**/*.entity.js'],
  migrations: ['dist/database/migrations/*.js'],
  synchronize: false, // NEVER true in production — always use migrations!
  logging: process.env.NODE_ENV !== 'production',
});
```

Then wire `TypeOrmModule.forRoot(...)` in `src/app.module.ts` with `type: 'postgres'`, `url: process.env.DATABASE_URL ?? ...`, `synchronize: false`, and `autoLoadEntities: true`.

### Step 3 — Worked Example (Line-by-Line): Create `DocumentEntity`

Let's walk through **one complete entity** together so every decorator makes total sense. Create `src/documents/entities/document.entity.ts`:

```typescript
import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { WorkspaceEntity } from '../../workspaces/entities/workspace.entity';

export enum DocumentStatus {
  PENDING_UPLOAD = 'PENDING_UPLOAD',
  QUEUED = 'QUEUED',
  PROCESSING = 'PROCESSING',
  INDEXED = 'INDEXED',
  FAILED = 'FAILED',
}

@Entity({ name: 'documents' })
@Index('idx_documents_workspace_status_created', ['workspaceId', 'status', 'createdAt'])
export class DocumentEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'workspace_id', type: 'uuid' })
  workspaceId!: string;

  @ManyToOne(() => WorkspaceEntity, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'workspace_id' })
  workspace!: WorkspaceEntity;

  @Column({ type: 'text' })
  title!: string;

  @Column({ name: 'mime_type', type: 'text' })
  mimeType!: string;

  @Column({ name: 'size_bytes', type: 'bigint', nullable: true })
  sizeBytes!: string | null;

  @Column({
    type: 'enum',
    enum: DocumentStatus,
    enumName: 'document_status',
    default: DocumentStatus.PENDING_UPLOAD,
  })
  status!: DocumentStatus;

  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  metadata!: Record<string, unknown>;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
```

**What each piece does (line by line):**
- `@Entity({ name: 'documents' })`: Maps this class to the lowercase `documents` table in PostgreSQL.
- `@Index(...)`: Documents our composite tenant index (`workspace_id`, `status`, `created_at`) right on the entity.
- `@PrimaryGeneratedColumn('uuid')`: Tells PostgreSQL to generate a random UUID for each document's primary key (`id`).
- `@Column({ name: 'workspace_id', type: 'uuid' })` + `@ManyToOne` + `@JoinColumn`: Links every document to its owning workspace. `onDelete: 'RESTRICT'` prevents someone from accidentally deleting a workspace that still contains documents!
- `type: 'bigint'` mapped to `string | null`: JavaScript's `number` loses precision on huge 64-bit integers, so PostgreSQL `pg` returns `BIGINT` values safely as strings.
- `type: 'enum'` + `enumName: 'document_status'`: Enforces that `status` can *only* be one of our 5 valid lifecycle states—even if someone connects directly via `psql`!
- `type: 'jsonb'`: Stores flexible extra metadata (like future checksums or word counts) in PostgreSQL's fast binary JSON format.
- `type: 'timestamptz'`: Stores timestamps with time zone awareness so servers in different regions never disagree about when a file was uploaded.

### Step 4 — Now Your Turn: Create `WorkspaceEntity` and `IngestionJobEntity`

Following the exact same pattern as `DocumentEntity`, create two more entities:

1. **`src/workspaces/entities/workspace.entity.ts` (`@Entity({ name: 'workspaces' })`):**
   - `id` (`uuid` primary key), `slug` (`text`, `unique: true`), `name` (`text`), `planQuotaBytes` (`plan_quota_bytes`, `bigint`), `usedBytes` (`used_bytes`, `bigint`, default `'0'`), `createdAt`, and `updatedAt`.
2. **`src/documents/entities/ingestion-job.entity.ts` (`@Entity({ name: 'ingestion_jobs' })`):**
   - `id` (`uuid` primary key), `documentId` (`document_id`, `uuid`, `@ManyToOne` -> `DocumentEntity` with `onDelete: 'CASCADE'`), `status` (`text`, default `'QUEUED'`), `attemptCount` (`attempt_count`, `int`, default `0`), `errorMessage` (`error_message`, `text`, `nullable: true`), `createdAt`, and `updatedAt`.

Don't forget to register each entity inside its module using `TypeOrmModule.forFeature([...])`!

### Step 5 — Write Your First Versioned Migration (Tables, Indexes & Trigger)

Remember: entities describe rows to TypeScript, while **migrations** actually build the tables in PostgreSQL. Create `src/database/migrations/1700000000001-InitialDocuFlowSchema.ts`:

```typescript
import { MigrationInterface, QueryRunner } from 'typeorm';

export class InitialDocuFlowSchema1700000000001 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS "pgcrypto";`);
    await queryRunner.query(`
      CREATE TYPE document_status AS ENUM (
        'PENDING_UPLOAD', 'QUEUED', 'PROCESSING', 'INDEXED', 'FAILED'
      );
    `);
    await queryRunner.query(`
      CREATE TABLE workspaces (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        plan_quota_bytes BIGINT NOT NULL CHECK (plan_quota_bytes > 0),
        used_bytes BIGINT NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await queryRunner.query(`
      CREATE TABLE documents (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
        title TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes BIGINT CHECK (size_bytes IS NULL OR size_bytes >= 0),
        status document_status NOT NULL DEFAULT 'PENDING_UPLOAD',
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await queryRunner.query(`
      CREATE TABLE ingestion_jobs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'QUEUED',
        attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
        error_message TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // PostgreSQL does NOT auto-index foreign keys — add targeted indexes explicitly
    await queryRunner.query(`
      CREATE INDEX idx_documents_workspace_status_created
      ON documents (workspace_id, status, created_at DESC);
    `);
    await queryRunner.query(`
      CREATE INDEX idx_ingestion_jobs_document_id ON ingestion_jobs (document_id);
    `);

    // Automatically refresh updated_at whenever any row is updated
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION set_updated_at()
      RETURNS TRIGGER AS $$
      BEGIN
        NEW.updated_at = NOW();
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    for (const table of ['workspaces', 'documents', 'ingestion_jobs']) {
      await queryRunner.query(`
        CREATE TRIGGER trg_${table}_updated_at
        BEFORE UPDATE ON ${table}
        FOR EACH ROW EXECUTE FUNCTION set_updated_at();
      `);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Drop in reverse dependency order so foreign keys don't block cleanup
    await queryRunner.query(`DROP TABLE IF EXISTS ingestion_jobs;`);
    await queryRunner.query(`DROP TABLE IF EXISTS documents;`);
    await queryRunner.query(`DROP TABLE IF EXISTS workspaces;`);
    await queryRunner.query(`DROP FUNCTION IF EXISTS set_updated_at();`);
    await queryRunner.query(`DROP TYPE IF EXISTS document_status;`);
  }
}
```

### Step 6 — Now Your Turn: Swap the In-Memory Repository & Add Transactional Enqueue

Replace your Lesson 22 in-memory `DocumentsRepository` with a TypeORM-backed `PostgresDocumentsRepository` (keeping your controllers and services clean!):

1. **Parameterized listing:** Use TypeORM's `createQueryBuilder('d')` with `.where('d.workspace_id = :workspaceId', { workspaceId })`, optional `.andWhere('d.status = :status', { status })`, optional `.andWhere('d.title ILIKE :search', { search: \`%\${search}%\` })`, `.orderBy('d.created_at', 'DESC')`, and `.take(limit).skip(offset)`. Never concatenate user input directly into SQL strings!
2. **Atomic enqueue (`POST /api/v1/workspaces/:workspaceId/documents/:id/enqueue`):** Inject `DataSource` and wrap the state transition inside `await this.dataSource.transaction(async (manager) => { ... })`:
   - Look up the document scoped by `{ id, workspaceId }`. If missing, throw `NotFoundException`; if its status isn't `PENDING_UPLOAD` (or `FAILED`), throw `ConflictException`.
   - Update `documents.status` to `DocumentStatus.QUEUED`.
   - Insert a new `IngestionJobEntity` row with `documentId: doc.id` and `status: 'QUEUED'`.
   - Return both the updated document and the new ingestion job. If anything fails mid-way, PostgreSQL rolls back automatically!

---

## Exercises & Independent Challenges

### Exercise 1 — Prove Your Index Works with `EXPLAIN ANALYZE`
On a table with 3 rows, PostgreSQL won't bother using an index because reading 3 rows directly is faster. Let's prove your composite index actually pays off at scale:
1. Write a small dev-only script (`scripts/seed-documents.ts`) that inserts 2 workspaces and **20,000** synthetic documents in batches.
2. Open `psql` and run:
   ```sql
   EXPLAIN ANALYZE
   SELECT id, title, status, created_at
   FROM documents
   WHERE workspace_id = '<your-workspace-uuid>' AND status = 'INDEXED'
   ORDER BY created_at DESC
   LIMIT 20;
   ```
3. Look at the output—confirm PostgreSQL picks an **`Index Scan using idx_documents_workspace_status_created`** instead of a slow `Seq Scan`!

### Exercise 2 — Add `webhook_endpoints` via a Second Migration
Golden rule of migrations: **never edit a migration after it has already been run!** Instead, create a brand-new second migration (`AddWebhookEndpoints`) that adds the `webhook_endpoints` table (`id`, `workspace_id` FK `ON DELETE CASCADE`, `target_url TEXT NOT NULL`, `signing_secret_hash TEXT NOT NULL`, `is_active BOOLEAN NOT NULL DEFAULT true`, `created_at`, `updated_at`, its `updated_at` trigger, and an index on `workspace_id`). Verify both `migration:run` and `migration:revert`.

---

## Testing & Verification Instructions

Run these commands step by step to verify your PostgreSQL upgrade:

```bash
# 1. Compile TypeScript and test your migrations (up -> down -> up)
npm run build
npx typeorm migration:run -d dist/database/data-source.js
npx typeorm migration:revert -d dist/database/data-source.js
npx typeorm migration:run -d dist/database/data-source.js
# Expected: InitialDocuFlowSchema runs cleanly, reverts cleanly, and re-runs cleanly.

# 2. Inspect your tables and indexes directly inside psql
docker exec -it docuflow-postgres psql -U docuflow -d docuflow -c "\dt"
docker exec -it docuflow-postgres psql -U docuflow -d docuflow -c "\d documents"
# Expected: workspaces, documents, ingestion_jobs, migrations tables listed;
# idx_documents_workspace_status_created and trg_documents_updated_at visible on documents.
```

Now test persistence across restarts and your atomic transaction:

```bash
# 3. Create a document (replace <workspace-uuid> with a workspace ID from Postgres)
curl -i -X POST http://localhost:3000/api/v1/workspaces/<workspace-uuid>/documents \
  -H "Content-Type: application/json" \
  -d '{"title":"Signed MSA 2026.pdf","mimeType":"application/pdf"}'
# Expected: 201 Created with a real UUID id

# 4. Stop your NestJS server (Ctrl+C), start it again (npm run start:dev), then fetch the document:
curl -i http://localhost:3000/api/v1/workspaces/<workspace-uuid>/documents/<doc-uuid>
# Expected: 200 OK — your data survived the restart!

# 5. Trigger transactional enqueue
curl -i -X POST http://localhost:3000/api/v1/workspaces/<workspace-uuid>/documents/<doc-uuid>/enqueue
# Expected: document status is now "QUEUED" and a matching row exists in ingestion_jobs.

# 6. Verify updated_at trigger & foreign-key safety in psql
docker exec -it docuflow-postgres psql -U docuflow -d docuflow -c \
  "SELECT id, status, created_at, updated_at, (updated_at > created_at) AS refreshed FROM documents LIMIT 5;"
# Expected: refreshed = t (true) for the enqueued document.
```

---

## Acceptance Criteria

- [ ] PostgreSQL 16 runs via Docker Compose and I verified connectivity using `psql`.
- [ ] DocuFlow's in-memory `Map` store is completely replaced by PostgreSQL + TypeORM, and data survives server restarts.
- [ ] `synchronize: false` is enforced and all tables (`workspaces`, `documents`, `ingestion_jobs`, `webhook_endpoints`), `document_status` enum, indexes, and `set_updated_at()` triggers are managed via versioned `up`/`down` migrations.
- [ ] All queries are parameterized (zero SQL string concatenation) and scoped by `workspace_id`.
- [ ] Composite index `idx_documents_workspace_status_created` and foreign-key indexes exist and were verified with `EXPLAIN ANALYZE`.
- [ ] Enqueueing a document updates `documents.status` and creates an `ingestion_jobs` row atomically inside a PostgreSQL transaction.
- [ ] I skimmed the official [PostgreSQL Tutorial](https://www.postgresql.org/docs/current/tutorial.html), [NestJS TypeORM Docs](https://docs.nestjs.com/techniques/database), and [TypeORM Migrations Guide](https://typeorm.io/migrations), and committed my work.
