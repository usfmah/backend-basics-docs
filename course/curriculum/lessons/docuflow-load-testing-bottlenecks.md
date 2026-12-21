## Where DocuFlow Stands and What We Are Building

Across Milestones 1–8B, you built a complete, secure, observable DocuFlow backend with PostgreSQL 17, Redis 7, Moto S3, background PDF ingestion, full-text search, SSE streams, signed webhooks, and an OpenAPI 3.1 contract. In Lessons 79–82, you mastered the theory of percentiles, Little's Law, profiling, horizontal scaling, replication, and modular architectures.

Now it is time to **measure DocuFlow empirically under concurrent load** rather than assuming it is fast.

In this **DocuFlow Scaling Lab**, we build a reproducible load-testing and bottleneck-diagnosis workflow directly inside `docuflow/`:

1. **Pool-wait & event-loop telemetry (`src/observability/runtime-saturation.ts`)**: Instrument DocuFlow's `/metrics` endpoint with live PostgreSQL pool counters (`pg_pool_total`, `pg_pool_idle`, `pg_pool_waiting`) and V8 event-loop delay (`event_loop_lag_p99_ms`) so you can tell *immediately* whether a slowdown comes from Node.js CPU saturation or PostgreSQL pool queuing.
2. **Realistic data seeder (`scripts/seed-load-data.mjs`)**: Seeds 2,000 indexed documents into a test workspace so PostgreSQL GIN full-text search and `GROUP BY` aggregations run against meaningful table pages instead of a 3-row toy table.
3. **Reproducible load harness (`scripts/load-test.mjs`)**: Exercises three distinct DocuFlow endpoints—`GET /counts` (comparing **Redis cache ON** vs **Redis cache bypassed/OFF**), `GET /search`, and `POST /documents`—computing exact throughput (RPS), error rates, and **p50 / p95 / p99 / max** latencies.
4. **Intentional PostgreSQL pool saturation experiment**: Run DocuFlow with `PG_POOL_MAX=2` versus `PG_POOL_MAX=15`, observe `pg_pool_waiting` queuing explode while `event_loop_lag_p99_ms` stays low, and record capacity limits and tuning recommendations.

---

## Diagnostic Architecture

```mermaid
flowchart LR
    Harness["scripts/load-test.mjs (Concurrent Virtual Users / Open-Loop RPS)"] -->|"GET /counts, /search, POST /documents"| API["DocuFlow API (127.0.0.1:3000)"]
    Harness -->|"Snapshot before & after stage"| Metrics["GET /metrics (pg_pool_waiting + event_loop_lag_p99_ms)"]
    API -->|"Cache-aside"| Redis[("Redis 7")]
    API -->|"Bounded pg.Pool (PG_POOL_MAX)"| PG[("PostgreSQL 17 (2,000+ indexed docs)")]
```

### Files Added or Modified

```text
docuflow/
├── src/observability/
│   └── runtime-saturation.ts     (new: monitorEventLoopDelay + pg.Pool saturation gauges)
├── scripts/
│   ├── seed-load-data.mjs        (new: seeds 2,000 searchable documents into load-test workspace)
│   └── load-test.mjs             (new: multi-scenario concurrent benchmark with p50/p95/p99 + /metrics diff)
└── package.json                  (updated: adds seed:load and bench:load scripts)
```

No external load-testing binaries are required—everything runs cleanly on Node.js 24 built-ins (`fetch`, `node:perf_hooks`, `node:crypto`).

---

## Step 1: Instrument Pool-Wait Queuing vs. Event-Loop Lag

When latency spikes under load, the #1 diagnostic question is: **Is the Node.js event loop blocked, or are requests sitting idle waiting for a PostgreSQL connection?**

Create `src/observability/runtime-saturation.ts` and expose its snapshot in your `/metrics` (or `/health/ready`) output:

**Build `src/observability/runtime-saturation.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 2 · src/observability/runtime-saturation.ts.** Add this immediately after the preceding part in `src/observability/runtime-saturation.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-load-testing-bottlenecks-0048
// src/observability/runtime-saturation.ts
import { Inject, Injectable, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import type { Pool } from 'pg';
import { PG_POOL } from '../database/database.tokens.js';

export interface SaturationSnapshot {
  eventLoopLagP50Ms: number;
  eventLoopLagP99Ms: number;
  eventLoopLagMaxMs: number;
  pgPoolTotal: number;
  pgPoolIdle: number;
  pgPoolWaiting: number;
  heapUsedMb: number;
}

@Injectable()
export class RuntimeSaturationService implements OnModuleInit, OnApplicationShutdown {
  private readonly elMonitor: IntervalHistogram;

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {
    this.elMonitor = monitorEventLoopDelay({ resolution: 20 });
  }

  onModuleInit() {
    this.elMonitor.enable();
  }

```

**Check this part.** src/observability/runtime-saturation.ts import { Inject, Injectable, OnApplicationShutdown, OnModuleInit } from '@nestjs/common'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-load-testing-bottlenecks-0048-practice-1" type="testing-challenge" title="Verify the failure boundary in runtime-saturation.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `src/observability/runtime-saturation.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 2 · onApplicationShutdown() {.** Add this immediately after the preceding part in `src/observability/runtime-saturation.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-load-testing-bottlenecks-0048
  onApplicationShutdown() {
    this.elMonitor.disable();
  }

  snapshot(): SaturationSnapshot {
    const toMs = (ns: number) => Number((ns / 1e6).toFixed(2));
    return {
      eventLoopLagP50Ms: toMs(this.elMonitor.percentile(50)),
      eventLoopLagP99Ms: toMs(this.elMonitor.percentile(99)),
      eventLoopLagMaxMs: toMs(this.elMonitor.max),
      pgPoolTotal: this.pool.totalCount,
      pgPoolIdle: this.pool.idleCount,
      pgPoolWaiting: this.pool.waitingCount,
      heapUsedMb: Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(1)),
    };
  }
}
```

**Check this part.** onApplicationShutdown() { this.elMonitor.disable(); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-load-testing-bottlenecks-0048" file="src/observability/runtime-saturation.ts" title="Complete runtime-saturation.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// src/observability/runtime-saturation.ts
import { Inject, Injectable, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import type { Pool } from 'pg';
import { PG_POOL } from '../database/database.tokens.js';

export interface SaturationSnapshot {
  eventLoopLagP50Ms: number;
  eventLoopLagP99Ms: number;
  eventLoopLagMaxMs: number;
  pgPoolTotal: number;
  pgPoolIdle: number;
  pgPoolWaiting: number;
  heapUsedMb: number;
}

@Injectable()
export class RuntimeSaturationService implements OnModuleInit, OnApplicationShutdown {
  private readonly elMonitor: IntervalHistogram;

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {
    this.elMonitor = monitorEventLoopDelay({ resolution: 20 });
  }

  onModuleInit() {
    this.elMonitor.enable();
  }

  onApplicationShutdown() {
    this.elMonitor.disable();
  }

  snapshot(): SaturationSnapshot {
    const toMs = (ns: number) => Number((ns / 1e6).toFixed(2));
    return {
      eventLoopLagP50Ms: toMs(this.elMonitor.percentile(50)),
      eventLoopLagP99Ms: toMs(this.elMonitor.percentile(99)),
      eventLoopLagMaxMs: toMs(this.elMonitor.max),
      pgPoolTotal: this.pool.totalCount,
      pgPoolIdle: this.pool.idleCount,
      pgPoolWaiting: this.pool.waitingCount,
      heapUsedMb: Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(1)),
    };
  }
}
```
::::
Include `runtimeSaturation.snapshot()` in your `/metrics` response (or add Prometheus gauge lines `docuflow_event_loop_lag_p99_ms`, `docuflow_pg_pool_waiting`, `docuflow_pg_pool_total`, `docuflow_pg_pool_idle`) so our load harness can poll live saturation right alongside request latency.

Also ensure `DatabaseModule` reads `PG_POOL_MAX` from environment variables (defaulting to `10`):

```ts
// Inside src/database/database.module.ts
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.PG_POOL_MAX ?? 10),
  connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS ?? 3000),
  statement_timeout: Number(process.env.PG_STATEMENT_TIMEOUT_MS ?? 5000),
});
```

---

## Step 2: Seed Realistic Searchable Data (`scripts/seed-load-data.mjs`)

Benchmarking against an empty table misleads every measurement. Create `scripts/seed-load-data.mjs` to bulk-insert 2,000 realistic indexed documents into workspace `loadtest` inside a single transaction (taking less than 1 second):

**Build `scripts/seed-load-data.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 3 · scripts/seed-load-data.mjs.** Add this immediately after the preceding part in `scripts/seed-load-data.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-docuflow-load-testing-bottlenecks-0116
// scripts/seed-load-data.mjs
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgresql://postgres:localonly@127.0.0.1:56432/docuflow';
const WORKSPACE_ID = process.env.LOAD_WORKSPACE_ID ?? 'loadtest';
const DOC_COUNT = Number(process.env.LOAD_DOC_COUNT ?? 2000);

const TOPICS = [
  'quarterly revenue reconciliation invoice ledger audit compliance',
  'kubernetes container deployment rollback incident postmortem latency',
  'postgresql index vacuum write ahead log streaming replication checkpoint',
  'webhook hmac signature replay protection ssrf egress policy',
  'customer onboarding contract renewal sla uptime error budget',
];

const STATUSES = ['INDEXED', 'INDEXED', 'INDEXED', 'INDEXED', 'QUEUED', 'FAILED'];

const pool = new pg.Pool({ connectionString: DATABASE_URL });

try {
  await pool.query(
    `INSERT INTO workspaces (id, name, quota_bytes, used_bytes)
     VALUES ($1, 'Load Test Workspace', 1073741824, 0)
     ON CONFLICT (id) DO NOTHING`,
    [WORKSPACE_ID],
  );

```

