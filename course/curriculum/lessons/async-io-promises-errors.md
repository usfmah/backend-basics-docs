## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed [Node.js Internals, V8, libuv, and the Event Loop](/lesson/nodejs-runtime-event-loop) and understand how V8's call stack and microtask queues interact with libuv's event loop.

By the end of this lesson, you will be able to:

- Explain why error-first callbacks broke down under complex control flow and how Promises model asynchronous results as a deterministic state machine.
- Trace exact `async`/`await` suspension and resumption points across microtasks.
- Choose correctly among `Promise.all`, `Promise.allSettled`, `Promise.race`, and `Promise.any` based on failure semantics.
- Cancel in-flight async operations cleanly using `AbortController` and `AbortSignal.timeout`.
- Prevent silent failures, unhandled promise rejections, and accidental sequential bottlenecks in backend handlers.

## Why Async Error Handling Breaks Down Without Disciplined Patterns

In synchronous code (Java, Python, C++), a `try/catch` block wraps the call stack cleanly: if a nested function throws an exception, the stack unwinds directly into the nearest enclosing `catch`.

In asynchronous Node.js code, the call stack **empties** while the process waits for disk or network I/O. When the I/O finishes 20 milliseconds later, libuv invokes the completion callback on a **brand-new, empty call stack**. The original `try/catch` frame no longer exists.

Early Node.js solved this with the **error-first callback convention** (`(err, result) => { ... }`). Every callback had to manually check `if (err) return done(err);` and guard against calling `done` twice. Coordinating parallel queries, timeouts, cleanup (`finally`), and error propagation across five nested callbacks produced brittle "pyramids of doom" where a single missed `return` or thrown synchronous exception crashed the entire server process.

Promises—and the `async`/`await` syntax built on top of them—restore structured composition, guaranteed single-settlement semantics, and lexical `try/catch/finally` error propagation across asynchronous boundaries.

## The Promise State Machine

A `Promise<T>` is an immutable-once-settled object representing the eventual outcome of an asynchronous operation. It follows a strict three-state finite state machine:

```mermaid
stateDiagram-v2
    [*] --> Pending
    Pending --> Fulfilled: "resolve(value)"
    Pending --> Rejected: "reject(reason)"
    Fulfilled --> [*]
    Rejected --> [*]
```

Three invariants make Promises far safer than raw callbacks:

1. **One-way settlement:** Once a Promise transitions from `pending` to `fulfilled` or `rejected`, its state and value are **permanently locked**. Calling `resolve()` or `reject()` a second time is silently ignored.
2. **Always asynchronous reaction:** Even if a Promise is already fulfilled (`Promise.resolve(42)`), handlers registered via `.then()`, `.catch()`, or `.finally()` **never** execute synchronously—they are always queued into the Promise microtask queue. This eliminates "Zalgo" bugs where an API sometimes invokes a callback synchronously and sometimes asynchronously.
3. **Automatic error forwarding:** Calling `.then(onFulfilled)` returns a **new** Promise. If `onFulfilled` throws an error or returns a rejected Promise, the returned Promise rejects, skipping all subsequent `.then()` handlers until the next `.catch()` handler—mirroring synchronous exception bubbling.

## How `async` and `await` Actually Work

`async`/`await` is not threads or magic blocking—it is syntactic sugar over Promises and generator-like continuations:

- Marking a function `async` guarantees it **always returns a Promise**. If the function returns `42`, callers receive a Promise fulfilled with `42`. If the function throws `new Error('boom')`, callers receive a **rejected** Promise (never a synchronous throw).
- Evaluating `await expr` wraps `expr` in `Promise.resolve(expr)`, **pauses only the current `async` function**, yields control back to the caller and the event loop, and schedules the remainder of the function as a Promise microtask when `expr` settles.

Trace the exact interleaving of an `async` function:

```js
async function fetchWorkspace(id) {
  console.log('2. inside fetchWorkspace before await');
  const data = await Promise.resolve({ id, name: 'Acme' });
  console.log('4. inside fetchWorkspace after await');
  return data;
}

console.log('1. before call');
const promise = fetchWorkspace('ws-1');
console.log('3. after call (returned pending Promise)');
const result = await promise;
console.log('5. result:', result.name);
```

