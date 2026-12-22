## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed [What Backend Engineering Is and Client-Server Architecture](/lesson/what-is-backend). You should understand why backend servers run continuously in a controlled environment to serve requests over a network.

By the end of this lesson, you will be able to:

- Distinguish an operating system **process** from a **thread** in terms of memory isolation, stacks, heaps, and kernel resources.
- Explain the boundary between **user mode** and **kernel mode**, and describe what happens during a **system call** and a **context switch**.
- Separate **concurrency** from **parallelism** and classify backend workloads as **CPU-bound** or **I/O-bound**.
- Compare the three dominant backend concurrency models—multi-process, thread-per-request, and event-driven non-blocking I/O—and explain their memory and scheduling trade-offs.
- Run a local Node.js benchmark proving how CPU-bound work blocks a single-threaded event loop while asynchronous I/O and worker threads keep latency low.

---

## The Engineering Problem: Serving 1,000 Users on a 4-Core Machine

Imagine your backend server is running on a Linux machine with 4 CPU cores. At noon, 1,000 clients send HTTP requests at the exact same millisecond.

If your server executes requests strictly one after another—reading Request 1, querying the database (taking 20 milliseconds), sending Response 1, and only *then* starting Request 2—your server can handle at most 50 requests per second. Request #1,000 waits 20 full seconds before the server even begins reading it, even though the CPU sat completely idle for 99% of that time waiting on the database!

To serve thousands of simultaneous clients efficiently, a backend engineer must understand how the operating system shares physical CPU cores and memory across programs, why waiting on disk or network I/O is fundamentally different from burning CPU cycles, and how server runtimes multiplex concurrent work.

---

## Processes vs. Threads: How the Operating System Isolates Execution

When you launch a program—such as running `node server.mjs` or starting PostgreSQL—the operating system kernel creates a **process**.

### What Is a Process?

A **process** is an isolated execution environment managed by the OS kernel. Each process receives:

1. **A unique Process ID (PID)**: An integer identifier assigned by the OS.
2. **Its own private virtual address space**: Thanks to virtual memory hardware (the Memory Management Unit, or MMU), Process A cannot read or overwrite Process B's variables, heap, or code—even if Process A has a bug or crashes.
3. **A file descriptor table**: A per-process table mapping small integers (`0` for standard input, `1` for standard output, `2` for standard error, `3+` for open files and network sockets) to kernel-managed I/O objects.
4. **Security credentials and resource limits**: The OS user/group running the process, open-file limits, and memory quotas.
5. **At least one thread of execution**: The actual sequence of machine instructions currently running on a CPU core.

### What Is a Thread?

A **thread** is the smallest unit of execution scheduled by the OS kernel *inside* a process. A single process can contain one thread or hundreds of threads.

All threads within the same process **share**:
- The virtual address space (global variables, loaded code, and the dynamically allocated **heap**).
- The file descriptor table (if Thread 1 opens a file or socket, Thread 2 can read from it).

Each thread has its **own private**:
- **CPU register state** (including the instruction pointer tracking which line of machine code it is executing).
- **Call stack** (typically 1 MB to 8 MB of virtual memory holding local function variables and return addresses).

```mermaid
flowchart TD
    subgraph OS["Operating System Kernel (Scheduler, Virtual Memory, I/O Drivers)"]
        SCHED["OS Thread Scheduler"]
    end

    subgraph P1["Process A (PID 4102 - Isolated Virtual Address Space)"]
        H1["Shared Heap, Code, and File Descriptor Table"]
        T1["Thread 1 (Private Stack + Registers)"]
        T2["Thread 2 (Private Stack + Registers)"]
        T1 --- H1
        T2 --- H1
    end

    subgraph P2["Process B (PID 4188 - Isolated Virtual Address Space)"]
        H2["Shared Heap, Code, and File Descriptor Table"]
        T3["Thread 1 (Private Stack + Registers)"]
        T3 --- H2
    end

    SCHED -->|"Schedules on CPU Cores"| T1
    SCHED -->|"Schedules on CPU Cores"| T2
    SCHED -->|"Schedules on CPU Cores"| T3
```

