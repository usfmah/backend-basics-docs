## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have read [Processes, Threads, and CPU-Bound vs I/O-Bound Work](/lesson/processes-threads-io) and [JavaScript and TypeScript Transition Guide for Programmers](/lesson/js-ts-for-programmers).

By the end of this lesson, you will be able to:

- Explain how V8, Node.js C++ bindings, and libuv cooperate inside a single Node.js process.
- Trace how a single JavaScript thread handles thousands of concurrent network connections using non-blocking OS I/O multiplexing (`epoll`, `kqueue`, IOCP).
- Predict callback execution order across the event loop phases (timers, poll, check, close) and the microtask queues (`process.nextTick` and Promise reactions).
- Identify which operations run on the kernel's async I/O subsystem versus libuv's fixed-size worker thread pool (`UV_THREADPOOL_SIZE`).
- Measure event-loop lag quantitatively and explain why synchronous CPU work starves every concurrent request in a Node.js server.

## The Concurrency Paradox: One JavaScript Thread, Thousands of Connections

Programmers coming from traditional Java servlet containers or thread-per-connection servers often ask a skeptical first question about Node.js: *If JavaScript runs on a single thread, how can a Node.js server handle 10,000 simultaneous HTTP clients without making client #10,000 wait for clients #1 through #9,999?*

The answer lies in distinguishing **JavaScript execution** from **I/O waiting**. In a typical backend service—such as DocuFlow accepting an HTTP request, querying PostgreSQL, checking Redis, and reading metadata from object storage—a request might spend 0.3 milliseconds executing application code and 40 milliseconds waiting for network packets and disk responses.

In a thread-per-request model, each waiting request parks an entire OS thread (consuming megabytes of stack memory and forcing kernel context switches as threads wake and sleep). Node.js takes an event-driven architecture:

- **One thread executes your JavaScript code** (so you do not face data races on in-memory JS objects within a single tick).
- **The operating system and libuv perform I/O concurrently in the background** while the JavaScript thread serves other requests.

This architecture achieves extraordinary efficiency for I/O-bound workloads, but it comes with one iron law: **never block the event loop**. A single 200-millisecond synchronous loop or blocking filesystem call freezes *every* connected user on that process—even health checks and unrelated routes.

## Inside the Node.js Process: V8, Bindings, and libuv

A Node.js process is **not** literally single-threaded at the OS level. Rather, your **JavaScript execution** runs on one main thread, while the runtime coordinates several native subsystems beneath it:

```mermaid
flowchart TD
    JS["Your JavaScript Code (Single Call Stack)"] --> V8["V8 Engine (JIT Compiler + Heap + Garbage Collector)"]
    JS --> BIND["Node.js C++ / Built-in Bindings (node:http, node:fs, node:crypto)"]
    BIND --> LIBUV["libuv (Event Loop + Async I/O Abstraction)"]
    LIBUV --> OS["OS Async Network I/O (epoll / kqueue / IOCP)"]
    LIBUV --> POOL["libuv Thread Pool (Default: 4 Worker Threads)"]
    POOL --> DISK["Blocking OS Ops (fs, dns.lookup, zlib, scrypt/pbkdf2)"]
    OS -->|"Completion Events"| LIBUV
    POOL -->|"Completion Callbacks"| LIBUV
    LIBUV -->|"Enqueue Callbacks"| JS
```

Each layer has a clear job:

1. **V8 Engine:** Written in C++, V8 parses JavaScript, compiles hot functions to native machine code (via its Ignition interpreter and TurboFan/Maglev optimizing compilers), manages the garbage-collected object heap, and maintains the single JavaScript **call stack**. V8 knows nothing about TCP sockets, filesystems, or `setTimeout`.
2. **Node.js Standard Library & Bindings:** Modules like `node:http`, `node:fs`, and `node:crypto` expose JavaScript APIs that bridge into C++ wrappers and native libraries (such as OpenSSL for TLS and cryptography, llhttp for HTTP parsing, and c-ares for async DNS).
3. **libuv:** A cross-platform C library originally created for Node.js. libuv runs the **event loop**, abstracts OS-specific non-blocking socket notifications (`epoll` on Linux, `kqueue` on macOS/BSD, IOCP on Windows), and manages a **worker thread pool** for operations that operating systems do not expose as universally non-blocking.

