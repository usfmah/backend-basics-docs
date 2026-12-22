## Prerequisites and Learning Objectives

::::visualization{id="trace-horizontal-scaling" kind="scaling" title="Requests move between stateless application instances"}
::::

Before starting this lesson, make sure you have completed [Reverse Proxies, API Gateways, and Load Balancers](/lesson/proxies-load-balancers), [Database Storage Engines, WAL, and B-Tree Indexes](/lesson/storage-pages-wal-btrees), and [Performance Measurement, Latency Percentiles, Profiling, and Load Testing](/lesson/performance-profiling-load-testing).

By the end of this lesson, you will be able to:

1. Contrast **vertical scaling** (scaling up) with **horizontal scaling** (scaling out) and explain why Node.js requires multiple processes or containers to use multi-core CPUs.
2. Distinguish **concurrency** from **parallelism** in Node.js (`worker_threads` vs `cluster` vs container replicas).
3. Audit a backend for hidden **local in-memory state** and externalize it so API instances become stateless and interchangeable.
4. Compare L4 and L7 load balancing algorithms (**round-robin**, **least connections**, **consistent hashing**) and match them to workload profiles.
5. Trace **PostgreSQL WAL streaming replication**, route read traffic safely to read replicas, and prevent **read-after-write consistency bugs** caused by replication lag.

---

## The Engineering Problem: Outgrowing a Single Process and a Single Database

Imagine DocuFlow running as one Node.js container talking to one PostgreSQL 17 server. Even after optimizing SQL indexes and caching `/counts` in Redis, you hit three hard walls as adoption grows:

1. **Single-core ceiling**: A single Node.js event loop executes JavaScript on **one CPU core**. Upgrading your server from 2 vCPUs to 16 vCPUs leaves 15 cores completely idle while your single API process hits 100% CPU.
2. **Single point of failure**: If that one Node.js process crashes, restarts for a deployment, or sits on a host whose power supply dies, 100% of your users experience an outage.
3. **Database read saturation**: Even with 6 stateless API containers running concurrently, heavy `/search` and `/documents` read traffic can saturate your single PostgreSQL server's CPU and disk I/O, starving incoming writes.

Scaling a backend cleanly means solving both **compute scaling** (stateless API replicas + load balancers) and **data scaling** (connection poolers + PostgreSQL read replicas).

---

## Vertical vs. Horizontal Scaling

- **Vertical scaling (scale up)**: Buy a bigger single machine—more RAM, faster NVMe disks, more CPU cores. It requires zero architectural changes and works remarkably far for databases (modern servers easily scale to 64+ cores and 512+ GB RAM). Its limits are hardware ceilings, nonlinear pricing at the high end, and zero high availability during host maintenance or crashes.
- **Horizontal scaling (scale out)**: Run $N$ independent copies of your service behind a load balancer. It delivers linear throughput growth for stateless workloads, zero-downtime rolling deployments, and automatic survival when one machine dies—provided your code carries **no unshared local state**.

---

## Concurrency vs. Parallelism in Node.js

Engineers frequently conflate these two concepts:

- **Concurrency** is *dealing with* many tasks at once (interleaving their progress). A single Node.js event loop handles 5,000 concurrent HTTP requests on one CPU core by overlapping non-blocking network I/O via `libuv`.
- **Parallelism** is *executing* multiple CPU instructions at the exact same instant across multiple physical CPU cores.

Node.js provides three mechanisms to achieve multi-core parallelism:

| Mechanism | Architecture | Memory Model | When to Use |
|---|---|---|---|
| **Multiple containers / processes** (Docker Compose / Kubernetes replicas behind a reverse proxy) | Independent OS processes managed by orchestrator | Isolated V8 heaps (crash in one never kills siblings) | **Preferred default for production API scaling**—clean isolation, independent health probes, rolling restarts |
| **`node:cluster` module** | Primary process forks $N$ worker processes sharing one listening TCP port | Isolated V8 heaps; IPC channel for messages | Single-VM deployments without an external orchestrator (e.g., bare-metal Linux + systemd) |
| **`node:worker_threads`** | Multiple V8 isolates inside one OS process | Separate heaps + optional `SharedArrayBuffer` / `MessagePort` | Offloading CPU-heavy work (e.g., PDF parsing, image resizing, cryptography) off the main HTTP event loop |