### Key Consequences of the Process vs. Thread Split

- **Fault isolation**: If one thread inside a process triggers an unhandled fatal error (like a segmentation fault in C/C++ or an uncaught fatal runtime exception), the *entire process* terminates. If Process A crashes, Process B keeps running untouched.
- **Communication cost**: Threads communicate in nanoseconds by reading shared heap objects—but this introduces **data races** (two threads mutating the same memory simultaneously), requiring locks/mutexes and risking deadlocks. Processes communicate via Inter-Process Communication (IPC) such as pipes, Unix domain sockets, or TCP, which is safer because data is copied or explicitly passed, though slightly slower.
- **Memory footprint**: Spawning a new OS process copies page tables and initializes a fresh runtime (tens of megabytes for a managed runtime like Node.js or the JVM). Spawning an OS thread is lighter, yet each thread still reserves stack memory and kernel bookkeeping structures.

---

## User Mode, Kernel Mode, System Calls, and Context Switching

Your backend code does not directly touch disk drives, network cards, or physical RAM chips. Modern CPUs enforce hardware privilege rings separating two execution modes:

- **User mode**: Where your application code (Node.js, Python, Java, Go) runs. Code in user mode has restricted privileges—it cannot directly access hardware or another process's memory.
- **Kernel mode**: Where the operating system kernel runs with full hardware access.

Whenever your backend needs to read a file, accept a network connection, allocate memory from the OS, or check the system clock, it invokes a **system call (syscall)** (such as `read()`, `write()`, `open()`, `accept()`, or `epoll_wait()`). The CPU traps from user mode into kernel mode, the kernel validates permissions and interacts with the hardware or buffers, and then returns control to user mode.

### Preemptive Scheduling and Context Switches

Because a machine typically has far more active threads than physical CPU cores (for example, 400 threads sharing 4 cores), the OS kernel runs a **preemptive scheduler**. It grants each runnable thread a short time slice (often a few milliseconds) on a CPU core.

When a thread's time slice expires—or when the thread calls a blocking syscall like reading from a network socket where no bytes have arrived yet—the kernel performs a **context switch**:

1. Saves the outgoing thread's CPU registers and stack pointer into kernel memory.
2. Selects the next runnable thread from the run queue.
3. Loads the incoming thread's registers and stack pointer.
4. If switching between threads of *different processes*, updates the virtual memory page table register, which can invalidate entries in the CPU's address-translation cache (**TLB — Translation Lookaside Buffer**) and evict hot lines from L1/L2 CPU caches.

A single context switch takes only a few microseconds, yet if a backend spawns 10,000 busy threads fighting over 4 cores, the CPU spends a large fraction of its time switching contexts and refilling caches instead of doing useful application work.

---

## Concurrency vs. Parallelism

These two terms are often used interchangeably in casual speech, but in backend engineering they mean completely different things:

- **Concurrency** is about *structure*: dealing with multiple in-flight tasks at the same time by interleaving their progress. Even on a **single CPU core**, a server can handle 500 concurrent requests by switching to Request B while Request A is waiting for a database response.
- **Parallelism** is about *simultaneous execution*: physically running multiple computations at the exact same instant across multiple CPU cores.

You need **concurrency** to handle thousands of waiting network connections cleanly. You need **parallelism** to speed up heavy mathematical computation across multiple CPU cores.

---

## CPU-Bound vs. I/O-Bound Workloads

Every unit of work your backend performs falls along a spectrum between two extremes:

### 1. CPU-Bound Work
Execution speed is limited by how fast the CPU cores can execute instructions. The thread stays actively running on a core until the computation finishes.
- **Backend examples**: Password hashing (`scrypt`, `bcrypt`, `argon2`), compressing a 20 MB file with gzip, resizing images, parsing a massive JSON payload, running complex regular expressions, extracting text from a dense PDF.
- **Scaling bottleneck**: Adding more concurrent tasks on a single core does *not* increase throughput—it only increases average latency as tasks wait their turn. To scale CPU-bound work, you must optimize the algorithm, use multiple CPU cores (parallelism via worker threads or worker processes), or add more machines.

