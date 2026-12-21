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

- **File:** `async-interleaving-example.mjs` (**Create** — complete executable script)
- **Architectural layer:** JavaScript async runtime mechanics
- **Responsibility:** Show that code before the first `await` executes synchronously while everything after `await` resumes in a microtask
- **Dependencies / imports:** None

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

**How it works:** Everything **before** the first `await` (`2`) executes synchronously on the caller's stack! Only when execution reaches `await` does `fetchWorkspace` suspend and return a pending Promise to its caller (`3`). When the Promise microtask queue drains, `4` executes and resolves `promise`, waking `5`. Verify by running `node async-interleaving-example.mjs` and observing `1`, `2`, `3`, `4`, `5` in exact numerical order.

::::exercise{id="ex-m02-promise-chain-trace" type="predict-output" title="Trace Promise Error Forwarding and Recovery"}
Predict what this Promise chain prints to `stdout`—and explain why every skipped or executed handler behaves the way it does:

```js
// Exercise snippet (promise-chain-trace.mjs)
Promise.resolve(1)
  .then((x) => {
    console.log('step A:', x);
    return x + 1;
  })
  .then((x) => {
    console.log('step B:', x);
    throw new Error('db timeout');
  })
  .then((x) => {
    console.log('step C:', x * 10);
    return x * 10;
  })
  .catch((err) => {
    console.log('step D caught:', err.message);
    return 99;
  })
  .then((x) => {
    console.log('step E:', x);
  });
```

:::hint{title="Follow rejection forwarding"}
When a `.then(onFulfilled)` callback throws an error, the Promise it returns immediately transitions to `rejected`. Any subsequent `.then(onFulfilled)` without a second `onRejected` argument is bypassed.
:::

:::hint{title="Check what .catch() returns"}
Unless `.catch()` re-throws the error, returning a normal value (`99`) from `.catch()` creates a **fulfilled** Promise with value `99`—meaning the chain recovers and continues into subsequent `.then()` callbacks!
:::

:::solution
Exact output:

```text
step A: 1
step B: 2
step D caught: db timeout
step E: 99
```

**Why this happens:**
1. `step A` receives `1` and returns `2`.
2. `step B` receives `2` and throws `Error('db timeout')`, rejecting its returned Promise.
3. `step C` is **skipped completely** because it only registered an `onFulfilled` handler; the rejection forwards automatically down the chain.
4. `step D` (`.catch`) intercepts the rejection, logs `db timeout`, and returns `99`, transitioning the chain back into the **fulfilled** state.
5. `step E` executes with the recovered value `99`.

**Production takeaway:** Never swallow an error inside `.catch()` by returning a fallback value unless recovery is genuinely valid; otherwise downstream callers believe the operation succeeded!

**Verification:** Run the snippet with `node promise-chain-trace.mjs` to confirm `step C` never prints and `step E` receives `99`.
:::
::::

### The Sequential `await` Waterfall Trap

Because `await` looks like synchronous code, developers frequently serialize independent I/O calls by mistake:

- **File:** `waterfall-vs-parallel.ts` (**Create** — illustrative TypeScript excerpt)
- **Architectural layer:** Service / controller orchestration
- **Responsibility:** Contrast sequential `await` latency against concurrent `Promise.all` execution for independent queries
- **Dependencies / imports:** Assumes `fetchWorkspace` and `fetchQuota` async functions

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

**Engineering rule:** Await sequentially **only** when the second call genuinely depends on a value produced by the first. When both queries only need `workspaceId`, kicking them off concurrently cuts p95 endpoint latency in half.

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

- **File:** `return-await-example.js` (**Create** — illustrative comparison snippet)
- **Architectural layer:** Repository / service error boundary
- **Responsibility:** Show why `return promise` bypasses a surrounding `try/catch`, whereas `return await promise` keeps the frame alive until settlement
- **Dependencies / imports:** Assumes `db.query` returning a Promise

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

**Why this happens:** Without `await`, `loadDocBad` immediately hands the pending Promise back to its caller and exits the `try` block before the database query has even sent its first TCP packet. Adding `return await` suspends `loadDocGood` inside the `try` block so any rejection transfers control into `catch`.

### 2. Creating a Promise Early Before Attaching a Handler