---

## Eliminating Local In-Memory State (Stateless Design)

Horizontal scaling fails immediately if Instance 1 knows something in its RAM that Instance 2 does not. Before running two copies of DocuFlow behind a load balancer, audit every `Map`, `Set`, module-level variable, and local filesystem path:

| Stateful Anti-Pattern (Breaks at 2+ Instances) | Stateless Production Replacement |
|---|---|
| `const sessions = new Map()` in Node.js memory | PostgreSQL `sessions` table (or Redis) queried by token digest |
| `const idempotencyStore = new Map()` in memory | PostgreSQL `idempotency_keys` table or Redis `SET NX EX` |
| `const rateLimitCounts = new Map()` in memory | Redis sliding-window / token-bucket script (or accept per-instance approximate limits explicitly) |
| Uploaded PDFs written to `./uploads/` on local disk | Private S3-compatible object storage (already solved in Milestone 5!) |
| In-process `EventEmitter` pushing SSE events | PostgreSQL polling or Redis Pub/Sub fan-out across all instances |
| Uncoordinated `setInterval` cron jobs running on every instance | PostgreSQL `FOR UPDATE SKIP LOCKED` leasing (safe across $N$ workers!) or advisory locks |

Look back at DocuFlow's architecture: sessions live in PostgreSQL, files live in S3, jobs and webhook deliveries use `FOR UPDATE SKIP LOCKED`, and counts live in Redis. The only local in-memory state we had back in Milestone 2 (`IdempotencyStore`) must move to PostgreSQL or Redis before deploying multiple API replicas!

---

## Load Balancing Algorithms (L4 and L7)

A load balancer sits in front of your stateless API fleet, continuously runs `/health/ready` checks to eject unhealthy instances, and distributes incoming traffic.

```mermaid
flowchart LR
    Clients["Clients (Browsers / Partners)"] --> LB["Load Balancer (L7 Reverse Proxy)"]
    LB -->|"Health Check: /health/ready"| API1["DocuFlow API #1"]
    LB -->|"Health Check: /health/ready"| API2["DocuFlow API #2"]
    LB -->|"Health Check: /health/ready"| API3["DocuFlow API #3"]
    API1 --> Pooler["PgBouncer / Connection Pools"]
    API2 --> Pooler
    API3 --> Pooler
    Pooler -->|"Writes + Critical Reads"| Primary[("PostgreSQL Primary")]
    Primary -->|"Async WAL Stream"| Replica1[("PostgreSQL Read Replica 1")]
    Primary -->|"Async WAL Stream"| Replica2[("PostgreSQL Read Replica 2")]
    Pooler -->|"Read-Only Queries (Search / Analytics)"| Replica1
    Pooler -->|"Read-Only Queries"| Replica2
```

Choosing the right routing algorithm matters:

1. **Round-Robin**: Sends request 1 to Instance A, 2 to B, 3 to C, repeating. Works well when all requests have similar cost (e.g., `/counts`). Fails when request costs vary wildly (e.g., one 1 ms health check vs one 2-second `/search` query): one instance can accumulate slow requests while siblings sit idle.
2. **Least Connections (or Power of Two Choices — P2C)**: Routes each new request to the healthy backend with the fewest currently active in-flight requests (or picks 2 random backends and chooses the less loaded one, avoiding herd synchronization). **Best general default for mixed-latency APIs and long-lived SSE streams.**
3. **Consistent Hashing (by `workspaceId` or cache key)**: Maps both server IDs and request keys onto a logical hash ring (`0 .. 2^32 - 1`) with virtual nodes so adding or removing 1 out of $N$ servers remaps only $\approx 1/N$ of keys instead of nearly 100%. Essential when routing to sharded caches or stateful partitions, though unnecessary for purely stateless API servers.

