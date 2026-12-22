## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed [Dependency Injection, Inversion of Control, and Providers](/lesson/di-ioc-providers) and [Why Backend Frameworks Exist and NestJS Architecture](/lesson/why-frameworks-nestjs-architecture).

By the end of this lesson, you will be able to:

- Trace the complete NestJS request lifecycle in exact execution order from incoming HTTP request to serialized response.
- Distinguish the exact responsibility boundaries of **Middleware**, **Guards**, **Interceptors**, **Pipes**, **Route Handlers**, and **Exception Filters**.
- Predict how scope precedence (Global -> Controller -> Route) orders multiple hooks of the same kind, including the reverse "onion" unwinding order of Interceptors and Exception Filters.
- Trace what happens when any stage short-circuits or throws an exception.
- Choose the correct lifecycle hook for cross-cutting concerns such as request correlation IDs, RBAC authorization, DTO validation, response timing, and error formatting.

## The Engineering Problem: Putting Cross-Cutting Logic in the Wrong Layer

::::visualization{id="trace-nest-guards-pipes-errors" kind="nest" title="Successful and rejected NestJS requests"}
::::

Every backend request requires far more than running one service method. For a single `POST /api/v1/workspaces/acme/documents` request in DocuFlow, the server must:

1. Generate and attach an `X-Request-ID` header and start a request timer.
2. Verify the caller's Bearer session token and check that the user has `writer` permissions in workspace `acme`.
3. Parse, validate, and transform the JSON body so invalid types or unknown fields are rejected with `400 Bad Request`.
4. Execute the business logic in `DocumentsController` and `DocumentsService`.
5. Measure total latency, record metrics, and emit a structured JSON access log.
6. Translate any thrown error (domain conflict, forbidden access, or unexpected crash) into a safe, consistent JSON error response without leaking stack traces.

If engineers dump all six concerns into Express middleware—or copy-paste them into every controller method—subtle security and correctness bugs emerge immediately:

- **Validating bodies in middleware before authentication** lets unauthenticated attackers force your server to spend CPU parsing and validating huge payloads.
- **Checking authorization inside a Pipe** breaks separation of concerns and leaks validation details (`400 Bad Request` on field names) to callers who should have received `401 Unauthorized` or `403 Forbidden` first.
- **Catching errors inside individual controllers** produces inconsistent error formats across routes and misses errors thrown earlier in guards or pipes.

NestJS solves this by defining a strict, deterministic **Request Lifecycle Pipeline** where each primitive has a single, unambiguous job and execution slot.

## The Complete NestJS Request Lifecycle

Every HTTP request entering NestJS traverses the following pipeline in exact order:

```mermaid
flowchart TD
    REQ["Incoming HTTP Request (Express)"] --> MW["1. Middleware (Global, then Module-bound)"]
    MW --> GUARD["2. Guards (Global -> Controller -> Route)\nReturn true or throw 401/403"]
    GUARD --> INT_PRE["3. Interceptors - Before (Global -> Controller -> Route)"]
    INT_PRE --> PIPE["4. Pipes (Global -> Controller -> Route -> Param)\nValidate & Transform Inputs"]
    PIPE --> HANDLER["5. Route Handler (Controller Method) + Services"]
    HANDLER --> INT_POST["6. Interceptors - After (Route -> Controller -> Global)\nReverse Onion Order"]
    INT_POST --> RES["HTTP Response Sent to Client"]
    GUARD -.->|"Throws HttpException"| FILTER["7. Exception Filters (Route -> Controller -> Global)\nFormat Error Envelope"]
    INT_PRE -.->|"Throws Error"| FILTER
    PIPE -.->|"Throws BadRequestException"| FILTER
    HANDLER -.->|"Throws Error"| FILTER
    INT_POST -.->|"Throws Error"| FILTER
    FILTER --> RES
```

Notice two crucial structural properties in that diagram:

1. **Pre-handler stages run outside-in** (`Global -> Controller -> Route`).
2. **Post-handler Interceptors and Exception Filters run inside-out** (`Route -> Controller -> Global`), forming an "onion" around the route handler. A route-specific exception filter gets the first chance to handle an error before falling back to a controller filter and finally a global filter.