### What Uses the OS Kernel Directly vs. the libuv Thread Pool?

Understanding this distinction prevents real production bottlenecks:

- **OS Async Multiplexing (Zero thread-pool threads used):** TCP sockets (`node:net`, `node:http`, PostgreSQL TCP connections, Redis TCP connections), UDP sockets, pipes, and OS signals. You can hold 50,000 open TCP sockets without touching libuv's thread pool.
- **libuv Worker Thread Pool (Default 4 threads, configurable up to 1024 via `UV_THREADPOOL_SIZE`):**
  - All asynchronous `node:fs` filesystem operations (`readFile`, `writeFile`, `stat`)
  - `dns.lookup()` (which calls the OS `getaddrinfo` blocking C function; note that `dns.resolve*()` uses c-ares over UDP instead)
  - CPU-heavy `node:crypto` async methods (`crypto.scrypt`, `crypto.pbkdf2`, `crypto.randomBytes` with callback)
  - `node:zlib` compression and decompression

Because the default thread pool has only **4 worker threads**, launching 4 slow `crypto.scrypt` password hashes simultaneously temporarily occupies every thread-pool slot—meaning even an unrelated `fs.readFile` or `dns.lookup` will wait in the thread-pool queue until one finishes. We will revisit this exact constraint when designing DocuFlow's password hashing in Module 5.

## The Event Loop Phases and Microtask Queues

::::visualization{id="trace-node-async-io" kind="eventloop" title="An I/O wait lets another request run"}
::::

When Node.js finishes running your top-level script, it enters the libuv event loop and keeps cycling until no active handles (open sockets, timers, pending I/O) remain. Each iteration ("tick") moves through a deterministic sequence of phases:

```mermaid
flowchart TD
    START["Start Event Loop Iteration"] --> TIMERS["1. Timers Phase (setTimeout / setInterval ready callbacks)"]
    TIMERS --> MT1["Drain Microtasks (nextTick queue, then Promise queue)"]
    MT1 --> PENDING["2. Pending Callbacks (Deferred OS errors e.g. TCP ECONNREFUSED)"]
    PENDING --> POLL["3. Poll Phase (Retrieve new I/O events, execute I/O callbacks, or wait)"]
    POLL --> MT2["Drain Microtasks (nextTick queue, then Promise queue)"]
    MT2 --> CHECK["4. Check Phase (setImmediate callbacks)"]
    CHECK --> MT3["Drain Microtasks (nextTick queue, then Promise queue)"]
    MT3 --> CLOSE["5. Close Callbacks (socket.on close, destroy cleanup)"]
    CLOSE --> MT4["Drain Microtasks (nextTick queue, then Promise queue)"]
    MT4 -->|"Active handles remain?"| TIMERS
```

Let's examine the four phases you interact with every day:

1. **Timers:** Executes callbacks scheduled by `setTimeout()` and `setInterval()` whose delay threshold has elapsed. Crucially, `setTimeout(fn, 100)` guarantees a **minimum** delay of 100ms, never an exact deadline—if the call stack is busy for 300ms, the timer fires after ~300ms.
2. **Poll:** The heart of Node.js I/O. It calculates how long it can safely sleep, polls the OS kernel (`epoll_wait` / `kevent`), and executes incoming I/O callbacks (HTTP requests arriving, database response chunks, file read completions). If no I/O is ready and no `setImmediate` callbacks are queued, the loop sleeps cleanly in the kernel using 0% CPU until either an I/O event arrives or the next timer expires.
3. **Check:** Executes callbacks scheduled via `setImmediate()`. If you schedule both `setTimeout(fn, 0)` and `setImmediate(fn)` from inside an I/O callback (during the Poll phase), **`setImmediate` always runs first** because Check immediately follows Poll.
4. **Close Callbacks:** Executes cleanup handlers such as `socket.on('close', ...)` after a handle is abruptly destroyed.

