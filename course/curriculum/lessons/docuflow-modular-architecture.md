## Where DocuFlow Stands and Milestone 1 Part 2 Goals

In [DocuFlow Milestone 1: Bootstrapping NestJS and Health Endpoints](/lesson/docuflow-bootstrap-health), you built a working NestJS 12 ESM application serving `GET /health` and verified it with Vitest and Supertest.

Inspect that first version critically through the lens of [Dependency Injection, Inversion of Control, and Providers](/lesson/di-ioc-providers) and [Middleware, Pipes, Guards, Interceptors, and Exception Filters](/lesson/nestjs-request-lifecycle). Three architectural weaknesses are already visible:

1. **Logic lives directly in the Controller:** `HealthController` calls `process.uptime()`, `new Date()`, and `process.env.NODE_ENV` directly. You cannot assert an exact timestamp or uptime in tests because the controller is coupled to global process state.
2. **Duplicated app configuration:** Both `src/main.ts` and `test/health.spec.ts` manually called `app.disable('x-powered-by')`. As we add request-ID middleware, validation pipes, and timeouts in later milestones, copying setup code into every test file guarantees configuration drift between tests and production.
3. **No reusable test harness or DI override pattern:** Each new test file would repeat `NestFactory.create(...)`, `app.init()`, and `app.close()` boilerplate, and we haven't yet proven that NestJS's DI container lets tests replace providers cleanly.

In **Milestone 1, Part 2**, you will upgrade DocuFlow to production-grade modular architecture:

- Extract a shared `configureApp(app)` helper (`src/app.setup.ts`) used identically by production startup and integration tests.
- Extract `HealthService` with constructor-injected `SYSTEM_CLOCK` and `APP_METADATA` custom providers (`useValue` / `useFactory`).
- Design clean feature-module boundaries in `AppModule` so the upcoming `DocumentsModule` (Module 3) slots in without coupling or circular dependencies.
- Build a reusable test harness (`test/helpers/create-test-app.ts`) powered by `@nestjs/testing` (`Test.createTestingModule`), and write automated tests proving deterministic provider overrides via `.overrideProvider()`.

## Expected Architecture and Module Boundaries

Before touching any code, map the refactored dependency graph and how Milestone 1 prepares the boundary for Milestone 2's `DocumentsModule`:

```mermaid
flowchart TD
    MAIN["src/main.ts (Production Entry)"] --> SETUP["src/app.setup.ts (configureApp)"]
    HARNESS["test/helpers/create-test-app.ts (Test Harness)"] --> SETUP
    SETUP --> APP["AppModule (Thin Composition Root)"]
    APP --> HMOD["HealthModule"]
    APP -.->|"Module 3: Milestone 2"| DMOD["DocumentsModule (Upcoming Feature Boundary)"]

    subgraph HealthBoundary ["HealthModule Encapsulation"]
        HCTRL["HealthController (HTTP Adapter)"] --> HSVC["HealthService (@Injectable)"]
        HSVC --> CLK["SYSTEM_CLOCK (Symbol Token)"]
        HSVC --> META["APP_METADATA (Symbol Token)"]
    end

    HMOD --> HCTRL
```

Notice the strict layering rule we establish right now for all of DocuFlow:
- **`AppModule` stays a thin composition root:** It imports feature modules (`HealthModule`, and later `DocumentsModule`, `IdentityModule`, `SearchModule`) and never directly owns feature controllers.
- **Controllers stay thin HTTP adapters:** `HealthController` only maps `GET /health` and delegates to `HealthService`.
- **External/non-deterministic boundaries sit behind injectable tokens:** Time (`SYSTEM_CLOCK`) and runtime metadata (`APP_METADATA`) are injected rather than hardcoded, making every behavior 100% deterministic under test.

Updated directory layout:

```text
docuflow/
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── src/
│   ├── main.ts
│   ├── app.setup.ts               # NEW: shared NestJS/Express app configuration
│   ├── app.module.ts
│   ├── common/
│   │   └── tokens.ts              # NEW: shared runtime DI tokens & contracts
│   └── health/
│       ├── health.module.ts       # MODIFIED: registers HealthService + custom providers
│       ├── health.service.ts      # NEW: business logic with constructor DI
│       └── health.controller.ts   # MODIFIED: delegates to HealthService
└── test/
    ├── helpers/
    │   └── create-test-app.ts     # NEW: reusable TestingModule + Supertest harness
    ├── health.spec.ts             # MODIFIED: uses shared test harness
    └── health.di.spec.ts          # NEW: proves provider replacement via overrideProvider
```