## Exact Responsibility Boundaries of Each Layer

Memorizing the order is only half the skill; knowing **what belongs where** is what produces clean backend architectures.

### 1. Middleware (Transport-Level Preprocessing)

Middleware is standard Express middleware (`(req, res, next) => void`) executing **before** NestJS knows which controller class or route handler method will run. Because it runs before route matching and lacks NestJS's `ExecutionContext`, it cannot inspect `@Controller()` or `@Get()` decorator metadata.

- **Use for:** Request ID assignment (`X-Request-ID`), security headers (`X-Content-Type-Options: nosniff`, `Cache-Control`), raw access logging on `res.on('finish')`, CORS headers, and low-level body parsing.
- **Do NOT use for:** Role-based authorization that depends on route metadata, or DTO validation.

### 2. Guards (`CanActivate`) — Authentication & Authorization Gatekeeper

Guards execute immediately after Middleware and **before** Interceptors or Pipes. A Guard receives NestJS's `ExecutionContext` (so it knows the exact controller class, handler method, and custom decorators like `@RequireRole('writer')`) and returns a `boolean` (or `Promise<boolean>`).

- Returning `true` allows the request to proceed.
- Returning `false` automatically throws `403 ForbiddenException` (or the Guard can explicitly throw `401 UnauthorizedException` when credentials are missing or expired).
- **Use for:** Session token verification, API key verification, workspace membership checks, and RBAC permission enforcement.
- **Why Guards run before Pipes:** An unauthorized request is rejected immediately with `401`/`403` before spending resources transforming payloads or revealing schema validation rules.

### 3. Interceptors (`NestInterceptor`) — Around-Advice Wrapper

Interceptors wrap the execution of the handler using RxJS Observables (`next.handle()`). Code **before** `next.handle()` runs before Pipes and the controller; operators chained onto `next.handle().pipe(...)` run **after** the controller returns a value.

- **Use for:** Measuring handler execution duration, structured response wrapping/transformation, response caching, enforcing handler timeouts, and stripping internal fields during serialization.
- **Crucial detail:** An Interceptor's post-handler code sees normal return values via `map()`/`tap()`, and can observe errors via `catchError()`. If a Guard returns `false`, Interceptors **never run** at all.

### 4. Pipes (`PipeTransform`) — Input Transformation and Runtime Validation

Pipes run right before the controller method is invoked, operating directly on each extracted parameter (`@Param()`, `@Query()`, `@Body()`). Remember from [JavaScript and TypeScript Transition Guide for Programmers](/lesson/js-ts-for-programmers) that TypeScript types vanish at runtime: **Pipes are the runtime gatekeepers that turn untrusted `unknown` wire data into verified values.**

- **Transformation:** Converting route parameter string `"42"` into integer `42` (`ParseIntPipe`) or trimming whitespace.
- **Validation:** Checking that a JSON body matches allowed keys and types, throwing `400 Bad Request` if invalid—so the controller method is **never called** with corrupt inputs.

### 5. Route Handler (Controller Method)

Executes only after Middleware, every Guard, pre-Interceptors, and every Pipe have succeeded. Delegates work to injected Services and returns a domain result or response payload.

### 6. Exception Filters (`ExceptionFilter`) — Centralized Error Translation

Whenever any Guard, Interceptor, Pipe, or Route Handler throws an error (either a NestJS `HttpException` like `NotFoundException` or an unexpected runtime `Error`), NestJS aborts the remaining normal stages and routes the error to the nearest matching Exception Filter.

- **Built-in behavior:** NestJS ships a default `BaseExceptionFilter` that serializes `HttpException` instances into `{ statusCode, message, error }` JSON and masks unexpected non-HTTP errors as generic `500 Internal Server Error` (never leaking stack traces or database passwords to clients!).
- **Custom Exception Filters:** Let you map domain exceptions (e.g., `DuplicateDocumentTitleError` -> `409 Conflict`, or PostgreSQL error code `23505` -> `409 Conflict`) into one uniform API error contract across the entire service.

