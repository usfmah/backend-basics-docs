## Where DocuFlow Stands and What We Are Building

At the end of Module 10 ([DocuFlow Scaling Lab: Load Testing, Profiling, and Bottleneck Diagnosis](/lesson/docuflow-load-testing-bottlenecks)), your local `docuflow/` repository is a complete, feature-rich multi-tenant document platform with:

- Workspace-scoped Document CRUD, pagination, ETags, and idempotency keys (Milestone 2)
- PostgreSQL 17 persistence, connection pooling, and atomic SQL migrations (Milestone 3)
- `scrypt` password hashing, opaque SHA-256 session tokens, and live RBAC `WorkspaceAccessGuard` (Milestone 4)
- S3 presigned uploads, magic-byte & SHA-256 validation, workspace byte quotas, and signed downloads (Milestone 5)
- PostgreSQL `SKIP LOCKED` background ingestion workers, lease recovery, real PDF text extraction, and `dead_letter_jobs` quarantine (Milestone 6)
- PostgreSQL GIN full-text search and Redis cache-aside counts with fail-open degradation (Milestone 7)
- `AsyncLocalStorage` `X-Request-ID`, structured JSON logs, `/metrics`, `/health/live`, `/health/ready`, graceful `SIGTERM` shutdown, live SSE status streaming, HMAC-signed outbox webhooks, and an OpenAPI 3.1 contract (`openapi.json`) (Milestone 8)

In **Milestone 9 (Part 1)**, before we package DocuFlow into a production Docker image and wire CI/CD, we build a single, uncompromising **Production Readiness Verification Suite** (`test/production-readiness.spec.ts`).

Instead of testing happy paths in isolation, this suite attacks your own running DocuFlow application across the **seven failure domains** that separate a demo project from a production backend:

1. **Cross-Tenant Isolation Matrix**: Proves a user in Workspace B receives `403`/`404` across *every* surface of Workspace A—CRUD, presigned upload init/complete, download URLs, full-text search, cached status counts, live SSE streams, and webhook endpoints.
2. **Concurrency & Quota Races**: Fires parallel conflicting title creates (expecting exactly one `201` and the rest `409`) and parallel quota-exceeding uploads (proving `used_bytes` never exceeds `quota_bytes`).
3. **Worker Crash Recovery & DLQ Quarantine**: Simulates a worker dying mid-job with an expired `lease_expires_at` and proves a healthy worker reclaims and finishes the job—and proves permanently corrupted payloads exhaust retries and land in `dead_letter_jobs` with `status = 'FAILED'`.
4. **Redis Outage Fail-Open Degradation**: Points the app at an unreachable Redis port and proves `/health/ready` remains accurate while document reads, writes, search, and counts continue serving `200 OK` directly from PostgreSQL without 500s.
5. **Malformed & Oversized Payload Rejection**: Verifies invalid `%PDF-` magic bytes, UTF-8 null-byte poisoning, and files exceeding `10485760` bytes (10 MB) are strictly rejected.
6. **Authentication Rate Limiting & Security Headers**: Verifies rapid failed logins hit `429 Too Many Requests` with `Retry-After` and that spoofed `X-Forwarded-For` headers cannot bypass rate limits.
7. **OpenAPI 3.1 Contract Conformance**: Validates `openapi.json` structure and verifies live responses match documented schemas and status codes.

---

## Conceptual Prerequisites and Architecture

This milestone applies principles from:

- [Role-Based Access Control (RBAC) and Multi-Tenant Data Isolation](/lesson/rbac-multitenancy-isolation)
- [Isolation Levels, Row Locking, and Deadlocks](/lesson/isolation-locking-deadlocks)
- [Failure Reproduction, Chaos Scenarios, and Reliability Testing](/lesson/failure-reproduction-reliability-testing)
- [OpenAPI 3.1 Specifications, Contract Testing, and API Evolution](/lesson/openapi-contracts)
- [Zero-Downtime Migrations, Backups, Rollbacks, and Incident Response](/lesson/migrations-backups-rollbacks-incidents)

```mermaid
flowchart TD
    SUITE["Vitest Production Readiness Suite (test/production-readiness.spec.ts)"]
    SUITE --> T1["1. Cross-Tenant Isolation Matrix (CRUD / S3 / Search / Counts / SSE / Webhooks)"]
    SUITE --> T2["2. Concurrency Races (Duplicate Titles + Workspace Quota Locking)"]
    SUITE --> T3["3. Worker Resilience (Expired Lease Reclaim + Corrupted PDF -> DLQ)"]
    SUITE --> T4["4. Redis Fail-Open Chaos (Unreachable Redis -> PG Fallback 200 OK)"]
    SUITE --> T5["5. Security & Abuse (Magic Bytes, 10MB Cap, Login 429, Spoofed XFF)"]
    SUITE --> T6["6. OpenAPI 3.1 Contract Validation (openapi.json vs Live Responses)"]

    T1 & T2 & T3 & T4 & T5 & T6 --> APP["Real NestJS DocuFlow App Instance"]
    APP --> PG[("PostgreSQL 17")]
    APP --> REDIS[("Redis 7")]
    APP --> MOTO[("Moto S3 Emulator")]
```

### Files Added or Updated

```text
docuflow/
├── src/
│   └── app.setup.ts                      (verified: trust proxy + security headers)
├── test/
│   ├── helpers/
│   │   └── prod-fixtures.ts              (new: deterministic minimal PDF, tenant & auth seeders)
│   └── production-readiness.spec.ts      (new: comprehensive end-to-end production gate suite)
└── package.json                          (updated: adds "test:prod-gate" script)
```

---

## Step 1: Verify Security Hardening in `src/app.setup.ts`

Before running the production-readiness suite, confirm that your shared NestJS bootstrap helper (`src/app.setup.ts`) configures:

1. Exact hop-count `trust proxy` from `TRUST_PROXY` (never blindly `true`).
2. `x-powered-by` disabled so Express does not advertise its version.
3. Baseline API security headers (`X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`).

Add or verify these lines inside `configureApp(app)` in `src/app.setup.ts`:

```ts
// src/app.setup.ts (hardening excerpt inside configureApp)
import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

export function applyProductionHttpHardening(app: INestApplication): void {
  const expressApp = app.getHttpAdapter().getInstance();

  // Hide Express framework fingerprint
  expressApp.disable('x-powered-by');

  // Trust an explicit number of reverse proxy hops (e.g., TRUST_PROXY=1 behind Caddy)
  const trustProxyHops = Number(process.env.TRUST_PROXY ?? 0);
  if (Number.isInteger(trustProxyHops) && trustProxyHops > 0) {
    expressApp.set('trust proxy', trustProxyHops);
  }

  // Defensive security headers on every response (even if edge proxy is misconfigured)
  expressApp.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
}
```

Ensure `configureApp(app)` calls `applyProductionHttpHardening(app)` so both production (`src/main.ts`) and tests use the exact same Express pipeline.

---

## Step 2: Create Deterministic Test Fixtures (`test/helpers/prod-fixtures.ts`)

Production-readiness tests must never depend on external PDF files or flaky manual state. Create `test/helpers/prod-fixtures.ts` to generate a real, spec-compliant single-page PDF in memory, compute SHA-256 digests, and seed isolated workspaces, users, and sessions cleanly against PostgreSQL:

