## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed [Why Backend Frameworks Exist and NestJS Architecture](/lesson/why-frameworks-nestjs-architecture) and [JavaScript and TypeScript Transition Guide for Programmers](/lesson/js-ts-for-programmers).

By the end of this lesson, you will be able to:

- Diagnose tight object-construction coupling and explain why calling `new ConcreteDependency()` inside a class makes systems rigid and hard to test.
- Refactor tightly coupled classes using manual constructor Dependency Injection (DI) and explain the **Inversion of Control (IoC)** principle.
- Build a working mini IoC/DI container in pure Node.js to understand exactly how NestJS resolves dependency graphs.
- Configure NestJS `@Injectable()` providers, custom providers (`useClass`, `useValue`, `useFactory`), injection tokens (`@Inject()`), and provider scopes (`DEFAULT`, `REQUEST`, `TRANSIENT`).
- Replace real infrastructure dependencies with deterministic test doubles using NestJS's `TestingModule` and `.overrideProvider()`.

## The Engineering Problem: Object Construction Coupling

Suppose you write a `HealthService` that reports service uptime and checks whether PostgreSQL is reachable. A natural first implementation looks like this:

```ts
// TIGHTLY COUPLED: HealthService constructs its own dependencies
import { PostgresClient } from './postgres.client.js';

export class HealthService {
  private readonly db = new PostgresClient(process.env.DATABASE_URL!);

  async getStatus() {
    const dbOk = await this.db.ping();
    return {
      status: dbOk ? 'ok' : 'degraded',
      checkedAt: new Date().toISOString(),
    };
  }
}
```

At first glance, this looks compact. In a real backend codebase, it creates four serious problems:

1. **Untestable without live infrastructure:** You cannot unit-test what `HealthService` returns when the database is down without literally booting PostgreSQL and killing it mid-test—nor can you assert an exact `checkedAt` timestamp because `new Date()` reads the live wall clock.
2. **Duplicate resource pools:** If `HealthService`, `DocumentsService`, and `AuthService` each run `new PostgresClient(...)`, your server opens three separate connection pools instead of sharing one bounded pool.
3. **Rigid configuration:** Changing how `PostgresClient` is constructed (adding timeouts or TLS certificates) forces you to edit every class that instantiates it.
4. **Hidden dependencies:** Looking at `new HealthService()` tells a caller nothing about the fact that it secretly reads `process.env.DATABASE_URL` and opens TCP sockets.

## Step 1: Manual Constructor Dependency Injection

The solution begins with a simple object-oriented principle—**Dependency Injection (DI)**: a class should **declare** what it needs in its constructor and let its caller **supply** those dependencies, rather than constructing them itself.

```ts
export interface Clock {
  now(): Date;
}

export interface DatabaseProbe {
  ping(): Promise<boolean>;
}

export class HealthService {
  constructor(
    private readonly db: DatabaseProbe,
    private readonly clock: Clock,
  ) {}

  async getStatus() {
    const dbOk = await this.db.ping();
    return {
      status: dbOk ? 'ok' : 'degraded',
      checkedAt: this.clock.now().toISOString(),
    };
  }
}
```

Look at what just happened without any framework at all:
- In production, your startup file wires `new HealthService(sharedPostgresPool, systemClock)`.
- In a test, you pass `new HealthService({ ping: async () => false }, { now: () => new Date('2026-01-01T00:00:00.000Z') })` and verify the exact degraded response in 1 millisecond with zero external databases!

## Step 2: Inversion of Control (IoC) and DI Containers

Manual constructor injection works beautifully for 5 classes. Now imagine an application with 60 classes—where `DocumentsController` needs `DocumentsService`, which needs `DocumentsRepository`, `ObjectStorageClient`, and `WorkspaceQuotaService`, which needs `DatabasePool` and `Logger`. Wiring 60 `new ...()` calls in exact topological order inside `main.ts` becomes tedious boilerplate.