### Quick Decision Matrix

| Concern | Correct NestJS Layer | Why Not Another Layer? |
| :--- | :--- | :--- |
| Attach `X-Request-ID` & `nosniff` headers | **Middleware** | Must run even on `404` routes that never match a controller |
| Verify Bearer token & workspace role | **Guard** | Needs `ExecutionContext` route metadata; must reject before Pipes |
| Validate `limit` query param & JSON body | **Pipe** | Operates per parameter immediately before invoking the handler |
| Time handler duration & log status | **Interceptor** (or Middleware `res.on('finish')`) | Wraps both before and after execution cleanly |
| Convert `DomainConflictError` to HTTP `409` | **Exception Filter** | Centralizes error envelopes for throws from any stage |

## Executable Experiment: Tracing the Full Lifecycle Pipeline and Short-Circuiting

To solidify exact execution order—including normal flow, Guard short-circuiting, Pipe validation rejection, and Exception Filter recovery—let's run a standalone Node.js 24 script that executes the exact NestJS lifecycle state machine and logs every transition.

- **Filename:** `nestjs-lifecycle-trace-lab.mjs`
- **Dependencies:** Node.js 24 built-ins only
- **Command:** `node nestjs-lifecycle-trace-lab.mjs`

**Assembly guide for `nestjs-lifecycle-trace-lab.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Allocate a trace per invocation and let middleware enrich the response first.**

```js part=build-nestjs-request-lifecycle-nestjs-lifecycle-trace-lab-mjs
// nestjs-lifecycle-trace-lab.mjs

class HttpException extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