### 2. I/O-Bound Work
Execution speed is limited by waiting on external subsystems—network sockets, databases, caches, object storage, or disks—which are orders of magnitude slower than the CPU.

Consider the approximate latency scale on modern hardware:

| Operation | Typical Latency | Relative Scale (If CPU Cycle = 1 second) |
| :--- | :--- | :--- |
| L1 CPU cache access | ~1 nanosecond | 1 second |
| Main memory (RAM) read | ~100 nanoseconds | 1.5 minutes |
| NVMe SSD page read | ~50 microseconds | 14 hours |
| Local network / Redis query | ~0.5 milliseconds | 6 days |
| PostgreSQL indexed query | ~2–10 milliseconds | 3 to 16 weeks |
| Cross-region HTTP API call | ~80–200 milliseconds | 2.5 to 6 years |

While waiting 10 milliseconds for PostgreSQL to return a query result, a modern CPU core could have executed **tens of millions** of instructions. If a server knows how to hand off that waiting I/O to the OS and work on other requests in the meantime, a *single* CPU core can juggle thousands of I/O-bound requests concurrently.

---

## The Three Classic Backend Concurrency Models

Every backend runtime and web server you will ever encounter builds on one (or a hybrid) of three concurrency architectures:

```mermaid
flowchart LR
    subgraph M1["1. Multi-Process (e.g., Classic Apache / Gunicorn)"]
        P_Req["Incoming Requests"] --> P_W1["Process 1 (1 req at a time)"]
        P_Req --> P_W2["Process 2 (1 req at a time)"]
    end

    subgraph M2["2. Thread-per-Request (e.g., Classic Java Tomcat)"]
        T_Req["Incoming Requests"] --> T_Pool["Thread Pool (e.g., 200 OS Threads)"]
        T_Pool --> T_B["Thread Blocks During DB / Network I/O"]
    end

    subgraph M3["3. Event-Driven Non-Blocking I/O (e.g., Node.js / Nginx)"]
        E_Req["Thousands of Sockets"] --> E_Loop["Single Event Loop + OS epoll/kqueue"]
        E_Loop --> E_Pool["Small Worker Pool for Blocking / CPU Tasks"]
    end
```

### 1. Process-per-Request / Pre-Forked Multi-Process
- **How it works**: A master process forks $N$ worker processes (for example, 4 or 8). Each worker handles one request at a time from start to finish.
- **Pros**: Strong fault isolation; zero shared-memory race conditions between requests.
- **Cons**: High RAM usage per worker; concurrency is capped at $N$ unless combined with async I/O. If 8 slow clients trickle data in over 10 seconds, all 8 workers are tied up and the 9th user stalls.

### 2. Thread-per-Request (with a Bounded Thread Pool)
- **How it works**: One process maintains a pool of OS threads (say, 200). Each incoming request borrows a thread, executes synchronous blocking I/O calls (`db.query()`), and returns the thread when finished.
- **Pros**: Straightforward top-to-bottom code flow; naturally uses all CPU cores in parallel for CPU-bound work.
- **Cons**: Each thread consumes stack memory and triggers OS context switches. When thousands of long-lived connections (like chat streams or slow mobile uploads) sit idle waiting on I/O, threads sit blocked doing nothing. (Modern platforms like Go's goroutines and Java's Virtual Threads mitigate this by multiplexing lightweight user-space threads onto a small pool of OS threads.)