### Microtasks vs. Macrotasks (and the Starvation Trap)

::::visualization{id="trace-node-blocking" kind="eventloop" title="Blocking JavaScript delays every request in the process"}
::::

Timers, I/O callbacks, `setImmediate`, and close callbacks are **macrotasks** managed by libuv phases. Separate from libuv, JavaScript and Node.js maintain two **microtask queues** that drain **completely** after the current call stack empties and between callbacks—before the event loop advances to the next phase:

1. **`process.nextTick()` queue** (highest priority—drains completely first)
2. **Promise microtask queue** (`Promise.then`, `catch`, `finally`, `queueMicrotask`, and continuations after `await`)

Because microtasks drain **before** returning control to the event loop, recursively scheduling `process.nextTick()` or `Promise.resolve().then(...)` creates **I/O starvation**: the loop never reaches the Poll phase, so incoming TCP connections and timers stall forever. When you need to yield back to the event loop between chunks of work so I/O can proceed, use `setImmediate()`, never `process.nextTick()`.

## Tracing Execution Order Step by Step

Trace this snippet mentally before checking the explanation below:

- **File:** `phase-trace-example.mjs` (**Create** — complete executable script)
- **Architectural layer:** Node.js event loop and microtask scheduler
- **Responsibility:** Demonstrate exact interleaving of synchronous code, `process.nextTick`, Promise microtasks, `readFile` (Poll), `setImmediate` (Check), and `setTimeout(..., 0)` (Timers)
- **Dependencies / imports:** `node:fs` (`readFile`)

```js
import { readFile } from 'node:fs';

console.log('A: sync start');

setTimeout(() => console.log('B: setTimeout 0'), 0);
setImmediate(() => console.log('C: setImmediate'));

Promise.resolve().then(() => console.log('D: promise microtask'));
process.nextTick(() => console.log('E: nextTick'));

readFile(import.meta.filename, () => {
  console.log('F: I/O callback (poll phase)');
  setTimeout(() => console.log('G: timer inside I/O'), 0);
  setImmediate(() => console.log('H: immediate inside I/O'));
  Promise.resolve().then(() => console.log('I: promise inside I/O'));
});

console.log('J: sync end');
```

**Walkthrough of what happens:**

1. Synchronous top-level code runs first: **`A`**, then **`J`**.
2. Before entering the event loop's next phase, microtasks drain in strict priority order: **`E`** (`nextTick`), then **`D`** (`Promise`).
3. Between top-level `setTimeout(..., 0)` (`B`) and `setImmediate` (`C`), the order is **non-deterministic** because entering the loop depends on whether 1ms elapsed before the Timers phase checked the clock.
4. When `readFile` completes on a libuv worker thread, its callback runs in the **Poll** phase: **`F`**.
5. Immediately after `F` returns, its Promise microtask drains: **`I`**.
6. Because the loop is now leaving the **Poll** phase, it moves directly to the **Check** phase before wrapping around to Timers. Therefore, inside an I/O callback, **`H`** (`setImmediate`) is **guaranteed** to run before **`G`** (`setTimeout 0`).

**Verification:** Run `node phase-trace-example.mjs` several times to observe that `A -> J -> E -> D` and `F -> I -> H -> G` are 100% deterministic, even if `B` and `C` occasionally trade places.

::::exercise{id="ex-m02-event-loop-order" type="predict-output" title="Predict Event Loop & Microtask Execution Order"}
Read this script carefully and write down the exact six lines printed to `stdout`, in order, before running it:

```js
// Exercise snippet (predict-order.mjs)
import { stat } from 'node:fs';

stat(import.meta.filename, () => {
  setTimeout(() => console.log('1: timer'), 0);
  setImmediate(() => console.log('2: immediate'));
  Promise.resolve().then(() => console.log('3: promise'));
  process.nextTick(() => console.log('4: nextTick'));
  console.log('5: inside stat callback');
});

console.log('6: top-level sync');
```