async function runLifecycle(req, pipeline) {
  const trace = [];
  const res = { statusCode: 200, headers: {}, body: null };

  // 1. Middleware (always runs first, before NestJS exception filters for unmatched routes)
  for (const mw of pipeline.middlewares) {
    trace.push(`Middleware:${mw.name}`);
    await mw.fn(req, res);
  }
```

The trace records entry order independent of response content. Middleware is outside this simulator’s try block. A failure there will escape this particular filter loop.

::::exercise{id="build-nestjs-request-lifecycle-nestjs-lifecycle-trace-lab-mjs-2" type="your-turn" title="Stop denied requests at the guard"}

Continue `nestjs-lifecycle-trace-lab.mjs` at the current insertion point. Open a try block. For each guard append Guard: followed by its name to trace. Await canActivate(req) and throw HttpException with 403 on denial. Leave try open.

:::hint
A promise itself is truthy even if its eventual result is false.
:::

:::hint
Await each guard in order. Stop at the first refusal so later work cannot run.
:::

:::solution
```js part=build-nestjs-request-lifecycle-nestjs-lifecycle-trace-lab-mjs
  try {
    // 2. Guards (Global -> Controller -> Route)
    for (const guard of pipeline.guards) {
      trace.push(`Guard:${guard.name}`);
      const allowed = await guard.canActivate(req);
      if (!allowed) {
        throw new HttpException(403, `Forbidden by ${guard.name}`);
      }
    }
```

Deny a request that also has an invalid title. Expect 403 without pipe entries. Evaluating the body first could expose validation details to callers who lack access.
:::
::::

**3 · Delay pipes and handler invocation until interceptors have entered.**

```js part=build-nestjs-request-lifecycle-nestjs-lifecycle-trace-lab-mjs
    // 3. Interceptors (Before: outside-in) -> 4. Pipes -> 5. Handler -> 6. Interceptors (After: inside-out)
    const invokeCore = async () => {
      let transformedBody = req.body;
      for (const pipe of pipeline.pipes) {
        trace.push(`Pipe:${pipe.name}`);
        transformedBody = await pipe.transform(transformedBody);
      }
      trace.push(`Handler:${pipeline.handler.name}`);
      return await pipeline.handler.fn(req, transformedBody);
    };

    // Compose interceptors onion-style around invokeCore
    const composed = pipeline.interceptors.reduceRight((next, interceptor) => {
      return async () => {
        trace.push(`Interceptor:before:${interceptor.name}`);
        const result = await interceptor.intercept(req, next);
        trace.push(`Interceptor:after:${interceptor.name}`);
        return result;
      };
    }, invokeCore);
```

Each transformation becomes the next input. Reducing from the right makes the first interceptor outermost. Trace two nested calls on paper and check the order reverses on a normal return.

**4 · Translate a thrown exception once and return the trace even on failure.**

```js part=build-nestjs-request-lifecycle-nestjs-lifecycle-trace-lab-mjs
    res.body = await composed();
  } catch (err) {
    // 7. Exception Filters (Route -> Controller -> Global)
    let handled = false;
    for (const filter of pipeline.exceptionFilters) {
      trace.push(`ExceptionFilter:${filter.name}`);
      if (filter.catch(err, res)) {
        handled = true;
        break;
      }
    }
    if (!handled) {
      res.statusCode = 500;
      res.body = { statusCode: 500, message: 'Internal Server Error' };
    }
  }

  return { res, trace };
}
```

Breaking after the first matching filter prevents multiple responses. Unrecognized errors use a generic 500. In this model the after marker follows a successful await, so it disappears on rejection.

**5 · Supply a request ID, a token check and two wrappers as configuration.**

```js part=build-nestjs-request-lifecycle-nestjs-lifecycle-trace-lab-mjs
// Assemble a realistic pipeline mirroring NestJS execution order
const pipeline = {
  middlewares: [
    {
      name: 'RequestId',
      fn: (req, res) => {
        res.headers['X-Request-ID'] = 'req-001';
      },
    },
  ],
  guards: [
    {
      name: 'WorkspaceAuthGuard',
      canActivate: (req) => req.headers.authorization === 'Bearer valid-token',
    },
  ],
  interceptors: [
    {
      name: 'GlobalTiming',
      intercept: async (_req, next) => {
        const data = await next();
        return { ...data, meta: { timed: true } };
      },
    },
    {
      name: 'RouteAudit',
      intercept: async (_req, next) => await next(),
    },
  ],
```

The hard-coded token and ID are fixtures. Confirm which wrapper adds metadata by following the object returned by next. Real authentication and unique IDs belong in their own providers.

**6 · Normalize input, create the response and define the filter’s matching rule.**

```js part=build-nestjs-request-lifecycle-nestjs-lifecycle-trace-lab-mjs
  pipes: [
    {
      name: 'ValidateTitlePipe',
      transform: (body) => {
        if (typeof body?.title !== 'string' || body.title.trim().length === 0) {
          throw new HttpException(400, 'title must be a non-empty string');
        }
        return { title: body.title.trim() };
      },
    },
  ],
  handler: {
    name: 'DocumentsController.create',
    fn: (_req, dto) => ({ id: 'doc-1', title: dto.title }),
  },
  exceptionFilters: [
    {
      name: 'GlobalHttpExceptionFilter',
      catch: (err, res) => {
        if (err instanceof HttpException) {
          res.statusCode = err.statusCode;
          res.body = { statusCode: err.statusCode, message: err.message };
          return true;
        }
        return false;
      },
    },
  ],
};
```

Whitespace becomes an empty title and fails before creation. An HttpException gives the filter a status it understands. A plain Error falls through to the generic path.

**7 · Run a successful request and one denied before input validation.**

```js part=build-nestjs-request-lifecycle-nestjs-lifecycle-trace-lab-mjs
// Scenario A: Happy path (all stages execute in exact order)
const ok = await runLifecycle(
  { headers: { authorization: 'Bearer valid-token' }, body: { title: '  Spec  ' } },
  pipeline,
);
console.log('Scenario A (200 OK):', ok.res.statusCode, ok.res.body);
console.log('  Trace:', ok.trace.join(' -> '));