Notice that everything **before** the first `await` (`2`) executes synchronously! Only when execution hits `await` does `fetchWorkspace` suspend and return a pending Promise to its caller (`3`). When the microtask queue drains, `4` executes and resolves `promise`, waking `5`.

### The Sequential `await` Waterfall Trap

Because `await` looks like synchronous code, developers frequently serialize independent I/O calls by mistake:

```ts
// SLOW: Sequential waterfall (~100ms if each query takes 50ms)
const workspace = await fetchWorkspace(workspaceId);
const quota = await fetchQuota(workspaceId);

// FAST: Concurrent execution (~50ms total)
const [workspace, quota] = await Promise.all([
  fetchWorkspace(workspaceId),
  fetchQuota(workspaceId),
]);
```

Await sequentially **only** when the second call genuinely depends on a value produced by the first.

## Concurrency Combinators: Choosing the Right Failure Semantics

Node.js provides four standard Promise combinators. Picking the wrong one causes subtle bugs under partial failures:

| Combinator | Resolves When | Rejects When | Typical Backend Use Case |
| :--- | :--- | :--- | :--- |
| `Promise.all(list)` | **All** promises fulfill (returns array in input order) | **Any** promise rejects (fail-fast) | Fetching required data for one response (e.g., workspace + membership check) |
| `Promise.allSettled(list)` | **All** promises settle (returns `{ status: 'fulfilled', value }` or `{ status: 'rejected', reason }`) | Never rejects | Fan-out notifications, batch cleanup, or readiness checks where partial results matter |
| `Promise.race(list)` | The **first** promise settles (fulfills **or** rejects) | The **first** settled promise rejects | Enforcing a manual deadline against an operation that lacks `AbortSignal` |
| `Promise.any(list)` | The **first** promise **fulfills** | **All** promises reject (throws `AggregateError`) | Querying redundant read replicas where any single healthy response wins |

**Critical subtlety about `Promise.all`:** Failing fast means `Promise.all` rejects immediately when the first promise fails, **not** that the other in-flight Promises are cancelled. Those other network calls or database queries keep running in the background unless you explicitly cancel them with an `AbortSignal`.

## Cancellation and Timeouts with `AbortController` and `AbortSignal`

In backend systems, an HTTP client might disconnect or a downstream service might hang for 5 minutes. Without cancellation, leaked operations accumulate sockets and memory until the process runs out of resources.

Modern Node.js standardizes cooperative cancellation around `AbortController` and `AbortSignal`:

```mermaid
sequenceDiagram
    participant Caller as "Request Handler"
    participant AC as "AbortController / AbortSignal.timeout"
    participant Op as "Async I/O (fetch / timer / custom)"
    Caller->>AC: "Create signal (e.g. 200ms timeout)"
    Caller->>Op: "Start work({ signal })"
    Note over AC: "200ms elapses before Op finishes"
    AC-->>Op: "Fire 'abort' event (signal.aborted = true)"
    Op-->>Caller: "Reject with TimeoutError / AbortError"
    Note over Op: "Socket or timer resource freed immediately"
```

Node.js 24 gives you three clean primitives:

1. **`new AbortController()`**: Manual cancellation when you call `controller.abort(new Error('Client disconnected'))`. Pass `controller.signal` to `fetch`, `timers/promises`, streams, or your own async functions.
2. **`AbortSignal.timeout(ms)`**: Creates a signal that automatically aborts with a `TimeoutError` after `ms` milliseconds, with zero manual `clearTimeout` boilerplate.
3. **`AbortSignal.any([signalA, signalB])`**: Combines multiple cancellation sources—for instance, aborting an outbound webhook call if *either* a 4-second timeout expires *or* the server begins graceful shutdown.

When writing your own cancellable async functions, always check `signal?.throwIfAborted()` at entry and remove any `'abort'` event listener in a `finally` block (or pass `{ once: true }`) to avoid memory leaks.

## Error Propagation and Unhandled Rejections

In Node.js 24, an **unhandled Promise rejection crashes the process by default** (`--unhandled-rejections=throw`). This is a good safety net: a silently swallowed rejection often leaves in-memory state corrupted or connections leaked.

Three classic mistakes trigger unhandled rejections or swallowed errors:

### 1. Forgetting `return await` Inside `try/catch`