Remember the **L4 vs. L7 subtlety with HTTP/2 and keep-alive**: an L4 (TCP-level) load balancer assigns an entire TCP connection to one backend instance. If a client reuses one long-lived HTTP/2 connection for 10,000 requests, L4 sends all 10,000 requests to the *same* backend! An L7 (HTTP-aware) load balancer terminates HTTP/2 and distributes individual HTTP requests evenly across all backend instances.

---

## PostgreSQL WAL Streaming Replication and Read-After-Write Lag

Once your API scales horizontally to 4 or 8 instances, PostgreSQL becomes the next bottleneck—first by **connection count** (each PostgreSQL backend process consumes ~5–10 MB RAM and causes lock contention above a few hundred active sessions; place **PgBouncer** in transaction-pooling mode in front of PostgreSQL), and next by **read query CPU/I/O**.

PostgreSQL supports native **Physical Streaming Replication** built directly on top of the **Write-Ahead Log (WAL)** you learned in [Database Storage Engines, WAL, and B-Tree Indexes](/lesson/storage-pages-wal-btrees):

1. Every `INSERT`, `UPDATE`, or `DELETE` on the **Primary** appends redo records to the WAL.
2. A background `walsender` process streams those exact WAL bytes over TCP to one or more **Read Replicas** (`walreceiver`).
3. Each replica continuously replays the WAL bytes onto its own heap and index files, serving `SELECT` queries concurrently while remaining strictly read-only.

### Asynchronous vs. Synchronous Replication

- **Asynchronous replication (default)**: The primary commits a transaction and replies `COMMIT` to the client as soon as its *local* WAL is flushed (`fsync`), without waiting for replicas. Write latency stays minimal, and a slow replica never stalls writes—but there is a **replication lag** window (usually 5–50 ms, spiking to seconds during massive bulk updates or network congestion), and a sudden primary disk failure can lose the last few milliseconds of unshipped WAL.
- **Synchronous replication (`synchronous_commit = on` with `synchronous_standby_names`)**: The primary waits for at least one replica to confirm receipt/flush of the WAL before acknowledging `COMMIT`. Zero data loss on single-node crash, at the cost of adding a full network round-trip to *every* write and risking write stalls if the standby dies (unless you have 2+ standbys).

### The Read-After-Write Consistency Trap

Suppose you route all `POST`/`PUT`/`DELETE` queries to the Primary and all `GET` queries to an Asynchronous Read Replica. Watch what happens to a user in DocuFlow:

1. User calls `POST /documents` -> **Primary** inserts `doc_99` and returns `201 Created`.
2. User's browser immediately redirects and calls `GET /documents/doc_99` -> routed to **Read Replica**, which is 40 ms behind the Primary's WAL!
3. Read Replica does not have `doc_99` yet and returns **`404 Not Found`**! The user thinks their document vanished.

Four proven engineering techniques solve read-after-write anomalies:

1. **Primary-read for critical paths**: Route auth checks, document creation confirmation, and single-resource fetches immediately following mutations to the Primary; send heavy analytics, exports, and broad `/search` queries to replicas.
2. **Short sticky-to-primary window**: After a user writes, store a 5-second marker (in a cookie or Redis key `user:<id>:lastWriteAt`) telling the router to send that user's reads to the Primary for the next 5 seconds.
3. **WAL LSN (Log Sequence Number) pinning**: Return the Primary's current WAL position (`pg_current_wal_lsn()`) after a write. Before serving a read from a replica, check `pg_last_wal_replay_lsn() >= required_lsn`; if the replica hasn't caught up yet, fall back to the Primary.
4. **Return the created representation in the write response**: Returning the full `Document` JSON in `201 Created` lets the UI render immediately without an immediate follow-up `GET`.

---

## Executable Local Experiment: Consistent Hashing Ring + Load Balancing Comparison

