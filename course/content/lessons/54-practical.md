## What We Are Building in This Lesson & Why

**Where We Left Off:** In [Lesson 52 — Practical Application](/lesson/52-practical), you finished DocuFlow's live Server-Sent Events (SSE) progress stream with Redis Pub/Sub—completing DocuFlow's core product features! Right now, DocuFlow has multi-tenant RBAC, PostgreSQL + TypeORM, Redis caching, BullMQ ingestion queues, Elasticsearch full-text search, S3/MinIO uploads, and live SSE progress streaming.

That is a huge amount of real backend code. Imagine changing one line in `DocumentsService` next week and accidentally breaking tenant isolation or quota checks without noticing.

In [Lesson 53 — Concepts](/lesson/53-concepts), Sriniously showed why automated tests fail when teams over-mock internals, fake their database with in-memory maps, or chase 100% coverage with weak assertions. Today, we will build **DocuFlow's three-tier automated test suite** in NestJS + TypeScript—even if you have **never** written automated tests with Jest, Testcontainers, or Supertest before:

1. **Small Unit Tests (Functional Core, `< 1s`):** Pull DocuFlow's pure business rules (legal document status transitions and storage quota math) into plain TypeScript functions with zero database or NestJS imports, and test them with **Red-Green-Refactor TDD**.
2. **Medium Integration Tests (Real PostgreSQL):** Test DocuFlow's real TypeORM repositories, migrations, unique constraints (`23505`), tenant isolation, and optimistic locking against a real disposable PostgreSQL container.
3. **HTTP End-to-End Tests (Supertest):** Send real HTTP requests through the full NestJS pipeline (Guards -> Validation Pipes -> Controllers -> Services -> Postgres -> Exception Filters) without mocking internal repositories.

---

## Plain-English Primer: 4 Testing Tools You'll Use Today

If you have never written automated tests in NestJS before, don't let the tool names intimidate you. Here is what each piece does in plain English:

1. **Functional Core vs. Imperative Shell:**
   - Think of your **Functional Core** as a pure rulebook—regular TypeScript functions that take inputs and return answers (no database, no network, no NestJS decorators). They are super fast and effortless to test.
   - Your **Imperative Shell** (`DocumentsService`) does the messy I/O work (reading from Postgres, saving rows) and asks the Functional Core for decisions.
2. **Jest (`describe`, `it`, `expect`):**
   - The test runner that executes your `.spec.ts` files. `describe(...)` groups related tests, `it(...)` defines one test case, and `expect(actual).toBe(expected)` checks the answer.
3. **Testcontainers (`@testcontainers/postgresql`):**
   - Instead of manually creating a local test database and worrying about leftover rows, Testcontainers asks Docker to spin up a brand-new, empty PostgreSQL container at the start of your test file and automatically deletes it when the tests finish.
4. **`Test.createTestingModule()` + Supertest:**
   - NestJS gives you a built-in helper called `Test.createTestingModule({ imports: [AppModule] })` that boots your real NestJS app inside a test.
   - Calling `.overrideProvider(Token).useValue(fake)` lets you swap out *only* external third-party services (like S3) while keeping your real controllers, guards, pipes, and Postgres intact.
   - **Supertest** (`request(app.getHttpServer())`) sends real HTTP requests (`POST`, `GET`, headers, JSON bodies) directly to your NestJS app in memory and checks the status code and JSON response.