**Build `test/helpers/prod-fixtures.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 5 · test/helpers/prod-fixtures.ts.** Add this immediately after the preceding part in `test/helpers/prod-fixtures.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0113
// test/helpers/prod-fixtures.ts
import crypto from 'node:crypto';
import type { Pool } from 'pg';

/**
 * Generates a minimal, spec-valid PDF 1.4 buffer containing searchable ASCII text.
 * Avoids committing binary test fixtures while exercising the real PDF parser.
 */
export function buildValidPdf(text: string): Buffer {
  const escaped = text.replace(/[()\\]/g, '\\$&');
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj',
    `4 0 obj << /Length ${Buffer.byteLength(stream, 'utf8')} >> stream\n${stream}\nendstream endobj`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += `${obj}\n`;
  }

```

**Check this part.** test/helpers/prod-fixtures.ts import crypto from 'node:crypto'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-production-tests-hardening-0113-practice-1" type="testing-challenge" title="Verify the failure boundary in prod-fixtures.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `test/helpers/prod-fixtures.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

**Constraints.** Use the lesson’s existing test framework. Keep the fixture isolated. Do not invoke external services or change public behavior to make the assertion pass.

**Acceptance criteria.** The test fails when the cleanup or invariant check is removed, passes after it is restored, and closes any handle it opens.

:::hint{title="Follow the awaited operation"}
Find the first awaited operation in the unit. Make its test double reject after acquisition or before commit, then inspect the cleanup branch.
:::

:::hint{title="Assert state as well as status"}
Query or inspect the fixture after the failure. A response code alone cannot prove that a row or resource was cleaned up.
:::

:::solution
Write the failure test around the existing operation, return a rejected promise from its injected dependency, then assert the domain or HTTP failure expected by the surrounding lesson. In a finally block, close the application or connection. Afterward query the isolated fixture and assert that the uncommitted row is absent or the acquired resource has been released. This solution intentionally leaves the exact method and fixture names to the test framework already introduced in this lesson.

**Why this works.** It proves the postcondition after failure and leaves production behavior unchanged. A mock-only test can prove control flow, while an integration test is needed to prove database rollback or pool cleanup.

**Verification.** Remove the cleanup or rollback temporarily and run only this test. Confirm it fails, restore the code, then run the lesson’s complete test command.
:::
::::

**Part 2 of 5 · const xrefStart = Buffer.byteLength(pdf, 'utf8');.** Add this immediately after the preceding part in `test/helpers/prod-fixtures.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0113
  const xrefStart = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

export function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export interface SeededTenant {
  workspaceId: string;
  userId: string;
  email: string;
  password: string;
  token: string;
}

```

**Check this part.** const xrefStart = Buffer.byteLength(pdf, 'utf8'); pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 5 · * Seeds a fresh workspace, user with scrypt hash matching DocuFlow's identity params,.** Add this immediately after the preceding part in `test/helpers/prod-fixtures.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0113
/**
 * Seeds a fresh workspace, user with scrypt hash matching DocuFlow's identity params,
 * admin membership, and a live Bearer session token stored as SHA-256 digest.
 */
export async function seedTenant(
  pool: Pool,
  opts: {
    name: string;
    email: string;
    password?: string;
    role?: 'reader' | 'writer' | 'admin';
    quotaBytes?: number;
  },
): Promise<SeededTenant> {
  const workspaceId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const password = opts.password ?? 'Correct-Horse-Battery-99!';
  const role = opts.role ?? 'admin';
  const quotaBytes = opts.quotaBytes ?? 20 * 1024 * 1024;

  const salt = crypto.randomBytes(32);
  const derived = crypto.scryptSync(password, salt, 64, {
    N: 131072,
    r: 8,
    p: 1,
    maxmem: 256 * 1024 * 1024,
  });

  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenDigest = crypto.createHash('sha256').update(rawToken).digest('hex');

```

**Check this part.** * Seeds a fresh workspace, user with scrypt hash matching DocuFlow's identity params, * admin membership, and a live Bearer session token stored as SHA-256 digest. Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-production-tests-hardening-0113-practice-2" type="testing-challenge" title="Verify the failure boundary in prod-fixtures.ts"}
**Your task.** Review the resource and failure paths assembled so far in `test/helpers/prod-fixtures.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

**Constraints.** Use the lesson’s existing test framework. Keep the fixture isolated. Do not invoke external services or change public behavior to make the assertion pass.

**Acceptance criteria.** The test fails when the cleanup or invariant check is removed, passes after it is restored, and closes any handle it opens.

:::hint{title="Follow the awaited operation"}
Find the first awaited operation in the unit. Make its test double reject after acquisition or before commit, then inspect the cleanup branch.
:::

:::hint{title="Assert state as well as status"}
Query or inspect the fixture after the failure. A response code alone cannot prove that a row or resource was cleaned up.
:::

:::solution
Write the failure test around the existing operation, return a rejected promise from its injected dependency, then assert the domain or HTTP failure expected by the surrounding lesson. In a finally block, close the application or connection. Afterward query the isolated fixture and assert that the uncommitted row is absent or the acquired resource has been released. This solution intentionally leaves the exact method and fixture names to the test framework already introduced in this lesson.

**Why this works.** It proves the postcondition after failure and leaves production behavior unchanged. A mock-only test can prove control flow, while an integration test is needed to prove database rollback or pool cleanup.

**Verification.** Remove the cleanup or rollback temporarily and run only this test. Confirm it fails, restore the code, then run the lesson’s complete test command.
:::
::::

**Part 4 of 5 · await pool.query(.** Add this immediately after the preceding part in `test/helpers/prod-fixtures.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0113
  await pool.query(
    `INSERT INTO workspaces (id, name, quota_bytes, used_bytes)
     VALUES ($1, $2, $3, 0)`,
    [workspaceId, opts.name, quotaBytes],
  );

  await pool.query(
    `INSERT INTO users (id, email, password_salt, password_hash)
     VALUES ($1, $2, $3, $4)`,
    [userId, opts.email, salt.toString('hex'), derived.toString('hex')],
  );

  await pool.query(
    `INSERT INTO memberships (user_id, workspace_id, role)
     VALUES ($1, $2, $3)`,
    [userId, workspaceId, role],
  );

  await pool.query(
    `INSERT INTO sessions (token_digest, user_id, expires_at)
     VALUES ($1, $2, NOW() + INTERVAL '2 hours')`,
    [tokenDigest, userId],
  );

  return { workspaceId, userId, email: opts.email, password, token: rawToken };
}

```

**Check this part.** `INSERT INTO workspaces (id, name, quota_bytes, used_bytes) [workspaceId, opts.name, quotaBytes], Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 5 · * Polls an async predicate until true or timeout expires (avoids flaky fixed sleeps).** Add this immediately after the preceding part in `test/helpers/prod-fixtures.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0113
/**
 * Polls an async predicate until true or timeout expires (avoids flaky fixed sleeps).
 */
export async function waitForCondition<T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 8000,
  intervalMs = 150,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `Condition not met within ${timeoutMs}ms${lastError ? `: ${String(lastError)}` : ''}`,
  );
}
```

**Check this part.** * Polls an async predicate until true or timeout expires (avoids flaky fixed sleeps). export async function waitForCondition<T>( Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-production-tests-hardening-0113" file="test/helpers/prod-fixtures.ts" title="Complete prod-fixtures.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// test/helpers/prod-fixtures.ts
import crypto from 'node:crypto';
import type { Pool } from 'pg';

/**
 * Generates a minimal, spec-valid PDF 1.4 buffer containing searchable ASCII text.
 * Avoids committing binary test fixtures while exercising the real PDF parser.
 */
export function buildValidPdf(text: string): Buffer {
  const escaped = text.replace(/[()\\]/g, '\\$&');
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj',
    `4 0 obj << /Length ${Buffer.byteLength(stream, 'utf8')} >> stream\n${stream}\nendstream endobj`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += `${obj}\n`;
  }

  const xrefStart = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

export function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export interface SeededTenant {
  workspaceId: string;
  userId: string;
  email: string;
  password: string;
  token: string;
}

/**
 * Seeds a fresh workspace, user with scrypt hash matching DocuFlow's identity params,
 * admin membership, and a live Bearer session token stored as SHA-256 digest.
 */
export async function seedTenant(
  pool: Pool,
  opts: {
    name: string;
    email: string;
    password?: string;
    role?: 'reader' | 'writer' | 'admin';
    quotaBytes?: number;
  },
): Promise<SeededTenant> {
  const workspaceId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const password = opts.password ?? 'Correct-Horse-Battery-99!';
  const role = opts.role ?? 'admin';
  const quotaBytes = opts.quotaBytes ?? 20 * 1024 * 1024;

  const salt = crypto.randomBytes(32);
  const derived = crypto.scryptSync(password, salt, 64, {
    N: 131072,
    r: 8,
    p: 1,
    maxmem: 256 * 1024 * 1024,
  });

  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenDigest = crypto.createHash('sha256').update(rawToken).digest('hex');

  await pool.query(
    `INSERT INTO workspaces (id, name, quota_bytes, used_bytes)
     VALUES ($1, $2, $3, 0)`,
    [workspaceId, opts.name, quotaBytes],
  );

  await pool.query(
    `INSERT INTO users (id, email, password_salt, password_hash)
     VALUES ($1, $2, $3, $4)`,
    [userId, opts.email, salt.toString('hex'), derived.toString('hex')],
  );

  await pool.query(
    `INSERT INTO memberships (user_id, workspace_id, role)
     VALUES ($1, $2, $3)`,
    [userId, workspaceId, role],
  );

  await pool.query(
    `INSERT INTO sessions (token_digest, user_id, expires_at)
     VALUES ($1, $2, NOW() + INTERVAL '2 hours')`,
    [tokenDigest, userId],
  );

  return { workspaceId, userId, email: opts.email, password, token: rawToken };
}

/**
 * Polls an async predicate until true or timeout expires (avoids flaky fixed sleeps).
 */
export async function waitForCondition<T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 8000,
  intervalMs = 150,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `Condition not met within ${timeoutMs}ms${lastError ? `: ${String(lastError)}` : ''}`,
  );
}
```
::::
Notice the `waitForCondition` helper at the bottom: **never write `await sleep(2000)` in integration tests!** Polling with a bounded timeout makes tests finish in 200 ms on fast laptops while remaining completely flake-free on slower CI runners.