Let's write a zero-dependency Node.js 24 experiment that compares **naive `hash(key) % N`**, **consistent hashing with virtual nodes**, and **least-connections routing** under uneven request latencies, printing exact key-remapping percentages when a server leaves the cluster.

**Filename**: `scaling-lb-lab.mjs`
**Dependencies**: Node.js 24 built-ins only (`node:crypto`)
**Run command**: `node scaling-lb-lab.mjs`

**Build `horizontal-scaling-replication-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 5 · scaling-lb-lab.mjs.** Add this immediately after the preceding part in `horizontal-scaling-replication-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-horizontal-scaling-replication-0138
// scaling-lb-lab.mjs
import { createHash } from 'node:crypto';

function hash32(input) {
  const buf = createHash('sha256').update(input).digest();
  return buf.readUInt32BE(0);
}

// --- 1. Consistent Hash Ring with Virtual Nodes ---
class ConsistentHashRing {
  constructor(nodes, virtualNodesPerServer = 100) {
    this.vnodes = virtualNodesPerServer;
    this.ring = []; // Sorted array of { hash, node }
    for (const node of nodes) this.addNode(node);
  }

  addNode(node) {
    for (let i = 0; i < this.vnodes; i++) {
      this.ring.push({ hash: hash32(`${node}#vnode-${i}`), node });
    }
    this.ring.sort((a, b) => a.hash - b.hash);
  }