## Step 1: Install `@nestjs/testing`

Add NestJS's official testing package as a dev dependency (matching our NestJS 12 core version):

```bash
npm install -D @nestjs/testing@^12.0.1
```

Create the new directories:

```bash
mkdir -p src/common test/helpers
```

## Step 2: Define Shared DI Tokens and Shared App Configuration

### 1. `src/common/tokens.ts`

Because TypeScript interfaces vanish at runtime, we pair each contract interface (`Clock`, `AppMetadata`) with a unique `Symbol` injection token:

```ts
export const SYSTEM_CLOCK = Symbol('SYSTEM_CLOCK');
export const APP_METADATA = Symbol('APP_METADATA');

export interface Clock {
  now(): Date;
  uptimeSeconds(): number;
}

export interface AppMetadata {
  service: string;
  version: string;
  environment: string;
}
```

### 2. `src/app.setup.ts`

Centralize Express and NestJS runtime settings so production (`src/main.ts`) and every automated test run the exact same HTTP configuration:

```ts
import type { NestExpressApplication } from '@nestjs/platform-express';

export function configureApp(app: NestExpressApplication): void {
  // Hide Express implementation fingerprint
  app.disable('x-powered-by');

  // Enable graceful shutdown lifecycle hooks (SIGTERM / SIGINT)
  app.enableShutdownHooks();

  // Baseline HTTP timeouts to guard against slow-client socket exhaustion
  const server = app.getHttpServer();
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
}
```

Why add `requestTimeout` and `headersTimeout` already? In [HTTP, HTTPS, TLS, and the End-to-End Request Lifecycle](/lesson/http-https-tls), we saw that an open TCP socket consumes kernel file descriptors. Setting explicit timeouts centrally in `configureApp` protects DocuFlow from Slowloris-style stalled connections from Day 1, and ensures tests exercise the exact same server setup.

### 3. Update `src/main.ts`

```ts
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { configureApp } from './app.setup.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  configureApp(app);

  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.BIND ?? '127.0.0.1';

  await app.listen(port, host);
  console.log(`DocuFlow is running at http://${host}:${port}`);
}

await bootstrap();
```

## Step 3: Extract `HealthService` with Constructor Injection

### 1. `src/health/health.service.ts`

```ts
import { Inject, Injectable } from '@nestjs/common';
import {
  APP_METADATA,
  SYSTEM_CLOCK,
  type AppMetadata,
  type Clock,
} from '../common/tokens.js';

export interface HealthReport {
  status: 'ok';
  service: string;
  uptimeSeconds: number;
  timestamp: string;
  version: string;
  environment: string;
}

@Injectable()
export class HealthService {
  constructor(
    @Inject(SYSTEM_CLOCK) private readonly clock: Clock,
    @Inject(APP_METADATA) private readonly metadata: AppMetadata,
  ) {}

  getHealth(): HealthReport {
    return {
      status: 'ok',
      service: this.metadata.service,
      uptimeSeconds: this.clock.uptimeSeconds(),
      timestamp: this.clock.now().toISOString(),
      version: this.metadata.version,
      environment: this.metadata.environment,
    };
  }
}
```

Look at two subtle TypeScript `isolatedModules` + `emitDecoratorMetadata` details here:
- We import `type AppMetadata` and `type Clock` with the `type` keyword because they are interfaces erased at runtime.
- We decorate both parameters with `@Inject(SYSTEM_CLOCK)` and `@Inject(APP_METADATA)` so NestJS resolves them by their runtime `Symbol` tokens rather than failing on erased interfaces.

### 2. Update `src/health/health.controller.ts`

Now `HealthController` becomes a pure, 12-line HTTP adapter:

```ts
import { Controller, Get } from '@nestjs/common';
import { HealthService, type HealthReport } from './health.service.js';

@Controller('health')
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  @Get()
  checkHealth(): HealthReport {
    return this.healthService.getHealth();
  }
}
```

Notice `HealthController` injects `HealthService` directly by its **class reference**—no `@Inject()` needed because `HealthService` is a runtime JavaScript class and `tsc` (`emitDecoratorMetadata: true`) emits `Reflect.metadata('design:paramtypes', [HealthService])` into `dist/health/health.controller.js`.

### 3. Update `src/health/health.module.ts`

Wire the standard class provider (`HealthService`) alongside custom `useValue` and `useFactory` providers:

```ts
import { Module } from '@nestjs/common';
import {
  APP_METADATA,
  SYSTEM_CLOCK,
  type AppMetadata,
  type Clock,
} from '../common/tokens.js';
import { HealthController } from './health.controller.js';
import { HealthService } from './health.service.js';