- **File:** `early-promise-pitfall.js` (**Create** — illustrative anti-pattern snippet)
- **Architectural layer:** Service orchestration
- **Responsibility:** Illustrate how floating promises create unhandled rejections if an earlier `await` throws
- **Dependencies / imports:** None

```js
// RISKY: If `validateInput()` throws synchronously or rejects while `p` rejects,
// `p` has no rejection handler attached yet -> UnhandledPromiseRejection!
const p = riskyAsyncCall();
await validateInput();
await p;
```

**Safe invariant:** Always pass concurrent promises directly into `Promise.all` / `Promise.allSettled` on the same tick they are created, or attach a `.catch()` handler immediately.

### 3. Passing an `async` Function to `Array.prototype.forEach`

`Array.prototype.forEach` ignores return values and does **not** await Promises. Calling `items.forEach(async (item) => await save(item))` fires every `save()` unawaited, finishes `forEach` immediately before any save completes, and turns any thrown error into an unhandled rejection that crashes Node.js. Use `for (const item of items) { await save(item); }` for sequential execution or `await Promise.all(items.map((item) => save(item)))` for bounded concurrency.

::::exercise{id="ex-m02-foreach-unhandled-bug" type="find-the-bug" title="Fix Unawaited forEach and Missing return await in a Batch Importer"}
A batch document importer is supposed to save each document, return `{ imported: count }`, and convert any persistence error into `{ imported: 0, error: err.message }`. Instead, it always returns `{ imported: 0 }` immediately and crashes Node.js with `UnhandledPromiseRejection` whenever `saveDoc` fails!

```js
// Exercise starter (buggy batch importer)
async function persistBatch(docs, saveDoc) {
  let count = 0;
  docs.forEach(async (doc) => {
    await saveDoc(doc);
    count += 1;
  });
  return { imported: count };
}

async function importDocuments(docs, saveDoc) {
  try {
    return persistBatch(docs, saveDoc);
  } catch (err) {
    return { imported: 0, error: err.message };
  }
}
```

Identify both async control-flow bugs and rewrite `persistBatch` and `importDocuments` so all documents finish saving sequentially before returning, and rejections are reliably caught.

:::hint{title="Check why count is always 0"}
`docs.forEach(...)` does not await the `async` callback; it schedules all callbacks and exits synchronously before the first `await saveDoc(doc)` settles.
:::

:::hint{title="Check why importDocuments never catches errors"}
Look at `return persistBatch(...)` inside `try/catch`. Without `await`, the `try` block exits before `persistBatch`'s Promise settles.
:::

:::solution
**Bug 1 (`forEach` with `async`):** `forEach` discards returned Promises, so `persistBatch` returns `{ imported: 0 }` immediately and any rejection inside `saveDoc` escapes as an unhandled rejection. Replace `forEach` with `for (const doc of docs) { await saveDoc(doc); count += 1; }`.

**Bug 2 (Missing `return await`):** `return persistBatch(...)` leaves the `try` block immediately, so rejections bypass `catch`. Change it to `return await persistBatch(docs, saveDoc);`.

```js
async function persistBatch(docs, saveDoc) {
  let count = 0;
  for (const doc of docs) {
    await saveDoc(doc);
    count += 1;
  }
  return { imported: count };
}

async function importDocuments(docs, saveDoc) {
  try {
    return await persistBatch(docs, saveDoc);
  } catch (err) {
    return { imported: 0, error: err instanceof Error ? err.message : String(err) };
  }
}
```

**Verification:** Test with a mock `saveDoc` that delays `10ms` and rejects on the second item: confirm `importDocuments` resolves to `{ imported: 0, error: '...' }` cleanly with zero unhandled rejection crashes, and resolves to `{ imported: 3 }` when all 3 succeed.
:::
::::

## Guided Lab: Combinators, Cancellation, and Error Propagation

Let's assemble `async-promises-lab.mjs` in four small, testable steps using only Node.js 24 built-ins (`node:timers/promises`).

### Step 1: Build a Cancellable Async Operation Helper

- **File:** `async-promises-lab.mjs` (**Create** — partial, Step 1 of 4)
- **Architectural layer:** Standalone async behavior lab
- **Responsibility:** Simulate an async I/O call supporting configurable latency, deterministic failure, and cooperative `AbortSignal` cancellation
- **Dependencies / imports:** `node:timers/promises` (`setTimeout as delay`)