  removeNode(node) {
    this.ring = this.ring.filter((entry) => entry.node !== node);
  }

```

**Check this part.** import { createHash } from 'node:crypto'; const buf = createHash('sha256').update(input).digest(); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-horizontal-scaling-replication-0138-practice-1" type="testing-challenge" title="Verify the failure boundary in horizontal-scaling-replication-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `horizontal-scaling-replication-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 5 · getNode(key) {.** Add this immediately after the preceding part in `horizontal-scaling-replication-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-horizontal-scaling-replication-0138
  getNode(key) {
    if (this.ring.length === 0) throw new Error('Ring is empty');
    const h = hash32(key);
    // Binary search for first ring point >= h
    let lo = 0;
    let hi = this.ring.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.ring[mid].hash >= h) {
        ans = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return this.ring[ans].node;
  }
}

// Compare key movement when scaling from 4 nodes -> 3 nodes (1 server crashes)
const initialNodes = ['api-1', 'api-2', 'api-3', 'api-4'];
const afterNodes = ['api-1', 'api-2', 'api-3'];
const keys = Array.from({ length: 10000 }, (_, i) => `ws_${i}`);

```

**Check this part.** if (this.ring.length === 0) throw new Error('Ring is empty'); Binary search for first ring point >= h Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 5 · let moduloMoved = 0;.** Add this immediately after the preceding part in `horizontal-scaling-replication-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-horizontal-scaling-replication-0138
let moduloMoved = 0;
for (const k of keys) {
  const before = initialNodes[hash32(k) % initialNodes.length];
  const after = afterNodes[hash32(k) % afterNodes.length];
  if (before !== after) moduloMoved++;
}

const ring = new ConsistentHashRing(initialNodes, 120);
const beforeMap = new Map(keys.map((k) => [k, ring.getNode(k)]));
ring.removeNode('api-4');
let consistentMoved = 0;
const dist = new Map(afterNodes.map((n) => [n, 0]));
for (const k of keys) {
  const now = ring.getNode(k);
  dist.set(now, dist.get(now) + 1);
  if (now !== beforeMap.get(k)) consistentMoved++;
}

console.log('=== Key Remapping When 1 of 4 Nodes Fails (10,000 keys) ===');
console.log(`Naive hash(key) % N moved : ${moduloMoved} keys (${((moduloMoved / keys.length) * 100).toFixed(1)}%)`);
console.log(`Consistent hashing moved  : ${consistentMoved} keys (${((consistentMoved / keys.length) * 100).toFixed(1)}%) — theoretical ideal: 25.0%`);
console.log('Post-failure key balance  :', Object.fromEntries(dist));

```

**Check this part.** const before = initialNodes[hash32(k) % initialNodes.length]; const after = afterNodes[hash32(k) % afterNodes.length]; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-horizontal-scaling-replication-0138-practice-2" type="testing-challenge" title="Verify the failure boundary in horizontal-scaling-replication-lab.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `horizontal-scaling-replication-lab.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 4 of 5 · - 2. Round-Robin vs Least-Connections Simulation with 1 Slow Backend ---.** Add this immediately after the preceding part in `horizontal-scaling-replication-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-horizontal-scaling-replication-0138
// --- 2. Round-Robin vs Least-Connections Simulation with 1 Slow Backend ---
function simulateBalancing(strategy) {
  // api-3 is experiencing a GC/DB slowdown (4x slower than siblings)
  const backends = [
    { name: 'api-1', baseMs: 10, active: 0, completed: 0, maxActive: 0 },
    { name: 'api-2', baseMs: 10, active: 0, completed: 0, maxActive: 0 },
    { name: 'api-3-slow', baseMs: 40, active: 0, completed: 0, maxActive: 0 },
  ];

  // Discrete-event simulation of 300 requests arriving every 4ms
  let rrIdx = 0;
  const finishTimes = []; // { time, backend }

  for (let i = 0; i < 300; i++) {
    const now = i * 4;
    // Complete any requests finished by `now`
    for (let j = finishTimes.length - 1; j >= 0; j--) {
      if (finishTimes[j].time <= now) {
        finishTimes[j].backend.active--;
        finishTimes[j].backend.completed++;
        finishTimes.splice(j, 1);
      }
    }

    let chosen;
    if (strategy === 'round-robin') {
      chosen = backends[rrIdx++ % backends.length];
    } else {
      chosen = backends.reduce((best, b) => (b.active < best.active ? b : best), backends[0]);
    }

```

**Check this part.** - 2. Round-Robin vs Least-Connections Simulation with 1 Slow Backend --- function simulateBalancing(strategy) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 5 · chosen.active++;.** Add this immediately after the preceding part in `horizontal-scaling-replication-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-horizontal-scaling-replication-0138
    chosen.active++;
    if (chosen.active > chosen.maxActive) chosen.maxActive = chosen.active;
    finishTimes.push({ time: now + chosen.baseMs, backend: chosen });
  }

  for (const ev of finishTimes) {
    ev.backend.active--;
    ev.backend.completed++;
  }

  console.log(`\n=== ${strategy.toUpperCase()} (api-3 is 4x slower) ===`);
  for (const b of backends) {
    console.log(`  ${b.name.padEnd(11)} -> handled=${String(b.completed).padStart(3)} reqs, peakInFlight=${b.maxActive}`);
  }
}

simulateBalancing('round-robin');
simulateBalancing('least-connections');
```

**Check this part.** if (chosen.active > chosen.maxActive) chosen.maxActive = chosen.active; finishTimes.push({ time: now + chosen.baseMs, backend: chosen }); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-horizontal-scaling-replication-0138" file="horizontal-scaling-replication-lab.mjs" title="Complete horizontal-scaling-replication-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// scaling-lb-lab.mjs
import { createHash } from 'node:crypto';

function hash32(input) {
  const buf = createHash('sha256').update(input).digest();
  return buf.readUInt32BE(0);
}

// --- 1. Consistent Hash Ring with Virtual Nodes ---
class ConsistentHashRing {
  constructor(nodes, virtualNodesPerServer = 100) {
    this.vnodes = virtualNodesPerServer;
    this.ring = []; // Sorted array of { hash, node }
    for (const node of nodes) this.addNode(node);
  }

  addNode(node) {
    for (let i = 0; i < this.vnodes; i++) {
      this.ring.push({ hash: hash32(`${node}#vnode-${i}`), node });
    }
    this.ring.sort((a, b) => a.hash - b.hash);
  }

  removeNode(node) {
    this.ring = this.ring.filter((entry) => entry.node !== node);
  }

  getNode(key) {
    if (this.ring.length === 0) throw new Error('Ring is empty');
    const h = hash32(key);
    // Binary search for first ring point >= h
    let lo = 0;
    let hi = this.ring.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.ring[mid].hash >= h) {
        ans = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return this.ring[ans].node;
  }
}