const systemClockProvider = {
  provide: SYSTEM_CLOCK,
  useValue: {
    now: () => new Date(),
    uptimeSeconds: () => Math.floor(process.uptime()),
  } satisfies Clock,
};

const appMetadataProvider = {
  provide: APP_METADATA,
  useFactory: (): AppMetadata => ({
    service: 'docuflow',
    version: '0.1.0',
    environment: process.env.NODE_ENV ?? 'development',
  }),
};

@Module({
  controllers: [HealthController],
  providers: [HealthService, systemClockProvider, appMetadataProvider],
  exports: [HealthService],
})
export class HealthModule {}
```

Why did we use `useFactory` for `APP_METADATA` instead of a static `useValue`? Because `useFactory` evaluates `process.env.NODE_ENV` **when the module initializes** (rather than once at static file import time), so tests that stub `NODE_ENV` before creating a `TestingModule` see the updated environment cleanly!

## Designing Clean Feature-Module Boundaries for Upcoming `DocumentsModule`

Before moving on to Module 3 ([DocuFlow Milestone 2: Workspace-Scoped Document CRUD and Validation](/lesson/docuflow-documents-crud)), establish the architectural rules every future DocuFlow module will obey:

1. **Feature-vertical folders, never technical-horizontal folders:** Group files by domain feature (`src/health/*`, `src/documents/*`, `src/identity/*`), **not** giant `src/controllers/`, `src/services/`, `src/repositories/` folders. When working on Documents, every related file lives together.
2. **Strict encapsulation via `exports`:** `HealthModule` exports `HealthService`, NOT `SYSTEM_CLOCK` or `APP_METADATA` (unless moved to a dedicated `CommonModule`). Likewise, `DocumentsModule` will expose only its public service contract while keeping its internal repository private.
3. **One-way dependency DAG (no circular imports):** Higher-level feature modules may import shared infrastructure modules (`DatabaseModule`, `IdentityModule`), never vice versa. `AppModule` sits strictly at the top as the composition root.
4. **Transport independence:** Business services like `HealthService` and the upcoming `DocumentsService` never import `express` types (`Request`, `Response`)—only controllers touch HTTP primitives.

## Step 4: Build the Reusable Integration Test Harness

Create `test/helpers/create-test-app.ts` so every test suite across Milestones 1–10 can boot DocuFlow cleanly, apply identical production setup (`configureApp`), and optionally override any NestJS provider token:

**Assembly guide for `test/helpers/create-test-app.ts`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Expose a small harness contract to tests. Keep the framework builder private.**

```ts part=build-docuflow-modular-architecture-test-helpers-create-test-app-ts
import 'reflect-metadata';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from '../../dist/app.module.js';
import { configureApp } from '../../dist/app.setup.js';

export interface ProviderOverride {
  token: unknown;
  useValue: unknown;
}

export interface TestAppContext {
  app: NestExpressApplication;
  http: ReturnType<typeof request>;
  close: () => Promise<void>;
}
```

Imports from dist preserve class and symbol identities. A second source copy could produce different tokens. The close callback gives each test ownership of cleanup.

::::exercise{id="build-docuflow-modular-architecture-test-helpers-create-test-app-ts-2" type="your-turn" title="Override dependencies before compilation"}

Continue `test/helpers/create-test-app.ts` at the current insertion point. Start createTestApp with optional ProviderOverride[] defaulting to empty. Import AppModule into a TestingModuleBuilder and apply every useValue replacement. Leave the function open.

:::hint
Call Test.createTestingModule with an imports array.
:::

:::hint
For each override chain overrideProvider(token).useValue(value) on the builder.
:::

:::solution
```ts part=build-docuflow-modular-architecture-test-helpers-create-test-app-ts
export async function createTestApp(
  overrides: ProviderOverride[] = [],
): Promise<TestAppContext> {
  let builder: TestingModuleBuilder = Test.createTestingModule({
    imports: [AppModule],
  });

  for (const override of overrides) {
    builder = builder.overrideProvider(override.token).useValue(override.useValue);
  }
```

Compilation constructs the graph. Replacing a value after that point could leave already constructed services holding the original dependency. Check the zero-override case through the updated health suite below.
:::
::::

**3 · Create an application from the compiled graph and apply shared setup before initialization.**

```ts part=build-docuflow-modular-architecture-test-helpers-create-test-app-ts
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({
    logger: false,
  });

  configureApp(app);
  await app.init();

  return {
    app,
    http: request(app.getHttpServer()),
    close: () => app.close(),
  };
}
```

The returned client exercises the same configuration as production. Inspect the header check after moving setup. A failure may indicate the harness skipped configureApp even when DI works.

::::complete-implementation{id="build-docuflow-modular-architecture-test-helpers-create-test-app-ts" file="test/helpers/create-test-app.ts" title="create-test-app.ts" assembled="true"}
```ts
import 'reflect-metadata';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from '../../dist/app.module.js';
import { configureApp } from '../../dist/app.setup.js';

export interface ProviderOverride {
  token: unknown;
  useValue: unknown;
}

export interface TestAppContext {
  app: NestExpressApplication;
  http: ReturnType<typeof request>;
  close: () => Promise<void>;
}
export async function createTestApp(
  overrides: ProviderOverride[] = [],
): Promise<TestAppContext> {
  let builder: TestingModuleBuilder = Test.createTestingModule({
    imports: [AppModule],
  });

  for (const override of overrides) {
    builder = builder.overrideProvider(override.token).useValue(override.useValue);
  }
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({
    logger: false,
  });

  configureApp(app);
  await app.init();

  return {
    app,
    http: request(app.getHttpServer()),
    close: () => app.close(),
  };
}
```
::::

Notice how `createTestApp()` scales effortlessly:
- Pass `[]` (no overrides) for full end-to-end integration tests.
- Pass `[{ token: SYSTEM_CLOCK, useValue: fakeClock }]` for deterministic time testing.
- Later in Module 10, pass a fake webhook sender to test signed webhook retries without hitting the real internet!

## Step 5: Update Integration Tests and Prove Dependency Replacement

### 1. Update `test/health.spec.ts` to use the harness

```ts
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestAppContext } from './helpers/create-test-app.js';

describe('GET /health (default production providers)', () => {
  let ctx: TestAppContext;

  beforeAll(async () => {
    ctx = await createTestApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  it('returns 200 OK with live runtime health report and hardened headers', async () => {
    const res = await ctx.http
      .get('/health')
      .expect(200)
      .expect('Content-Type', /application\/json/);

    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.body).toMatchObject({
      status: 'ok',
      service: 'docuflow',
      version: '0.1.0',
    });
    expect(typeof res.body.uptimeSeconds).toBe('number');
    expect(Number.isNaN(Date.parse(res.body.timestamp))).toBe(false);
  });

  it('returns 404 JSON envelope for unknown routes', async () => {
    const res = await ctx.http.get('/no-such-route').expect(404);
    expect(res.body).toMatchObject({
      statusCode: 404,
      error: 'Not Found',
    });
  });
});
```

### 2. Create `test/health.di.spec.ts` proving DI provider replacement

This test imports the exact compiled `Symbol` tokens and `HealthService` class from `dist/` and proves two distinct levels of dependency override:

**Assembly guide for `test/health.di.spec.ts`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Inject a fixed clock and application metadata while leaving the real service in place.**

```ts part=build-docuflow-modular-architecture-test-health-di-spec-ts
import { describe, expect, it } from 'vitest';
import { createTestApp } from './helpers/create-test-app.js';
import { APP_METADATA, SYSTEM_CLOCK } from '../dist/common/tokens.js';
import { HealthService } from '../dist/health/health.service.js';

describe('Dependency Injection & Provider Overrides', () => {
  it('replaces leaf Symbol tokens (SYSTEM_CLOCK and APP_METADATA) deterministically', async () => {
    const fixedDate = new Date('2026-07-04T12:30:00.000Z');
    const ctx = await createTestApp([
      {
        token: SYSTEM_CLOCK,
        useValue: {
          now: () => fixedDate,
          uptimeSeconds: () => 4242,
        },
      },
      {
        token: APP_METADATA,
        useValue: {
          service: 'docuflow-staging',
          version: '9.9.9-test',
          environment: 'test',
        },
      },
    ]);
```

Choosing visibly different values for every field catches partial overrides. A clock returning a Date must still be converted to its serialized representation by the real service.

::::exercise{id="build-docuflow-modular-architecture-test-health-di-spec-ts-2" type="testing-challenge" title="Assert the entire deterministic response"}

Continue `test/health.di.spec.ts` at the current insertion point. Request GET /health from ctx.http, assert 200 and compare every field with the fixed metadata, ISO timestamp, uptime and ok status. Close the context even if an assertion fails and end this case.

:::hint
Use toEqual because all fields are now controlled.
:::

:::hint
Put await ctx.close() inside finally. Use the timestamp string rather than a Date instance.
:::

:::solution
```ts part=build-docuflow-modular-architecture-test-health-di-spec-ts
    try {
      const res = await ctx.http.get('/health').expect(200);
      expect(res.body).toEqual({
        status: 'ok',
        service: 'docuflow-staging',
        uptimeSeconds: 4242,
        timestamp: '2026-07-04T12:30:00.000Z',
        version: '9.9.9-test',
        environment: 'test',
      });
    } finally {
      await ctx.close();
    }
  });
```

Run npm test after finishing this suite. Changing uptime in only the fake should fail precisely this assertion. A real service remains in the path, so a failure can reveal mapping logic as well as wiring.
:::
::::

**3 · Move the replacement boundary up one layer to isolate the controller.**

```ts part=build-docuflow-modular-architecture-test-health-di-spec-ts
  it('replaces an entire class provider (HealthService) through NestJS DI', async () => {
    const stubHealthService = {
      getHealth: () => ({
        status: 'ok' as const,
        service: 'stubbed-service',
        uptimeSeconds: 0,
        timestamp: '2026-01-01T00:00:00.000Z',
        version: '0.0.0',
        environment: 'stub',
      }),
    };

    const ctx = await createTestApp([
      { token: HealthService, useValue: stubHealthService },
    ]);

    try {
      const res = await ctx.http.get('/health').expect(200);
      expect(res.body.service).toBe('stubbed-service');
      expect(res.body.environment).toBe('stub');
    } finally {
      await ctx.close();
    }
  });
});
```

The service stub makes its two distinctive fields observable over HTTP. A passing case proves delegation and serialization but cannot prove the real service uses the clock. Keep both tests and verify both run.

::::complete-implementation{id="build-docuflow-modular-architecture-test-health-di-spec-ts" file="test/health.di.spec.ts" title="health.di.spec.ts" assembled="true"}
```ts
import { describe, expect, it } from 'vitest';
import { createTestApp } from './helpers/create-test-app.js';
import { APP_METADATA, SYSTEM_CLOCK } from '../dist/common/tokens.js';
import { HealthService } from '../dist/health/health.service.js';

describe('Dependency Injection & Provider Overrides', () => {
  it('replaces leaf Symbol tokens (SYSTEM_CLOCK and APP_METADATA) deterministically', async () => {
    const fixedDate = new Date('2026-07-04T12:30:00.000Z');
    const ctx = await createTestApp([
      {
        token: SYSTEM_CLOCK,
        useValue: {
          now: () => fixedDate,
          uptimeSeconds: () => 4242,
        },
      },
      {
        token: APP_METADATA,
        useValue: {
          service: 'docuflow-staging',
          version: '9.9.9-test',
          environment: 'test',
        },
      },
    ]);
    try {
      const res = await ctx.http.get('/health').expect(200);
      expect(res.body).toEqual({
        status: 'ok',
        service: 'docuflow-staging',
        uptimeSeconds: 4242,
        timestamp: '2026-07-04T12:30:00.000Z',
        version: '9.9.9-test',
        environment: 'test',
      });
    } finally {
      await ctx.close();
    }
  });
  it('replaces an entire class provider (HealthService) through NestJS DI', async () => {
    const stubHealthService = {
      getHealth: () => ({
        status: 'ok' as const,
        service: 'stubbed-service',
        uptimeSeconds: 0,
        timestamp: '2026-01-01T00:00:00.000Z',
        version: '0.0.0',
        environment: 'stub',
      }),
    };

    const ctx = await createTestApp([
      { token: HealthService, useValue: stubHealthService },
    ]);

    try {
      const res = await ctx.http.get('/health').expect(200);
      expect(res.body.service).toBe('stubbed-service');
      expect(res.body.environment).toBe('stub');
    } finally {
      await ctx.close();
    }
  });
});
```
::::

## Step 6: Build and Verify Everything

Run the build and full test suite:

```bash
npm test
```

Expected output:

```text
> docuflow@0.1.0 test
> npm run build && vitest run

 ✓ test/health.spec.ts (2 tests) 38ms
 ✓ test/health.di.spec.ts (2 tests) 41ms

 Test Files  2 passed (2)
      Tests  4 passed (4)
```

Also verify the production server boots cleanly from `dist/main.js`:

```bash
npm start
# In another terminal:
curl -s http://127.0.0.1:3000/health
```

## Troubleshooting and Debugging Guide

| Error Symptom | Root Cause | Fix |
| :--- | :--- | :--- |
| `Nest can't resolve dependencies of the HealthService (?, ?)` | Missing `@Inject(SYSTEM_CLOCK)` / `@Inject(APP_METADATA)` on interface-typed parameters | Add explicit `@Inject(TOKEN)` decorators matching the exact tokens registered in `HealthModule` |
| `overrideProvider(SYSTEM_CLOCK)` appears to have no effect! | Imported `SYSTEM_CLOCK` from `../src/common/tokens.ts` in the test while `AppModule` imported `../dist/common/tokens.js`, creating **two different `Symbol()` instances**! | Always import tokens and modules from `../dist/...js` in tests so the `Symbol` object identity matches the compiled app |
| `TypeError: Cannot read properties of undefined (reading 'getHealth')` inside `HealthController` | Imported `AppModule` from `../src/app.module.ts` via Vitest/esbuild instead of compiled `../dist/app.module.js` | Ensure `test/helpers/create-test-app.ts` imports `../../dist/app.module.js` and run `npm test` |
| Vitest hangs after tests pass | Forgot `await ctx.close()` in `afterAll` or `finally` | Always close every `TestAppContext` in `afterAll` or `try/finally` |

Look closely at the second row in that troubleshooting table—it is one of the most illuminating debugging lessons in JavaScript ESM: `Symbol('SYSTEM_CLOCK') !== Symbol('SYSTEM_CLOCK')` if two separate module files execute the `Symbol(...)` call independently! Importing consistently from `dist/` guarantees single-module identity across your app and test suite.

## Independent Implementation Challenges

1. **Direct unit test of `HealthService` (no HTTP, no NestJS):** Create `test/health.service.unit.spec.ts` that instantiates `new HealthService(fakeClock, fakeMeta)` directly in pure TypeScript/JavaScript without booting `TestingModule` or Express. Compare its execution time (~1ms) against the full HTTP integration tests (~40ms) and note when each test style shines.
2. **Add a `/health/live` endpoint backed by `HealthService`:** Add `getLiveness()` to `HealthService` returning `{ status: 'alive', timestamp: this.clock.now().toISOString() }`, wire `@Get('live')` in `HealthController`, and add a deterministic clock test in `test/health.di.spec.ts`.
3. **Simulate a failing dependency:** Add a test in `test/health.di.spec.ts` where an overridden `HealthService.getHealth()` throws `new Error('unexpected failure')`. Assert via Supertest that NestJS's built-in Exception Filter catches it, returns HTTP `500`, and does **not** leak the `'unexpected failure'` message or stack trace to the client.

## Acceptance Criteria Checklist

- [ ] `src/app.setup.ts` centralizes `x-powered-by` removal, shutdown hooks, and HTTP timeouts, and is called by both `src/main.ts` and `test/helpers/create-test-app.ts`.
- [ ] `HealthController` delegates all logic to an injected `HealthService` and contains zero direct `Date`, `process.uptime()`, or `process.env` calls.
- [ ] `HealthService` injects `SYSTEM_CLOCK` and `APP_METADATA` via runtime `Symbol` tokens defined in `src/common/tokens.ts`.
- [ ] `test/helpers/create-test-app.ts` builds a `TestingModule` against compiled `dist/` ESM artifacts and supports arbitrary provider overrides.
- [ ] `npm test` builds cleanly and passes all integration and DI-override tests (including exact timestamp and uptime assertions).
- [ ] Module 2 is complete—you are ready to start Module 3 ([HTTP Methods, Status Codes, and Wire Semantics](/lesson/http-methods-status-codes)) and build DocuFlow's Document Management API!

## References and Further Reading

- [NestJS Modules & Encapsulation](https://docs.nestjs.com/modules) — Official guide to feature modules, shared modules, and dependency boundaries.
- [NestJS Testing Guide](https://docs.nestjs.com/fundamentals/testing) — Complete reference for `Test.createTestingModule()`, `.overrideProvider()`, and integration testing.
- [NestJS Lifecycle Events & Shutdown Hooks](https://docs.nestjs.com/fundamentals/lifecycle-events) — How `enableShutdownHooks()` coordinates graceful termination on `SIGTERM`/`SIGINT`.