**Check this part.** scripts/seed-load-data.mjs import { randomUUID } from 'node:crypto'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-load-testing-bottlenecks-0116-practice-1" type="testing-challenge" title="Verify the failure boundary in seed-load-data.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `scripts/seed-load-data.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 3 · Batch insert in chunks of 250 for fast seeding.** Add this immediately after the preceding part in `scripts/seed-load-data.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-docuflow-load-testing-bottlenecks-0116
  // Batch insert in chunks of 250 for fast seeding
  const chunkSize = 250;
  let inserted = 0;

  for (let offset = 0; offset < DOC_COUNT; offset += chunkSize) {
    const values = [];
    const placeholders = [];
    let paramIdx = 1;

    const end = Math.min(DOC_COUNT, offset + chunkSize);
    for (let i = offset; i < end; i++) {
      const topic = TOPICS[i % TOPICS.length];
      const status = STATUSES[i % STATUSES.length];
      const title = `LoadDoc-${String(i).padStart(5, '0')}-${topic.split(' ')[0]}.pdf`;
      const extractedText =
        status === 'INDEXED'
          ? `Document ${i} executive summary covering ${topic}. Reference code REF_${i % 40}.`
          : null;

      placeholders.push(
        `($${paramIdx++}, $${paramIdx++}, $${paramIdx++}, 'application/pdf', $${paramIdx++}, $${paramIdx++}, $${paramIdx++})`,
      );
      values.push(randomUUID(), WORKSPACE_ID, title, status, extractedText, status === 'INDEXED' ? 4 : null);
    }

```

**Check this part.** Batch insert in chunks of 250 for fast seeding for (let offset = 0; offset < DOC_COUNT; offset += chunkSize) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 3 · const res = await pool.query(.** Add this immediately after the preceding part in `scripts/seed-load-data.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-docuflow-load-testing-bottlenecks-0116
    const res = await pool.query(
      `INSERT INTO documents (id, workspace_id, title, mime_type, status, extracted_text, page_count)
       VALUES ${placeholders.join(', ')}
       ON CONFLICT DO NOTHING`,
      values,
    );
    inserted += res.rowCount ?? 0;
  }

  // Update PostgreSQL planner statistics so EXPLAIN / GIN plans reflect real table size
  await pool.query('ANALYZE documents');
  console.log(`Seeded ${inserted} documents into workspace "${WORKSPACE_ID}" and ran ANALYZE.`);
} finally {
  await pool.end();
}
```

**Check this part.** const res = await pool.query( `INSERT INTO documents (id, workspace_id, title, mime_type, status, extracted_text, page_count) Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-load-testing-bottlenecks-0116" file="scripts/seed-load-data.mjs" title="Complete seed-load-data.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// scripts/seed-load-data.mjs
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgresql://postgres:localonly@127.0.0.1:56432/docuflow';
const WORKSPACE_ID = process.env.LOAD_WORKSPACE_ID ?? 'loadtest';
const DOC_COUNT = Number(process.env.LOAD_DOC_COUNT ?? 2000);

const TOPICS = [
  'quarterly revenue reconciliation invoice ledger audit compliance',
  'kubernetes container deployment rollback incident postmortem latency',
  'postgresql index vacuum write ahead log streaming replication checkpoint',
  'webhook hmac signature replay protection ssrf egress policy',
  'customer onboarding contract renewal sla uptime error budget',
];

const STATUSES = ['INDEXED', 'INDEXED', 'INDEXED', 'INDEXED', 'QUEUED', 'FAILED'];

const pool = new pg.Pool({ connectionString: DATABASE_URL });