**Inversion of Control (IoC)** shifts object instantiation and wiring from your code into a **DI Container**. Instead of your code calling `new` everywhere, you register blueprints ("providers") with the container, and the container inspects each class's dependency list, instantiates dependencies in topological order, caches singletons, and injects them automatically.

```mermaid
flowchart TD
    APP["AppModule (Composition Root)"] --> CONT["IoC / DI Container"]
    CONT -->|"1. Resolve leaf providers"| DB["DatabasePool (Singleton)"]
    CONT -->|"1. Resolve leaf providers"| CLK["CLOCK Token (Value Provider)"]
    CONT -->|"2. Inject DB + CLOCK"| SVC["HealthService (Singleton)"]
    CONT -->|"3. Inject HealthService"| CTRL["HealthController"]
    TEST["Test Harness (TestingModule)"] -.->|"overrideProvider(CLOCK).useValue(fakeClock)"| CONT
```

Notice the **Dependency Inversion Principle (the "D" in SOLID)** working hand in hand with IoC: high-level business logic (`HealthService`) depends on narrow contracts (`Clock`, `DatabaseProbe`), not concrete low-level implementations.

## Executable Experiment: Building a Mini IoC Container from Scratch

Before using NestJS's `@Injectable()`, let's build a 65-line working IoC container in plain Node.js supporting singleton caching, constructor injection, circular-dependency detection, and test overrides.

- **Filename:** `mini-di-container-lab.mjs`
- **Dependencies:** Node.js 24 built-ins only
- **Command:** `node mini-di-container-lab.mjs`

**Assembly guide for `mini-di-container-lab.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Separate registration recipes, constructed instances and the current dependency path.**

```js part=build-di-ioc-providers-mini-di-container-lab-mjs
// mini-di-container-lab.mjs

class MiniContainer {
  #registry = new Map();
  #singletons = new Map();
  #resolving = new Set();

  registerValue(token, value) {
    this.#registry.set(token, { kind: 'value', value });
  }

  registerClass(token, TargetClass, deps = []) {
    this.#registry.set(token, { kind: 'class', TargetClass, deps });
  }

  registerFactory(token, factory, deps = []) {
    this.#registry.set(token, { kind: 'factory', factory, deps });
  }
```

Private fields keep incomplete work invisible outside the container. Registration records dependencies in constructor order without executing the constructors. Register everything before resolving because this cache has no invalidation policy.

::::exercise{id="build-di-ioc-providers-mini-di-container-lab-mjs-2" type="your-turn" title="Protect the resolution path"}

Continue `mini-di-container-lab.mjs` at the current insertion point. Start resolve(token). Return cached values, obtain entry from the registry and throw distinct errors for a missing provider and a token already being resolved. Leave the method open.

:::hint
Map.has also recognizes cached false or undefined values.
:::

:::hint
Test the active set after looking up the recipe. Use String(token) so symbols can appear in diagnostics.
:::

:::solution
```js part=build-di-ioc-providers-mini-di-container-lab-mjs
  resolve(token) {
    if (this.#singletons.has(token)) {
      return this.#singletons.get(token);
    }
    const entry = this.#registry.get(token);
    if (!entry) {
      throw new Error(`No provider registered for token: ${String(token)}`);
    }
    if (this.#resolving.has(token)) {
      throw new Error(`Circular dependency detected while resolving: ${String(token)}`);
    }
```

Trace A requesting B requesting A. The second A has no cached instance yet but is active, so fail immediately. A missing B should produce a registration error instead. Try both graphs after completing the class.
:::
::::

**3 · Build dependencies depth first and cache only successful results.**

```js part=build-di-ioc-providers-mini-di-container-lab-mjs
    this.#resolving.add(token);
    try {
      let instance;
      if (entry.kind === 'value') {
        instance = entry.value;
      } else if (entry.kind === 'class') {
        const args = entry.deps.map((depToken) => this.resolve(depToken));
        instance = new entry.TargetClass(...args);
      } else if (entry.kind === 'factory') {
        const args = entry.deps.map((depToken) => this.resolve(depToken));
        instance = entry.factory(...args);
      }
      this.#singletons.set(token, instance);
      return instance;
    } finally {
      this.#resolving.delete(token);
    }
  }
}
```

A class requires new while a factory is called directly. Both receive the recursively resolved arguments. Finally clears the path even on failure. Repeat a lookup after registering a missing dependency to check that a stale cycle error cannot hide the repair.

**4 · Give time and configuration stable runtime identities and keep construction outside the business classes.**

```js part=build-di-ioc-providers-mini-di-container-lab-mjs
// Application classes using pure constructor injection
const CLOCK = Symbol('CLOCK');
const CONFIG = Symbol('CONFIG');