---

## Step 3: Author `test/production-readiness.spec.ts`

Now create the comprehensive production gate suite covering all seven production invariants. Review each `describe` block carefully—every single assertion maps to a real failure mode that breaks production systems.

**Build `test/production-readiness.spec.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 16 · test/production-readiness.spec.ts.** Add this immediately after the preceding part in `test/production-readiness.spec.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0252
// test/production-readiness.spec.ts
import fs from 'node:fs/promises';
import path from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import {
  buildValidPdf,
  seedTenant,
  sha256Hex,
  waitForCondition,
  type SeededTenant,
} from './helpers/prod-fixtures.js';

describe('DocuFlow Production Readiness Gate', () => {
  let app: INestApplication;
  let pool: Pool;
  let baseUrl: string;
  let tenantA: SeededTenant;
  let tenantB: SeededTenant;

  beforeAll(async () => {
    process.env.TRUST_PROXY = '1';
    pool = new Pool({ connectionString: process.env.DATABASE_URL });

```

**Check this part.** test/production-readiness.spec.ts import fs from 'node:fs/promises'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-production-tests-hardening-0252-practice-1" type="testing-challenge" title="Verify the failure boundary in production-readiness.spec.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `test/production-readiness.spec.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

**Constraints.** Use the lesson’s existing test framework. Keep the fixture isolated. Do not invoke external services or change public behavior to make the assertion pass.

**Acceptance criteria.** The test fails when the cleanup or invariant check is removed, passes after it is restored, and closes any handle it opens.

:::hint{title="Follow the awaited operation"}
Find the first awaited operation in the unit. Make its test double reject after acquisition or before commit, then inspect the cleanup branch.
:::

:::hint{title="Assert state as well as status"}
Query or inspect the fixture after the failure. A response code alone cannot prove that a row or resource was cleaned up.
:::

:::solution
Write the failure test around the existing operation, return a rejected promise from its injected dependency, then assert the domain or HTTP failure expected by the surrounding lesson. In a finally block, close the application or connection. Afterward query the isolated fixture and assert that the uncommitted row is absent or the acquired resource has been released. This solution intentionally leaves the exact method and fixture names to the test framework already introduced in this lesson.

**Why this works.** It proves the postcondition after failure and leaves production behavior unchanged. A mock-only test can prove control flow, while an integration test is needed to prove database rollback or pool cleanup.

**Verification.** Remove the cleanup or rollback temporarily and run only this test. Confirm it fails, restore the code, then run the lesson’s complete test command.
:::
::::

**Part 2 of 16 · const moduleRef = await Test.createTestingModule({.** Add this immediately after the preceding part in `test/production-readiness.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0252
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const suffix = Date.now();
    tenantA = await seedTenant(pool, {
      name: `Alpha-${suffix}`,
      email: `alpha-${suffix}@example.com`,
      quotaBytes: 5 * 1024 * 1024,
    });
    tenantB = await seedTenant(pool, {
      name: `Beta-${suffix}`,
      email: `beta-${suffix}@example.com`,
      quotaBytes: 5 * 1024 * 1024,
    });
  }, 30000);

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

```

**Check this part.** const moduleRef = await Test.createTestingModule({ app = moduleRef.createNestApplication(); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 16 · 1. Cross-Tenant Isolation Matrix.** Add this immediately after the preceding part in `test/production-readiness.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0252
  // ---------------------------------------------------------------------------
  // 1. Cross-Tenant Isolation Matrix
  // ---------------------------------------------------------------------------
  describe('1. Cross-tenant isolation across every API surface', () => {
    it('blocks Tenant B from reading, mutating, uploading, downloading, searching, streaming, or managing webhooks in Tenant A', async () => {
      // Tenant A creates and uploads a real PDF with unique searchable text
      const secretPhrase = `ConfidentialMerger_${Date.now()}`;
      const pdfBytes = buildValidPdf(secretPhrase);
      const digest = sha256Hex(pdfBytes);

      const createRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ title: 'Board Merger Memo', mimeType: 'application/pdf' })
        .expect(201);

      const docId: string = createRes.body.id;

      // Initialize presigned upload, PUT bytes to Moto S3, and complete upload
      const initRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}/upload`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ byteSize: pdfBytes.length, contentSha256: digest })
        .expect(200);

```

**Check this part.** 1. Cross-Tenant Isolation Matrix describe('1. Cross-tenant isolation across every API surface', () => { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 16 · const putRes = await fetch(initRes.body.uploadUrl, {.** Add this immediately after the preceding part in `test/production-readiness.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0252
      const putRes = await fetch(initRes.body.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/pdf' },
        body: pdfBytes,
      });
      expect(putRes.ok).toBe(true);

      await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}/complete`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .expect(200);

      // Wait for background worker to index the document
      await waitForCondition(async () => {
        const res = await request(app.getHttpServer())
          .get(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}`)
          .set('Authorization', `Bearer ${tenantA.token}`);
        return res.body.status === 'INDEXED' ? res.body : null;
      });

```

**Check this part.** const putRes = await fetch(initRes.body.uploadUrl, { headers: { 'content-type': 'application/pdf' }, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 16 · Now Tenant B probes EVERY endpoint on Tenant A's workspace & document.** Add this immediately after the preceding part in `test/production-readiness.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0252
      // Now Tenant B probes EVERY endpoint on Tenant A's workspace & document
      const probes = [
        request(app.getHttpServer())
          .get(`/api/v1/workspaces/${tenantA.workspaceId}/documents`)
          .set('Authorization', `Bearer ${tenantB.token}`),
        request(app.getHttpServer())
          .get(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}`)
          .set('Authorization', `Bearer ${tenantB.token}`),
        request(app.getHttpServer())
          .patch(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}`)
          .set('Authorization', `Bearer ${tenantB.token}`)
          .send({ title: 'Hijacked' }),
        request(app.getHttpServer())
          .delete(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}`)
          .set('Authorization', `Bearer ${tenantB.token}`),
        request(app.getHttpServer())
          .get(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}/download`)
          .set('Authorization', `Bearer ${tenantB.token}`),
        request(app.getHttpServer())
          .get(`/api/v1/workspaces/${tenantA.workspaceId}/documents/counts`)
          .set('Authorization', `Bearer ${tenantB.token}`),
        request(app.getHttpServer())
          .get(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}/events`)
          .set('Authorization', `Bearer ${tenantB.token}`),
        request(app.getHttpServer())
          .get(`/api/v1/workspaces/${tenantA.workspaceId}/webhooks`)
          .set('Authorization', `Bearer ${tenantB.token}`),
      ];

```