// Scenario B: Guard failure (Interceptors, Pipes, Handler NEVER run)
const denied = await runLifecycle(
  { headers: {}, body: { title: 123 } },
  pipeline,
);
console.log('Scenario B (403 Guard):', denied.res.statusCode, denied.res.body);
console.log('  Trace:', denied.trace.join(' -> '));
```

Compare the last shared trace entry. The rejected request skips both wrappers and the controller. Check that the accepted title no longer contains surrounding spaces.

::::exercise{id="build-nestjs-request-lifecycle-nestjs-lifecycle-trace-lab-mjs-8" type="predict-output" title="Predict the inner failure trace"}

Continue `nestjs-lifecycle-trace-lab.mjs` at the current insertion point. Run scenario C with the valid bearer header and an empty title. Before logging status, body and trace, predict which interceptor entries will appear and whether the handler runs.

:::hint
Keep authorization constant so the request reaches input validation.
:::

:::hint
The wrappers have already entered when transform throws. No successful result comes back from next.
:::

:::solution
```js part=build-nestjs-request-lifecycle-nestjs-lifecycle-trace-lab-mjs
// Scenario C: Pipe validation failure (Handler & post-Interceptors skipped)
const badInput = await runLifecycle(
  { headers: { authorization: 'Bearer valid-token' }, body: { title: '' } },
  pipeline,
);
console.log('Scenario C (400 Pipe):', badInput.res.statusCode, badInput.res.body);
console.log('  Trace:', badInput.trace.join(' -> '));
```

Expect 400. Both before markers appear, followed by the pipe and filter. Neither handler nor after markers appear. Compare the printed trace with scenario B to locate exactly where execution diverges.
:::
::::

::::complete-implementation{id="build-nestjs-request-lifecycle-nestjs-lifecycle-trace-lab-mjs" file="nestjs-lifecycle-trace-lab.mjs" title="nestjs-lifecycle-trace-lab.mjs" assembled="true"}
```js
// nestjs-lifecycle-trace-lab.mjs

class HttpException extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

async function runLifecycle(req, pipeline) {
  const trace = [];
  const res = { statusCode: 200, headers: {}, body: null };

  // 1. Middleware (always runs first, before NestJS exception filters for unmatched routes)
  for (const mw of pipeline.middlewares) {
    trace.push(`Middleware:${mw.name}`);
    await mw.fn(req, res);
  }
  try {
    // 2. Guards (Global -> Controller -> Route)
    for (const guard of pipeline.guards) {
      trace.push(`Guard:${guard.name}`);
      const allowed = await guard.canActivate(req);
      if (!allowed) {
        throw new HttpException(403, `Forbidden by ${guard.name}`);
      }
    }
    // 3. Interceptors (Before: outside-in) -> 4. Pipes -> 5. Handler -> 6. Interceptors (After: inside-out)
    const invokeCore = async () => {
      let transformedBody = req.body;
      for (const pipe of pipeline.pipes) {
        trace.push(`Pipe:${pipe.name}`);
        transformedBody = await pipe.transform(transformedBody);
      }
      trace.push(`Handler:${pipeline.handler.name}`);
      return await pipeline.handler.fn(req, transformedBody);
    };

    // Compose interceptors onion-style around invokeCore
    const composed = pipeline.interceptors.reduceRight((next, interceptor) => {
      return async () => {
        trace.push(`Interceptor:before:${interceptor.name}`);
        const result = await interceptor.intercept(req, next);
        trace.push(`Interceptor:after:${interceptor.name}`);
        return result;
      };
    }, invokeCore);
    res.body = await composed();
  } catch (err) {
    // 7. Exception Filters (Route -> Controller -> Global)
    let handled = false;
    for (const filter of pipeline.exceptionFilters) {
      trace.push(`ExceptionFilter:${filter.name}`);
      if (filter.catch(err, res)) {
        handled = true;
        break;
      }
    }
    if (!handled) {
      res.statusCode = 500;
      res.body = { statusCode: 500, message: 'Internal Server Error' };
    }
  }

  return { res, trace };
}
// Assemble a realistic pipeline mirroring NestJS execution order
const pipeline = {
  middlewares: [
    {
      name: 'RequestId',
      fn: (req, res) => {
        res.headers['X-Request-ID'] = 'req-001';
      },
    },
  ],
  guards: [
    {
      name: 'WorkspaceAuthGuard',
      canActivate: (req) => req.headers.authorization === 'Bearer valid-token',
    },
  ],
  interceptors: [
    {
      name: 'GlobalTiming',
      intercept: async (_req, next) => {
        const data = await next();
        return { ...data, meta: { timed: true } };
      },
    },
    {
      name: 'RouteAudit',
      intercept: async (_req, next) => await next(),
    },
  ],
  pipes: [
    {
      name: 'ValidateTitlePipe',
      transform: (body) => {
        if (typeof body?.title !== 'string' || body.title.trim().length === 0) {
          throw new HttpException(400, 'title must be a non-empty string');
        }
        return { title: body.title.trim() };
      },
    },
  ],
  handler: {
    name: 'DocumentsController.create',
    fn: (_req, dto) => ({ id: 'doc-1', title: dto.title }),
  },
  exceptionFilters: [
    {
      name: 'GlobalHttpExceptionFilter',
      catch: (err, res) => {
        if (err instanceof HttpException) {
          res.statusCode = err.statusCode;
          res.body = { statusCode: err.statusCode, message: err.message };
          return true;
        }
        return false;
      },
    },
  ],
};
// Scenario A: Happy path (all stages execute in exact order)
const ok = await runLifecycle(
  { headers: { authorization: 'Bearer valid-token' }, body: { title: '  Spec  ' } },
  pipeline,
);
console.log('Scenario A (200 OK):', ok.res.statusCode, ok.res.body);
console.log('  Trace:', ok.trace.join(' -> '));