class HealthService {
  constructor(clock, config) {
    this.clock = clock;
    this.config = config;
  }
  getHealth() {
    return {
      status: 'ok',
      service: this.config.serviceName,
      timestamp: this.clock.now().toISOString(),
    };
  }
}

class HealthController {
  constructor(healthService) {
    this.healthService = healthService;
  }
  handleGet() {
    return this.healthService.getHealth();
  }
}
```

Two calls to Symbol with the same description create distinct tokens. Reuse these constants when wiring. Check that neither business class needs a container reference.

**5 · Build the production graph and resolve its root twice.**

```js part=build-di-ioc-providers-mini-di-container-lab-mjs
// 1. Production container wiring
const prod = new MiniContainer();
prod.registerValue(CLOCK, { now: () => new Date() });
prod.registerFactory(CONFIG, () => ({ serviceName: process.env.SERVICE_NAME ?? 'docuflow' }));
prod.registerClass(HealthService, HealthService, [CLOCK, CONFIG]);
prod.registerClass(HealthController, HealthController, [HealthService]);

const ctrl1 = prod.resolve(HealthController);
const ctrl2 = prod.resolve(HealthController);
console.log('1. Same singleton instance reused:', ctrl1 === ctrl2);
console.log('2. Production response:', ctrl1.handleGet());
```

The container reaches the clock through the service. Reference equality across two resolutions demonstrates the chosen lifetime. Request-specific state would be unsafe on this shared controller.

::::exercise{id="build-di-ioc-providers-mini-di-container-lab-mjs-6" type="testing-challenge" title="Replace nondeterministic leaves"}

Continue `mini-di-container-lab.mjs` at the current insertion point. Build a fresh test container. Use a clock fixed at 2026-05-01T12:00:00.000Z and configuration named docuflow-test. Reuse both classes, then print handleGet from the resolved controller.

:::hint
Replace the CLOCK and CONFIG recipes before resolving anything.
:::

:::hint
Register both leaves as values. Copy the class dependency arrays from production unchanged.
:::

:::solution
```js part=build-di-ioc-providers-mini-di-container-lab-mjs
// 2. Test container wiring: override only the CLOCK token
const test = new MiniContainer();
test.registerValue(CLOCK, { now: () => new Date('2026-05-01T12:00:00.000Z') });
test.registerValue(CONFIG, { serviceName: 'docuflow-test' });
test.registerClass(HealthService, HealthService, [CLOCK, CONFIG]);
test.registerClass(HealthController, HealthController, [HealthService]);

console.log('3. Deterministic test response:', test.resolve(HealthController).handleGet());
```

Run twice. The test response must stay identical even if production timestamps differ. A fresh container prevents the production singleton from retaining the old clock. This verifies wiring without modifying global time.
:::
::::

::::complete-implementation{id="build-di-ioc-providers-mini-di-container-lab-mjs" file="mini-di-container-lab.mjs" title="mini-di-container-lab.mjs" assembled="true"}
```js
// mini-di-container-lab.mjs