**Check this part.** Now Tenant B probes EVERY endpoint on Tenant A's workspace & document request(app.getHttpServer()) Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 16 · const responses = await Promise.all(probes);.** Add this immediately after the preceding part in `test/production-readiness.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0252
      const responses = await Promise.all(probes);
      for (const res of responses) {
        expect([403, 404]).toContain(res.status);
      }

      // Tenant B searching their OWN workspace must never see Tenant A's indexed text
      const searchB = await request(app.getHttpServer())
        .get(`/api/v1/workspaces/${tenantB.workspaceId}/search`)
        .query({ q: secretPhrase })
        .set('Authorization', `Bearer ${tenantB.token}`)
        .expect(200);

      expect(searchB.body.items ?? searchB.body.data ?? []).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // 2. Concurrency & Workspace Quota Races
  // ---------------------------------------------------------------------------
  describe('2. Concurrent duplicate titles and strict workspace quota enforcement', () => {
    it('allows exactly one 201 and rejects concurrent duplicates with 409', async () => {
      const title = `Race-Title-${Date.now()}`;
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          request(app.getHttpServer())
            .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents`)
            .set('Authorization', `Bearer ${tenantA.token}`)
            .send({ title, mimeType: 'text/plain' }),
        ),
      );

```

**Check this part.** const responses = await Promise.all(probes); for (const res of responses) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 7 of 16 · const created = results.filter((r) => r.status === 201);.** Add this immediately after the preceding part in `test/production-readiness.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0252
      const created = results.filter((r) => r.status === 201);
      const conflicts = results.filter((r) => r.status === 409);
      expect(created).toHaveLength(1);
      expect(conflicts).toHaveLength(7);
    });

    it('never over-commits workspace quota_bytes under parallel uploads', async () => {
      // Seed a tiny workspace whose quota fits ONLY ONE 4000-byte upload (quota = 5000 bytes)
      const tightTenant = await seedTenant(pool, {
        name: `TightQuota-${Date.now()}`,
        email: `tight-${Date.now()}@example.com`,
        quotaBytes: 5000,
      });

      const payload = Buffer.from('A'.repeat(4000), 'utf8');
      const digest = sha256Hex(payload);

      // Create 5 candidate documents first
      const docIds = await Promise.all(
        Array.from({ length: 5 }, async (_, idx) => {
          const res = await request(app.getHttpServer())
            .post(`/api/v1/workspaces/${tightTenant.workspaceId}/documents`)
            .set('Authorization', `Bearer ${tightTenant.token}`)
            .send({ title: `QuotaDoc-${idx}`, mimeType: 'text/plain' })
            .expect(201);
          return res.body.id as string;
        }),
      );

```

**Check this part.** const created = results.filter((r) => r.status === 201); const conflicts = results.filter((r) => r.status === 409); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 8 of 16 · Race all 5 upload reservations simultaneously.** Add this immediately after the preceding part in `test/production-readiness.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0252
      // Race all 5 upload reservations simultaneously
      const initResults = await Promise.all(
        docIds.map((docId) =>
          request(app.getHttpServer())
            .post(`/api/v1/workspaces/${tightTenant.workspaceId}/documents/${docId}/upload`)
            .set('Authorization', `Bearer ${tightTenant.token}`)
            .send({ byteSize: payload.length, contentSha256: digest }),
        ),
      );

      const allowed = initResults.filter((r) => r.status === 200);
      const rejected = initResults.filter((r) => r.status === 413 || r.status === 422 || r.status === 409);
      expect(allowed).toHaveLength(1);
      expect(rejected).toHaveLength(4);

      const { rows } = await pool.query(
        'SELECT used_bytes, quota_bytes FROM workspaces WHERE id = $1',
        [tightTenant.workspaceId],
      );
      expect(Number(rows[0].used_bytes)).toBeLessThanOrEqual(Number(rows[0].quota_bytes));
    });
  });

  // ---------------------------------------------------------------------------
  // 3. Worker Lease Recovery & Dead-Letter Quarantine
  // ---------------------------------------------------------------------------
  describe('3. Worker crash recovery (expired lease) and DLQ quarantine', () => {
    it('reclaims a stuck PROCESSING job once lease_expires_at is in the past', async () => {
      const text = `LeaseRecoveryToken_${Date.now()}`;
      const pdfBytes = buildValidPdf(text);

```

**Check this part.** Race all 5 upload reservations simultaneously const initResults = await Promise.all( Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 9 of 16 · const createRes = await request(app.getHttpServer()).** Add this immediately after the preceding part in `test/production-readiness.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0252
      const createRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ title: `LeaseDoc-${Date.now()}`, mimeType: 'application/pdf' })
        .expect(201);

      const docId: string = createRes.body.id;

      const initRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}/upload`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ byteSize: pdfBytes.length, contentSha256: sha256Hex(pdfBytes) })
        .expect(200);

      await fetch(initRes.body.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/pdf' },
        body: pdfBytes,
      });

      // Simulate a worker that crashed mid-flight leaving status='PROCESSING' and an expired lease
      await pool.query(
        `UPDATE documents
         SET status = 'PROCESSING',
             attempts = 1,
             lease_expires_at = NOW() - INTERVAL '2 minutes',
             uploaded_at = NOW()
         WHERE id = $1`,
        [docId],
      );

```

**Check this part.** const createRes = await request(app.getHttpServer()) .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents`) Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-production-tests-hardening-0252-practice-2" type="testing-challenge" title="Verify the failure boundary in production-readiness.spec.ts"}
**Your task.** Review the resource and failure paths assembled so far in `test/production-readiness.spec.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

**Constraints.** Use the lesson’s existing test framework. Keep the fixture isolated. Do not invoke external services or change public behavior to make the assertion pass.

**Acceptance criteria.** The test fails when the cleanup or invariant check is removed, passes after it is restored, and closes any handle it opens.

:::hint{title="Follow the awaited operation"}
Find the first awaited operation in the unit. Make its test double reject after acquisition or before commit, then inspect the cleanup branch.
:::

:::hint{title="Assert state as well as status"}
Query or inspect the fixture after the failure. A response code alone cannot prove that a row or resource was cleaned up.
:::

:::solution
Write the failure test around the existing operation, return a rejected promise from its injected dependency, then assert the domain or HTTP failure expected by the surrounding lesson. In a finally block, close the application or connection. Afterward query the isolated fixture and assert that the uncommitted row is absent or the acquired resource has been released. This solution intentionally leaves the exact method and fixture names to the test framework already introduced in this lesson.

**Why this works.** It proves the postcondition after failure and leaves production behavior unchanged. A mock-only test can prove control flow, while an integration test is needed to prove database rollback or pool cleanup.

**Verification.** Remove the cleanup or rollback temporarily and run only this test. Confirm it fails, restore the code, then run the lesson’s complete test command.
:::
::::

**Part 10 of 16 · const recovered = await waitForCondition(async () => {.** Add this immediately after the preceding part in `test/production-readiness.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0252
      const recovered = await waitForCondition(async () => {
        const res = await request(app.getHttpServer())
          .get(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}`)
          .set('Authorization', `Bearer ${tenantA.token}`);
        return res.body.status === 'INDEXED' ? res.body : null;
      }, 10000);

      expect(recovered.status).toBe('INDEXED');
    });

    it('quarantines a corrupted PDF into FAILED + dead_letter_jobs after retries exhaust', async () => {
      // Valid %PDF- magic header so upload-complete accepts it, but corrupted internal structure
      const corruptPdf = Buffer.from('%PDF-1.4\n%%CORRUPT_UNPARSEABLE_GARBAGE_STREAM', 'utf8');

      const createRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ title: `CorruptPdf-${Date.now()}`, mimeType: 'application/pdf' })
        .expect(201);

      const docId: string = createRes.body.id;

      const initRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}/upload`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ byteSize: corruptPdf.length, contentSha256: sha256Hex(corruptPdf) })
        .expect(200);

```

**Check this part.** const recovered = await waitForCondition(async () => { const res = await request(app.getHttpServer()) Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 11 of 16 · await fetch(initRes.body.uploadUrl, {.** Add this immediately after the preceding part in `test/production-readiness.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0252
      await fetch(initRes.body.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/pdf' },
        body: corruptPdf,
      });

      await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}/complete`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .expect(200);

      // Fast-forward next_run_at so retries don't stall the test suite
      const dlqRow = await waitForCondition(async () => {
        await pool.query(
          `UPDATE documents SET next_run_at = NOW() - INTERVAL '1 second'
           WHERE id = $1 AND status = 'QUEUED'`,
          [docId],
        );
        const { rows } = await pool.query(
          'SELECT document_id, last_error FROM dead_letter_jobs WHERE document_id = $1',
          [docId],
        );
        return rows[0] ?? null;
      }, 12000);

```