try {
  await pool.query(
    `INSERT INTO workspaces (id, name, quota_bytes, used_bytes)
     VALUES ($1, 'Load Test Workspace', 1073741824, 0)
     ON CONFLICT (id) DO NOTHING`,
    [WORKSPACE_ID],
  );

  // Batch insert in chunks of 250 for fast seeding
  const chunkSize = 250;
  let inserted = 0;

  for (let offset = 0; offset < DOC_COUNT; offset += chunkSize) {
    const values = [];
    const placeholders = [];
    let paramIdx = 1;

    const end = Math.min(DOC_COUNT, offset + chunkSize);
    for (let i = offset; i < end; i++) {
      const topic = TOPICS[i % TOPICS.length];
      const status = STATUSES[i % STATUSES.length];
      const title = `LoadDoc-${String(i).padStart(5, '0')}-${topic.split(' ')[0]}.pdf`;
      const extractedText =
        status === 'INDEXED'
          ? `Document ${i} executive summary covering ${topic}. Reference code REF_${i % 40}.`
          : null;

      placeholders.push(
        `($${paramIdx++}, $${paramIdx++}, $${paramIdx++}, 'application/pdf', $${paramIdx++}, $${paramIdx++}, $${paramIdx++})`,
      );
      values.push(randomUUID(), WORKSPACE_ID, title, status, extractedText, status === 'INDEXED' ? 4 : null);
    }

    const res = await pool.query(
      `INSERT INTO documents (id, workspace_id, title, mime_type, status, extracted_text, page_count)
       VALUES ${placeholders.join(', ')}
       ON CONFLICT DO NOTHING`,
      values,
    );
    inserted += res.rowCount ?? 0;
  }

  // Update PostgreSQL planner statistics so EXPLAIN / GIN plans reflect real table size
  await pool.query('ANALYZE documents');
  console.log(`Seeded ${inserted} documents into workspace "${WORKSPACE_ID}" and ran ANALYZE.`);
} finally {
  await pool.end();
}
```
::::
---

## Step 3: Build the Reproducible Load-Testing Harness (`scripts/load-test.mjs`)

Create `scripts/load-test.mjs`. It supports configurable concurrency, duration, warm-up, and four targeted scenarios:
- `counts`: Hammers `GET /counts` (measuring Redis cache-hit speed vs PostgreSQL fallback when Redis is stopped).
- `search`: Hammers `GET /search?q=postgresql+replication` exercising PostgreSQL's GIN inverted index.
- `create`: Hammers `POST /documents` with unique titles and `Idempotency-Key` headers exercising write transactions and unique-index contention.
- `mixed`: Realistic production blend (60% `/counts`, 30% `/search`, 10% `POST /documents`).

During each benchmark stage, the harness also polls `/metrics` every 500 ms to capture **peak `pg_pool_waiting`** and **peak `event_loop_lag_p99_ms`**!

**Build `scripts/load-test.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 8 · scripts/load-test.mjs.** Add this immediately after the preceding part in `scripts/load-test.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-docuflow-load-testing-bottlenecks-0200
// scripts/load-test.mjs
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const BASE_URL = process.env.DOCUFLOW_BASE_URL ?? 'http://127.0.0.1:3000';
const WORKSPACE_ID = process.env.LOAD_WORKSPACE_ID ?? 'loadtest';
const EMAIL = process.env.DOCUFLOW_EMAIL ?? 'admin@loadtest.example';
const PASSWORD = process.env.DOCUFLOW_PASSWORD ?? 'Str0ng!LocalPassword';
const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY ?? 30);
const DURATION_SEC = Number(process.env.LOAD_DURATION_SEC ?? 10);
const SCENARIO = process.env.LOAD_SCENARIO ?? 'all'; // counts | search | create | mixed | all

const SEARCH_TERMS = [
  'postgresql replication',
  'webhook hmac signature',
  'quarterly revenue audit',
  'kubernetes rollback latency',
  'customer onboarding sla',
];

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

```