class MiniContainer {
  #registry = new Map();
  #singletons = new Map();
  #resolving = new Set();

  registerValue(token, value) {
    this.#registry.set(token, { kind: 'value', value });
  }

  registerClass(token, TargetClass, deps = []) {
    this.#registry.set(token, { kind: 'class', TargetClass, deps });
  }

  registerFactory(token, factory, deps = []) {
    this.#registry.set(token, { kind: 'factory', factory, deps });
  }
  resolve(token) {
    if (this.#singletons.has(token)) {
      return this.#singletons.get(token);
    }
    const entry = this.#registry.get(token);
    if (!entry) {
      throw new Error(`No provider registered for token: ${String(token)}`);
    }
    if (this.#resolving.has(token)) {
      throw new Error(`Circular dependency detected while resolving: ${String(token)}`);
    }
    this.#resolving.add(token);
    try {
      let instance;
      if (entry.kind === 'value') {
        instance = entry.value;
      } else if (entry.kind === 'class') {
        const args = entry.deps.map((depToken) => this.resolve(depToken));
        instance = new entry.TargetClass(...args);
      } else if (entry.kind === 'factory') {
        const args = entry.deps.map((depToken) => this.resolve(depToken));
        instance = entry.factory(...args);
      }
      this.#singletons.set(token, instance);
      return instance;
    } finally {
      this.#resolving.delete(token);
    }
  }
}
// Application classes using pure constructor injection
const CLOCK = Symbol('CLOCK');
const CONFIG = Symbol('CONFIG');

class HealthService {
  constructor(clock, config) {
    this.clock = clock;
    this.config = config;
  }
  getHealth() {
    return {
      status: 'ok',
      service: this.config.serviceName,
      timestamp: this.clock.now().toISOString(),
    };
  }
}

class HealthController {
  constructor(healthService) {
    this.healthService = healthService;
  }
  handleGet() {
    return this.healthService.getHealth();
  }
}
// 1. Production container wiring
const prod = new MiniContainer();
prod.registerValue(CLOCK, { now: () => new Date() });
prod.registerFactory(CONFIG, () => ({ serviceName: process.env.SERVICE_NAME ?? 'docuflow' }));
prod.registerClass(HealthService, HealthService, [CLOCK, CONFIG]);
prod.registerClass(HealthController, HealthController, [HealthService]);

const ctrl1 = prod.resolve(HealthController);
const ctrl2 = prod.resolve(HealthController);
console.log('1. Same singleton instance reused:', ctrl1 === ctrl2);
console.log('2. Production response:', ctrl1.handleGet());
// 2. Test container wiring: override only the CLOCK token
const test = new MiniContainer();
test.registerValue(CLOCK, { now: () => new Date('2026-05-01T12:00:00.000Z') });
test.registerValue(CONFIG, { serviceName: 'docuflow-test' });
test.registerClass(HealthService, HealthService, [CLOCK, CONFIG]);
test.registerClass(HealthController, HealthController, [HealthService]);

console.log('3. Deterministic test response:', test.resolve(HealthController).handleGet());
```
::::

**Expected output:**

```text
1. Same singleton instance reused: true
2. Production response: { status: 'ok', service: 'docuflow', timestamp: '2026-12-21T14:55:00.123Z' }
3. Deterministic test response: { status: 'ok', service: 'docuflow-test', timestamp: '2026-05-01T12:00:00.000Z' }
```

*(Line 2's timestamp reflects your local machine's current UTC clock.)*

Notice how `MiniContainer` works: every provider has a **token** (a class constructor, a `Symbol`, or a `string`), a recipe (`value`, `class`, or `factory`), and a list of dependency tokens. NestJS's DI container uses the exact same algorithm, except TypeScript's `emitDecoratorMetadata` fills in the `deps` array automatically for class-typed constructor parameters!

## NestJS Providers: Standard, Custom, and Scopes

### Standard Class Providers (`@Injectable()`)

In NestJS, adding `@Injectable()` to a class tells TypeScript to emit `design:paramtypes` metadata and marks the class as eligible for container management:

```ts
@Injectable()
export class HealthService {
  getStatus() {
    return { status: 'ok' };
  }
}