> [!TIP]
> **Read the Official Docs (5 minutes):** Skim [NestJS Testing Fundamentals](https://docs.nestjs.com/fundamentals/testing) to see how `Test.createTestingModule()`, `.overrideProvider()`, and Supertest work in NestJS. You can also bookmark [Jest Getting Started](https://jestjs.io/docs/getting-started) and [Testcontainers for Node.js](https://node.testcontainers.org/) as handy references.

---

## Requirements & Expected Behavior

By the end of this lesson, your DocuFlow test suite will meet these requirements:

1. **Pure Functional Core (`src/documents/domain/document-lifecycle.ts`):**
   - Exports `canTransitionDocument(from, to)` and `assertQuotaAvailable(usedBytes, incomingBytes, quotaBytes)` with **zero** imports from NestJS, TypeORM, Redis, or Express.
   - Enforces DocuFlow's legal state transitions:
     - `PENDING_UPLOAD` -> `QUEUED` | `FAILED`
     - `QUEUED` -> `PROCESSING` | `FAILED`
     - `PROCESSING` -> `INDEXED` | `FAILED`
     - `FAILED` -> `QUEUED` (retry)
     - `INDEXED` -> *(terminal — no further transitions allowed)*
2. **Small Unit Suite (`test/unit/document-lifecycle.spec.ts`):**
   - Runs in `< 1 second`, works with Docker completely stopped, uses zero `setTimeout`/`sleep` calls, and tests exact boundary values (`usedBytes + incomingBytes === quotaBytes` vs. `+ 1`).
3. **Controllable Clock (`src/common/clock.ts`):**
   - Provides a `Clock` interface (`SystemClock` for production, `FakeClock` for tests) so expiry and timeout tests advance time instantaneously without `sleep`.
4. **Hermetic PostgreSQL Integration Suite (`test/integration/documents.repository.spec.ts`):**
   - Runs real TypeORM migrations against a real PostgreSQL container and cleans up between tests so tests pass in **any order**.
   - Proves real PostgreSQL enforcement of tenant isolation, duplicate idempotency keys (Postgres error `23505`), and optimistic locking version conflicts.
5. **Supertest HTTP E2E Suite (`test/e2e/document-intake.e2e-spec.ts`):**
   - Boots the real NestJS `AppModule` with real guards, pipes, and filters, swapping out only unowned external boundaries (like `ObjectStoragePort`).
   - Verifies real HTTP flows: `401` unauthenticated, `403` wrong workspace role, `400` validation errors, `201` create + `200` fetch + `304` ETag match, and `409` illegal state transition.

---

## Step-by-Step Implementation Guidance

### Step 1 — Extract the Functional Core & Write Your First Jest Unit Tests (Lead by Example)

Let's walk through the first tier together line by line so you see how clean and fast Functional Core testing feels.

First, create `src/documents/domain/document-lifecycle.ts`:

```typescript
// src/documents/domain/document-lifecycle.ts
export type DocumentStatus =
  | 'PENDING_UPLOAD'
  | 'QUEUED'
  | 'PROCESSING'
  | 'INDEXED'
  | 'FAILED';

// A plain lookup table describing every legal next status
const ALLOWED_TRANSITIONS: Record<DocumentStatus, readonly DocumentStatus[]> = {
  PENDING_UPLOAD: ['QUEUED', 'FAILED'],
  QUEUED: ['PROCESSING', 'FAILED'],
  PROCESSING: ['INDEXED', 'FAILED'],
  FAILED: ['QUEUED'],
  INDEXED: [],
};

export function canTransitionDocument(
  from: DocumentStatus,
  to: DocumentStatus,
): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function assertQuotaAvailable(
  usedBytes: number,
  incomingBytes: number,
  quotaBytes: number,
): void {
  if (incomingBytes < 0) {
    throw new Error('Incoming file size cannot be negative');
  }
  if (usedBytes + incomingBytes > quotaBytes) {
    throw new Error('Workspace storage quota exceeded');
  }
}
```

**Why this works so well:**
- Look at the top of the file: **zero imports**. It does not know what PostgreSQL, NestJS, or HTTP is.
- Your `DocumentsService` (the Imperative Shell) simply loads a document from Postgres, calls `canTransitionDocument(doc.status, nextStatus)`, and throws a `409 ConflictException` if it returns `false`.

Now create `test/unit/document-lifecycle.spec.ts` and write your first Jest unit tests:

```typescript
// test/unit/document-lifecycle.spec.ts
import {
  assertQuotaAvailable,
  canTransitionDocument,
} from '../../src/documents/domain/document-lifecycle';

// describe() groups related test cases into a readable section
describe('Document Lifecycle Functional Core', () => {
  // it() defines one specific behavior we want to guarantee
  it('blocks skipping directly from PENDING_UPLOAD to INDEXED', () => {
    expect(canTransitionDocument('PENDING_UPLOAD', 'INDEXED')).toBe(false);
  });

  it('allows retrying a FAILED document back to QUEUED', () => {
    expect(canTransitionDocument('FAILED', 'QUEUED')).toBe(true);
  });

  it('treats INDEXED as a terminal state', () => {
    expect(canTransitionDocument('INDEXED', 'QUEUED')).toBe(false);
    expect(canTransitionDocument('INDEXED', 'FAILED')).toBe(false);
  });

  it('enforces exact quota boundaries without off-by-one bugs', () => {
    // Exactly hitting the limit (900 + 100 === 1000) must be ALLOWED
    expect(() => assertQuotaAvailable(900, 100, 1000)).not.toThrow();
    // Going 1 byte over (900 + 101 === 1001) must THROW
    expect(() => assertQuotaAvailable(900, 101, 1000)).toThrow(
      'Workspace storage quota exceeded',
    );
  });
});
```

**Line-by-line highlights:**
- `expect(...).toBe(false)` checks exact equality.
- When testing that a function throws an error, you wrap the call inside an arrow function `() => assertQuotaAvailable(...)` so Jest can catch the thrown error safely.
- Testing `900 + 100 === 1000` right next to `900 + 101 === 1001` catches the classic `>` vs. `>=` off-by-one bug Sriniously showed in Lesson 53!

### Step 2 — Now Your Turn: Add a Controllable `Clock` (`src/common/clock.ts`)

Whenever a service checks if a token or presigned URL has expired, calling `new Date()` directly makes tests slow or flaky. Create `src/common/clock.ts`:

```typescript
// src/common/clock.ts
export const CLOCK_TOKEN = Symbol('CLOCK');

export interface Clock {
  now(): Date;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}

export class FakeClock implements Clock {
  constructor(private current: Date) {}

  now(): Date {
    return new Date(this.current.getTime());
  }

  advanceMs(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}
```

Register `SystemClock` under `CLOCK_TOKEN` in your NestJS module. In tests, inject `new FakeClock(new Date('2026-01-01T00:00:00Z'))` and call `clock.advanceMs(300_000)` to jump 5 minutes forward in 0 milliseconds!

### Step 3 — Now Your Turn: Build Hermetic PostgreSQL Integration Tests

Install Testcontainers and Supertest as dev dependencies:

```bash
npm install -D @testcontainers/postgresql supertest @types/supertest
```

Create a reusable helper `test/integration/postgres-test-harness.ts` that boots a real PostgreSQL 16 container and runs your actual TypeORM migrations:

```typescript
// test/integration/postgres-test-harness.ts
import {
  PostgreSqlContainer,
  StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { DataSource } from 'typeorm';

export interface TestDbHarness {
  container: StartedPostgreSqlContainer;
  dataSource: DataSource;
  cleanup: () => Promise<void>;
}

export async function startHermeticPostgres(
  entities: Function[],
): Promise<TestDbHarness> {
  const container = await new PostgreSqlContainer('postgres:16-alpine')
    .withDatabase('docuflow_test')
    .withUsername('docuflow')
    .withPassword('docuflow_test')
    .start();

  const dataSource = new DataSource({
    type: 'postgres',
    url: container.getConnectionUri(),
    entities,
    migrations: ['src/migrations/*.ts'],
    migrationsRun: true,
  });

  await dataSource.initialize();

  return {
    container,
    dataSource,
    cleanup: async () => {
      await dataSource.destroy();
      await container.stop();
    },
  };
}
```

Now create `test/integration/documents.repository.spec.ts`:
1. Call `startHermeticPostgres(...)` once in `beforeAll` and `harness.cleanup()` in `afterAll`.
2. In `beforeEach`, truncate your test tables (or wrap each test in a rolled-back `QueryRunner` transaction) so no test ever sees another test's rows.
3. Write three real Postgres tests:
   - Inserting two documents with the same `(workspace_id, idempotency_key)` fails with PostgreSQL unique violation code `23505`.
   - Listing documents for `acme-legal` never returns rows owned by `globex-finance`.
   - Updating a document with an outdated `version` fails optimistic concurrency control.

### Step 4 — Now Your Turn: Wire Supertest HTTP E2E Tests

Create `test/e2e/document-intake.e2e-spec.ts`. Notice how we boot the **real** `AppModule`, attach the same global `ValidationPipe` from `src/main.ts`, and override *only* the unowned S3 boundary (`OBJECT_STORAGE_PORT`) with a simple in-memory fake:

```typescript
// test/e2e/document-intake.e2e-spec.ts (setup + flow excerpt)
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { OBJECT_STORAGE_PORT } from '../../src/storage/object-storage.port';
import { FakeObjectStorageAdapter } from '../fakes/fake-object-storage.adapter';

let app: INestApplication;

beforeAll(async () => {
  // 1. Compile the real NestJS app, swapping ONLY the external S3 adapter
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(OBJECT_STORAGE_PORT)
    .useValue(new FakeObjectStorageAdapter())
    .compile();

  // 2. Initialize the HTTP pipeline (guards, pipes, exception filters)
  app = moduleRef.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.init();
});

afterAll(async () => {
  await app.close();
});

// 3. Send real HTTP requests and check the resulting state
const createRes = await request(app.getHttpServer())
  .post(`/api/v1/workspaces/${workspaceId}/documents`)
  .set('Authorization', `Bearer ${editorJwt}`)
  .set('Idempotency-Key', 'intake-req-001')
  .send({
    title: 'Vendor MSA 2026',
    mimeType: 'application/pdf',
    sizeBytes: 420_000,
  })
  .expect(201);

const docId = createRes.body.id;

const getRes = await request(app.getHttpServer())
  .get(`/api/v1/workspaces/${workspaceId}/documents/${docId}`)
  .set('Authorization', `Bearer ${viewerJwt}`)
  .expect(200);

expect(getRes.body.status).toBe('PENDING_UPLOAD');
expect(getRes.headers.etag).toBeDefined();

// Verify conditional GET returns 304 Not Modified when ETag matches
await request(app.getHttpServer())
  .get(`/api/v1/workspaces/${workspaceId}/documents/${docId}`)
  .set('Authorization', `Bearer ${viewerJwt}`)
  .set('If-None-Match', getRes.headers.etag)
  .expect(304);
```

Expand `document-intake.e2e-spec.ts` to also assert:
- Missing JWT returns `401 Unauthorized`.
- A `VIEWER` trying to `POST` a document returns `403 Forbidden`.
- Empty `title` or negative `sizeBytes` returns `400 Bad Request`.
- An illegal state transition (like `PENDING_UPLOAD` -> `INDEXED`) returns `409 Conflict`.

### Step 5 — Split Fast vs. Slow Scripts in `package.json`

Add clear test scripts to `package.json` so you can run millisecond unit tests constantly while saving Docker-backed suites for before you commit:

```json
{
  "scripts": {
    "test:unit": "jest --testPathPattern=test/unit",
    "test:integration": "jest --testPathPattern=test/integration --runInBand",
    "test:e2e": "jest --config ./test/jest-e2e.json",
    "test:cov": "jest --testPathPattern=test/unit --coverage"
  }
}
```

---

## Exercises & Independent Challenges

### Exercise 1 — Kill a Surviving Mutant
Run `npm run test:cov` to inspect line and branch coverage on `src/documents/domain/document-lifecycle.ts`. Now temporarily change `usedBytes + incomingBytes > quotaBytes` to `usedBytes + incomingBytes >= quotaBytes` and re-run `npm run test:unit`.
- Does your boundary test immediately fail and catch the bug? If not, strengthen your assertion until the mutant is killed, then revert the change!
- *(Bonus)* Try `@stryker-mutator/core` + `@stryker-mutator/jest-runner` against `src/documents/domain/*.ts` and aim for `>= 90%` mutation score.

### Exercise 2 — Feel the Pain of a Brittle Mock Test (Then Fix It)
In a temporary scratch test, mock `DocumentsRepository.save` and assert `expect(repo.save).toHaveBeenCalledTimes(1)`. Now refactor your service to use a transactional `manager.save(...)` call—notice how the mock test breaks even though DocuFlow's behavior is 100% identical! Delete the brittle mock test and keep your real Postgres state-verification test instead.

### Exercise 3 — Prove Zero Test-Order Dependencies
Run your integration suite twice with randomized test order:
```bash
npx jest --testPathPattern=test/integration --runInBand --randomize
```
If both runs pass cleanly, you have proven your per-test database cleanup is truly hermetic!

---

## Testing & Verification Instructions

Run all three tiers of your test suite and verify their behavior:

```bash
# 1. Small unit tests (should finish in < 1 second, even with Docker stopped!)
npm run test:unit

# 2. Check line & branch coverage on your Functional Core
npm run test:cov

# 3. Medium hermetic Postgres integration tests
npm run test:integration

# 4. Full NestJS HTTP E2E tests via Supertest
npm run test:e2e
```

Confirm:
1. `npm run test:unit` passes with Docker completely stopped.
2. `npm run test:integration` boots cleanly on a fresh container with zero manual SQL setup.
3. Running `test:integration` and `test:e2e` back-to-back passes 100% deterministically with zero `setTimeout` waits.

---

## Acceptance Criteria

- [ ] Pure business rules (`canTransitionDocument`, `assertQuotaAvailable`) live in `src/documents/domain/document-lifecycle.ts` with zero NestJS/TypeORM imports.
- [ ] Unit tests in `test/unit/` run in `< 1s` without Docker, network, or `sleep`, and cover exact boundary conditions.
- [ ] Time-dependent logic uses an injected `Clock` interface with a `FakeClock` in tests.
- [ ] Hermetic PostgreSQL integration tests in `test/integration/` run real migrations and prove `23505` unique constraints, tenant isolation, and optimistic locking with per-test cleanup.
- [ ] Supertest E2E tests in `test/e2e/` verify `401`, `403`, `400`, `201`, `200`, `304`, and `409` flows using state verification (not internal repository mocks).
- [ ] You verified `--randomize` passes and confirmed your boundary test kills an off-by-one (`>` vs. `>=`) mutant.
- [ ] I read [NestJS Testing Fundamentals](https://docs.nestjs.com/fundamentals/testing) and committed my work.