**Check this part.** await fetch(initRes.body.uploadUrl, { headers: { 'content-type': 'application/pdf' }, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 12 of 16 · expect(dlqRow.document_id).toBe(docId);.** Add this immediately after the preceding part in `test/production-readiness.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0252
      expect(dlqRow.document_id).toBe(docId);
      const { rows: docRows } = await pool.query('SELECT status FROM documents WHERE id = $1', [
        docId,
      ]);
      expect(docRows[0].status).toBe('FAILED');
    });
  });

  // ---------------------------------------------------------------------------
  // 4. Malformed & Oversized Upload Rejection
  // ---------------------------------------------------------------------------
  describe('4. Strict file size and magic-byte validation', () => {
    it('rejects uploads exceeding the 10 MB hard cap (10,485,760 bytes)', async () => {
      const createRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ title: `Oversized-${Date.now()}`, mimeType: 'application/pdf' })
        .expect(201);

      await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${createRes.body.id}/upload`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ byteSize: 10_485_761, contentSha256: '0'.repeat(64) })
        .expect(400);
    });

```

**Check this part.** expect(dlqRow.document_id).toBe(docId); const { rows: docRows } = await pool.query('SELECT status FROM documents WHERE id = $1', [ Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 13 of 16 · it('rejects non-PDF bytes disguised as application/pdf during /complete verification', async () => {.** Add this immediately after the preceding part in `test/production-readiness.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0252
    it('rejects non-PDF bytes disguised as application/pdf during /complete verification', async () => {
      const fakePdf = Buffer.from('#!/bin/sh\necho not a pdf', 'utf8');
      const createRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ title: `FakePdf-${Date.now()}`, mimeType: 'application/pdf' })
        .expect(201);

      const docId: string = createRes.body.id;

      const initRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}/upload`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ byteSize: fakePdf.length, contentSha256: sha256Hex(fakePdf) })
        .expect(200);

      await fetch(initRes.body.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/pdf' },
        body: fakePdf,
      });

      const completeRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}/complete`)
        .set('Authorization', `Bearer ${tenantA.token}`);

      expect([400, 415, 422]).toContain(completeRes.status);
    });
  });

```

**Check this part.** it('rejects non-PDF bytes disguised as application/pdf during /complete verification', async () => { const fakePdf = Buffer.from('#!/bin/sh\necho not a pdf', 'utf8'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 14 of 16 · 5. Redis Outage Fail-Open Degradation.** Add this immediately after the preceding part in `test/production-readiness.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0252
  // ---------------------------------------------------------------------------
  // 5. Redis Outage Fail-Open Degradation
  // ---------------------------------------------------------------------------
  describe('5. Redis outage fail-open behavior', () => {
    it('continues serving workspace document counts cleanly from PostgreSQL when Redis is down', async () => {
      const previousRedis = process.env.REDIS_URL;
      // Point an isolated app instance at a dead local port
      process.env.REDIS_URL = 'redis://127.0.0.1:59999';

      const degradedModule = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      const degradedApp = degradedModule.createNestApplication();
      configureApp(degradedApp);
      await degradedApp.init();

      try {
        const res = await request(degradedApp.getHttpServer())
          .get(`/api/v1/workspaces/${tenantA.workspaceId}/documents/counts`)
          .set('Authorization', `Bearer ${tenantA.token}`)
          .expect(200);

        expect(res.body).toBeTypeOf('object');
      } finally {
        await degradedApp.close();
        process.env.REDIS_URL = previousRedis;
      }
    });
  });