:::hint{title="Start with the synchronous call stack"}
`stat(...)` dispatches work to the libuv thread pool and returns immediately. Which `console.log` runs synchronously before the event loop even starts?
:::

:::hint{title="Apply the Poll -> Microtasks -> Check -> Timers rule"}
Inside the `stat` callback (Poll phase), synchronous statements finish first, then `process.nextTick` drains completely before Promise microtasks, and finally the event loop transitions from Poll directly into Check (`setImmediate`) before looping back around to Timers (`setTimeout`).
:::

:::solution
Exact deterministic output:

```text
6: top-level sync
5: inside stat callback
4: nextTick
3: promise
2: immediate
1: timer
```

**Why this order is guaranteed:**
1. `6` runs on the initial top-level call stack after scheduling the async `stat` work.
2. When libuv finishes `stat`, the Poll phase runs the callback synchronously, printing `5`.
3. Immediately as the callback returns (before leaving the Poll phase), Node drains the `nextTick` queue (`4`) and then the Promise microtask queue (`3`).
4. Leaving Poll, libuv enters the Check phase and runs `setImmediate` (`2`).
5. On the next tick, libuv enters the Timers phase and fires `setTimeout(..., 0)` (`1`).

**Verification:** Save the snippet as `predict-order.mjs` and run `node predict-order.mjs` multiple times to confirm all six lines print identically every run.
:::
::::

## Guided Lab: Measuring Event-Loop Lag Under Blocking vs. Yielded Work

Let's measure event-loop health quantitatively using Node.js's built-in `monitorEventLoopDelay` from `node:perf_hooks` and a periodic timer-jitter probe. We will construct `event-loop-lag-lab.mjs` incrementally in four steps so every measurement mechanism is crystal clear before we interpret the numbers.

### Step 1: Build the Timer-Jitter Probe

First, create the probe that fires every `20ms` for `durationMs` and records how late each tick actually arrived relative to its scheduled wall-clock deadline.

- **File:** `event-loop-lag-lab.mjs` (**Create** — partial, Step 1 of 4)
- **Architectural layer:** Runtime observability / performance benchmark harness
- **Responsibility:** Import Node.js built-ins and measure maximum event-loop stall seen by a `20ms` interval timer
- **Dependencies / imports:** `node:perf_hooks` (`monitorEventLoopDelay`), `node:crypto` (`pbkdf2`), `node:util` (`promisify`)

```js
// event-loop-lag-lab.mjs (Step 1 of 4)
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { pbkdf2 } from 'node:crypto';
import { promisify } from 'node:util';

const pbkdf2Async = promisify(pbkdf2);

function measureTimerJitter(durationMs) {
  return new Promise((resolve) => {
    const lags = [];
    const intervalMs = 20;
    let expected = performance.now() + intervalMs;

    const timer = setInterval(() => {
      const now = performance.now();
      lags.push(Math.max(0, now - expected));
      expected = now + intervalMs;
    }, intervalMs);

    setTimeout(() => {
      clearInterval(timer);
      const maxLag = lags.length ? Math.max(...lags) : 0;
      resolve({ ticks: lags.length, maxLagMs: Number(maxLag.toFixed(1)) });
    }, durationMs);
  });
}
```

**How it works and invariants:** On an idle event loop over `300ms`, a `20ms` interval should fire ~14 times with `maxLagMs` close to `1–3ms`. Whenever synchronous JavaScript hogs the call stack, the Timers phase cannot run, so fewer ticks fire and `now - expected` spikes directly by the duration of the stall. Clearing the interval in `setTimeout` guarantees no dangling timer keeps the Node.js process alive.

### Step 2: Implement Synchronous Busy-Wait and Cooperative Chunking

Next, add two CPU workloads doing the exact same total work (`180ms`): one blocks the call stack uninterrupted, and the other slices work into `10ms` pieces separated by `setImmediate`.

- **File:** `event-loop-lag-lab.mjs` (**Modify** — append Step 2 of 4)
- **Architectural layer:** Synthetic CPU workload generators
- **Responsibility:** Compare monopolizing the single V8 thread against cooperatively yielding back to libuv between slices
- **Dependencies / imports:** Uses global `performance.now()` and `setImmediate`