```js
// BUG: The `catch` block NEVER runs if `db.query` rejects!
async function loadDocBad(id) {
  try {
    return db.query('SELECT * FROM documents WHERE id = $1', [id]);
  } catch (err) {
    console.error('Failed to load doc:', err);
    return null;
  }
}

// CORRECT: `return await` suspends inside `try`, so rejections hit `catch`
async function loadDocGood(id) {
  try {
    return await db.query('SELECT * FROM documents WHERE id = $1', [id]);
  } catch (err) {
    console.error('Failed to load doc:', err);
    return null;
  }
}
```

Without `await`, `loadDocBad` immediately returns the raw pending Promise and exits the `try` block before the database query has even sent its packet.

### 2. Creating a Promise Early Before Attaching a Handler

```js
// RISKY: If `validateInput()` throws synchronously or rejects while `p` rejects,
// `p` has no rejection handler attached yet -> UnhandledPromiseRejection!
const p = riskyAsyncCall();
await validateInput();
await p;
```

Always pass concurrent promises directly into `Promise.all` / `Promise.allSettled` on the same tick they are created, or attach a `.catch()` handler immediately.

### 3. Passing an `async` Function to `Array.prototype.forEach`

`Array.prototype.forEach` ignores return values and does **not** await Promises. Calling `items.forEach(async (item) => await save(item))` fires every `save()` unawaited, finishes `forEach` immediately before any save completes, and turns any thrown error into an unhandled rejection that crashes Node.js. Use `for (const item of items) { await save(item); }` for sequential execution or `await Promise.all(items.map((item) => save(item)))` for bounded concurrency.

## Executable Experiment: Combinators, Cancellation, and Error Propagation

Let's run a standalone Node.js 24 script testing `Promise.all`, `Promise.allSettled`, `AbortSignal.timeout`, `AbortSignal.any`, and the `return` vs `return await` catch pitfall.

- **Filename:** `async-promises-lab.mjs`
- **Dependencies:** Node.js 24 built-ins only (`node:timers/promises`)
- **Command:** `node async-promises-lab.mjs`

```js
// async-promises-lab.mjs
import { setTimeout as delay } from 'node:timers/promises';

async function simulatedQuery(name, ms, { shouldFail = false, signal } = {}) {
  signal?.throwIfAborted();
  await delay(ms, undefined, { signal });
  if (shouldFail) {
    throw new Error(`${name} failed after ${ms}ms`);
  }
  return `${name}:ok(${ms}ms)`;
}

// 1. Sequential vs Parallel timing
const seqStart = performance.now();
await simulatedQuery('workspace', 60);
await simulatedQuery('quota', 60);
const seqMs = Math.round(performance.now() - seqStart);

const parStart = performance.now();
const parResults = await Promise.all([
  simulatedQuery('workspace', 60),
  simulatedQuery('quota', 60),
]);
const parMs = Math.round(performance.now() - parStart);
console.log(`1. Sequential: ~${seqMs}ms | Parallel: ~${parMs}ms`, parResults);

// 2. Promise.allSettled preserves partial success for health / fan-out checks
const checks = await Promise.allSettled([
  simulatedQuery('postgres', 20),
  simulatedQuery('redis', 30, { shouldFail: true }),
  simulatedQuery('s3', 25),
]);
const summary = checks.map((c) =>
  c.status === 'fulfilled' ? c.value : `ERR:${c.reason.message}`,
);
console.log('2. allSettled partial report:', summary);

// 3. Cooperative cancellation with AbortSignal.timeout + AbortSignal.any
const shutdownController = new AbortController();
const combinedSignal = AbortSignal.any([
  shutdownController.signal,
  AbortSignal.timeout(50),
]);

try {
  await simulatedQuery('slow-webhook', 500, { signal: combinedSignal });
} catch (err) {
  console.log('3. Cancelled slow operation:', err.name, '| cause:', err.cause?.name ?? err.message);
}

// 4. Proving `return` vs `return await` inside try/catch
async function brokenCatch() {
  try {
    return simulatedQuery('broken', 10, { shouldFail: true });
  } catch {
    return 'caught-inside-brokenCatch';
  }
}

async function workingCatch() {
  try {
    return await simulatedQuery('working', 10, { shouldFail: true });
  } catch (err) {
    return `caught-inside-workingCatch (${err.message})`;
  }
}

try {
  await brokenCatch();
} catch (err) {
  console.log('4. brokenCatch escaped to caller:', err.message);
}
console.log('5. workingCatch handled cleanly:', await workingCatch());
```