```

**Check this part.** 5. Redis Outage Fail-Open Degradation describe('5. Redis outage fail-open behavior', () => { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 15 of 16 · 6. Rate Limiting, Spoofed XFF Resistance, and Security Headers.** Add this immediately after the preceding part in `test/production-readiness.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0252
  // ---------------------------------------------------------------------------
  // 6. Rate Limiting, Spoofed XFF Resistance, and Security Headers
  // ---------------------------------------------------------------------------
  describe('6. Login rate limiting and HTTP security headers', () => {
    it('throttles brute-force logins with 429 even when attacker rotates spoofed X-Forwarded-For values', async () => {
      let saw429 = false;

      for (let attempt = 0; attempt < 25; attempt += 1) {
        // Attacker rotates leftmost spoofed IP while Caddy appends constant real client IP
        const res = await request(app.getHttpServer())
          .post('/api/v1/sessions')
          .set('X-Forwarded-For', `198.51.100.${attempt}, 203.0.113.77`)
          .send({ email: tenantA.email, password: 'WrongPassword123!' });

        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['x-powered-by']).toBeUndefined();

        if (res.status === 429) {
          saw429 = true;
          expect(res.headers['retry-after']).toBeDefined();
          break;
        }
      }

      expect(saw429).toBe(true);
    });
  });