@Controller('health')
export class HealthController {
  // NestJS reads design:paramtypes -> [HealthService] and injects the singleton
  constructor(private readonly healthService: HealthService) {}

  @Get()
  check() {
    return this.healthService.getStatus();
  }
}
```

Registering `providers: [HealthService]` in `@Module(...)` is shorthand for `{ provide: HealthService, useClass: HealthService }`.

### Custom Providers: `useClass`, `useValue`, and `useFactory`

Remember from [JavaScript and TypeScript Transition Guide for Programmers](/lesson/js-ts-for-programmers) that **TypeScript interfaces are erased at runtime**. You cannot write `constructor(private readonly clock: Clock)` and expect NestJS to know what `Clock` is—at runtime, `design:paramtypes` only sees `Object`!

Instead, you define a **runtime injection token** (a `Symbol` or string constant) and pair it with `@Inject(TOKEN)` and one of NestJS's custom provider recipes:

```ts
export const SYSTEM_CLOCK = Symbol('SYSTEM_CLOCK');

export interface Clock {
  now(): Date;
}

// 1. useValue: inject a constant object, config, or test double
const clockProvider = {
  provide: SYSTEM_CLOCK,
  useValue: { now: () => new Date() } satisfies Clock,
};

// 2. useClass: swap implementations based on environment
const storageProvider = {
  provide: 'OBJECT_STORAGE',
  useClass: process.env.NODE_ENV === 'test' ? InMemoryStorage : S3Storage,
};

// 3. useFactory: run logic (sync or async!) with injected dependencies
const configProvider = {
  provide: 'APP_CONFIG',
  inject: ['RAW_ENV'],
  useFactory: (env: NodeJS.ProcessEnv) => ({
    port: Number(env.PORT ?? 3000),
    environment: env.NODE_ENV ?? 'development',
  }),
};
```

Inside any consumer class, use `@Inject(SYSTEM_CLOCK)` to link the parameter to the token:

```ts
@Injectable()
export class HealthService {
  constructor(@Inject(SYSTEM_CLOCK) private readonly clock: Clock) {}
}
```

### Provider Scopes and Their Performance Cost

NestJS supports three provider lifetimes:

| Scope | Lifetime | Trade-Off & Guidance |
| :--- | :--- | :--- |
| `Scope.DEFAULT` **(Singleton)** | One shared instance created at application bootstrap and reused for every request | **Use for 99% of providers.** Fastest (zero per-request allocation). Keep singletons stateless regarding individual requests! |
| `Scope.REQUEST` | New instance created for every incoming HTTP request and garbage-collected afterward | **Bubbles up the entire dependency chain**—any controller or service injecting a `REQUEST`-scoped provider also becomes `REQUEST`-scoped, hurting throughput and memory. Prefer `AsyncLocalStorage` (Module 9) for per-request context like `X-Request-ID`. |
| `Scope.TRANSIENT` | Brand-new instance for every consumer that injects it | Useful occasionally for isolated helper utilities (e.g., per-class named loggers). |

## Replacing Dependencies in Tests with `TestingModule`

The biggest practical payoff of DI appears in automated tests. NestJS provides `@nestjs/testing` (`Test.createTestingModule`), which boots the exact same module graph as production while letting you surgically swap any provider:

```ts
const moduleRef = await Test.createTestingModule({
  imports: [AppModule],
})
  .overrideProvider(SYSTEM_CLOCK)
  .useValue({ now: () => new Date('2026-01-01T00:00:00.000Z') })
  .compile();