```js
function busyWaitMs(ms) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // Deliberately pegging the single JS thread
  }
}

async function chunkedWork(chunks, msPerChunk) {
  for (let i = 0; i < chunks; i++) {
    busyWaitMs(msPerChunk);
    await new Promise((resolve) => setImmediate(resolve));
  }
}
```

**Why `setImmediate` instead of `Promise.resolve()`:** `await new Promise((resolve) => setImmediate(resolve))` places the loop continuation in libuv's **Check** phase of the event loop, allowing pending Timers and Poll I/O callbacks to execute between every `10ms` chunk.

::::exercise{id="ex-m02-microtask-starvation-bug" type="find-the-bug" title="Why Yielding with Promise.resolve() Still Starves the Event Loop"}
Suppose a developer tries to "simplify" `chunkedWork` by replacing `setImmediate` with `await Promise.resolve()`:

```js
// Exercise starter (buggy cooperative yield)
async function buggyChunkedWork(chunks, msPerChunk) {
  for (let i = 0; i < chunks; i++) {
    busyWaitMs(msPerChunk);
    await Promise.resolve();
  }
}
```

If you run `buggyChunkedWork(18, 10)` alongside `measureTimerJitter(300)`, what happens to `maxLagMs` and `ticks`, and why does `await Promise.resolve()` completely fail to unblock timers and incoming HTTP sockets?

:::hint{title="Which queue does await Promise.resolve() use?"}
`await Promise.resolve()` schedules the next loop iteration in the **Promise microtask queue**, not a libuv macrotask phase.
:::

:::hint{title="When does libuv advance to the Timers or Poll phase?"}
Remember the event loop rule: V8 drains the **entire** microtask queue until it is empty before returning control to libuv's next phase.
:::

:::solution
**What happens:** `maxLagMs` stays at ~`165–180ms` and `ticks` drops to ~`6`, identical to the unchunked synchronous `busyWaitMs(180)`!

**Why it fails:** Every iteration finishes `busyWaitMs(10)` and immediately queues the next iteration onto the **Promise microtask queue**. Because Node.js drains the microtask queue *completely* before libuv can advance to the Timers or Poll phase, all 18 microtasks execute back-to-back in a single unbroken 180ms block. Incoming HTTP requests and `setInterval` timers never get a turn until the entire loop terminates.

**Fix:** Yield with a macrotask phase boundary such as `await new Promise((resolve) => setImmediate(resolve))` (or better yet, offload genuine CPU work to `node:worker_threads` or a dedicated background worker process).

**Verification:** Test `buggyChunkedWork(10, 10)` in `event-loop-lag-lab.mjs` and observe `maxLagMs` jump to ~`90–100ms`, whereas `setImmediate` keeps `maxLagMs` near `10–12ms`.
:::
::::

### Step 3: Run Cases 1 & 2 Under `monitorEventLoopDelay`

Now create `runExperiment()` to enable libuv's high-resolution delay histogram and execute Case 1 (sync blocking) and Case 2 (chunked yielding).

- **File:** `event-loop-lag-lab.mjs` (**Modify** — append Step 3 of 4)
- **Architectural layer:** Experiment runner (main-thread workloads)
- **Responsibility:** Enable `monitorEventLoopDelay` and capture timer jitter for synchronous blocking vs. chunked yielding
- **Dependencies / imports:** Uses `monitorEventLoopDelay`, `measureTimerJitter`, `busyWaitMs`, `chunkedWork`

```js
async function runExperiment() {
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();

  // Case 1: Blocking the event loop synchronously
  const probe1 = measureTimerJitter(300);
  setTimeout(() => busyWaitMs(180), 40);
  const res1 = await probe1;
  console.log('1. Sync blocking (180ms busy loop):', res1);

  // Case 2: Chunked work yielding to event loop via setImmediate
  const probe2 = measureTimerJitter(300);
  setTimeout(() => {
    void chunkedWork(18, 10);
  }, 40);
  const res2 = await probe2;
  console.log('2. Chunked work (18 x 10ms with setImmediate):', res2);
```