### 3. Event-Driven Non-Blocking I/O (Single-Threaded Event Loop)
- **How it works**: One main thread runs an **event loop**. Instead of blocking while waiting for a socket or database response, it registers the socket with an OS I/O readiness mechanism (`epoll` on Linux, `kqueue` on macOS, `IOCP` on Windows) and immediately moves on to process other ready requests. When the OS notifies the loop that bytes have arrived on Socket #742, the loop resumes Socket #742's callback/continuation.
- **Pros**: Extremely low memory overhead per connection (kilobytes instead of megabytes); minimal context switching; ideal for high-concurrency I/O-bound APIs.
- **Cons**: **One golden rule—never block the event loop.** If a single request runs a 500 ms synchronous CPU computation on the main thread, *every other connected client freezes for 500 ms*. Heavy CPU work must be offloaded to worker threads or background worker processes.

This third model is the foundation of **Node.js**, which we will dissect in deep internal detail in [Node.js Internals, V8, libuv, and the Event Loop](/lesson/nodejs-runtime-event-loop).

---

## Executable Local Experiment: Measuring CPU-Bound Blocking vs. Non-Blocking I/O

**Optional at this point in the sequence.** This experiment uses Node.js and worker threads before the dedicated JavaScript/TypeScript and Node runtime lessons. If Node.js is new to you, use the conceptual comparison and event-loop visualization only; skip the implementation and return after [JavaScript and TypeScript Transition Guide for Programmers](/lesson/js-ts-for-programmers) and [Node.js Runtime, Event Loop, and Concurrency Model](/lesson/nodejs-runtime-event-loop). Nothing here is a prerequisite for the next lesson.

Let's prove these OS and concurrency principles directly on your machine using **Node.js 24 built-ins only**.

This experiment runs three benchmarks inside a single script while a background heartbeat timer tries to fire every 20 ms (simulating lightweight incoming health-check requests):

1. **Test 1 — Concurrent Asynchronous I/O / Offloaded Work**: Runs 8 expensive password-hashing operations (`crypto.pbkdf2`, which Node.js offloads to its background thread pool) concurrently. Notice both the total wall-clock time (parallelism across threads!) and the tiny heartbeat lag.
2. **Test 2 — Synchronous CPU-Bound Work on the Main Thread**: Runs the exact same 8 hashing operations synchronously (`crypto.pbkdf2Sync`) on the single main thread. Watch the wall-clock time multiply AND watch the heartbeat timer freeze completely!
3. **Test 3 — True Parallelism via OS Threads (`node:worker_threads`)**: Runs a pure JavaScript CPU loop across separate worker threads inside the same process (same PID!) and compares wall-clock time against running sequentially.

Save the following file as `cpu-vs-io-bench.mjs`:

**Assembly guide for `cpu-vs-io-bench.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Load the same module in the main thread and each worker. Separate the CPU loop from benchmark coordination.**

```js part=build-processes-threads-io-cpu-vs-io-bench-mjs
// Filename: cpu-vs-io-bench.mjs
// Dependencies: Node.js 24 built-ins only
import crypto from 'node:crypto';
import os from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';

// Pure CPU-bound work for worker threads (no native threadpool involved)
function burnCpu(iterations) {
  let acc = 0;
  for (let i = 1; i <= iterations; i++) {
    acc = (acc + ((i * 2654435761) >>> 0)) % 1_000_000_007;
  }
  return acc;
}