**Expected output:**

```text
1. Sequential: ~121ms | Parallel: ~60ms [ 'workspace:ok(60ms)', 'quota:ok(60ms)' ]
2. allSettled partial report: [ 'postgres:ok(20ms)', 'ERR:redis failed after 30ms', 's3:ok(25ms)' ]
3. Cancelled slow operation: AbortError | cause: TimeoutError
4. brokenCatch escaped to caller: broken failed after 10ms
5. workingCatch handled cleanly: caught-inside-workingCatch (working failed after 10ms)
```

Observe how `AbortSignal.timeout(50)` cancelled the 500ms delay at 50ms without leaving a dangling timer keeping the Node.js process open for another 450ms.

## Common Mistakes and Production Failure Scenarios

1. **Unbounded `Promise.all` over thousands of items.** Running `await Promise.all(tenThousandDocs.map(fetchFromS3))` opens 10,000 concurrent connections simultaneously, exhausting file descriptors, database connection pools, or triggering `429 Too Many Requests`. Use bounded concurrency (e.g., processing in fixed-size batches or a small worker pool of 5–10 concurrent promises).
2. **Wrapping already-Promise APIs in `new Promise(...)` (the Promise constructor antipattern).** Avoid `new Promise(async (resolve, reject) => { ... })`. If the inner `async` function throws, `reject` is never called automatically and you risk hanging the caller forever. Only use `new Promise` to wrap legacy callback-based APIs (or prefer `util.promisify`).
3. **Ignoring `err.cause` when wrapping errors.** When translating a low-level error into a domain error, preserve the root cause using standard ES2022 error chaining: `throw new Error('Failed to fetch workspace', { cause: err })`. Otherwise your production logs lose the original network code (`ECONNREFUSED`, `ETIMEDOUT`).
4. **Fire-and-forget async calls without `.catch()`.** If an endpoint triggers background audit logging without `await`, writing `writeAuditLog(event)` without `.catch(logError)` will crash the entire Node.js server the first time the audit log fails.
5. **Leaking timers in `Promise.race` timeouts.** If you implement a timeout with `Promise.race([work(), delay(5000)])` and `work()` finishes in 10ms, the 5000ms timer stays referenced in libuv unless you abort it via an `AbortController` in a `finally` block. Prefer passing `AbortSignal.timeout(5000)` directly into the underlying API.

## Exercises and Knowledge Checks

1. **Bounded concurrency worker:** Write a reusable function `mapWithConcurrency(items, limit, fn)` in a local `.mjs` script that processes 12 simulated async tasks (each taking 50ms) with `limit = 3`. Verify total runtime is ~200ms (4 waves of 3) rather than 600ms (sequential) or 50ms (unbounded), and that output preserves the original input order.
2. **Error propagation trace:** Given a chain `Promise.resolve(1).then(x => x + 1).then(() => { throw new Error('fail'); }).then(x => x * 10).catch(e => 99).then(x => console.log(x))`, predict what gets printed and why the `x * 10` handler never runs.
3. **Manual vs. timeout cancellation:** Extend `async-promises-lab.mjs` so that `shutdownController.abort(new Error('SIGTERM received'))` fires at 25ms (before the 50ms timeout). Verify that `err.cause.message` becomes `'SIGTERM received'` rather than a `TimeoutError`.
4. **Converting a callback API:** Use `new Promise` to wrap a simulated legacy function `legacyRead(key, callback)` where `callback` takes `(err, value)`. Ensure that both error cases and success cases settle cleanly, then compare your wrapper with `util.promisify`.

## References and Further Reading

- [MDN: Using Promises](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Using_promises) — Detailed guide to Promise chaining, composition, and error propagation.
- [MDN: AbortSignal](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal) — Reference for `AbortController`, `AbortSignal.timeout()`, and `AbortSignal.any()`.
- [Node.js Timers Promises API](https://nodejs.org/api/timers.html#timers-promises-api) — Official documentation for cancellable async timers in Node.js.