**How it works:** Notice `probe1` starts *before* `busyWaitMs(180)` triggers at `40ms`, capturing the exact moment the loop freezes mid-flight. The `void` operator in Case 2 signals intentionally launching an async background loop while `probe2` observes its effect on the event loop.

### Step 4: Add Case 3 (libuv Thread Pool Offload) and Report p99 Delay

Finish `runExperiment()` by running four concurrent `pbkdf2Async` hashes on libuv's worker thread pool and printing the 99th-percentile event-loop delay across the entire run.

- **File:** `event-loop-lag-lab.mjs` (**Modify** — complete `runExperiment()` and invoke it, Step 4 of 4)
- **Architectural layer:** Experiment runner (native thread-pool offload + telemetry summary)
- **Responsibility:** Prove that async native crypto offloaded to libuv's worker threads keeps main-thread event-loop lag near zero, then disable the histogram cleanly
- **Dependencies / imports:** Uses `pbkdf2Async` and `histogram` from Steps 1 and 3

```js
  // Case 3: Offloading crypto to libuv thread pool (4 concurrent jobs)
  const start = performance.now();
  const probe3 = measureTimerJitter(300);
  await Promise.all(
    Array.from({ length: 4 }, (_, i) =>
      pbkdf2Async(`password-${i}`, 'static-salt', 100_000, 32, 'sha256'),
    ),
  );
  const cryptoMs = Number((performance.now() - start).toFixed(1));
  const res3 = await probe3;
  console.log('3. Async pbkdf2 on libuv pool:', { cryptoMs, ...res3 });

  histogram.disable();
  console.log(
    '4. Overall event loop delay p99 (ms):',
    (histogram.percentile(99) / 1e6).toFixed(1),
  );
}

await runExperiment();
```

**Why `histogram.disable()` and `/ 1e6` matter:** `monitorEventLoopDelay` reports latencies in **nanoseconds**, so dividing by `1e6` converts to milliseconds. Always call `histogram.disable()` when done in short-lived scripts (in production servers, you sample and reset the histogram periodically to export p99 lag metrics to Prometheus).

**Verify the complete script:** Run `node event-loop-lag-lab.mjs`:

```text
1. Sync blocking (180ms busy loop): { ticks: 6, maxLagMs: 165.4 }
2. Chunked work (18 x 10ms with setImmediate): { ticks: 14, maxLagMs: 12.1 }
3. Async pbkdf2 on libuv pool: { cryptoMs: 88.2, ticks: 14, maxLagMs: 4.3 }
4. Overall event loop delay p99 (ms): 182.5
```

*(Exact numbers vary slightly by CPU speed.)* Notice how Case 1 dropped ~8 timer ticks and stalled by ~165ms, Case 2 cut max lag by >10x using `setImmediate`, and Case 3 executed four expensive cryptographic hashes in parallel on libuv's worker pool while keeping main-thread lag at just a few milliseconds.

::::complete-implementation{id="impl-m02-event-loop-lag-lab" file="event-loop-lag-lab.mjs" title="Complete event-loop-lag-lab.mjs"}
Compare your incrementally assembled script against this complete reference implementation.