if (!isMainThread) {
  const result = burnCpu(workerData.iterations);
  parentPort.postMessage({ pid: process.pid, result });
  process.exit(0);
}
```

The worker reads a private copy of its parameters and posts the result to its parent. It must exit before the coordination code or each worker could spawn another generation. Check the branch with isMainThread set to false.

**2 · Measure scheduling delays with a heartbeat independent of the workload.**

```js part=build-processes-threads-io-cpu-vs-io-bench-mjs
// Measure how severely the main thread is delayed while work executes
function startLagMonitor() {
  let maxLagMs = 0;
  let lastTick = performance.now();
  const interval = setInterval(() => {
    const now = performance.now();
    const lag = Math.max(0, now - lastTick - 20);
    if (lag > maxLagMs) maxLagMs = lag;
    lastTick = now;
  }, 20);
  return {
    stop() {
      clearInterval(interval);
      return Number(maxLagMs.toFixed(1));
    },
  };
}
```

A 20 ms timer gives a lower bound on when a callback can run. Subtract that interval from the observed gap. Stopping clears a live handle, but any overdue callback still waiting in the queue would be lost.

::::exercise{id="build-processes-threads-io-cpu-vs-io-bench-mjs-3" type="your-turn" title="Adapt a callback to a promise"}

Continue `cpu-vs-io-bench.mjs` at the current insertion point. Define TASKS as 8 and ITERATIONS as 120000. Implement pbkdf2Async(i) returning a promise for a 32-byte key. Use crypto.pbkdf2 with password-i, static-salt and sha256 for this synthetic benchmark.

:::hint
Pass the password string, salt, iteration count, key length and digest in order.
:::

:::hint
The final argument is a callback receiving error then key. Only resolve on success.
:::

:::solution
```js part=build-processes-threads-io-cpu-vs-io-bench-mjs
const TASKS = 8;
const ITERATIONS = 120_000;