// Compare key movement when scaling from 4 nodes -> 3 nodes (1 server crashes)
const initialNodes = ['api-1', 'api-2', 'api-3', 'api-4'];
const afterNodes = ['api-1', 'api-2', 'api-3'];
const keys = Array.from({ length: 10000 }, (_, i) => `ws_${i}`);

let moduloMoved = 0;
for (const k of keys) {
  const before = initialNodes[hash32(k) % initialNodes.length];
  const after = afterNodes[hash32(k) % afterNodes.length];
  if (before !== after) moduloMoved++;
}

const ring = new ConsistentHashRing(initialNodes, 120);
const beforeMap = new Map(keys.map((k) => [k, ring.getNode(k)]));
ring.removeNode('api-4');
let consistentMoved = 0;
const dist = new Map(afterNodes.map((n) => [n, 0]));
for (const k of keys) {
  const now = ring.getNode(k);
  dist.set(now, dist.get(now) + 1);
  if (now !== beforeMap.get(k)) consistentMoved++;
}

console.log('=== Key Remapping When 1 of 4 Nodes Fails (10,000 keys) ===');
console.log(`Naive hash(key) % N moved : ${moduloMoved} keys (${((moduloMoved / keys.length) * 100).toFixed(1)}%)`);
console.log(`Consistent hashing moved  : ${consistentMoved} keys (${((consistentMoved / keys.length) * 100).toFixed(1)}%) — theoretical ideal: 25.0%`);
console.log('Post-failure key balance  :', Object.fromEntries(dist));

// --- 2. Round-Robin vs Least-Connections Simulation with 1 Slow Backend ---
function simulateBalancing(strategy) {
  // api-3 is experiencing a GC/DB slowdown (4x slower than siblings)
  const backends = [
    { name: 'api-1', baseMs: 10, active: 0, completed: 0, maxActive: 0 },
    { name: 'api-2', baseMs: 10, active: 0, completed: 0, maxActive: 0 },
    { name: 'api-3-slow', baseMs: 40, active: 0, completed: 0, maxActive: 0 },
  ];

  // Discrete-event simulation of 300 requests arriving every 4ms
  let rrIdx = 0;
  const finishTimes = []; // { time, backend }

  for (let i = 0; i < 300; i++) {
    const now = i * 4;
    // Complete any requests finished by `now`
    for (let j = finishTimes.length - 1; j >= 0; j--) {
      if (finishTimes[j].time <= now) {
        finishTimes[j].backend.active--;
        finishTimes[j].backend.completed++;
        finishTimes.splice(j, 1);
      }
    }

    let chosen;
    if (strategy === 'round-robin') {
      chosen = backends[rrIdx++ % backends.length];
    } else {
      chosen = backends.reduce((best, b) => (b.active < best.active ? b : best), backends[0]);
    }

    chosen.active++;
    if (chosen.active > chosen.maxActive) chosen.maxActive = chosen.active;
    finishTimes.push({ time: now + chosen.baseMs, backend: chosen });
  }

  for (const ev of finishTimes) {
    ev.backend.active--;
    ev.backend.completed++;
  }

  console.log(`\n=== ${strategy.toUpperCase()} (api-3 is 4x slower) ===`);
  for (const b of backends) {
    console.log(`  ${b.name.padEnd(11)} -> handled=${String(b.completed).padStart(3)} reqs, peakInFlight=${b.maxActive}`);
  }
}