```js
// event-loop-lag-lab.mjs
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { pbkdf2 } from 'node:crypto';
import { promisify } from 'node:util';

const pbkdf2Async = promisify(pbkdf2);

function measureTimerJitter(durationMs) {
  return new Promise((resolve) => {
    const lags = [];
    const intervalMs = 20;
    let expected = performance.now() + intervalMs;

    const timer = setInterval(() => {
      const now = performance.now();
      lags.push(Math.max(0, now - expected));
      expected = now + intervalMs;
    }, intervalMs);

    setTimeout(() => {
      clearInterval(timer);
      const maxLag = lags.length ? Math.max(...lags) : 0;
      resolve({ ticks: lags.length, maxLagMs: Number(maxLag.toFixed(1)) });
    }, durationMs);
  });
}

function busyWaitMs(ms) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // Deliberately pegging the single JS thread
  }
}

async function chunkedWork(chunks, msPerChunk) {
  for (let i = 0; i < chunks; i++) {
    busyWaitMs(msPerChunk);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function runExperiment() {
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();

  // Case 1: Blocking the event loop synchronously
  const probe1 = measureTimerJitter(300);
  setTimeout(() => busyWaitMs(180), 40);
  const res1 = await probe1;
  console.log('1. Sync blocking (180ms busy loop):', res1);

  // Case 2: Chunked work yielding to event loop via setImmediate
  const probe2 = measureTimerJitter(300);
  setTimeout(() => {
    void chunkedWork(18, 10);
  }, 40);
  const res2 = await probe2;
  console.log('2. Chunked work (18 x 10ms with setImmediate):', res2);

  // Case 3: Offloading crypto to libuv thread pool (4 concurrent jobs)
  const start = performance.now();
  const probe3 = measureTimerJitter(300);
  await Promise.all(
    Array.from({ length: 4 }, (_, i) =>
      pbkdf2Async(`password-${i}`, 'static-salt', 100_000, 32, 'sha256'),
    ),
  );
  const cryptoMs = Number((performance.now() - start).toFixed(1));
  const res3 = await probe3;
  console.log('3. Async pbkdf2 on libuv pool:', { cryptoMs, ...res3 });

  histogram.disable();
  console.log(
    '4. Overall event loop delay p99 (ms):',
    (histogram.percentile(99) / 1e6).toFixed(1),
  );
}

await runExperiment();
```
::::

## Engineering Trade-Offs: Handling CPU-Bound Work in Node.js

When a backend genuinely needs CPU-heavy computation (such as parsing a large PDF in DocuFlow, resizing images, or running cryptography), you have four architectural options:

| Approach | Mechanism | Best Used For | Trade-Off |
| :--- | :--- | :--- | :--- |
| **Native Async APIs (libuv pool)** | `crypto.scrypt`, `zlib.gzip` | Hashing, compression, file I/O | Shares the 4-thread pool; heavy bursts can queue `fs` / `dns` calls |
| **Worker Threads (`node:worker_threads`)** | Separate V8 isolate + event loop inside the same process | Medium CPU work (PDF text extraction, data transforms) | Memory overhead per isolate; data copied via structured clone or `SharedArrayBuffer` |
| **Chunked Cooperative Yielding** | Break loop into small slices with `setImmediate` | Small in-memory array/JSON transformations | Still consumes main-thread CPU budget; lowers total throughput |
| **Separate Background Worker Process** | Queue job in PostgreSQL/Redis, process in a dedicated worker process | Heavy, unreliable, or long-running jobs (DocuFlow Milestone 6) | Isolates API latency completely; adds operational complexity |

For DocuFlow, our HTTP API process handles fast request validation, auth, and database I/O on the event loop, while expensive PDF parsing runs asynchronously in a background processing pipeline (covered in Module 7).

::::exercise{id="ex-m02-cpu-offload-design" type="design-challenge" title="Diagnose Single-Core Saturation & Health Probe Timeouts"}
A NestJS API deployed on an 8-core server reports the following symptoms during peak traffic:
- Core 0 hits **100% CPU**, while Cores 1–7 sit near **0% CPU**.
- Whenever a user triggers `POST /reports/export` (which synchronously builds a 40 MB JSON payload and runs a complex regex over 50,000 rows), `GET /health` takes **4 seconds** to respond and Kubernetes restarts the pod.

Using the Node.js runtime architecture from this lesson, explain:
1. Why 7 of the 8 CPU cores sit completely idle while `/health` stalls.
2. Two distinct architectural fixes (one short-term/process-level and one structural/workload-isolation fix), including the trade-offs of each.

:::hint{title="Connect the symptoms to V8's single call stack"}
How many threads execute JavaScript (`JSON.stringify`, regex matching, Express route callbacks) inside a single Node.js process?
:::

:::hint{title="Separate I/O API latency from heavy CPU work"}
Think about both keeping the HTTP event loop unblocked (moving the export off the request thread) and utilizing multiple CPU cores for HTTP traffic or background processing.
:::