```js
// async-promises-lab.mjs (Step 1 of 4)
import { setTimeout as delay } from 'node:timers/promises';

async function simulatedQuery(name, ms, { shouldFail = false, signal } = {}) {
  signal?.throwIfAborted();
  await delay(ms, undefined, { signal });
  if (shouldFail) {
    throw new Error(`${name} failed after ${ms}ms`);
  }
  return `${name}:ok(${ms}ms)`;
}
```

**How it works and failure behavior:** Calling `signal?.throwIfAborted()` at entry avoids even scheduling a timer if the caller already aborted before invoking `simulatedQuery`. Passing `{ signal }` into `delay(...)` tells Node's timer subsystem to cancel the internal libuv timer and reject immediately with `AbortError` if the signal triggers mid-wait.

### Step 2: Benchmark Sequential vs. `Promise.all` and `Promise.allSettled`

- **File:** `async-promises-lab.mjs` (**Modify** — append Step 2 of 4)
- **Architectural layer:** Concurrency combinator benchmark
- **Responsibility:** Measure wall-clock speedup of `Promise.all` over sequential `await`, and capture partial dependency health with `Promise.allSettled`
- **Dependencies / imports:** Uses `simulatedQuery` from Step 1

```js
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
```

**Why this matters:** Notice that `Promise.allSettled` never throws even though `redis` failed after 30ms—letting a readiness endpoint report `postgres:ok`, `s3:ok`, and `ERR:redis` in one pass instead of aborting the whole report on the first failure.

::::exercise{id="ex-m02-bounded-concurrency" type="your-turn" title="Implement a Bounded Concurrency Worker Pool"}
**Target file:** `bounded-pool.mjs` (standalone Node.js exercise)

Running `Promise.all(tenThousandItems.map(fn))` opens 10,000 concurrent connections and overwhelms databases or S3. Implement `mapWithConcurrency(items, limit, fn)` so at most `limit` async tasks run simultaneously while preserving exact input order in the returned array.

**Constraints:**
- Do not install external npm packages.
- Preserve input index order (`results[i]` corresponds to `items[i]`) even if later items finish faster than earlier ones.
- If `limit < 1`, throw a `RangeError`.

```js
// Exercise starter (bounded-pool.mjs)
export async function mapWithConcurrency(items, limit, fn) {
  // Implement bounded worker pool preserving input order
}
```

:::hint{title="Use a shared cursor across N worker coroutines"}
Maintain a mutable index `let nextIndex = 0;` shared by `Math.min(limit, items.length)` concurrent `async` worker functions. Each worker loops while `nextIndex < items.length`, grabs `const idx = nextIndex++;`, awaits `fn(items[idx], idx)`, and stores the result at `results[idx]`.
:::

:::hint{title="Join all workers with Promise.all"}
Because JavaScript executes synchronously between `await` points, `const idx = nextIndex++` is atomic (no locks needed!). Awaiting `Promise.all(workers)` finishes once every item has been processed or fails fast if any task rejects.
:::

:::solution
```js
export async function mapWithConcurrency(items, limit, fn) {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError('Concurrency limit must be a positive integer');
  }

  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await fn(items[current], current);
    }
  }

  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
```

**Why this works:** Spawning `workerCount` async workers guarantees at most `limit` promises are in flight at any instant. As soon as one task completes, that worker immediately pulls the next index—outperforming naive fixed-batch chunking (`slice` + `Promise.all` per wave), where one slow item stalls the whole batch. Writing into `results[current]` preserves exact input order regardless of completion timing.

**Verification:** Run `mapWithConcurrency(Array.from({ length: 12 }, (_, i) => i), 3, (n) => delay(50, n * 2))` and verify total elapsed time is ~`200ms` (4 waves of 3) and the output equals `[0, 2, 4, ..., 22]`.
:::
::::

### Step 3: Combine Manual Shutdown and Deadline Timeouts with `AbortSignal.any`

- **File:** `async-promises-lab.mjs` (**Modify** — append Step 3 of 4)
- **Architectural layer:** Cooperative cancellation boundary
- **Responsibility:** Compose a manual shutdown signal with a `50ms` timeout signal so a `500ms` slow operation aborts cleanly at `50ms`
- **Dependencies / imports:** Uses global `AbortController`, `AbortSignal.timeout`, `AbortSignal.any`, and `simulatedQuery`

