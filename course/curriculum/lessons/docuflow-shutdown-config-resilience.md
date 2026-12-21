## Where DocuFlow Stands and Milestone 8A Part 2 Goals

In [DocuFlow Milestone 8A: Structured Logs, Request Correlation, Metrics, and Readiness Probes](/lesson/docuflow-observability-health), you gave DocuFlow full visibility: `AsyncLocalStorage` request correlation, safe structured JSON logs, Prometheus `/metrics`, and separate `/health/live` and `/health/ready` endpoints.

Yet three critical reliability gaps still remain before DocuFlow can survive real production deployments without incident:

1. **Silent startup misconfiguration**: If `DATABASE_URL` is malformed, `BUCKET` is missing, `PORT` is invalid, or a weak placeholder secret is accidentally deployed with `NODE_ENV=production`, the server may still bind its listening port and crash only 20 minutes later on the first user request.
2. **Unbounded network and HTTP timeouts**: Node.js's default HTTP server timeouts and unconfigured S3/PostgreSQL clients can let slowloris clients, stalled database queries, or blackholed object-storage sockets exhaust server resources.
3. **Unordered shutdown on `SIGTERM`**: When Docker, Kubernetes, or `Ctrl+C` sends `SIGTERM` or `SIGINT`, DocuFlow must immediately flip `/health/ready` to `503`, drain in-flight HTTP requests, finish any active `IngestionWorkerService` tick cleanly, and only **then** close `DatabaseService` and `RedisCacheService`.

In **Milestone 8A, Part 2** (this lesson), you will close all three gaps:

1. Build `src/config/env.ts` to validate and freeze runtime configuration **before** NestJS binds any network socket (fail-fast startup).
2. Centralize HTTP server timeout hardening (`requestTimeout: 15_000`, `headersTimeout: 10_000`, `keepAliveTimeout: 65_000`), PostgreSQL pool timeouts (`connectionTimeoutMillis: 2_000`, `statement_timeout: 5_000`), and S3 client timeouts (`connectionTimeout: 2_000`, `requestTimeout: 4_000`).
3. Wire `app.enableShutdownHooks()` with deterministic shutdown orchestration across HTTP draining, `ShutdownStateService` (`/health/ready -> 503`), `IngestionWorkerService`, `DatabaseService`, and `RedisCacheService`.
4. Verify fail-fast configuration rejection, bounded PostgreSQL query cancellation, and deterministic shutdown draining in Vitest.

## Why This Milestone Matters (and Prerequisites)

Before coding, ensure you have completed:

- [Fault Tolerance, Error Classification, Timeouts, and Retry Storms](/lesson/fault-tolerance-timeouts-retries) (layered timeout budgets)
- [Liveness and Readiness Probes, Graceful Shutdown, SLIs, and SLOs](/lesson/health-checks-shutdown-slos) (`SIGTERM` drain sequence)
- [Failure Reproduction and Automated Reliability Testing](/lesson/failure-reproduction-reliability-testing) (deterministic fault testing)
- [DocuFlow Milestone 8A: Structured Logs, Request Correlation, Metrics, and Readiness Probes](/lesson/docuflow-observability-health)

## Expected Architecture and Shutdown Ordering

NestJS invokes lifecycle hooks during `app.close()` (triggered automatically on `SIGTERM`/`SIGINT` once `app.enableShutdownHooks()` is enabled) in a strict, well-defined order:

1. **`beforeApplicationShutdown(signal)`**: Runs *before* connections finish closing—ideal for flipping `ShutdownStateService` so `/health/ready` immediately returns `503` and stopping `IngestionWorkerService` from claiming new jobs while letting its active tick finish!
2. **HTTP Server `close()`**: NestJS closes the HTTP listening socket and drains active HTTP connections.
3. **`onApplicationShutdown(signal)`**: Runs *after* HTTP connections close—ideal for closing `DatabaseService` (`pool.end()`) and `RedisCacheService` (`redis.quit()`) safely with zero in-flight queries left!

```mermaid
flowchart TD
    BOOT["1. loadConfig(process.env) (Fail-Fast Before Bind)"] -->|"Valid"| APP["2. configureRuntime(app) (HTTP Timeouts + Shutdown Hooks)"]
    BOOT -->|"Invalid"| EXIT1["Exit Code 1 Immediately (Zero Socket Bind)"]
    APP --> RUN["3. Serving Traffic (PG: 2s/5s, S3: 2s/4s, Redis: 300ms)"]
    RUN -->|"SIGTERM / SIGINT"| PHASE1["4. beforeApplicationShutdown: /health/ready -> 503 & Drain Worker"]
    PHASE1 --> PHASE2["5. HTTP Server Close (Drain In-Flight HTTP)"]
    PHASE2 --> PHASE3["6. onApplicationShutdown: Close DatabaseService & RedisCacheService"]
    PHASE3 --> EXIT0["7. Clean Exit Code 0"]
```

Files you will create or update in `docuflow/`:

```text
docuflow/
├── src/
│   ├── config/
│   │   └── env.ts                         # Fail-fast configuration parser & validator
│   ├── runtime.ts                         # Shared NestJS HTTP timeouts & shutdown hooks setup
│   ├── main.ts                            # Calls loadConfig(), configureRuntime(app), listens
│   ├── observability/
│   │   ├── shutdown-state.service.ts      # Tracks draining state on beforeApplicationShutdown
│   │   └── observability.module.ts        # Exports ShutdownStateService
│   ├── health/
│   │   └── health.controller.ts           # Returns 503 on /health/ready while shutting down
│   ├── database/
│   │   └── database.service.ts            # connectionTimeoutMillis + statement_timeout + clean end()
│   ├── storage/
│   │   └── s3.client.ts                   # @smithy/node-http-handler bounded connect/socket timeouts
│   ├── cache/
│   │   └── redis-cache.service.ts         # disableOfflineQueue + clean quit() on shutdown
│   └── worker/
│       └── ingestion-worker.service.ts    # Stops polling & awaits active tick on beforeApplicationShutdown
└── test/
    └── reliability-shutdown.spec.ts       # Config validation, timeout & ordered shutdown tests
```

If you have not already installed `@smithy/node-http-handler` alongside `@aws-sdk/client-s3`, install it so you can configure explicit socket and connection timeouts on the S3 client:

```bash
npm install @smithy/node-http-handler@^4.0.0
```

## Step 1: Create `src/config/env.ts` (Fail-Fast Startup Validator)

Create `src/config/env.ts`. Every single environment variable is parsed, validated, and returned as a strongly typed `AppConfig` object **before** `NestFactory.create()` runs. Notice how production mode enforces stronger invariants—rejecting placeholder or short secrets and requiring HTTPS/non-local endpoints where appropriate.

```bash
mkdir -p src/config
```

**Build `src/config/env.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 9 · export type NodeEnv = 'development' | 'test' | 'production';.** Add this immediately after the preceding part in `src/config/env.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0086
export type NodeEnv = 'development' | 'test' | 'production';