// Scenario B: Guard failure (Interceptors, Pipes, Handler NEVER run)
const denied = await runLifecycle(
  { headers: {}, body: { title: 123 } },
  pipeline,
);
console.log('Scenario B (403 Guard):', denied.res.statusCode, denied.res.body);
console.log('  Trace:', denied.trace.join(' -> '));
// Scenario C: Pipe validation failure (Handler & post-Interceptors skipped)
const badInput = await runLifecycle(
  { headers: { authorization: 'Bearer valid-token' }, body: { title: '' } },
  pipeline,
);
console.log('Scenario C (400 Pipe):', badInput.res.statusCode, badInput.res.body);
console.log('  Trace:', badInput.trace.join(' -> '));
```
::::

**Expected output:**

```text
Scenario A (200 OK): 200 { id: 'doc-1', title: 'Spec', meta: { timed: true } }
  Trace: Middleware:RequestId -> Guard:WorkspaceAuthGuard -> Interceptor:before:GlobalTiming -> Interceptor:before:RouteAudit -> Pipe:ValidateTitlePipe -> Handler:DocumentsController.create -> Interceptor:after:RouteAudit -> Interceptor:after:GlobalTiming
Scenario B (403 Guard): 403 { statusCode: 403, message: 'Forbidden by WorkspaceAuthGuard' }
  Trace: Middleware:RequestId -> Guard:WorkspaceAuthGuard -> ExceptionFilter:GlobalHttpExceptionFilter
Scenario C (400 Pipe): 400 { statusCode: 400, message: 'title must be a non-empty string' }
  Trace: Middleware:RequestId -> Guard:WorkspaceAuthGuard -> Interceptor:before:GlobalTiming -> Interceptor:before:RouteAudit -> Pipe:ValidateTitlePipe -> ExceptionFilter:GlobalHttpExceptionFilter