```js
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
```

**Why this works:** `AbortSignal.any` triggers as soon as *either* `shutdownController.abort()` is called (e.g., on `SIGTERM`) *or* the `50ms` timeout expires. Because `delay` cleans up its libuv timer on abort, the process exits immediately after 50ms rather than lingering for 450ms waiting on a leaked timer.

### Step 4: Prove `return` vs. `return await` Inside `try/catch`

- **File:** `async-promises-lab.mjs` (**Modify** — append Step 4 of 4)
- **Architectural layer:** Error-propagation verification
- **Responsibility:** Demonstrate directly that `return promise` escapes `try/catch` while `return await promise` catches the rejection inside the function
- **Dependencies / imports:** Uses `simulatedQuery` from Step 1

```js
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

**Verify the complete script:** Run `node async-promises-lab.mjs`:

```text
1. Sequential: ~121ms | Parallel: ~60ms [ 'workspace:ok(60ms)', 'quota:ok(60ms)' ]
2. allSettled partial report: [ 'postgres:ok(20ms)', 'ERR:redis failed after 30ms', 's3:ok(25ms)' ]
3. Cancelled slow operation: AbortError | cause: TimeoutError
4. brokenCatch escaped to caller: broken failed after 10ms
5. workingCatch handled cleanly: caught-inside-workingCatch (working failed after 10ms)
```

::::complete-implementation{id="impl-m02-async-promises-lab" file="async-promises-lab.mjs" title="Complete async-promises-lab.mjs"}
Compare your incrementally assembled script against this complete reference implementation.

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
::::

## Common Mistakes and Production Failure Scenarios

1. **Unbounded `Promise.all` over thousands of items.** Running `await Promise.all(tenThousandDocs.map(fetchFromS3))` opens 10,000 concurrent connections simultaneously, exhausting file descriptors, database connection pools, or triggering `429 Too Many Requests`. Use bounded concurrency (`mapWithConcurrency`) with a limit of 5–10.
2. **Wrapping already-Promise APIs in `new Promise(...)` (the Promise constructor antipattern).** Avoid `new Promise(async (resolve, reject) => { ... })`. If the inner `async` function throws, `reject` is never called automatically and you risk hanging the caller forever. Only use `new Promise` to wrap legacy callback-based APIs (or prefer `util.promisify`).
3. **Ignoring `err.cause` when wrapping errors.** When translating a low-level error into a domain error, preserve the root cause using standard ES2022 error chaining: `throw new Error('Failed to fetch workspace', { cause: err })`. Otherwise your production logs lose the original network code (`ECONNREFUSED`, `ETIMEDOUT`).
4. **Fire-and-forget async calls without `.catch()`.** If an endpoint triggers background audit logging without `await`, writing `writeAuditLog(event)` without `.catch(logError)` will crash the entire Node.js server the first time the audit log fails.
5. **Leaking timers in `Promise.race` timeouts.** If you implement a timeout with `Promise.race([work(), delay(5000)])` and `work()` finishes in 10ms, the 5000ms timer stays referenced in libuv unless you abort it via an `AbortController` in a `finally` block. Prefer passing `AbortSignal.timeout(5000)` directly into the underlying API.

## Independent Exploration Prompts

- **Manual vs. timeout cancellation:** Extend Step 3 of `async-promises-lab.mjs` so that `setTimeout(() => shutdownController.abort(new Error('SIGTERM received')), 25)` fires before the `50ms` timeout, and verify that `err.cause.message` reports `'SIGTERM received'`.
- **Wrapping legacy callbacks:** Write a small `new Promise` wrapper around a simulated `legacyRead(key, callback)` function using `(err, value)` callbacks, then compare it against `util.promisify(legacyRead)`.

## References and Further Reading

- [MDN: Using Promises](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Using_promises) — Detailed guide to Promise chaining, composition, and error propagation.
- [MDN: AbortSignal](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal) — Reference for `AbortController`, `AbortSignal.timeout()`, and `AbortSignal.any()`.
- [Node.js Timers Promises API](https://nodejs.org/api/timers.html#timers-promises-api) — Official documentation for cancellable async timers in Node.js.