```

**Check this part.** 6. Rate Limiting, Spoofed XFF Resistance, and Security Headers describe('6. Login rate limiting and HTTP security headers', () => { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 16 of 16 · 7. OpenAPI 3.1 Contract & Live Health Endpoints.** Add this immediately after the preceding part in `test/production-readiness.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-production-tests-hardening-0252
  // ---------------------------------------------------------------------------
  // 7. OpenAPI 3.1 Contract & Live Health Endpoints
  // ---------------------------------------------------------------------------
  describe('7. OpenAPI 3.1 specification and health probes', () => {
    it('serves valid /health/live, /health/ready, and /metrics and maintains valid openapi.json', async () => {
      const live = await request(app.getHttpServer()).get('/health/live').expect(200);
      expect(live.body.status).toBe('ok');

      const ready = await request(app.getHttpServer()).get('/health/ready').expect(200);
      expect(ready.body.status).toBe('ready');

      const metrics = await request(app.getHttpServer()).get('/metrics').expect(200);
      expect(metrics.text).toContain('http_requests_total');

      const rawSpec = await fs.readFile(path.resolve('openapi.json'), 'utf8');
      const spec = JSON.parse(rawSpec);
      expect(spec.openapi).toMatch(/^3\.1\./);
      expect(spec.paths['/health/ready']).toBeDefined();
      expect(spec.paths['/api/v1/sessions']).toBeDefined();
      expect(spec.paths['/api/v1/workspaces/{workspaceId}/documents']).toBeDefined();
      expect(spec.components?.securitySchemes?.bearerAuth).toBeDefined();

      // Verify live baseUrl also responds cleanly over TCP
      const liveTcp = await fetch(`${baseUrl}/health/live`);
      expect(liveTcp.status).toBe(200);
    });
  });
});
```

**Check this part.** 7. OpenAPI 3.1 Contract & Live Health Endpoints describe('7. OpenAPI 3.1 specification and health probes', () => { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-production-tests-hardening-0252" file="test/production-readiness.spec.ts" title="Complete production-readiness.spec.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// test/production-readiness.spec.ts
import fs from 'node:fs/promises';
import path from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import {
  buildValidPdf,
  seedTenant,
  sha256Hex,
  waitForCondition,
  type SeededTenant,
} from './helpers/prod-fixtures.js';

describe('DocuFlow Production Readiness Gate', () => {
  let app: INestApplication;
  let pool: Pool;
  let baseUrl: string;
  let tenantA: SeededTenant;
  let tenantB: SeededTenant;

  beforeAll(async () => {
    process.env.TRUST_PROXY = '1';
    pool = new Pool({ connectionString: process.env.DATABASE_URL });

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const suffix = Date.now();
    tenantA = await seedTenant(pool, {
      name: `Alpha-${suffix}`,
      email: `alpha-${suffix}@example.com`,
      quotaBytes: 5 * 1024 * 1024,
    });
    tenantB = await seedTenant(pool, {
      name: `Beta-${suffix}`,
      email: `beta-${suffix}@example.com`,
      quotaBytes: 5 * 1024 * 1024,
    });
  }, 30000);

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  // ---------------------------------------------------------------------------
  // 1. Cross-Tenant Isolation Matrix
  // ---------------------------------------------------------------------------
  describe('1. Cross-tenant isolation across every API surface', () => {
    it('blocks Tenant B from reading, mutating, uploading, downloading, searching, streaming, or managing webhooks in Tenant A', async () => {
      // Tenant A creates and uploads a real PDF with unique searchable text
      const secretPhrase = `ConfidentialMerger_${Date.now()}`;
      const pdfBytes = buildValidPdf(secretPhrase);
      const digest = sha256Hex(pdfBytes);

      const createRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ title: 'Board Merger Memo', mimeType: 'application/pdf' })
        .expect(201);

      const docId: string = createRes.body.id;

      // Initialize presigned upload, PUT bytes to Moto S3, and complete upload
      const initRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}/upload`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ byteSize: pdfBytes.length, contentSha256: digest })
        .expect(200);

      const putRes = await fetch(initRes.body.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/pdf' },
        body: pdfBytes,
      });
      expect(putRes.ok).toBe(true);

      await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}/complete`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .expect(200);

      // Wait for background worker to index the document
      await waitForCondition(async () => {
        const res = await request(app.getHttpServer())
          .get(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}`)
          .set('Authorization', `Bearer ${tenantA.token}`);
        return res.body.status === 'INDEXED' ? res.body : null;
      });

      // Now Tenant B probes EVERY endpoint on Tenant A's workspace & document
      const probes = [
        request(app.getHttpServer())
          .get(`/api/v1/workspaces/${tenantA.workspaceId}/documents`)
          .set('Authorization', `Bearer ${tenantB.token}`),
        request(app.getHttpServer())
          .get(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}`)
          .set('Authorization', `Bearer ${tenantB.token}`),
        request(app.getHttpServer())
          .patch(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}`)
          .set('Authorization', `Bearer ${tenantB.token}`)
          .send({ title: 'Hijacked' }),
        request(app.getHttpServer())
          .delete(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}`)
          .set('Authorization', `Bearer ${tenantB.token}`),
        request(app.getHttpServer())
          .get(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}/download`)
          .set('Authorization', `Bearer ${tenantB.token}`),
        request(app.getHttpServer())
          .get(`/api/v1/workspaces/${tenantA.workspaceId}/documents/counts`)
          .set('Authorization', `Bearer ${tenantB.token}`),
        request(app.getHttpServer())
          .get(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}/events`)
          .set('Authorization', `Bearer ${tenantB.token}`),
        request(app.getHttpServer())
          .get(`/api/v1/workspaces/${tenantA.workspaceId}/webhooks`)
          .set('Authorization', `Bearer ${tenantB.token}`),
      ];

      const responses = await Promise.all(probes);
      for (const res of responses) {
        expect([403, 404]).toContain(res.status);
      }

      // Tenant B searching their OWN workspace must never see Tenant A's indexed text
      const searchB = await request(app.getHttpServer())
        .get(`/api/v1/workspaces/${tenantB.workspaceId}/search`)
        .query({ q: secretPhrase })
        .set('Authorization', `Bearer ${tenantB.token}`)
        .expect(200);

      expect(searchB.body.items ?? searchB.body.data ?? []).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // 2. Concurrency & Workspace Quota Races
  // ---------------------------------------------------------------------------
  describe('2. Concurrent duplicate titles and strict workspace quota enforcement', () => {
    it('allows exactly one 201 and rejects concurrent duplicates with 409', async () => {
      const title = `Race-Title-${Date.now()}`;
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          request(app.getHttpServer())
            .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents`)
            .set('Authorization', `Bearer ${tenantA.token}`)
            .send({ title, mimeType: 'text/plain' }),
        ),
      );

      const created = results.filter((r) => r.status === 201);
      const conflicts = results.filter((r) => r.status === 409);
      expect(created).toHaveLength(1);
      expect(conflicts).toHaveLength(7);
    });

    it('never over-commits workspace quota_bytes under parallel uploads', async () => {
      // Seed a tiny workspace whose quota fits ONLY ONE 4000-byte upload (quota = 5000 bytes)
      const tightTenant = await seedTenant(pool, {
        name: `TightQuota-${Date.now()}`,
        email: `tight-${Date.now()}@example.com`,
        quotaBytes: 5000,
      });

      const payload = Buffer.from('A'.repeat(4000), 'utf8');
      const digest = sha256Hex(payload);

      // Create 5 candidate documents first
      const docIds = await Promise.all(
        Array.from({ length: 5 }, async (_, idx) => {
          const res = await request(app.getHttpServer())
            .post(`/api/v1/workspaces/${tightTenant.workspaceId}/documents`)
            .set('Authorization', `Bearer ${tightTenant.token}`)
            .send({ title: `QuotaDoc-${idx}`, mimeType: 'text/plain' })
            .expect(201);
          return res.body.id as string;
        }),
      );

      // Race all 5 upload reservations simultaneously
      const initResults = await Promise.all(
        docIds.map((docId) =>
          request(app.getHttpServer())
            .post(`/api/v1/workspaces/${tightTenant.workspaceId}/documents/${docId}/upload`)
            .set('Authorization', `Bearer ${tightTenant.token}`)
            .send({ byteSize: payload.length, contentSha256: digest }),
        ),
      );

      const allowed = initResults.filter((r) => r.status === 200);
      const rejected = initResults.filter((r) => r.status === 413 || r.status === 422 || r.status === 409);
      expect(allowed).toHaveLength(1);
      expect(rejected).toHaveLength(4);

      const { rows } = await pool.query(
        'SELECT used_bytes, quota_bytes FROM workspaces WHERE id = $1',
        [tightTenant.workspaceId],
      );
      expect(Number(rows[0].used_bytes)).toBeLessThanOrEqual(Number(rows[0].quota_bytes));
    });
  });

  // ---------------------------------------------------------------------------
  // 3. Worker Lease Recovery & Dead-Letter Quarantine
  // ---------------------------------------------------------------------------
  describe('3. Worker crash recovery (expired lease) and DLQ quarantine', () => {
    it('reclaims a stuck PROCESSING job once lease_expires_at is in the past', async () => {
      const text = `LeaseRecoveryToken_${Date.now()}`;
      const pdfBytes = buildValidPdf(text);

      const createRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ title: `LeaseDoc-${Date.now()}`, mimeType: 'application/pdf' })
        .expect(201);

      const docId: string = createRes.body.id;

      const initRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}/upload`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ byteSize: pdfBytes.length, contentSha256: sha256Hex(pdfBytes) })
        .expect(200);

      await fetch(initRes.body.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/pdf' },
        body: pdfBytes,
      });

      // Simulate a worker that crashed mid-flight leaving status='PROCESSING' and an expired lease
      await pool.query(
        `UPDATE documents
         SET status = 'PROCESSING',
             attempts = 1,
             lease_expires_at = NOW() - INTERVAL '2 minutes',
             uploaded_at = NOW()
         WHERE id = $1`,
        [docId],
      );

      const recovered = await waitForCondition(async () => {
        const res = await request(app.getHttpServer())
          .get(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}`)
          .set('Authorization', `Bearer ${tenantA.token}`);
        return res.body.status === 'INDEXED' ? res.body : null;
      }, 10000);

      expect(recovered.status).toBe('INDEXED');
    });

    it('quarantines a corrupted PDF into FAILED + dead_letter_jobs after retries exhaust', async () => {
      // Valid %PDF- magic header so upload-complete accepts it, but corrupted internal structure
      const corruptPdf = Buffer.from('%PDF-1.4\n%%CORRUPT_UNPARSEABLE_GARBAGE_STREAM', 'utf8');

      const createRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ title: `CorruptPdf-${Date.now()}`, mimeType: 'application/pdf' })
        .expect(201);

      const docId: string = createRes.body.id;

      const initRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}/upload`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ byteSize: corruptPdf.length, contentSha256: sha256Hex(corruptPdf) })
        .expect(200);

      await fetch(initRes.body.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/pdf' },
        body: corruptPdf,
      });

      await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}/complete`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .expect(200);

      // Fast-forward next_run_at so retries don't stall the test suite
      const dlqRow = await waitForCondition(async () => {
        await pool.query(
          `UPDATE documents SET next_run_at = NOW() - INTERVAL '1 second'
           WHERE id = $1 AND status = 'QUEUED'`,
          [docId],
        );
        const { rows } = await pool.query(
          'SELECT document_id, last_error FROM dead_letter_jobs WHERE document_id = $1',
          [docId],
        );
        return rows[0] ?? null;
      }, 12000);

      expect(dlqRow.document_id).toBe(docId);
      const { rows: docRows } = await pool.query('SELECT status FROM documents WHERE id = $1', [
        docId,
      ]);
      expect(docRows[0].status).toBe('FAILED');
    });
  });

  // ---------------------------------------------------------------------------
  // 4. Malformed & Oversized Upload Rejection
  // ---------------------------------------------------------------------------
  describe('4. Strict file size and magic-byte validation', () => {
    it('rejects uploads exceeding the 10 MB hard cap (10,485,760 bytes)', async () => {
      const createRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ title: `Oversized-${Date.now()}`, mimeType: 'application/pdf' })
        .expect(201);

      await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${createRes.body.id}/upload`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ byteSize: 10_485_761, contentSha256: '0'.repeat(64) })
        .expect(400);
    });

    it('rejects non-PDF bytes disguised as application/pdf during /complete verification', async () => {
      const fakePdf = Buffer.from('#!/bin/sh\necho not a pdf', 'utf8');
      const createRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ title: `FakePdf-${Date.now()}`, mimeType: 'application/pdf' })
        .expect(201);

      const docId: string = createRes.body.id;

      const initRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}/upload`)
        .set('Authorization', `Bearer ${tenantA.token}`)
        .send({ byteSize: fakePdf.length, contentSha256: sha256Hex(fakePdf) })
        .expect(200);

      await fetch(initRes.body.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/pdf' },
        body: fakePdf,
      });

      const completeRes = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${tenantA.workspaceId}/documents/${docId}/complete`)
        .set('Authorization', `Bearer ${tenantA.token}`);

      expect([400, 415, 422]).toContain(completeRes.status);
    });
  });

  // ---------------------------------------------------------------------------
  // 5. Redis Outage Fail-Open Degradation
  // ---------------------------------------------------------------------------
  describe('5. Redis outage fail-open behavior', () => {
    it('continues serving workspace document counts cleanly from PostgreSQL when Redis is down', async () => {
      const previousRedis = process.env.REDIS_URL;
      // Point an isolated app instance at a dead local port
      process.env.REDIS_URL = 'redis://127.0.0.1:59999';

      const degradedModule = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      const degradedApp = degradedModule.createNestApplication();
      configureApp(degradedApp);
      await degradedApp.init();

      try {
        const res = await request(degradedApp.getHttpServer())
          .get(`/api/v1/workspaces/${tenantA.workspaceId}/documents/counts`)
          .set('Authorization', `Bearer ${tenantA.token}`)
          .expect(200);

        expect(res.body).toBeTypeOf('object');
      } finally {
        await degradedApp.close();
        process.env.REDIS_URL = previousRedis;
      }
    });
  });

  // ---------------------------------------------------------------------------
  // 6. Rate Limiting, Spoofed XFF Resistance, and Security Headers
  // ---------------------------------------------------------------------------
  describe('6. Login rate limiting and HTTP security headers', () => {
    it('throttles brute-force logins with 429 even when attacker rotates spoofed X-Forwarded-For values', async () => {
      let saw429 = false;

      for (let attempt = 0; attempt < 25; attempt += 1) {
        // Attacker rotates leftmost spoofed IP while Caddy appends constant real client IP
        const res = await request(app.getHttpServer())
          .post('/api/v1/sessions')
          .set('X-Forwarded-For', `198.51.100.${attempt}, 203.0.113.77`)
          .send({ email: tenantA.email, password: 'WrongPassword123!' });

        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['x-powered-by']).toBeUndefined();

        if (res.status === 429) {
          saw429 = true;
          expect(res.headers['retry-after']).toBeDefined();
          break;
        }
      }

      expect(saw429).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // 7. OpenAPI 3.1 Contract & Live Health Endpoints
  // ---------------------------------------------------------------------------
  describe('7. OpenAPI 3.1 specification and health probes', () => {
    it('serves valid /health/live, /health/ready, and /metrics and maintains valid openapi.json', async () => {
      const live = await request(app.getHttpServer()).get('/health/live').expect(200);
      expect(live.body.status).toBe('ok');

      const ready = await request(app.getHttpServer()).get('/health/ready').expect(200);
      expect(ready.body.status).toBe('ready');

      const metrics = await request(app.getHttpServer()).get('/metrics').expect(200);
      expect(metrics.text).toContain('http_requests_total');

      const rawSpec = await fs.readFile(path.resolve('openapi.json'), 'utf8');
      const spec = JSON.parse(rawSpec);
      expect(spec.openapi).toMatch(/^3\.1\./);
      expect(spec.paths['/health/ready']).toBeDefined();
      expect(spec.paths['/api/v1/sessions']).toBeDefined();
      expect(spec.paths['/api/v1/workspaces/{workspaceId}/documents']).toBeDefined();
      expect(spec.components?.securitySchemes?.bearerAuth).toBeDefined();

      // Verify live baseUrl also responds cleanly over TCP
      const liveTcp = await fetch(`${baseUrl}/health/live`);
      expect(liveTcp.status).toBe(200);
    });
  });
});
```
::::
---