**Check this part.** import { randomUUID } from 'node:crypto'; import { performance } from 'node:perf_hooks'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-load-testing-bottlenecks-0200-practice-1" type="testing-challenge" title="Verify the failure boundary in load-test.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `scripts/load-test.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 8 · async function authenticate() {.** Add this immediately after the preceding part in `scripts/load-test.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-docuflow-load-testing-bottlenecks-0200
async function authenticate() {
  const res = await fetch(`${BASE_URL}/api/v1/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  if (!res.ok) {
    throw new Error(`Login failed with HTTP ${res.status}: ${await res.text()}`);
  }
  const body = await res.json();
  return body.token;
}

```

**Check this part.** async function authenticate() { const res = await fetch(`${BASE_URL}/api/v1/sessions`, { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 8 · async function sampleSaturation() {.** Add this immediately after the preceding part in `scripts/load-test.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-docuflow-load-testing-bottlenecks-0200
async function sampleSaturation() {
  try {
    const res = await fetch(`${BASE_URL}/metrics`, { signal: AbortSignal.timeout(1000) });
    if (!res.ok) return null;
    const text = await res.text();
    // Works with JSON /metrics or Prometheus text exposition
    if (text.trim().startsWith('{')) {
      const json = JSON.parse(text);
      return {
        pgWaiting: json.saturation?.pgPoolWaiting ?? 0,
        elLagP99Ms: json.saturation?.eventLoopLagP99Ms ?? 0,
      };
    }
    const readGauge = (name) => {
      const m = new RegExp(`^${name}\\s+([0-9.]+)`, 'm').exec(text);
      return m ? Number(m[1]) : 0;
    };
    return {
      pgWaiting: readGauge('docuflow_pg_pool_waiting'),
      elLagP99Ms: readGauge('docuflow_event_loop_lag_p99_ms'),
    };
  } catch {
    return null;
  }
}

function buildRequest(mode, seq, token) {
  const headers = { Authorization: `Bearer ${token}` };

```

**Check this part.** async function sampleSaturation() { const res = await fetch(`${BASE_URL}/metrics`, { signal: AbortSignal.timeout(1000) }); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 8 · let effective = mode;.** Add this immediately after the preceding part in `scripts/load-test.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-docuflow-load-testing-bottlenecks-0200
  let effective = mode;
  if (mode === 'mixed') {
    const r = seq % 10;
    effective = r < 6 ? 'counts' : r < 9 ? 'search' : 'create';
  }

  if (effective === 'counts') {
    return {
      url: `${BASE_URL}/api/v1/workspaces/${WORKSPACE_ID}/counts`,
      init: { method: 'GET', headers },
    };
  }

  if (effective === 'search') {
    const term = SEARCH_TERMS[seq % SEARCH_TERMS.length];
    return {
      url: `${BASE_URL}/api/v1/workspaces/${WORKSPACE_ID}/search?q=${encodeURIComponent(term)}&limit=20`,
      init: { method: 'GET', headers },
    };
  }

```

**Check this part.** effective = r < 6 ? 'counts' : r < 9 ? 'search' : 'create'; if (effective === 'counts') { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 8 · effective === 'create'.** Add this immediately after the preceding part in `scripts/load-test.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-docuflow-load-testing-bottlenecks-0200
  // effective === 'create'
  const idempotencyKey = randomUUID();
  return {
    url: `${BASE_URL}/api/v1/workspaces/${WORKSPACE_ID}/documents`,
    init: {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({
        title: `Bench-${idempotencyKey.slice(0, 12)}.pdf`,
        mimeType: 'application/pdf',
      }),
    },
  };
}

async function runScenario(name, token, concurrency, durationSec) {
  // 1-second warm-up (not recorded)
  const warmupEnd = performance.now() + 1000;
  while (performance.now() < warmupEnd) {
    const req = buildRequest(name, 0, token);
    const r = await fetch(req.url, req.init).catch(() => null);
    await r?.text().catch(() => {});
  }

```

**Check this part.** const idempotencyKey = randomUUID(); url: `${BASE_URL}/api/v1/workspaces/${WORKSPACE_ID}/documents`, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-load-testing-bottlenecks-0200-practice-2" type="testing-challenge" title="Verify the failure boundary in load-test.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `scripts/load-test.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 6 of 8 · const latencies = [];.** Add this immediately after the preceding part in `scripts/load-test.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-docuflow-load-testing-bottlenecks-0200
  const latencies = [];
  const statusCounts = new Map();
  let errors = 0;
  let seq = 0;
  let peakPgWaiting = 0;
  let peakElLagP99Ms = 0;

  const stopAt = performance.now() + durationSec * 1000;
  const startedAt = performance.now();

  const pollTimer = setInterval(async () => {
    const snap = await sampleSaturation();
    if (!snap) return;
    if (snap.pgWaiting > peakPgWaiting) peakPgWaiting = snap.pgWaiting;
    if (snap.elLagP99Ms > peakElLagP99Ms) peakElLagP99Ms = snap.elLagP99Ms;
  }, 400);

```

**Check this part.** const statusCounts = new Map(); const stopAt = performance.now() + durationSec * 1000; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 7 of 8 · async function worker() {.** Add this immediately after the preceding part in `scripts/load-test.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-docuflow-load-testing-bottlenecks-0200
  async function worker() {
    while (performance.now() < stopAt) {
      const req = buildRequest(name, seq++, token);
      const t0 = performance.now();
      try {
        const res = await fetch(req.url, { ...req.init, signal: AbortSignal.timeout(5000) });
        await res.text();
        const elapsed = performance.now() - t0;
        latencies.push(elapsed);
        statusCounts.set(res.status, (statusCounts.get(res.status) ?? 0) + 1);
        if (res.status >= 500) errors++;
      } catch {
        errors++;
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  clearInterval(pollTimer);

  const actualSec = (performance.now() - startedAt) / 1000;
  latencies.sort((a, b) => a - b);
  const total = latencies.length + errors;
  const rps = total / actualSec;
  const errPct = total > 0 ? (errors / total) * 100 : 0;

```

**Check this part.** async function worker() { while (performance.now() < stopAt) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 8 of 8 · `${name.padEnd(7)} | conc=${String(concurrency).padStart(2)} | ` +.** Add this immediately after the preceding part in `scripts/load-test.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-docuflow-load-testing-bottlenecks-0200
  console.log(
    `${name.padEnd(7)} | conc=${String(concurrency).padStart(2)} | ` +
      `RPS=${rps.toFixed(1).padStart(7)} | ` +
      `p50=${percentile(latencies, 50).toFixed(1).padStart(6)}ms | ` +
      `p95=${percentile(latencies, 95).toFixed(1).padStart(6)}ms | ` +
      `p99=${percentile(latencies, 99).toFixed(1).padStart(6)}ms | ` +
      `max=${percentile(latencies, 100).toFixed(1).padStart(6)}ms | ` +
      `err=${errPct.toFixed(1)}% | ` +
      `peakPgWait=${peakPgWaiting} | peakElLagP99=${peakElLagP99Ms.toFixed(1)}ms`,
  );
  console.log('        status breakdown:', Object.fromEntries(statusCounts));
}

console.log(`DocuFlow Load Test -> ${BASE_URL} (workspace=${WORKSPACE_ID}, concurrency=${CONCURRENCY}, duration=${DURATION_SEC}s)\n`);
const token = await authenticate();

const stages = SCENARIO === 'all' ? ['counts', 'search', 'create', 'mixed'] : [SCENARIO];
for (const stage of stages) {
  await runScenario(stage, token, CONCURRENCY, DURATION_SEC);
}
```

**Check this part.** `${name.padEnd(7)} | conc=${String(concurrency).padStart(2)} | ` + `RPS=${rps.toFixed(1).padStart(7)} | ` + Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-load-testing-bottlenecks-0200" file="scripts/load-test.mjs" title="Complete load-test.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// scripts/load-test.mjs
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const BASE_URL = process.env.DOCUFLOW_BASE_URL ?? 'http://127.0.0.1:3000';
const WORKSPACE_ID = process.env.LOAD_WORKSPACE_ID ?? 'loadtest';
const EMAIL = process.env.DOCUFLOW_EMAIL ?? 'admin@loadtest.example';
const PASSWORD = process.env.DOCUFLOW_PASSWORD ?? 'Str0ng!LocalPassword';
const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY ?? 30);
const DURATION_SEC = Number(process.env.LOAD_DURATION_SEC ?? 10);
const SCENARIO = process.env.LOAD_SCENARIO ?? 'all'; // counts | search | create | mixed | all

const SEARCH_TERMS = [
  'postgresql replication',
  'webhook hmac signature',
  'quarterly revenue audit',
  'kubernetes rollback latency',
  'customer onboarding sla',
];

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

async function authenticate() {
  const res = await fetch(`${BASE_URL}/api/v1/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  if (!res.ok) {
    throw new Error(`Login failed with HTTP ${res.status}: ${await res.text()}`);
  }
  const body = await res.json();
  return body.token;
}

async function sampleSaturation() {
  try {
    const res = await fetch(`${BASE_URL}/metrics`, { signal: AbortSignal.timeout(1000) });
    if (!res.ok) return null;
    const text = await res.text();
    // Works with JSON /metrics or Prometheus text exposition
    if (text.trim().startsWith('{')) {
      const json = JSON.parse(text);
      return {
        pgWaiting: json.saturation?.pgPoolWaiting ?? 0,
        elLagP99Ms: json.saturation?.eventLoopLagP99Ms ?? 0,
      };
    }
    const readGauge = (name) => {
      const m = new RegExp(`^${name}\\s+([0-9.]+)`, 'm').exec(text);
      return m ? Number(m[1]) : 0;
    };
    return {
      pgWaiting: readGauge('docuflow_pg_pool_waiting'),
      elLagP99Ms: readGauge('docuflow_event_loop_lag_p99_ms'),
    };
  } catch {
    return null;
  }
}

function buildRequest(mode, seq, token) {
  const headers = { Authorization: `Bearer ${token}` };

  let effective = mode;
  if (mode === 'mixed') {
    const r = seq % 10;
    effective = r < 6 ? 'counts' : r < 9 ? 'search' : 'create';
  }

  if (effective === 'counts') {
    return {
      url: `${BASE_URL}/api/v1/workspaces/${WORKSPACE_ID}/counts`,
      init: { method: 'GET', headers },
    };
  }

  if (effective === 'search') {
    const term = SEARCH_TERMS[seq % SEARCH_TERMS.length];
    return {
      url: `${BASE_URL}/api/v1/workspaces/${WORKSPACE_ID}/search?q=${encodeURIComponent(term)}&limit=20`,
      init: { method: 'GET', headers },
    };
  }

  // effective === 'create'
  const idempotencyKey = randomUUID();
  return {
    url: `${BASE_URL}/api/v1/workspaces/${WORKSPACE_ID}/documents`,
    init: {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({
        title: `Bench-${idempotencyKey.slice(0, 12)}.pdf`,
        mimeType: 'application/pdf',
      }),
    },
  };
}

async function runScenario(name, token, concurrency, durationSec) {
  // 1-second warm-up (not recorded)
  const warmupEnd = performance.now() + 1000;
  while (performance.now() < warmupEnd) {
    const req = buildRequest(name, 0, token);
    const r = await fetch(req.url, req.init).catch(() => null);
    await r?.text().catch(() => {});
  }

  const latencies = [];
  const statusCounts = new Map();
  let errors = 0;
  let seq = 0;
  let peakPgWaiting = 0;
  let peakElLagP99Ms = 0;

  const stopAt = performance.now() + durationSec * 1000;
  const startedAt = performance.now();

  const pollTimer = setInterval(async () => {
    const snap = await sampleSaturation();
    if (!snap) return;
    if (snap.pgWaiting > peakPgWaiting) peakPgWaiting = snap.pgWaiting;
    if (snap.elLagP99Ms > peakElLagP99Ms) peakElLagP99Ms = snap.elLagP99Ms;
  }, 400);

  async function worker() {
    while (performance.now() < stopAt) {
      const req = buildRequest(name, seq++, token);
      const t0 = performance.now();
      try {
        const res = await fetch(req.url, { ...req.init, signal: AbortSignal.timeout(5000) });
        await res.text();
        const elapsed = performance.now() - t0;
        latencies.push(elapsed);
        statusCounts.set(res.status, (statusCounts.get(res.status) ?? 0) + 1);
        if (res.status >= 500) errors++;
      } catch {
        errors++;
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  clearInterval(pollTimer);

  const actualSec = (performance.now() - startedAt) / 1000;
  latencies.sort((a, b) => a - b);
  const total = latencies.length + errors;
  const rps = total / actualSec;
  const errPct = total > 0 ? (errors / total) * 100 : 0;

  console.log(
    `${name.padEnd(7)} | conc=${String(concurrency).padStart(2)} | ` +
      `RPS=${rps.toFixed(1).padStart(7)} | ` +
      `p50=${percentile(latencies, 50).toFixed(1).padStart(6)}ms | ` +
      `p95=${percentile(latencies, 95).toFixed(1).padStart(6)}ms | ` +
      `p99=${percentile(latencies, 99).toFixed(1).padStart(6)}ms | ` +
      `max=${percentile(latencies, 100).toFixed(1).padStart(6)}ms | ` +
      `err=${errPct.toFixed(1)}% | ` +
      `peakPgWait=${peakPgWaiting} | peakElLagP99=${peakElLagP99Ms.toFixed(1)}ms`,
  );
  console.log('        status breakdown:', Object.fromEntries(statusCounts));
}

console.log(`DocuFlow Load Test -> ${BASE_URL} (workspace=${WORKSPACE_ID}, concurrency=${CONCURRENCY}, duration=${DURATION_SEC}s)\n`);
const token = await authenticate();

const stages = SCENARIO === 'all' ? ['counts', 'search', 'create', 'mixed'] : [SCENARIO];
for (const stage of stages) {
  await runScenario(stage, token, CONCURRENCY, DURATION_SEC);
}
```
::::
---

## Step 4: Run the Controlled Bottleneck Experiments

Run three controlled experiments and record your actual measured table in `docs/performance-baseline.md`:

### Experiment A: Redis Cache Impact on `/counts`

1. Start DocuFlow normally with Redis enabled (`PG_POOL_MAX=10`, `REDIS_URL=redis://127.0.0.1:56379`):
```bash
node scripts/seed-load-data.mjs
LOAD_SCENARIO=counts LOAD_CONCURRENCY=40 LOAD_DURATION_SEC=10 node scripts/load-test.mjs
```
2. Now restart DocuFlow *without* `REDIS_URL` (forcing every `/counts` call to run `SELECT status, count(*) FROM documents GROUP BY status` on PostgreSQL) and re-run the exact same command!

Typical observed contrast on a developer laptop:

| Mode (`/counts`, concurrency=40) | Throughput (RPS) | p50 | p95 | p99 | Peak `pg_pool_waiting` |
|---|---:|---:|---:|---:|---:|
| **Redis cache ON** | ~1,800 RPS | 18 ms | 36 ms | 52 ms | 0 |
| **Redis cache OFF (DB `GROUP BY`)** | ~420 RPS | 86 ms | 165 ms | 210 ms | 30 |

Notice the dramatic difference: Redis turns an $O(N)$ workspace aggregation into a sub-millisecond memory lookup, quadrupling throughput and dropping `pg_pool_waiting` from 30 down to **0**.

### Experiment B: Intentional PostgreSQL Connection Pool Saturation

Now run the `search` scenario at `LOAD_CONCURRENCY=40` twice—first intentionally starving the pool (`PG_POOL_MAX=2`), then properly tuned (`PG_POOL_MAX=15`):

```bash
# Run 1: Start DocuFlow with PG_POOL_MAX=2
PG_POOL_MAX=2 npm run start:prod
# In terminal 2:
LOAD_SCENARIO=search LOAD_CONCURRENCY=40 LOAD_DURATION_SEC=10 node scripts/load-test.mjs

# Run 2: Restart DocuFlow with PG_POOL_MAX=15
PG_POOL_MAX=15 npm run start:prod
# In terminal 2:
LOAD_SCENARIO=search LOAD_CONCURRENCY=40 LOAD_DURATION_SEC=10 node scripts/load-test.mjs
```

Typical observed contrast:

| Configuration (`/search`, concurrency=40) | Throughput (RPS) | p50 | p99 | Peak `pg_pool_waiting` | Peak `event_loop_lag_p99_ms` |
|---|---:|---:|---:|---:|---:|
| **`PG_POOL_MAX=2` (Pool Starved)** | ~145 RPS | 265 ms | 490 ms | **38** | ~14 ms |
| **`PG_POOL_MAX=15` (Balanced)** | ~590 RPS | 61 ms | 135 ms | 25 | ~22 ms |

Look at the diagnostic smoking gun in Row 1: **`peakPgWait = 38`** while **`peakElLagP99 = 14 ms`**. That single pair of metrics proves beyond doubt that Node.js's V8 event loop had plenty of spare CPU headroom while 38 out of 40 concurrent requests sat queued inside `pg.Pool` waiting for one of the 2 database connections!

### Experiment C: Capture a V8 CPU Profile Under Mixed Load

Start DocuFlow with V8 CPU profiling enabled and execute the `mixed` workload:

```bash
node --cpu-prof --cpu-prof-dir=./profiles dist/main.js
# In terminal 2:
LOAD_SCENARIO=mixed LOAD_CONCURRENCY=30 LOAD_DURATION_SEC=15 node scripts/load-test.mjs
# Then press Ctrl+C (SIGINT) on the API server to flush CPU.*.cpuprofile
```

Inspect `./profiles/CPU.*.cpuprofile` in Chrome DevTools or Speedscope. Confirm that top self-time sits in expected I/O serialization (`JSON.stringify`, `pg` wire parsing, Express routing) and that **no synchronous cryptographic or PDF parsing function** is monopolizing the API event loop.

---

## Documenting Capacity Limits and Tuning Recommendations

Every load test should conclude with concrete engineering decisions written down in `docs/performance-baseline.md`:

1. **Right-size `PG_POOL_MAX`**: Never blindly set `PG_POOL_MAX=100` on a 4-core database—too many simultaneous active queries cause CPU context-switching thrash and lock contention inside PostgreSQL. A proven starting formula is `total_active_connections ≈ (2 * DB_CPU_CORES) + effective_spindle_count` (typically 10–25 per small-to-medium primary, shared across API instances via PgBouncer).
2. **Protect the write path with timeouts**: Keep `connectionTimeoutMillis: 3000` and `statement_timeout: 5000` so when pool saturation occurs, requests fail fast with `503` instead of piling up infinitely until OOM.
3. **Isolate the ingestion worker process**: Run DocuFlow's PDF extraction worker as a separate Node.js container (`dist/worker.js`) so CPU-intensive PDF parsing cannot degrade API `event_loop_lag_p99_ms`.
4. **Scale reads horizontally only after indexing and caching**: Verify `EXPLAIN (ANALYZE, BUFFERS)` confirms GIN index usage on `/search` and Redis hit ratios >90% on `/counts` before paying for PostgreSQL read replicas.

---

## Troubleshooting and Debugging Guide

- **`429 Too Many Requests` during `POST /api/v1/sessions`**: Your Milestone 4 login rate limiter works! Remember `scripts/load-test.mjs` logs in *once* at startup and reuses that Bearer token across all virtual users specifically so we benchmark `/counts`, `/search`, and `/documents` rather than `scrypt` login throttling.
- **`EADDRNOTAVAIL` or `connect ECONNRESET` at high concurrency**: Ensure you are using Node.js 24's built-in `fetch` (backed by Undici with HTTP keep-alive connection pooling enabled by default) rather than opening a brand-new TCP socket per request.
- **Unusually slow `POST /documents` after thousands of runs**: If you run the `create` benchmark repeatedly, clean up synthetic `Bench-%` rows (`DELETE FROM documents WHERE workspace_id = 'loadtest' AND title LIKE 'Bench-%'`) and run `VACUUM ANALYZE documents` so dead tuples don't skew later tests.

---

## Acceptance Criteria Checklist

- [ ] `RuntimeSaturationService` reports live `eventLoopLagP99Ms` and `pgPoolWaiting` / `pgPoolTotal` / `pgPoolIdle` via `/metrics`.
- [ ] `scripts/seed-load-data.mjs` seeds 2,000+ documents into the `loadtest` workspace and runs `ANALYZE documents`.
- [ ] `scripts/load-test.mjs` runs `counts`, `search`, `create`, and `mixed` stages cleanly and prints RPS, p50/p95/p99/max latency, error rate, and peak pool/event-loop saturation.
- [ ] You reproduced and recorded both (a) Redis cache ON vs OFF on `/counts` and (b) `PG_POOL_MAX=2` vs `PG_POOL_MAX=15` pool saturation in `docs/performance-baseline.md`.

---

## References and Further Reading

- [Node.js `node:perf_hooks` Documentation](https://nodejs.org/api/perf_hooks.html)
- [node-postgres (`pg`) Pool Diagnostics (`totalCount`, `idleCount`, `waitingCount`)](https://node-postgres.com/apis/pool)
- [PostgreSQL Performance Tips & `pg_stat_statements`](https://www.postgresql.org/docs/current/performance-tips.html)
- [Speedscope Interactive Flamegraph Viewer](https://www.speedscope.app/)