:::solution
**1. Root cause diagnosis:**
A single Node.js process runs all JavaScript execution—including `JSON.stringify`, regex evaluation, and HTTP route callbacks—on **one V8 main thread** scheduled on one OS core at a time. While `POST /reports/export` executes its synchronous 4-second serialization and regex work, that single call stack is completely blocked. Because libuv cannot return to the Poll phase, `GET /health` sits unread in the kernel socket queue for 4 seconds, while the other 7 CPU cores remain idle because neither libuv's thread pool nor extra Node.js processes are being used.

**2. Two architectural fixes and trade-offs:**
- **Structural fix (best primary solution — Asynchronous Background Worker Process):** Turn `POST /reports/export` into `202 Accepted` that enqueues an export job in PostgreSQL or Redis. A separate worker process (or pool of workers across the remaining CPU cores) streams rows in batches, generates the report file into object storage, and marks the job ready for download. **Trade-off:** Completely isolates API latency and `/health` probes from export load, and lets you retry failed exports—at the cost of async client UX (polling/download link) and managing a worker process.
- **Process/thread-level fix (`node:worker_threads` + streaming + horizontal replicas):** Offload bounded CPU transforms to a pooled `Worker` thread (using `node:worker_threads`) so the main HTTP event loop stays free, stream the export in chunks instead of building a 40 MB in-memory JSON string, and run multiple API replicas (one per vCPU core behind a load balancer) so HTTP traffic utilizes all 8 cores. **Trade-off:** `worker_threads` avoids external queue infrastructure for short jobs, but shares process memory limits and crashes with the API pod if an export OOMs.

**Verification:** Monitor `monitorEventLoopDelay` p99 during concurrent `POST /reports/export` load tests and confirm `/health` stays below 10ms while CPU load spreads across cores.
:::
::::

## Common Mistakes and Production Failure Scenarios

1. **Calling synchronous `fs.*Sync` or `crypto.*Sync` inside request handlers.** `readFileSync` is acceptable during one-time process startup before `server.listen()`, never inside an HTTP route handler.
2. **Catastrophic Regular Expression backtracking (ReDoS).** A poorly written regex like `/^(a+)+$/` evaluated against untrusted user input runs synchronously on the V8 main thread and can freeze an entire Node.js server for minutes with a 40-byte HTTP request.
3. **`JSON.parse` / `JSON.stringify` on huge payloads.** Serializing a 50 MB JSON array blocks V8 synchronously for tens to hundreds of milliseconds. Always enforce strict request body size limits and paginate list endpoints (Module 3).
4. **Thread-pool saturation via `UV_THREADPOOL_SIZE`.** Running dozens of concurrent `scrypt` calls on the default 4-thread pool can starve `dns.lookup` for outgoing HTTP calls, causing mysterious timeouts to external services. Monitor thread-pool usage and rate-limit expensive crypto routes.
5. **Recursive `process.nextTick` loops.** Accidentally recursing through `process.nextTick` locks the event loop in the microtask drain phase, causing Kubernetes/load-balancer health probes to time out even while the process appears "alive."

## Independent Exploration Prompt

- **Thread-pool wave experiment:** Modify Case 3 of `event-loop-lag-lab.mjs` to launch **8** concurrent `pbkdf2Async` calls instead of 4. Run it first with default settings (`node event-loop-lag-lab.mjs`) and then with `UV_THREADPOOL_SIZE=8 node event-loop-lag-lab.mjs` on a multi-core machine. Compare `cryptoMs` and observe the two-wave queueing pattern when 8 tasks share 4 worker threads.

## References and Further Reading

- [Node.js Event Loop, Timers, and `process.nextTick()`](https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick) — Official Node.js walkthrough of libuv phases and microtask timing.
- [Don't Block the Event Loop (or the Worker Pool)](https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop) — Official performance guide covering ReDoS, JSON size, and worker pool partitioning.
- [libuv Design Overview](https://docs.libuv.org/en/v1.x/design.html) — Architecture documentation for the underlying C library powering Node.js I/O.