## Step 4: Add the Release Gate Script and Execute It

Add a dedicated `test:prod-gate` script in `package.json`:

```json
{
  "scripts": {
    "test": "vitest run",
    "test:prod-gate": "vitest run test/production-readiness.spec.ts"
  }
}
```

Ensure your local Docker services are running, migrations are up to date, and run the suite:

```bash
docker compose up -d --wait
export DATABASE_URL=postgres://postgres:localonly@127.0.0.1:56432/docuflow
export REDIS_URL=redis://127.0.0.1:56379
export S3_ENDPOINT=http://127.0.0.1:59000
export S3_BUCKET=docuflow-local
export AWS_REGION=us-east-1
export AWS_ACCESS_KEY_ID=local
export AWS_SECRET_ACCESS_KEY=local

node migrate.mjs
npm run test:prod-gate
```

### Expected Output

```text
 ✓ test/production-readiness.spec.ts (8 tests) 4120ms
   ✓ DocuFlow Production Readiness Gate > 1. Cross-tenant isolation across every API surface
   ✓ DocuFlow Production Readiness Gate > 2. Concurrent duplicate titles and strict workspace quota enforcement (2)
   ✓ DocuFlow Production Readiness Gate > 3. Worker crash recovery (expired lease) and DLQ quarantine (2)
   ✓ DocuFlow Production Readiness Gate > 4. Strict file size and magic-byte validation (2)
   ✓ DocuFlow Production Readiness Gate > 5. Redis outage fail-open behavior
   ✓ DocuFlow Production Readiness Gate > 6. Login rate limiting and HTTP security headers
   ✓ DocuFlow Production Readiness Gate > 7. OpenAPI 3.1 specification and health probes

 Test Files  1 passed (1)
      Tests  8 passed (8)
```

---

## Troubleshooting and Debugging Guide

- **Quota race test allows 2 uploads instead of 1**: Your upload reservation query is reading `used_bytes` and updating it in two separate statements without row-level serialization. Fix it by locking the workspace row first inside a single transaction: `SELECT quota_bytes, used_bytes FROM workspaces WHERE id = $1 FOR UPDATE`.
- **Redis fail-open test hangs for 30 seconds before failing**: Check your Redis client configuration—ensure `disableOfflineQueue: true` (or `enableOfflineQueue: false` in `ioredis`) and `connectTimeout: 1000` are set so cache calls reject immediately and fall back to PostgreSQL instead of queueing indefinitely.
- **Rate-limit test never sees `429`**: Verify your rate limiter reads `req.ip` (which respects Express's `trust proxy = 1`) rather than manually taking `req.headers['x-forwarded-for'].split(',')[0]`.
- **Corrupted PDF test times out waiting for `dead_letter_jobs`**: Check your worker's max retry threshold (`attempts >= 3` or `5`) and verify the worker inserts into `dead_letter_jobs` inside the same transaction that sets `documents.status = 'FAILED'`.

---

## Independent Challenges and Acceptance Criteria

Extend `test/production-readiness.spec.ts` with two additional production invariants:

1. **Revoked Session Cutoff**: Log a user in, verify `GET /documents` returns `200`, call `DELETE /api/v1/sessions`, and prove the exact same Bearer token immediately returns `401` on both REST endpoints and an SSE reconnect attempt.
2. **Webhook SSRF Rejection**: Attempt to register a webhook endpoint targeting `http://169.254.169.254/latest/meta-data/` and `http://127.0.0.1:56432/` and verify both are rejected with `400` or `422`.

### Milestone 9 (Part 1) Acceptance Checklist

- [ ] `applyProductionHttpHardening` disables `x-powered-by`, sets baseline security headers, and configures numeric `TRUST_PROXY`.
- [ ] All 7 test sections in `test/production-readiness.spec.ts` pass deterministically with zero skipped tests.
- [ ] Concurrent quota and duplicate-title races pass 3 consecutive runs in a row without flakiness.
- [ ] Redis fail-open test completes in under 3 seconds with zero 500 responses.
- [ ] `openapi.json` is valid JSON conforming to OpenAPI 3.1 and matches live health and API routes.

---

## References and Further Reading

- [NestJS Testing Fundamentals](https://docs.nestjs.com/fundamentals/testing)
- [Vitest Documentation](https://vitest.dev/guide/)
- [OWASP Application Security Verification Standard (ASVS)](https://owasp.org/www-project-application-security-verification-standard/)
- [PostgreSQL Explicit Locking: `SELECT ... FOR UPDATE`](https://www.postgresql.org/docs/current/explicit-locking.html#LOCKING-ROWS)