function pbkdf2Async(i) {
  return new Promise((resolve, reject) => {
    crypto.pbkdf2(`password-${i}`, 'static-salt', ITERATIONS, 32, 'sha256', (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}
```

Rejecting passes errors to the batch await. Resolving too early would time submission alone. Temporarily use console.log((await pbkdf2Async(0)).length) after this definition and expect 32. Never reuse this benchmark salt for accounts.
:::
::::

**4 · Time an entire batch while the main thread remains available for heartbeats.**

```js part=build-processes-threads-io-cpu-vs-io-bench-mjs
console.log(`Process PID: ${process.pid}`);
console.log(`Available CPU cores: ${os.availableParallelism()}\n`);

// --- Test 1: Concurrent offloaded work (non-blocking main thread) ---
{
  const monitor = startLagMonitor();
  const start = performance.now();
  await Promise.all(Array.from({ length: TASKS }, (_, i) => pbkdf2Async(i)));
  const elapsed = (performance.now() - start).toFixed(1);
  const maxLag = monitor.stop();
  console.log(`[Test 1: Async Offloaded pbkdf2 x${TASKS}]`);
  console.log(`  Wall-clock time : ${elapsed} ms`);
  console.log(`  Max event lag   : ${maxLag} ms (main thread stayed responsive!)\n`);
}
```

Array.from submits all tasks before Promise.all waits. The native pool determines concurrency. Compare elapsed time and lag separately because a queued task can be slow even with a responsive main thread.

::::exercise{id="build-processes-threads-io-cpu-vs-io-bench-mjs-5" type="find-the-bug" title="Expose a missing measurement"}

Continue `cpu-vs-io-bench.mjs` at the current insertion point. The flawed sequence runs eight synchronous derivations and immediately calls monitor.stop(). Why can it print zero? Build the synchronous comparison with the same parameters, measuring elapsed time before letting the overdue heartbeat run.

:::hint
No callback can interrupt a synchronous loop on this thread.
:::

:::hint
After recording the elapsed time, await a 20 ms timer before stopping the monitor. Awaiting an already resolved promise only schedules a microtask.
:::

:::solution
```js part=build-processes-threads-io-cpu-vs-io-bench-mjs
// --- Test 2: Synchronous CPU-bound work blocking the main thread ---
{
  const monitor = startLagMonitor();
  const start = performance.now();
  for (let i = 0; i < TASKS; i++) {
    crypto.pbkdf2Sync(`password-${i}`, 'static-salt', ITERATIONS, 32, 'sha256');
  }
  const elapsed = (performance.now() - start).toFixed(1);
  await new Promise(resolve => setTimeout(resolve, 20));
  const maxLag = monitor.stop();
  console.log(`[Test 2: Sync Blocking pbkdf2Sync x${TASKS}]`);
  console.log(`  Wall-clock time : ${elapsed} ms`);
  console.log(`  Max event lag   : ${maxLag} ms (heartbeat timer froze completely!)\n`);
}
```

Run once with the added timeout and once without. When the loop lasts longer than 20 ms, the original can miss the whole stall. The revised sample includes scheduling noise, so compare orders of magnitude across runs.
:::
::::

**6 · Establish a sequential baseline for identical JavaScript loop counts.**

```js part=build-processes-threads-io-cpu-vs-io-bench-mjs
// --- Test 3: Sequential JS CPU loop vs Parallel Worker Threads ---
const WORK_UNITS = 4;
const LOOP_COUNT = 80_000_000;

{
  const start = performance.now();
  for (let i = 0; i < WORK_UNITS; i++) burnCpu(LOOP_COUNT);
  const seqMs = (performance.now() - start).toFixed(1);
  console.log(`[Test 3a: Sequential JS CPU Loop x${WORK_UNITS}]`);
  console.log(`  Wall-clock time : ${seqMs} ms`);
}
```

Using the same work per unit controls the total operations. Record this duration before launching workers. Faster CPU clocks or runtime optimizations can change the result.

**7 · Assign each unit to a worker and wait for the replies.**

```js part=build-processes-threads-io-cpu-vs-io-bench-mjs
{
  const monitor = startLagMonitor();
  const start = performance.now();
  const results = await Promise.all(
    Array.from({ length: WORK_UNITS }, () =>
      new Promise((resolve, reject) => {
        const w = new Worker(new URL(import.meta.url), {
          workerData: { iterations: LOOP_COUNT },
        });
        w.once('message', resolve);
        w.once('error', reject);
      })
    )
  );
  const parMs = (performance.now() - start).toFixed(1);
  const maxLag = monitor.stop();
  const samePid = results.every((r) => r.pid === process.pid);
  console.log(`[Test 3b: Parallel Worker Threads x${WORK_UNITS}]`);
  console.log(`  Wall-clock time : ${parMs} ms`);
  console.log(`  Max event lag   : ${maxLag} ms`);
  console.log(`  All workers shared parent PID (${process.pid}): ${samePid}`);
}
```

Compare PIDs and elapsed times. A common PID identifies a shared process. Startup and limited cores can erase any speedup. A failed worker must reject the wait or the benchmark can hang.

::::complete-implementation{id="build-processes-threads-io-cpu-vs-io-bench-mjs" file="cpu-vs-io-bench.mjs" title="cpu-vs-io-bench.mjs" assembled="true"}
```js
// Filename: cpu-vs-io-bench.mjs
// Dependencies: Node.js 24 built-ins only
import crypto from 'node:crypto';
import os from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';

// Pure CPU-bound work for worker threads (no native threadpool involved)
function burnCpu(iterations) {
  let acc = 0;
  for (let i = 1; i <= iterations; i++) {
    acc = (acc + ((i * 2654435761) >>> 0)) % 1_000_000_007;
  }
  return acc;
}

if (!isMainThread) {
  const result = burnCpu(workerData.iterations);
  parentPort.postMessage({ pid: process.pid, result });
  process.exit(0);
}
// Measure how severely the main thread is delayed while work executes
function startLagMonitor() {
  let maxLagMs = 0;
  let lastTick = performance.now();
  const interval = setInterval(() => {
    const now = performance.now();
    const lag = Math.max(0, now - lastTick - 20);
    if (lag > maxLagMs) maxLagMs = lag;
    lastTick = now;
  }, 20);
  return {
    stop() {
      clearInterval(interval);
      return Number(maxLagMs.toFixed(1));
    },
  };
}
const TASKS = 8;
const ITERATIONS = 120_000;

function pbkdf2Async(i) {
  return new Promise((resolve, reject) => {
    crypto.pbkdf2(`password-${i}`, 'static-salt', ITERATIONS, 32, 'sha256', (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}
console.log(`Process PID: ${process.pid}`);
console.log(`Available CPU cores: ${os.availableParallelism()}\n`);

// --- Test 1: Concurrent offloaded work (non-blocking main thread) ---
{
  const monitor = startLagMonitor();
  const start = performance.now();
  await Promise.all(Array.from({ length: TASKS }, (_, i) => pbkdf2Async(i)));
  const elapsed = (performance.now() - start).toFixed(1);
  const maxLag = monitor.stop();
  console.log(`[Test 1: Async Offloaded pbkdf2 x${TASKS}]`);
  console.log(`  Wall-clock time : ${elapsed} ms`);
  console.log(`  Max event lag   : ${maxLag} ms (main thread stayed responsive!)\n`);
}
// --- Test 2: Synchronous CPU-bound work blocking the main thread ---
{
  const monitor = startLagMonitor();
  const start = performance.now();
  for (let i = 0; i < TASKS; i++) {
    crypto.pbkdf2Sync(`password-${i}`, 'static-salt', ITERATIONS, 32, 'sha256');
  }
  const elapsed = (performance.now() - start).toFixed(1);
  await new Promise(resolve => setTimeout(resolve, 20));
  const maxLag = monitor.stop();
  console.log(`[Test 2: Sync Blocking pbkdf2Sync x${TASKS}]`);
  console.log(`  Wall-clock time : ${elapsed} ms`);
  console.log(`  Max event lag   : ${maxLag} ms (heartbeat timer froze completely!)\n`);
}
// --- Test 3: Sequential JS CPU loop vs Parallel Worker Threads ---
const WORK_UNITS = 4;
const LOOP_COUNT = 80_000_000;

{
  const start = performance.now();
  for (let i = 0; i < WORK_UNITS; i++) burnCpu(LOOP_COUNT);
  const seqMs = (performance.now() - start).toFixed(1);
  console.log(`[Test 3a: Sequential JS CPU Loop x${WORK_UNITS}]`);
  console.log(`  Wall-clock time : ${seqMs} ms`);
}
{
  const monitor = startLagMonitor();
  const start = performance.now();
  const results = await Promise.all(
    Array.from({ length: WORK_UNITS }, () =>
      new Promise((resolve, reject) => {
        const w = new Worker(new URL(import.meta.url), {
          workerData: { iterations: LOOP_COUNT },
        });
        w.once('message', resolve);
        w.once('error', reject);
      })
    )
  );
  const parMs = (performance.now() - start).toFixed(1);
  const maxLag = monitor.stop();
  const samePid = results.every((r) => r.pid === process.pid);
  console.log(`[Test 3b: Parallel Worker Threads x${WORK_UNITS}]`);
  console.log(`  Wall-clock time : ${parMs} ms`);
  console.log(`  Max event lag   : ${maxLag} ms`);
  console.log(`  All workers shared parent PID (${process.pid}): ${samePid}`);
}
```
::::

Run the benchmark:

```bash
node cpu-vs-io-bench.mjs
```

Expected output shape (exact timings vary by CPU speed and core count):

```text
Process PID: 18422
Available CPU cores: 8

[Test 1: Async Offloaded pbkdf2 x8]
  Wall-clock time : 132.4 ms
  Max event lag   : 3.2 ms (main thread stayed responsive!)

[Test 2: Sync Blocking pbkdf2Sync x8]
  Wall-clock time : 468.9 ms
  Max event lag   : 449.1 ms (heartbeat timer froze completely!)

[Test 3a: Sequential JS CPU Loop x4]
  Wall-clock time : 310.5 ms
[Test 3b: Parallel Worker Threads x4]
  Wall-clock time : 112.8 ms
  Max event lag   : 8.4 ms
  All workers shared parent PID (18422): true
```

### Technical Analysis of the Results

1. **Test 1 vs. Test 2 (Why Blocking Destroys Latency)**: Both tests performed the exact same mathematical work (8 SHA-256 PBKDF2 derivations). In Test 2, because the main thread executed synchronously, all 8 derivations ran sequentially on 1 core (~469 ms), and the 20 ms timer could not fire at all until the entire loop finished (~449 ms lag). If this were an HTTP server, every `/health` check and fast cache read would have stalled for half a second. In Test 1, Node's background thread pool ran multiple hashes in parallel across cores (~132 ms total) while leaving the main thread free (~3 ms lag).
2. **Test 3a vs. Test 3b (True Multi-Core Parallelism Inside One Process)**: Spawning 4 `Worker` threads kept the exact same OS PID (`samePid: true`), proving they are threads inside one process rather than separate OS processes. With enough available cores, these loops can overlap. Compare the actual times before claiming a speedup.

---

## Common Mistakes and Production Failure Scenarios

1. **Synchronous File or Crypto Calls on Request Paths**: Calling `fs.readFileSync()`, `JSON.parse()` on a 50 MB payload, or `crypto.scryptSync()` inside an HTTP handler blocks the entire event loop for every user connected to that process.
2. **Unbounded Thread or Worker Spawning**: Creating a new OS thread or `Worker` for every incoming HTTP request allows a traffic spike of 5,000 requests to exhaust RAM and thrash the OS scheduler (an out-of-memory crash or severe CPU thrashing). Always use a bounded worker pool or offload heavy jobs to a dedicated background queue.
3. **Ignoring Core Count When Deploying Single-Threaded Runtimes**: Running a single Node.js process on a 16-core server leaves 15 cores underutilized for JavaScript execution. Production deployments run multiple stateless instances (for example, container replicas managed by an orchestrator) behind a load balancer.
4. **Assuming "Async" Makes CPU Work Disappear**: Wrapping a heavy synchronous `for` loop inside an `async` function does *not* move it off the main thread. `async/await` only yields control when awaiting an actual asynchronous I/O or background operation.

---

## Exercises and Knowledge Checks

1. **Predict the Bottleneck**: Classify each of the following DocuFlow operations as primarily **CPU-bound** or **I/O-bound**:
   - (a) Querying PostgreSQL for a list of 20 document titles in a workspace.
   - (b) Extracting text and counting pages from an uploaded 8 MB PDF file.
   - (c) Streaming an uploaded file over the network to S3 object storage.
   - (d) Hashing a user's password with `scrypt` (`N=131072`) during login.
2. **Thread Pool Saturation Experiment**: Re-run `cpu-vs-io-bench.mjs` after setting the environment variable `UV_THREADPOOL_SIZE=1` (`UV_THREADPOOL_SIZE=1 node cpu-vs-io-bench.mjs`) and then `UV_THREADPOOL_SIZE=8`. Compare the Test 1 wall-clock time across both runs and explain why `UV_THREADPOOL_SIZE=1` took nearly as long as Test 2 while *still* keeping `Max event lag` low.
3. **Process Isolation Check**: What happens to an in-memory `Map` declared in the main thread if you try to read it from a `Worker` thread? Why does Node.js isolate each `Worker` thread's JavaScript heap even though they share the same OS process PID?

---

## Summary and Next Steps

An operating system **process** provides memory and fault isolation, while **threads** share a process's address space and allow parallel execution across CPU cores. Backend engineers distinguish **CPU-bound** work (limited by cores) from **I/O-bound** work (dominated by waiting on disks and networks) so they can choose non-blocking I/O for high concurrency and bounded worker pools for heavy computation.

Now that you understand how processes execute on CPUs, let's examine how processes manage volatile RAM and persist data safely to disk in [Memory, Persistence, and How File Systems Work](/lesson/memory-persistence-filesystems).

---

## References and Further Reading

- [Operating Systems: Three Easy Pieces (OSTEP) — Virtualization & Concurrency](https://pages.cs.wisc.edu/~remzi/OSTEP/)
- [UC Berkeley CS162: Operating Systems and Systems Programming](https://cs162.org/)
- [Node.js Documentation: Worker Threads](https://nodejs.org/api/worker_threads.html)