export interface AppConfig {
  readonly nodeEnv: NodeEnv;
  readonly host: string;
  readonly port: number;
  readonly databaseUrl: string;
  readonly bucket: string;
  readonly s3Endpoint?: string;
  readonly s3Region: string;
  readonly redisUrl?: string;
  readonly sessionSecret: string;
  readonly httpRequestTimeoutMs: number;
  readonly httpHeadersTimeoutMs: number;
  readonly httpKeepAliveTimeoutMs: number;
  readonly dbPoolMax: number;
  readonly dbConnectTimeoutMs: number;
  readonly dbStatementTimeoutMs: number;
  readonly s3ConnectTimeoutMs: number;
  readonly s3RequestTimeoutMs: number;
}

const WEAK_SECRETS = new Set([
  'changeme',
  'secret',
  'dev-secret',
  'localonly',
  'password',
  'docuflow-dev-secret',
]);

```

**Check this part.** export type NodeEnv = 'development' | 'test' | 'production'; export interface AppConfig { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-shutdown-config-resilience-0086-practice-1" type="testing-challenge" title="Verify the failure boundary in env.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `src/config/env.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 9 · export class ConfigValidationError extends Error {.** Add this immediately after the preceding part in `src/config/env.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0086
export class ConfigValidationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: string[]) {
    super(`Invalid startup configuration:\n- ${issues.join('\n- ')}`);
    this.name = 'ConfigValidationError';
    this.issues = issues;
  }
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string,
  min: number,
  max: number,
  issues: string[],
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    issues.push(`${name} must be an integer between ${min} and ${max} (got "${raw}")`);
    return fallback;
  }
  return parsed;
}

```

**Check this part.** export class ConfigValidationError extends Error { readonly issues: readonly string[]; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 9 · function validateUrl(.** Add this immediately after the preceding part in `src/config/env.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0086
function validateUrl(
  raw: string | undefined,
  name: string,
  allowedProtocols: string[],
  issues: string[],
): string {
  if (!raw || raw.trim() === '') {
    issues.push(`${name} is required`);
    return '';
  }
  try {
    const parsed = new URL(raw);
    if (!allowedProtocols.includes(parsed.protocol)) {
      issues.push(
        `${name} must use one of [${allowedProtocols.join(', ')}] (got "${parsed.protocol}")`,
      );
    }
    return raw;
  } catch {
    issues.push(`${name} must be a valid URL`);
    return '';
  }
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): AppConfig {
  const issues: string[] = [];

```

**Check this part.** allowedProtocols: string[], if (!raw || raw.trim() === '') { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 9 · const rawEnv = env.NODE_ENV ?? 'development';.** Add this immediately after the preceding part in `src/config/env.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0086
  const rawEnv = env.NODE_ENV ?? 'development';
  const nodeEnv: NodeEnv =
    rawEnv === 'development' || rawEnv === 'test' || rawEnv === 'production'
      ? rawEnv
      : (issues.push(`NODE_ENV must be development, test, or production (got "${rawEnv}")`),
        'development');

  const host = (env.HOST ?? '127.0.0.1').trim();
  if (!host) issues.push('HOST cannot be empty');

  const port = parsePositiveInt(env.PORT, 3000, 'PORT', 1, 65535, issues);

  const databaseUrl = validateUrl(
    env.DATABASE_URL,
    'DATABASE_URL',
    ['postgres:', 'postgresql:'],
    issues,
  );

  const bucket = (env.BUCKET ?? '').trim();
  if (!bucket || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    issues.push(
      'BUCKET is required and must be a valid lowercase S3 bucket name (3-63 chars)',
    );
  }

```

**Check this part.** const rawEnv = env.NODE_ENV ?? 'development'; rawEnv === 'development' || rawEnv === 'test' || rawEnv === 'production' Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 9 · let s3Endpoint: string | undefined;.** Add this immediately after the preceding part in `src/config/env.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0086
  let s3Endpoint: string | undefined;
  if (env.S3_ENDPOINT && env.S3_ENDPOINT.trim() !== '') {
    s3Endpoint = validateUrl(
      env.S3_ENDPOINT,
      'S3_ENDPOINT',
      ['http:', 'https:'],
      issues,
    );
  }

  let redisUrl: string | undefined;
  if (env.REDIS_URL && env.REDIS_URL.trim() !== '') {
    redisUrl = validateUrl(
      env.REDIS_URL,
      'REDIS_URL',
      ['redis:', 'rediss:'],
      issues,
    );
  }

  const sessionSecret = (
    env.SESSION_SECRET ??
    (nodeEnv === 'production' ? '' : 'dev-only-non-production-session-secret-32chars')
  ).trim();

```

**Check this part.** let s3Endpoint: string | undefined; if (env.S3_ENDPOINT && env.S3_ENDPOINT.trim() !== '') { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-shutdown-config-resilience-0086-practice-2" type="testing-challenge" title="Verify the failure boundary in env.ts"}
**Your task.** Review the resource and failure paths assembled so far in `src/config/env.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 6 of 9 · if (nodeEnv === 'production') {.** Add this immediately after the preceding part in `src/config/env.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0086
  if (nodeEnv === 'production') {
    if (sessionSecret.length < 32) {
      issues.push(
        'SESSION_SECRET must be at least 32 characters in production',
      );
    }
    if (WEAK_SECRETS.has(sessionSecret.toLowerCase())) {
      issues.push('SESSION_SECRET must not be a well-known placeholder value in production');
    }
  }

  const httpHeadersTimeoutMs = parsePositiveInt(
    env.HTTP_HEADERS_TIMEOUT_MS,
    10_000,
    'HTTP_HEADERS_TIMEOUT_MS',
    1_000,
    60_000,
    issues,
  );
  const httpRequestTimeoutMs = parsePositiveInt(
    env.HTTP_REQUEST_TIMEOUT_MS,
    15_000,
    'HTTP_REQUEST_TIMEOUT_MS',
    1_000,
    120_000,
    issues,
  );
  const httpKeepAliveTimeoutMs = parsePositiveInt(
    env.HTTP_KEEP_ALIVE_TIMEOUT_MS,
    65_000,
    'HTTP_KEEP_ALIVE_TIMEOUT_MS',
```

**Check this part.** if (nodeEnv === 'production') { if (sessionSecret.length < 32) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 7 of 9 · if (httpHeadersTimeoutMs > httpRequestTimeoutMs) {.** Add this immediately after the preceding part in `src/config/env.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0086
    5_000,
    120_000,
    issues,
  );

  if (httpHeadersTimeoutMs > httpRequestTimeoutMs) {
    issues.push('HTTP_HEADERS_TIMEOUT_MS must not exceed HTTP_REQUEST_TIMEOUT_MS');
  }

  const dbPoolMax = parsePositiveInt(env.DB_POOL_MAX, 10, 'DB_POOL_MAX', 1, 100, issues);
  const dbConnectTimeoutMs = parsePositiveInt(
    env.DB_CONNECT_TIMEOUT_MS,
    2_000,
    'DB_CONNECT_TIMEOUT_MS',
    100,
    30_000,
    issues,
  );
  const dbStatementTimeoutMs = parsePositiveInt(
    env.DB_STATEMENT_TIMEOUT_MS,
    5_000,
    'DB_STATEMENT_TIMEOUT_MS',
    100,
    60_000,
    issues,
  );
  const s3ConnectTimeoutMs = parsePositiveInt(
    env.S3_CONNECT_TIMEOUT_MS,
    2_000,
    'S3_CONNECT_TIMEOUT_MS',
    100,
```

**Check this part.** if (httpHeadersTimeoutMs > httpRequestTimeoutMs) { issues.push('HTTP_HEADERS_TIMEOUT_MS must not exceed HTTP_REQUEST_TIMEOUT_MS'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 8 of 9 · const s3RequestTimeoutMs = parsePositiveInt(.** Add this immediately after the preceding part in `src/config/env.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0086
    30_000,
    issues,
  );
  const s3RequestTimeoutMs = parsePositiveInt(
    env.S3_REQUEST_TIMEOUT_MS,
    4_000,
    'S3_REQUEST_TIMEOUT_MS',
    100,
    60_000,
    issues,
  );

  if (issues.length > 0) {
    throw new ConfigValidationError(issues);
  }

```

**Check this part.** const s3RequestTimeoutMs = parsePositiveInt( env.S3_REQUEST_TIMEOUT_MS, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 9 of 9 · return Object.freeze({.** Add this immediately after the preceding part in `src/config/env.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0086
  return Object.freeze({
    nodeEnv,
    host,
    port,
    databaseUrl,
    bucket,
    s3Endpoint,
    s3Region: (env.AWS_REGION ?? 'us-east-1').trim(),
    redisUrl,
    sessionSecret,
    httpRequestTimeoutMs,
    httpHeadersTimeoutMs,
    httpKeepAliveTimeoutMs,
    dbPoolMax,
    dbConnectTimeoutMs,
    dbStatementTimeoutMs,
    s3ConnectTimeoutMs,
    s3RequestTimeoutMs,
  });
}
```

**Check this part.** s3Region: (env.AWS_REGION ?? 'us-east-1').trim(), Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-shutdown-config-resilience-0086" file="src/config/env.ts" title="Complete env.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
export type NodeEnv = 'development' | 'test' | 'production';

export interface AppConfig {
  readonly nodeEnv: NodeEnv;
  readonly host: string;
  readonly port: number;
  readonly databaseUrl: string;
  readonly bucket: string;
  readonly s3Endpoint?: string;
  readonly s3Region: string;
  readonly redisUrl?: string;
  readonly sessionSecret: string;
  readonly httpRequestTimeoutMs: number;
  readonly httpHeadersTimeoutMs: number;
  readonly httpKeepAliveTimeoutMs: number;
  readonly dbPoolMax: number;
  readonly dbConnectTimeoutMs: number;
  readonly dbStatementTimeoutMs: number;
  readonly s3ConnectTimeoutMs: number;
  readonly s3RequestTimeoutMs: number;
}

const WEAK_SECRETS = new Set([
  'changeme',
  'secret',
  'dev-secret',
  'localonly',
  'password',
  'docuflow-dev-secret',
]);

export class ConfigValidationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: string[]) {
    super(`Invalid startup configuration:\n- ${issues.join('\n- ')}`);
    this.name = 'ConfigValidationError';
    this.issues = issues;
  }
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string,
  min: number,
  max: number,
  issues: string[],
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    issues.push(`${name} must be an integer between ${min} and ${max} (got "${raw}")`);
    return fallback;
  }
  return parsed;
}

function validateUrl(
  raw: string | undefined,
  name: string,
  allowedProtocols: string[],
  issues: string[],
): string {
  if (!raw || raw.trim() === '') {
    issues.push(`${name} is required`);
    return '';
  }
  try {
    const parsed = new URL(raw);
    if (!allowedProtocols.includes(parsed.protocol)) {
      issues.push(
        `${name} must use one of [${allowedProtocols.join(', ')}] (got "${parsed.protocol}")`,
      );
    }
    return raw;
  } catch {
    issues.push(`${name} must be a valid URL`);
    return '';
  }
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): AppConfig {
  const issues: string[] = [];

  const rawEnv = env.NODE_ENV ?? 'development';
  const nodeEnv: NodeEnv =
    rawEnv === 'development' || rawEnv === 'test' || rawEnv === 'production'
      ? rawEnv
      : (issues.push(`NODE_ENV must be development, test, or production (got "${rawEnv}")`),
        'development');

  const host = (env.HOST ?? '127.0.0.1').trim();
  if (!host) issues.push('HOST cannot be empty');

  const port = parsePositiveInt(env.PORT, 3000, 'PORT', 1, 65535, issues);

  const databaseUrl = validateUrl(
    env.DATABASE_URL,
    'DATABASE_URL',
    ['postgres:', 'postgresql:'],
    issues,
  );

  const bucket = (env.BUCKET ?? '').trim();
  if (!bucket || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    issues.push(
      'BUCKET is required and must be a valid lowercase S3 bucket name (3-63 chars)',
    );
  }

  let s3Endpoint: string | undefined;
  if (env.S3_ENDPOINT && env.S3_ENDPOINT.trim() !== '') {
    s3Endpoint = validateUrl(
      env.S3_ENDPOINT,
      'S3_ENDPOINT',
      ['http:', 'https:'],
      issues,
    );
  }

  let redisUrl: string | undefined;
  if (env.REDIS_URL && env.REDIS_URL.trim() !== '') {
    redisUrl = validateUrl(
      env.REDIS_URL,
      'REDIS_URL',
      ['redis:', 'rediss:'],
      issues,
    );
  }

  const sessionSecret = (
    env.SESSION_SECRET ??
    (nodeEnv === 'production' ? '' : 'dev-only-non-production-session-secret-32chars')
  ).trim();

  if (nodeEnv === 'production') {
    if (sessionSecret.length < 32) {
      issues.push(
        'SESSION_SECRET must be at least 32 characters in production',
      );
    }
    if (WEAK_SECRETS.has(sessionSecret.toLowerCase())) {
      issues.push('SESSION_SECRET must not be a well-known placeholder value in production');
    }
  }

  const httpHeadersTimeoutMs = parsePositiveInt(
    env.HTTP_HEADERS_TIMEOUT_MS,
    10_000,
    'HTTP_HEADERS_TIMEOUT_MS',
    1_000,
    60_000,
    issues,
  );
  const httpRequestTimeoutMs = parsePositiveInt(
    env.HTTP_REQUEST_TIMEOUT_MS,
    15_000,
    'HTTP_REQUEST_TIMEOUT_MS',
    1_000,
    120_000,
    issues,
  );
  const httpKeepAliveTimeoutMs = parsePositiveInt(
    env.HTTP_KEEP_ALIVE_TIMEOUT_MS,
    65_000,
    'HTTP_KEEP_ALIVE_TIMEOUT_MS',
    5_000,
    120_000,
    issues,
  );

  if (httpHeadersTimeoutMs > httpRequestTimeoutMs) {
    issues.push('HTTP_HEADERS_TIMEOUT_MS must not exceed HTTP_REQUEST_TIMEOUT_MS');
  }

  const dbPoolMax = parsePositiveInt(env.DB_POOL_MAX, 10, 'DB_POOL_MAX', 1, 100, issues);
  const dbConnectTimeoutMs = parsePositiveInt(
    env.DB_CONNECT_TIMEOUT_MS,
    2_000,
    'DB_CONNECT_TIMEOUT_MS',
    100,
    30_000,
    issues,
  );
  const dbStatementTimeoutMs = parsePositiveInt(
    env.DB_STATEMENT_TIMEOUT_MS,
    5_000,
    'DB_STATEMENT_TIMEOUT_MS',
    100,
    60_000,
    issues,
  );
  const s3ConnectTimeoutMs = parsePositiveInt(
    env.S3_CONNECT_TIMEOUT_MS,
    2_000,
    'S3_CONNECT_TIMEOUT_MS',
    100,
    30_000,
    issues,
  );
  const s3RequestTimeoutMs = parsePositiveInt(
    env.S3_REQUEST_TIMEOUT_MS,
    4_000,
    'S3_REQUEST_TIMEOUT_MS',
    100,
    60_000,
    issues,
  );

  if (issues.length > 0) {
    throw new ConfigValidationError(issues);
  }

  return Object.freeze({
    nodeEnv,
    host,
    port,
    databaseUrl,
    bucket,
    s3Endpoint,
    s3Region: (env.AWS_REGION ?? 'us-east-1').trim(),
    redisUrl,
    sessionSecret,
    httpRequestTimeoutMs,
    httpHeadersTimeoutMs,
    httpKeepAliveTimeoutMs,
    dbPoolMax,
    dbConnectTimeoutMs,
    dbStatementTimeoutMs,
    s3ConnectTimeoutMs,
    s3RequestTimeoutMs,
  });
}
```
::::
Notice the subtle validation rule `httpHeadersTimeoutMs <= httpRequestTimeoutMs`: configuring `headersTimeout` larger than `requestTimeout` is contradictory and leads to confusing Node.js socket resets. Catching it at startup prevents silent misconfiguration.

## Step 2: Configure HTTP Timeouts and Shutdown Hooks in `src/runtime.ts`

Create `src/runtime.ts` so both production (`main.ts`) and tests configure the exact same Express hardening, HTTP timeouts, and NestJS shutdown hooks.

```ts
import type { Server } from 'node:http';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { AppConfig } from './config/env.js';

export function configureRuntime(
  app: NestExpressApplication,
  config: Pick<
    AppConfig,
    'httpRequestTimeoutMs' | 'httpHeadersTimeoutMs' | 'httpKeepAliveTimeoutMs'
  >,
): void {
  app.disable('x-powered-by');
  app.enableShutdownHooks();

  const server = app.getHttpServer() as Server;
  server.requestTimeout = config.httpRequestTimeoutMs; // 15_000 ms
  server.headersTimeout = config.httpHeadersTimeoutMs; // 10_000 ms
  server.keepAliveTimeout = config.httpKeepAliveTimeoutMs; // 65_000 ms
}
```

### Why `keepAliveTimeout` Is Set to `65_000 ms` (65 Seconds)

Node.js's default `keepAliveTimeout` is `5_000 ms` (5 seconds). Most reverse proxies and cloud load balancers (Caddy, Nginx, AWS ALB) keep idle upstream connections open for **60 seconds**. If Node.js closes an idle TCP socket at 5 seconds at the exact millisecond the reverse proxy reuses that socket for a new user request, the proxy receives `ECONNRESET` and returns a sporadic **`502 Bad Gateway`** to the user! Setting Node.js `keepAliveTimeout = 65_000 ms` (strictly greater than the proxy's 60-second idle timeout) eliminates this race condition completely.

Note one more detail: in Node.js, `headersTimeout` must be strictly less than or equal to `requestTimeout` (10 s <= 15 s). For normal requests, headers arrive in milliseconds; `keepAliveTimeout` only governs idle sockets *between* requests.

## Step 3: Add `ShutdownStateService` and Connect `/health/ready`

### 1. `src/observability/shutdown-state.service.ts`

```ts
import { BeforeApplicationShutdown, Injectable } from '@nestjs/common';
import { StructuredLoggerService } from './structured-logger.service.js';

@Injectable()
export class ShutdownStateService implements BeforeApplicationShutdown {
  private draining = false;

  constructor(private readonly logger: StructuredLoggerService) {}

  isShuttingDown(): boolean {
    return this.draining;
  }

  markShuttingDown(signal = 'MANUAL'): void {
    if (this.draining) return;
    this.draining = true;
    this.logger.info('shutdown.draining.started', { signal });
  }

  beforeApplicationShutdown(signal?: string): void {
    this.markShuttingDown(signal ?? 'UNKNOWN');
  }
}
```

Add `ShutdownStateService` to `providers` and `exports` in `src/observability/observability.module.ts`.

### 2. Update `HealthController.ready()` in `src/health/health.controller.ts`

Inject `ShutdownStateService` into `HealthController` and fail fast at the very top of `ready()`:

```ts
// Inside HealthController constructor:
// private readonly shutdownState: ShutdownStateService

@Get('ready')
async ready() {
  if (this.shutdownState.isShuttingDown()) {
    throw new ServiceUnavailableException({
      status: 'shutting_down',
      checks: { lifecycle: { status: 'draining' } },
    });
  }
  // ... existing bounded PostgreSQL SELECT 1 probe ...
}
```

## Step 4: Enforce Dependency Timeouts and Deterministic Shutdown Hooks

Let's verify every stateful resource in DocuFlow has bounded timeouts and closes in the exact safe lifecycle phase:

### 1. `src/database/database.service.ts` (Closes Last in `onApplicationShutdown`)

**Build `docuflow-shutdown-config-resilience-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 2 · import { Injectable, OnApplicationShutdown } from '@nestjs/common';.** Add this immediately after the preceding part in `docuflow-shutdown-config-resilience-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0417
import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { Pool, type QueryResult, type QueryResultRow } from 'pg';
import type { AppConfig } from '../config/env.js';
import { StructuredLoggerService } from '../observability/structured-logger.service.js';

@Injectable()
export class DatabaseService implements OnApplicationShutdown {
  private readonly pool: Pool;
  private closed = false;

  constructor(
    config: Pick<
      AppConfig,
      'databaseUrl' | 'dbPoolMax' | 'dbConnectTimeoutMs' | 'dbStatementTimeoutMs'
    >,
    private readonly logger: StructuredLoggerService,
  ) {
    this.pool = new Pool({
      connectionString: config.databaseUrl,
      max: config.dbPoolMax,
      connectionTimeoutMillis: config.dbConnectTimeoutMs,
      statement_timeout: config.dbStatementTimeoutMs,
      idleTimeoutMillis: 30_000,
    });

    this.pool.on('error', (error) => {
      this.logger.error('database.pool.idle_error', { error });
    });
  }

```

**Check this part.** import { Injectable, OnApplicationShutdown } from '@nestjs/common'; import { Pool, type QueryResult, type QueryResultRow } from 'pg'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-shutdown-config-resilience-0417-practice-1" type="testing-challenge" title="Verify the failure boundary in docuflow-shutdown-config-resilience-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `docuflow-shutdown-config-resilience-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 2 · query<T extends QueryResultRow = QueryResultRow>(.** Add this immediately after the preceding part in `docuflow-shutdown-config-resilience-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0417
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<QueryResult<T>> {
    return this.pool.query<T>(text, params);
  }

  getPool(): Pool {
    return this.pool;
  }

  async onApplicationShutdown(signal?: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.logger.info('database.pool.closing', { signal });
    await this.pool.end();
    this.logger.info('database.pool.closed', { signal });
  }
}
```

**Check this part.** query<T extends QueryResultRow = QueryResultRow>( ): Promise<QueryResult<T>> { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-shutdown-config-resilience-0417" file="docuflow-shutdown-config-resilience-lab.mjs" title="Complete docuflow-shutdown-config-resilience-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { Pool, type QueryResult, type QueryResultRow } from 'pg';
import type { AppConfig } from '../config/env.js';
import { StructuredLoggerService } from '../observability/structured-logger.service.js';

@Injectable()
export class DatabaseService implements OnApplicationShutdown {
  private readonly pool: Pool;
  private closed = false;

  constructor(
    config: Pick<
      AppConfig,
      'databaseUrl' | 'dbPoolMax' | 'dbConnectTimeoutMs' | 'dbStatementTimeoutMs'
    >,
    private readonly logger: StructuredLoggerService,
  ) {
    this.pool = new Pool({
      connectionString: config.databaseUrl,
      max: config.dbPoolMax,
      connectionTimeoutMillis: config.dbConnectTimeoutMs,
      statement_timeout: config.dbStatementTimeoutMs,
      idleTimeoutMillis: 30_000,
    });

    this.pool.on('error', (error) => {
      this.logger.error('database.pool.idle_error', { error });
    });
  }

  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<QueryResult<T>> {
    return this.pool.query<T>(text, params);
  }

  getPool(): Pool {
    return this.pool;
  }

  async onApplicationShutdown(signal?: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.logger.info('database.pool.closing', { signal });
    await this.pool.end();
    this.logger.info('database.pool.closed', { signal });
  }
}
```
::::
> **Why `this.pool.on('error', ...)` is mandatory:** In `node-postgres`, if PostgreSQL restarts an idle connection sitting in the pool, `Pool` emits an `'error'` event. Without an `'error'` listener, Node.js throws an uncaught `EventEmitter` exception and crashes the entire API process!

### 2. `src/storage/s3.client.ts` (Bounded Connect and Socket Timeouts)

Configure `NodeHttpHandler` on your AWS SDK v3 `S3Client` so blackholed object-storage requests never hang indefinitely:

```ts
import { S3Client } from '@aws-sdk/client-s3';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import type { AppConfig } from '../config/env.js';

export function createS3Client(
  config: Pick<
    AppConfig,
    's3Region' | 's3Endpoint' | 's3ConnectTimeoutMs' | 's3RequestTimeoutMs'
  >,
): S3Client {
  return new S3Client({
    region: config.s3Region,
    endpoint: config.s3Endpoint,
    forcePathStyle: Boolean(config.s3Endpoint),
    maxAttempts: 2,
    requestHandler: new NodeHttpHandler({
      connectionTimeout: config.s3ConnectTimeoutMs, // 2_000 ms
      socketTimeout: config.s3RequestTimeoutMs,     // 4_000 ms
    }),
  });
}
```

### 3. `src/worker/ingestion-worker.service.ts` (Drains Active Tick in `beforeApplicationShutdown`)

Update your background ingestion worker so `beforeApplicationShutdown` clears the polling interval and awaits any active extraction tick *before* `DatabaseService.onApplicationShutdown()` closes the PostgreSQL pool:

**Build `docuflow-shutdown-config-resilience-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 2 · BeforeApplicationShutdown,.** Add this immediately after the preceding part in `docuflow-shutdown-config-resilience-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0503
import {
  BeforeApplicationShutdown,
  Injectable,
  OnModuleInit,
} from '@nestjs/common';
import { StructuredLoggerService } from '../observability/structured-logger.service.js';

@Injectable()
export class IngestionWorkerService
  implements OnModuleInit, BeforeApplicationShutdown
{
  private timer: NodeJS.Timeout | null = null;
  private activeTick: Promise<void> | null = null;
  private stopping = false;

  constructor(private readonly logger: StructuredLoggerService) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || process.env.DISABLE_WORKER === 'true') {
      return;
    }
    this.startPolling(1000);
  }

```

**Check this part.** BeforeApplicationShutdown, import { StructuredLoggerService } from '../observability/structured-logger.service.js'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-shutdown-config-resilience-0503-practice-1" type="testing-challenge" title="Verify the failure boundary in docuflow-shutdown-config-resilience-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `docuflow-shutdown-config-resilience-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 2 · startPolling(intervalMs: number): void {.** Add this immediately after the preceding part in `docuflow-shutdown-config-resilience-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0503
  startPolling(intervalMs: number): void {
    this.timer = setInterval(() => {
      if (this.stopping || this.activeTick) return;
      this.activeTick = this.processNextJob()
        .catch((error) => {
          this.logger.error('worker.tick.failed', { error });
        })
        .finally(() => {
          this.activeTick = null;
        });
    }, intervalMs);
    this.timer.unref();
  }

  async processNextJob(): Promise<void> {
    // Existing SKIP LOCKED claim -> S3 fetch -> PDF/text extraction -> DB update
  }

  async beforeApplicationShutdown(signal?: string): Promise<void> {
    this.stopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.activeTick) {
      this.logger.info('worker.shutdown.draining_active_tick', { signal });
      await this.activeTick;
    }
    this.logger.info('worker.shutdown.stopped', { signal });
  }
}
```

**Check this part.** startPolling(intervalMs: number): void { this.timer = setInterval(() => { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-shutdown-config-resilience-0503" file="docuflow-shutdown-config-resilience-lab.mjs" title="Complete docuflow-shutdown-config-resilience-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
import {
  BeforeApplicationShutdown,
  Injectable,
  OnModuleInit,
} from '@nestjs/common';
import { StructuredLoggerService } from '../observability/structured-logger.service.js';

@Injectable()
export class IngestionWorkerService
  implements OnModuleInit, BeforeApplicationShutdown
{
  private timer: NodeJS.Timeout | null = null;
  private activeTick: Promise<void> | null = null;
  private stopping = false;

  constructor(private readonly logger: StructuredLoggerService) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || process.env.DISABLE_WORKER === 'true') {
      return;
    }
    this.startPolling(1000);
  }

  startPolling(intervalMs: number): void {
    this.timer = setInterval(() => {
      if (this.stopping || this.activeTick) return;
      this.activeTick = this.processNextJob()
        .catch((error) => {
          this.logger.error('worker.tick.failed', { error });
        })
        .finally(() => {
          this.activeTick = null;
        });
    }, intervalMs);
    this.timer.unref();
  }

  async processNextJob(): Promise<void> {
    // Existing SKIP LOCKED claim -> S3 fetch -> PDF/text extraction -> DB update
  }

  async beforeApplicationShutdown(signal?: string): Promise<void> {
    this.stopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.activeTick) {
      this.logger.info('worker.shutdown.draining_active_tick', { signal });
      await this.activeTick;
    }
    this.logger.info('worker.shutdown.stopped', { signal });
  }
}
```
::::
### 4. `src/cache/redis-cache.service.ts` (Fail-Open + Clean Close in `onApplicationShutdown`)

Ensure your Redis client uses bounded connect/command timeouts, disables offline queueing (`disableOfflineQueue: true` in `redis` v4/v5 or `enableOfflineQueue: false` in `ioredis`), and implements `OnApplicationShutdown`:

```ts
async onApplicationShutdown(signal?: string): Promise<void> {
  if (!this.client) return;
  this.logger.info('redis.client.closing', { signal });
  try {
    if (this.client.isOpen) {
      await this.client.quit();
    }
  } catch {
    this.client.disconnect();
  }
}
```

## Step 5: Wire Fail-Fast Bootstrap in `src/main.ts`

**Build `docuflow-shutdown-config-resilience-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 3 · import 'reflect-metadata';.** Add this immediately after the preceding part in `docuflow-shutdown-config-resilience-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0581
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { ConfigValidationError, loadConfig } from './config/env.js';
import { StructuredLoggerService } from './observability/structured-logger.service.js';
import { configureRuntime } from './runtime.js';

async function bootstrap(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ['error', 'warn'],
  });

  configureRuntime(app, config);

```

**Check this part.** import 'reflect-metadata'; import { NestFactory } from '@nestjs/core'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-shutdown-config-resilience-0581-practice-1" type="testing-challenge" title="Verify the failure boundary in docuflow-shutdown-config-resilience-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `docuflow-shutdown-config-resilience-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 3 · Failsafe timer in case a leaked socket blocks shutdown past 25s.** Add this immediately after the preceding part in `docuflow-shutdown-config-resilience-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0581
  // Failsafe timer in case a leaked socket blocks shutdown past 25s
  const armShutdownFailsafe = () => {
    setTimeout(() => {
      process.stderr.write(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: 'error',
          event: 'shutdown.forced_exit',
          reason: 'Graceful shutdown exceeded 25000ms timeout',
        }) + '\n',
      );
      process.exit(1);
    }, 25_000).unref();
  };
  process.once('SIGTERM', armShutdownFailsafe);
  process.once('SIGINT', armShutdownFailsafe);

  await app.listen(config.port, config.host);

  const logger = app.get(StructuredLoggerService);
  logger.info('server.started', {
    host: config.host,
    port: config.port,
    nodeEnv: config.nodeEnv,
  });
}

```

**Check this part.** Failsafe timer in case a leaked socket blocks shutdown past 25s const armShutdownFailsafe = () => { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 3 · bootstrap().catch((error) => {.** Add this immediately after the preceding part in `docuflow-shutdown-config-resilience-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0581
bootstrap().catch((error) => {
  process.stderr.write(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'error',
      event: 'server.bootstrap.failed',
      message: error instanceof Error ? error.message : String(error),
    }) + '\n',
  );
  process.exit(1);
});
```

**Check this part.** bootstrap().catch((error) => { timestamp: new Date().toISOString(), Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-shutdown-config-resilience-0581" file="docuflow-shutdown-config-resilience-lab.mjs" title="Complete docuflow-shutdown-config-resilience-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { ConfigValidationError, loadConfig } from './config/env.js';
import { StructuredLoggerService } from './observability/structured-logger.service.js';
import { configureRuntime } from './runtime.js';

async function bootstrap(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ['error', 'warn'],
  });

  configureRuntime(app, config);

  // Failsafe timer in case a leaked socket blocks shutdown past 25s
  const armShutdownFailsafe = () => {
    setTimeout(() => {
      process.stderr.write(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: 'error',
          event: 'shutdown.forced_exit',
          reason: 'Graceful shutdown exceeded 25000ms timeout',
        }) + '\n',
      );
      process.exit(1);
    }, 25_000).unref();
  };
  process.once('SIGTERM', armShutdownFailsafe);
  process.once('SIGINT', armShutdownFailsafe);

  await app.listen(config.port, config.host);

  const logger = app.get(StructuredLoggerService);
  logger.info('server.started', {
    host: config.host,
    port: config.port,
    nodeEnv: config.nodeEnv,
  });
}

bootstrap().catch((error) => {
  process.stderr.write(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'error',
      event: 'server.bootstrap.failed',
      message: error instanceof Error ? error.message : String(error),
    }) + '\n',
  );
  process.exit(1);
});
```
::::
## Step 6: Verify Fail-Fast Configuration Manually

Test that DocuFlow refuses to start when required variables are missing or weak in production:

```bash
npm run build
NODE_ENV=production PORT=99999 node dist/main.js
echo "Exit code: $?"
```

Expected output:

```text
Invalid startup configuration:
- PORT must be an integer between 1 and 65535 (got "99999")
- DATABASE_URL is required
- BUCKET is required and must be a valid lowercase S3 bucket name (3-63 chars)
- SESSION_SECRET must be at least 32 characters in production
Exit code: 1
```

Notice that DocuFlow reports **every** configuration error in a single pass instead of making you fix them one restart at a time, and exits with code `1` before binding any port.

## Step 7: Automated Reliability and Shutdown Tests (Vitest)

Create `test/reliability-shutdown.spec.ts` to verify:
1. `loadConfig()` rejects missing `DATABASE_URL`, invalid `PORT`, bad `BUCKET`, inverted HTTP timeouts, and weak production `SESSION_SECRET`.
2. `configureRuntime()` sets `requestTimeout = 15000`, `headersTimeout = 10000`, and `keepAliveTimeout = 65000` on the underlying Node.js HTTP server.
3. PostgreSQL's `statement_timeout` cancels a runaway query (`SELECT pg_sleep(1)`) with SQLSTATE `57014`.
4. `app.close()` triggers ordered shutdown: `beforeApplicationShutdown` flips `/health/ready` to `503` and drains the worker **before** `onApplicationShutdown` closes PostgreSQL and Redis.

**Build `test/reliability-shutdown.spec.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 6 · import 'reflect-metadata';.** Add this immediately after the preceding part in `test/reliability-shutdown.spec.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0679
import 'reflect-metadata';
import type { Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import {
  Injectable,
  type BeforeApplicationShutdown,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { Pool } from 'pg';
import { ConfigValidationError, loadConfig } from '../dist/config/env.js';
import { configureRuntime } from '../dist/runtime.js';
import { ObservabilityModule } from '../dist/observability/observability.module.js';
import { ShutdownStateService } from '../dist/observability/shutdown-state.service.js';
import { HealthModule } from '../dist/health/health.module.js';
import { DatabaseService } from '../dist/database/database.service.js';

```

**Check this part.** import 'reflect-metadata'; import type { Server } from 'node:http'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-shutdown-config-resilience-0679-practice-1" type="testing-challenge" title="Verify the failure boundary in reliability-shutdown.spec.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `test/reliability-shutdown.spec.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 6 · describe('Milestone 8A Part 2: Fail-Fast Config, Timeouts, and Graceful Shutdown', () => {.** Add this immediately after the preceding part in `test/reliability-shutdown.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0679
describe('Milestone 8A Part 2: Fail-Fast Config, Timeouts, and Graceful Shutdown', () => {
  it('rejects missing/malformed env vars and weak production secrets before bind', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        PORT: 'not-a-port',
        DATABASE_URL: 'http://wrong-protocol',
        BUCKET: 'INVALID_UPPERCASE',
        SESSION_SECRET: 'changeme',
      }),
    ).toThrow(ConfigValidationError);

    try {
      loadConfig({
        NODE_ENV: 'production',
        PORT: '70000',
        DATABASE_URL: '',
        BUCKET: '',
        SESSION_SECRET: 'short',
        HTTP_HEADERS_TIMEOUT_MS: '20000',
        HTTP_REQUEST_TIMEOUT_MS: '10000',
      });
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigValidationError);
      const issues = (err as ConfigValidationError).issues;
      expect(issues.some((m) => m.includes('PORT'))).toBe(true);
      expect(issues.some((m) => m.includes('DATABASE_URL'))).toBe(true);
      expect(issues.some((m) => m.includes('BUCKET'))).toBe(true);
      expect(issues.some((m) => m.includes('SESSION_SECRET'))).toBe(true);
      expect(issues.some((m) => m.includes('HTTP_HEADERS_TIMEOUT_MS'))).toBe(true);
    }
```

**Check this part.** describe('Milestone 8A Part 2: Fail-Fast Config, Timeouts, and Graceful Shutdown', () => { it('rejects missing/malformed env vars and weak production secrets before bind', () => { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 6 · it('applies layered HTTP server timeouts via configureRuntime()', async () => {.** Add this immediately after the preceding part in `test/reliability-shutdown.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0679
  });

  it('applies layered HTTP server timeouts via configureRuntime()', async () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://postgres:localonly@127.0.0.1:56432/docuflow',
      BUCKET: 'docuflow-local',
    });

    const moduleRef = await Test.createTestingModule({
      imports: [ObservabilityModule],
    }).compile();

    const app = moduleRef.createNestApplication<NestExpressApplication>();
    configureRuntime(app, config);
    await app.init();

    const server = app.getHttpServer() as Server;
    expect(server.requestTimeout).toBe(15_000);
    expect(server.headersTimeout).toBe(10_000);
    expect(server.keepAliveTimeout).toBe(65_000);

    await app.close();
  });

  it('cancels slow PostgreSQL queries via statement_timeout (SQLSTATE 57014)', async () => {
    const databaseUrl =
      process.env.DATABASE_URL ??
      'postgres://postgres:localonly@127.0.0.1:56432/docuflow';

```

**Check this part.** it('applies layered HTTP server timeouts via configureRuntime()', async () => { const config = loadConfig({ Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 6 · const tightPool = new Pool({.** Add this immediately after the preceding part in `test/reliability-shutdown.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0679
    const tightPool = new Pool({
      connectionString: databaseUrl,
      max: 2,
      connectionTimeoutMillis: 1_000,
      statement_timeout: 150,
    });

    try {
      await expect(tightPool.query('SELECT pg_sleep(1)')).rejects.toMatchObject({
        code: '57014', // PostgreSQL query_canceled
      });
    } finally {
      await tightPool.end();
    }
  });

  it('executes deterministic shutdown order: worker drain before DB/Redis close, and /health/ready -> 503', async () => {
    const events: string[] = [];

    @Injectable()
    class FakeWorker implements BeforeApplicationShutdown {
      async beforeApplicationShutdown() {
        events.push('worker.drain.start');
        await delay(30);
        events.push('worker.drain.done');
      }
    }

```

**Check this part.** const tightPool = new Pool({ connectionString: databaseUrl, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-shutdown-config-resilience-0679-practice-2" type="testing-challenge" title="Verify the failure boundary in reliability-shutdown.spec.ts"}
**Your task.** Review the resource and failure paths assembled so far in `test/reliability-shutdown.spec.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 5 of 6 · @Injectable().** Add this immediately after the preceding part in `test/reliability-shutdown.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0679
    @Injectable()
    class FakeDb implements OnApplicationShutdown {
      async query() {
        return { rows: [{ '?column?': 1 }] };
      }
      async onApplicationShutdown() {
        events.push('db.closed');
      }
    }

    @Injectable()
    class FakeRedis implements OnApplicationShutdown {
      async onApplicationShutdown() {
        events.push('redis.closed');
      }
    }

    const moduleRef = await Test.createTestingModule({
      imports: [ObservabilityModule, HealthModule],
      providers: [FakeWorker, FakeRedis],
    })
      .overrideProvider(DatabaseService)
      .useClass(FakeDb)
      .compile();

    const app = moduleRef.createNestApplication<NestExpressApplication>();
    app.enableShutdownHooks();
    await app.init();

```

**Check this part.** class FakeDb implements OnApplicationShutdown { return { rows: [{ '?column?': 1 }] }; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 6 · Healthy before shutdown.** Add this immediately after the preceding part in `test/reliability-shutdown.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-shutdown-config-resilience-0679
    // Healthy before shutdown
    await request(app.getHttpServer()).get('/health/ready').expect(200);

    // Flipping shutdown state immediately flips /health/ready to 503 while live stays 200
    const shutdownState = app.get(ShutdownStateService);
    shutdownState.markShuttingDown('SIGTERM');
    await request(app.getHttpServer()).get('/health/live').expect(200);
    const drainingRes = await request(app.getHttpServer())
      .get('/health/ready')
      .expect(503);
    expect(drainingRes.body.status).toBe('shutting_down');

    // Trigger full NestJS shutdown lifecycle
    await app.close();

    expect(events.indexOf('worker.drain.done')).toBeLessThan(
      events.indexOf('db.closed'),
    );
    expect(events.indexOf('worker.drain.done')).toBeLessThan(
      events.indexOf('redis.closed'),
    );
  });
});
```

**Check this part.** await request(app.getHttpServer()).get('/health/ready').expect(200); Flipping shutdown state immediately flips /health/ready to 503 while live stays 200 Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-shutdown-config-resilience-0679" file="test/reliability-shutdown.spec.ts" title="Complete reliability-shutdown.spec.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
import 'reflect-metadata';
import type { Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import {
  Injectable,
  type BeforeApplicationShutdown,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { Pool } from 'pg';
import { ConfigValidationError, loadConfig } from '../dist/config/env.js';
import { configureRuntime } from '../dist/runtime.js';
import { ObservabilityModule } from '../dist/observability/observability.module.js';
import { ShutdownStateService } from '../dist/observability/shutdown-state.service.js';
import { HealthModule } from '../dist/health/health.module.js';
import { DatabaseService } from '../dist/database/database.service.js';

describe('Milestone 8A Part 2: Fail-Fast Config, Timeouts, and Graceful Shutdown', () => {
  it('rejects missing/malformed env vars and weak production secrets before bind', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        PORT: 'not-a-port',
        DATABASE_URL: 'http://wrong-protocol',
        BUCKET: 'INVALID_UPPERCASE',
        SESSION_SECRET: 'changeme',
      }),
    ).toThrow(ConfigValidationError);

    try {
      loadConfig({
        NODE_ENV: 'production',
        PORT: '70000',
        DATABASE_URL: '',
        BUCKET: '',
        SESSION_SECRET: 'short',
        HTTP_HEADERS_TIMEOUT_MS: '20000',
        HTTP_REQUEST_TIMEOUT_MS: '10000',
      });
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigValidationError);
      const issues = (err as ConfigValidationError).issues;
      expect(issues.some((m) => m.includes('PORT'))).toBe(true);
      expect(issues.some((m) => m.includes('DATABASE_URL'))).toBe(true);
      expect(issues.some((m) => m.includes('BUCKET'))).toBe(true);
      expect(issues.some((m) => m.includes('SESSION_SECRET'))).toBe(true);
      expect(issues.some((m) => m.includes('HTTP_HEADERS_TIMEOUT_MS'))).toBe(true);
    }
  });

  it('applies layered HTTP server timeouts via configureRuntime()', async () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://postgres:localonly@127.0.0.1:56432/docuflow',
      BUCKET: 'docuflow-local',
    });

    const moduleRef = await Test.createTestingModule({
      imports: [ObservabilityModule],
    }).compile();

    const app = moduleRef.createNestApplication<NestExpressApplication>();
    configureRuntime(app, config);
    await app.init();

    const server = app.getHttpServer() as Server;
    expect(server.requestTimeout).toBe(15_000);
    expect(server.headersTimeout).toBe(10_000);
    expect(server.keepAliveTimeout).toBe(65_000);

    await app.close();
  });

  it('cancels slow PostgreSQL queries via statement_timeout (SQLSTATE 57014)', async () => {
    const databaseUrl =
      process.env.DATABASE_URL ??
      'postgres://postgres:localonly@127.0.0.1:56432/docuflow';

    const tightPool = new Pool({
      connectionString: databaseUrl,
      max: 2,
      connectionTimeoutMillis: 1_000,
      statement_timeout: 150,
    });

    try {
      await expect(tightPool.query('SELECT pg_sleep(1)')).rejects.toMatchObject({
        code: '57014', // PostgreSQL query_canceled
      });
    } finally {
      await tightPool.end();
    }
  });

  it('executes deterministic shutdown order: worker drain before DB/Redis close, and /health/ready -> 503', async () => {
    const events: string[] = [];

    @Injectable()
    class FakeWorker implements BeforeApplicationShutdown {
      async beforeApplicationShutdown() {
        events.push('worker.drain.start');
        await delay(30);
        events.push('worker.drain.done');
      }
    }

    @Injectable()
    class FakeDb implements OnApplicationShutdown {
      async query() {
        return { rows: [{ '?column?': 1 }] };
      }
      async onApplicationShutdown() {
        events.push('db.closed');
      }
    }

    @Injectable()
    class FakeRedis implements OnApplicationShutdown {
      async onApplicationShutdown() {
        events.push('redis.closed');
      }
    }

    const moduleRef = await Test.createTestingModule({
      imports: [ObservabilityModule, HealthModule],
      providers: [FakeWorker, FakeRedis],
    })
      .overrideProvider(DatabaseService)
      .useClass(FakeDb)
      .compile();

    const app = moduleRef.createNestApplication<NestExpressApplication>();
    app.enableShutdownHooks();
    await app.init();

    // Healthy before shutdown
    await request(app.getHttpServer()).get('/health/ready').expect(200);

    // Flipping shutdown state immediately flips /health/ready to 503 while live stays 200
    const shutdownState = app.get(ShutdownStateService);
    shutdownState.markShuttingDown('SIGTERM');
    await request(app.getHttpServer()).get('/health/live').expect(200);
    const drainingRes = await request(app.getHttpServer())
      .get('/health/ready')
      .expect(503);
    expect(drainingRes.body.status).toBe('shutting_down');

    // Trigger full NestJS shutdown lifecycle
    await app.close();

    expect(events.indexOf('worker.drain.done')).toBeLessThan(
      events.indexOf('db.closed'),
    );
    expect(events.indexOf('worker.drain.done')).toBeLessThan(
      events.indexOf('redis.closed'),
    );
  });
});
```
::::
Run the full test suite:

```bash
npm test
```

## Troubleshooting and Debugging Guide

- **Vitest hangs after `app.close()`**: A background `setInterval` or unclosed `pg.Pool` is still referenced by the event loop. Call `.unref()` on polling timers and ensure every custom `Pool` created in tests is closed in a `finally` or `afterAll` block.
- **Real `SIGTERM` test never runs `onApplicationShutdown`**: Verify you called `app.enableShutdownHooks()` before `app.listen()`, and start Node directly (`node dist/main.js`), not through a shell wrapper that swallows `SIGTERM`.
- **PostgreSQL `statement_timeout` test skipped or fails with `ECONNREFUSED`**: Make sure your local PostgreSQL 17 container (`compose.yaml`, port `56432`) is running before executing `npm test`.

## Independent Implementation Challenges & Acceptance Criteria

1. **Challenge 1 — Real child-process `SIGTERM` test**: Write a Vitest test using `node:child_process.spawn('node', ['dist/main.js'])` on an ephemeral `PORT`, poll `/health/ready` until `200`, send `child.kill('SIGTERM')`, and assert the process exits cleanly with code `0` within 3 seconds.
2. **Challenge 2 — Redacted startup config log**: Add a helper `redactConfigForLog(config)` in `src/config/env.ts` that logs safe startup settings (`host`, `port`, `bucket`, timeouts) while stripping passwords from `DATABASE_URL` and hiding `SESSION_SECRET`.

### Acceptance Criteria Checklist

- [ ] `src/config/env.ts` validates `PORT`, `DATABASE_URL`, `BUCKET`, timeout ordering, and production `SESSION_SECRET` strength before NestJS creates or binds an HTTP server.
- [ ] Invalid startup configuration prints all issues clearly to `stderr` and exits immediately with status code `1`.
- [ ] `src/runtime.ts` configures `requestTimeout = 15000`, `headersTimeout = 10000`, `keepAliveTimeout = 65000`, disables `x-powered-by`, and calls `app.enableShutdownHooks()`.
- [ ] PostgreSQL configures `connectionTimeoutMillis` (`2000 ms`), `statement_timeout` (`5000 ms`), and an idle pool `'error'` listener.
- [ ] S3 client configures bounded `connectionTimeout` (`2000 ms`) and `socketTimeout` (`4000 ms`).
- [ ] Shutdown runs deterministically: `/health/ready` returns `503`, `IngestionWorkerService` stops polling and finishes any active tick, HTTP drains in-flight requests, and `DatabaseService` + `RedisCacheService` close last.
- [ ] All tests in `test/reliability-shutdown.spec.ts` compile and pass via `npm test`.

## References and Further Reading

- [Node.js Documentation: HTTP Server Timeouts (`requestTimeout`, `headersTimeout`, `keepAliveTimeout`)](https://nodejs.org/api/http.html#serverrequesttimeout)
- [NestJS Documentation: Lifecycle Events & Shutdown Hooks](https://docs.nestjs.com/fundamentals/lifecycle-events)
- [node-postgres (`pg`) Pool Configuration](https://node-postgres.com/apis/pool)
- [AWS SDK for JavaScript v3: Configuring Timeouts with `NodeHttpHandler`](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/node-configuring-maxsockets.html)