simulateBalancing('round-robin');
simulateBalancing('least-connections');
```
::::
**Expected output**:

```text
=== Key Remapping When 1 of 4 Nodes Fails (10,000 keys) ===
Naive hash(key) % N moved : 7501 keys (75.0%)
Consistent hashing moved  : 2513 keys (25.1%) — theoretical ideal: 25.0%
Post-failure key balance  : { 'api-1': 3398, 'api-2': 3294, 'api-3': 3308 }

=== ROUND-ROBIN (api-3 is 4x slower) ===
  api-1       -> handled=100 reqs, peakInFlight=1
  api-2       -> handled=100 reqs, peakInFlight=1
  api-3-slow  -> handled=100 reqs, peakInFlight=4

=== LEAST-CONNECTIONS (api-3 is 4x slower) ===
  api-1       -> handled=133 reqs, peakInFlight=2
  api-2       -> handled=133 reqs, peakInFlight=2
  api-3-slow  -> handled= 34 reqs, peakInFlight=2
```

Notice both insights immediately:
- Removing 1 of 4 servers under `hash % N` invalidates **75%** of all cache keys (triggering a massive cache stampede), whereas consistent hashing moves only the **~25%** of keys owned by the dead node.
- Under a degraded sibling (`api-3-slow`), round-robin blindly keeps piling 100 requests onto the struggling server, while **least-connections** automatically shifts traffic onto the two healthy siblings and caps `peakInFlight` at 2!

---

## Common Mistakes and Production Failure Scenarios

1. **Exhausting `max_connections` when scaling API replicas**: Each API instance has `PG_POOL_MAX = 15`. Everything runs fine with 3 instances (45 connections). During an incident, autoscaling launches 12 instances (`12 * 15 = 180` connections) against a PostgreSQL instance capped at `max_connections = 100`—causing every new container to crash with `FATAL: sorry, too many clients already`. Always budget `replicas * pool_max < db_max_connections` or introduce PgBouncer.
2. **Relying on sticky sessions instead of removing local state**: Turning on load-balancer sticky cookies masks local-memory bugs until a deployment restarts a node and suddenly logs out 25% of your active users at once.
3. **Sending read queries to a lagging replica blindly**: If a heavy `VACUUM` or analytical batch pushes replica lag to 15 seconds, routing user-facing reads after mutations to that replica creates baffling "missing record" bug reports. Always monitor `pg_stat_replication` replay lag (`replay_lag`) and alert when it exceeds your SLO.
4. **Assuming read replicas scale write throughput**: Read replicas must replay *every single write* from the primary's WAL! Adding 5 read replicas helps read-heavy workloads, but actually adds slight WAL-sending overhead to the primary and provides **zero** additional write capacity.

---

## Exercises and Knowledge Checks

1. **Virtual Nodes Impact**: In `scaling-lb-lab.mjs`, change `virtualNodesPerServer` from `120` down to `1` and re-run. Observe how wildly imbalanced `Post-failure key balance` becomes without virtual nodes.
2. **DocuFlow Replica Routing Audit**: List all DocuFlow endpoints from Milestone 8B (`POST /sessions`, `GET /documents`, `GET /documents/:id`, `POST /documents`, `GET /search`, `GET /counts`, `GET /events`). For each one, state whether it is safe to route to an asynchronous read replica (with 50 ms lag) or must always hit the Primary, and justify why.
3. **Connection Budget Math**: Your managed PostgreSQL allows `max_connections = 200` (with 20 reserved for superuser, migrations, and replication). You run 10 API containers and 4 background ingestion worker containers. What maximum `pg.Pool` size can each container safely use without PgBouncer?

---

## References and Further Reading

- [PostgreSQL High Availability, Load Balancing, and Replication](https://www.postgresql.org/docs/current/high-availability.html)
- [PgBouncer Connection Pooler Documentation](https://www.pgbouncer.org/features.html)
- [Node.js `node:cluster` and `node:worker_threads`](https://nodejs.org/api/worker_threads.html)
- [Karger et al.: Consistent Hashing and Random Trees](https://dl.acm.org/doi/10.1145/258533.258660)