```

Study all three traces carefully:
- In **Scenario A**, notice the onion symmetry: `GlobalTiming` enters first and exits last; `RouteAudit` enters second and exits first.
- In **Scenario B**, even though `body.title` was invalid (`123`), `ValidateTitlePipe` never ran because `WorkspaceAuthGuard` blocked the unauthenticated request first—preventing information leakage and wasted work.
- In **Scenario C**, `ValidateTitlePipe` threw `400`, skipping both `DocumentsController.create` and the normal post-interceptor return path, jumping directly to `GlobalHttpExceptionFilter`.

## Global Registration Nuance: `app.useGlobal*()` vs. `APP_*` Tokens

NestJS offers two ways to register global Guards, Pipes, Interceptors, or Exception Filters, and the difference trips up many teams:

1. **`app.useGlobalGuards(new MyGuard())`** inside `main.ts`: Instantiated **outside** the NestJS DI container—so `MyGuard` cannot inject `Database` or `ConfigService` automatically, and tests that skip calling `configureApp()` miss it.
2. **Module provider token (`APP_GUARD`, `APP_PIPE`, `APP_INTERCEPTOR`, `APP_FILTER`):** Registered inside `@Module({ providers: [{ provide: APP_GUARD, useClass: AuthGuard }] })`. Fully managed by the DI container, injects any provider seamlessly, and activates automatically whenever `AppModule` is loaded in tests.

Prefer `APP_*` tokens whenever a global hook needs injected dependencies; reserve `app.useGlobal*()` for stateless, zero-dependency utilities (or wire them inside a shared `configureApp(app)` helper invoked by both `main.ts` and your test harness).

## Common Mistakes and Production Failure Scenarios

1. **Expecting NestJS Exception Filters to catch errors thrown inside Express Middleware.** Middleware runs *before* the NestJS router/exception zone wraps the handler, and unhandled routes (`404`) only hit Express/NestJS default handling. Keep Middleware minimal, defensive, and unlikely to throw.
2. **Putting access logging exclusively in an Interceptor.** If a Guard rejects a request with `401` or a client hits an unknown `404` URL, Interceptors never execute—leaving blind spots in your security and traffic logs! Attach low-level request access logging via Express Middleware's `res.on('finish', ...)` hook so *every* HTTP response is logged, including `401`, `403`, and `404`.
3. **Mutating `req.body` inconsistently between Middleware and Pipes.** Always perform validation and canonicalization (trimming strings, parsing integers, stripping unknown fields) in Pipes so controllers receive clean, immutable DTOs.
4. **Swallowing errors in an Interceptor's `catchError` without rethrowing.** Returning a fake object from `catchError` turns a `500` database crash into a `200 OK` HTTP response, breaking client retries and monitoring alerts.
5. **Forgetting to call `next()` in Express Middleware.** A middleware that neither calls `next()` nor sends a response leaves the TCP socket hanging open indefinitely until the server's `requestTimeout` fires.

## Exercises and Knowledge Checks

1. **Order verification:** A request arrives at a controller with one Global Guard, one Controller Guard, one Global Interceptor, one Route Interceptor, one Global Pipe, and one Controller Exception Filter. Write out the exact execution order if the Route Handler succeeds, and then write out the exact execution order if the Global Pipe throws `BadRequestException`.
2. **Extending the trace lab:** Add a second exception filter `RouteValidationFilter` (placed *before* `GlobalHttpExceptionFilter` in `exceptionFilters`) to `nestjs-lifecycle-trace-lab.mjs` that catches only `400` errors and adds `code: 'VALIDATION_FAILED'` to the response body. Re-run Scenarios B and C and confirm `403` still falls through to `GlobalHttpExceptionFilter`.
3. **Logging blind spot analysis:** Your security team complains that brute-force `401 Unauthorized` login attempts do not appear in your structured request logs. You discover the logger was implemented as a NestJS `NestInterceptor`. Explain why `401` responses from `AuthGuard` were invisible to the logger and how to fix it properly.
4. **Layer selection:** Where should DocuFlow implement (a) stripping the `X-Powered-By` header, (b) checking that a user is a `writer` in workspace `acme`, (c) rejecting `{ "title": 999 }` on `POST /documents`, and (d) converting a PostgreSQL unique-constraint violation into HTTP `409 Conflict`?

## References and Further Reading

- [NestJS Request Lifecycle](https://docs.nestjs.com/faq/request-lifecycle) — Official execution order reference across Middleware, Guards, Interceptors, Pipes, and Filters.
- [NestJS Guards, Pipes, Interceptors, and Exception Filters](https://docs.nestjs.com/exception-filters) — Detailed API guides and interfaces (`CanActivate`, `PipeTransform`, `NestInterceptor`, `ExceptionFilter`).