const app = moduleRef.createNestApplication();
await app.init();
```

Your HTTP routing, middleware, controllers, and services run identically to production—only the single leaf dependency (`SYSTEM_CLOCK`, or later an outbound webhook sender) is replaced with a deterministic double. You will implement and run this exact test pattern in DocuFlow in [DocuFlow Milestone 1: Modular Architecture and Test Harness](/lesson/docuflow-modular-architecture).

## Common Mistakes and Production Failure Scenarios

1. **Injecting an interface without `@Inject(TOKEN)`.** Because interfaces vanish during TypeScript compilation, NestJS throws `UnknownDependenciesException: Nest can't resolve dependencies of the HealthService (?)` at startup. Always use a `class` token or an explicit `Symbol`/string token with `@Inject()`.
2. **Storing per-request user data on a singleton service property (`this.currentUser = user`).** Because `Scope.DEFAULT` shares one instance across all concurrent requests on the event loop, Request B overwrites `this.currentUser` while Request A is `await`ing PostgreSQL—causing catastrophic cross-tenant data leaks! Always pass request-scoped values as method arguments (or use `AsyncLocalStorage`).
3. **Forgetting to add a provider to `@Module({ providers: [...] })` or `exports: [...]`.** Putting `@Injectable()` on a class does **not** automatically register it with NestJS; it must be listed in a module's `providers` array (and `exports` if another module needs it).
4. **Overusing `Scope.REQUEST`.** Turning one low-level logger into `Scope.REQUEST` silently forces every service and controller in the application to re-instantiate on every HTTP request, degrading throughput dramatically under load.
5. **Running TypeScript directly with a transpiler that strips decorator metadata (like esbuild/tsx/Vitest default transform) without knowing it.** Tools that do not emit `design:paramtypes` cause constructor injection without `@Inject()` to fail with `undefined` parameters. That is why DocuFlow compiles TypeScript with `tsc` (`npm run build`) and tests the compiled `dist/` ESM modules directly—or pairs tokens with explicit `@Inject()`.

## Exercises and Knowledge Checks

1. **Circular dependency test:** In `mini-di-container-lab.mjs`, register two classes `ServiceA` (depends on `ServiceB`) and `ServiceB` (depends on `ServiceA`), then call `resolve(ServiceA)`. Verify that `MiniContainer` throws `Circular dependency detected` instead of crashing with `RangeError: Maximum call stack size exceeded`.
2. **Choosing custom provider recipes:** For each dependency below, choose `useClass`, `useValue`, or `useFactory` and justify your choice:
   - An immutable `{ version: '0.1.0', service: 'docuflow' }` metadata object
   - An asynchronous PostgreSQL connection pool initialized from `DATABASE_URL` that runs `SELECT 1` before startup finishes
   - Swapping `RealEmailSender` for `ConsoleEmailSender` when `NODE_ENV === 'development'`
3. **Concurrency bug analysis:** Explain step-by-step how two concurrent requests (`User A` from workspace `acme` and `User B` from workspace `globex`) corrupt each other if a singleton `DocumentsService` stores `this.activeWorkspaceId = workspaceId` before calling `await this.repo.findAll()`.
4. **Token design:** Why is `export const SYSTEM_CLOCK = Symbol('SYSTEM_CLOCK')` safer than a plain string `'CLOCK'` as a DI token in a large multi-module codebase?

## References and Further Reading

- [NestJS Custom Providers & Dependency Injection](https://docs.nestjs.com/fundamentals/custom-providers) — Official documentation for `useValue`, `useClass`, `useFactory`, and non-class injection tokens.
- [NestJS Injection Scopes](https://docs.nestjs.com/fundamentals/injection-scopes) — Performance characteristics and hierarchy bubbling rules for `DEFAULT`, `REQUEST`, and `TRANSIENT` scopes.
- [NestJS Testing Fundamentals](https://docs.nestjs.com/fundamentals/testing) — Using `Test.createTestingModule()` and `.overrideProvider()` for isolated integration tests.
