## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed [Transactions, ACID Guarantees, and MVCC Internals](/lesson/transactions-acid-mvcc), [PostgreSQL Job Queues, Leases, Fencing, and Transactional Outbox](/lesson/postgres-queues-transactional-outbox), and [Concurrency, Parallelism, Horizontal Scaling, Load Balancing, and DB Replication](/lesson/horizontal-scaling-replication).

By the end of this lesson, you will be able to:

1. Explain why distributed systems fail fundamentally differently from single-machine programs (**partial failure**, **unbounded network delays**, **process pauses**, and **split brain**).
2. Contrast **wall-clock time** (`Date.now()`), **monotonic clocks** (`performance.now()`), and **Lamport logical clocks**, and avoid clock-skew bugs.
3. Distinguish **linearizability**, **sequential**, **causal**, and **eventual consistency** with concrete engineering examples.
4. Apply the **CAP theorem** and **PACELC** framework accurately without falling for oversimplified myths.
5. Describe how **Raft consensus** uses leader election, terms, and quorum logs to survive node crashes without split brain, and why distributed locks still require **fencing tokens**.

---

## The Engineering Problem: When One Machine Becomes Many

On a single computer, failure is usually clean and total: either the CPU executes your next instruction, or the power cord is pulled and the whole machine stops. Function calls return in nanoseconds, RAM reads are coherent, and every thread shares one hardware clock.

The moment your system spans multiple machines across a network—two API servers, a primary and standby database, a Redis cluster, an S3 endpoint—you enter the world of **partial failure**:

- You send a `POST /charge` request over TCP and get **no reply after 5 seconds**. Did the packet drop before reaching the payment server? Did the payment server crash *before* charging the card? Did it charge the card and crash *before* sending `200 OK`? Or is the `200 OK` simply delayed by 6 seconds in a congested switch? **It is mathematically impossible for the sender to distinguish a slow node from a dead node over an asynchronous network.**
- A process holding a 10-second lease in memory can freeze for **15 seconds** during a stop-the-world garbage collection pause, VM live migration, or disk swap thrash. When it wakes up, it has no idea 15 seconds elapsed and its lease already expired!

Every subtle distributed systems bug—double-charged invoices, lost updates, corrupted files, split-brain primaries—comes from writing code that assumes networks are fast, clocks agree, and processes never pause.

---

## Clocks and Ordering: Wall Clocks, Monotonic Clocks, and Lamport Clocks

Backend engineers constantly need to answer two different timing questions:
1. "How much time elapsed since this request started?"
2. "Did event A happen before event B across two different servers?"

### Wall Clocks (`Date.now()`) vs. Monotonic Clocks (`performance.now()`)

- **Time-of-day (Wall) clocks** (`CLOCK_REALTIME` / `Date.now()`) synchronize with external time servers via NTP. Because quartz oscillators drift by tens of milliseconds per day, NTP periodically **steps wall clocks backward or forward**. If you measure a timeout or request latency with `Date.now() - start`, an NTP backward step produces **negative durations** (`-42 ms`) or causes timeouts to fire prematurely.
- **Monotonic clocks** (`CLOCK_MONOTONIC` / `process.hrtime.bigint()` / `performance.now()`) are guaranteed by the OS kernel to move strictly forward at a steady rate. **Always use monotonic clocks for elapsed durations, lease timeouts, and latency metrics**; use wall clocks only for human-readable timestamps and cross-machine approximate log correlation.

### Why Wall Clocks Cannot Order Events Across Machines

Even with NTP running, two servers in the same datacenter routinely disagree by **5–50 milliseconds**. Suppose Server A writes `status = 'QUEUED'` at `12:00:00.050` (its clock is 30 ms fast), and 10 ms later Server B writes `status = 'INDEXED'` at `12:00:00.030` (its clock is accurate). If your database uses **Last-Write-Wins (LWW)** based on client wall-clock timestamps, Server A's *older* `QUEUED` write (`0.050 > 0.030`) silently overwrites Server B's *newer* `INDEXED` write, corrupting state!

### Lamport Logical Clocks

Leslie Lamport proved we don't need synchronized physical clocks to establish causal order. Each node maintains an integer counter $C$:
1. Before any local event, increment $C \leftarrow C + 1$.
2. Attach $C$ to every outgoing message.
3. When receiving a message with timestamp $T$, set $C \leftarrow \max(C, T) + 1$.

If event $A$ causally precedes event $B$ ($A \to B$), then $C(A) < C(B)$ is **mathematically guaranteed** regardless of physical clock skew. (Note: the converse is not guaranteed for concurrent unrelated events, which is why vector clocks or totally ordered consensus logs exist.)

---

## Consistency Models in Plain Engineering Terms

"Consistency" in distributed systems describes what values readers are allowed to see when writes occur across multiple replicas:

1. **Linearizability (Strong Consistency)**: The system behaves as if there were only **one single copy** of the data, and every read/write takes effect instantaneously at some point between its invocation and response. Once a write finishes, *every* subsequent read from *any* client sees that new value (or a newer one). Essential for bank balances, unique usernames, workspace quotas, and leader locks. Cost: requires cross-node coordination (latency) and must sacrifice availability during partitions.
2. **Sequential Consistency**: All nodes observe operations in the *same global order*, and each individual client's operations appear in program order—but the order does not have to align strictly with real-world wall-clock time across independent clients.
3. **Causal Consistency**: Operations that are causally related (e.g., uploading a document -> posting a comment about that document) are seen in the exact causal order by everyone, while unrelated concurrent operations (Alice editing Workspace 1, Bob editing Workspace 2) may be seen in different orders on different replicas. Strongest model achievable while remaining available during network partitions.
4. **Eventual Consistency**: If no new writes occur, all replicas will *eventually* converge to the same state—but right now, two readers might see different values (like an async PostgreSQL read replica lagging 30 ms behind, or a Redis cache with a 10-second TTL).

---

## CAP Theorem and PACELC Without the Myths

When a network link breaks between two groups of servers (a **Network Partition — P**), the nodes on either side cannot talk to each other, yet clients may still reach both sides. You cannot prevent partitions—routers reboot, fiber gets cut, switches drop packets. So when **P** happens, a replicated data store faces an unavoidable binary choice:

- **CP (Choose Consistency over Availability)**: Refuse writes (and possibly stale reads) on the minority side of the partition so you never diverge into conflicting histories (split brain). Example: PostgreSQL with synchronous quorum failover, etcd, ZooKeeper, Raft clusters.
- **AP (Choose Availability over Consistency)**: Allow both sides of the partition to keep accepting writes/reads, accepting that replicas will diverge and must reconcile conflicts later (e.g., CRDTs, Dynamo-style vector clocks, or LWW). Example: DNS caches, shopping carts, metrics aggregators.

### Why PACELC Completes the Picture

CAP only describes what happens *during a rare network partition*. What about the other 99.99% of the time when the network is healthy? Daniel Abadi's **PACELC** theorem states:

> If there is a **P**artition, choose **A**vailability or **C**onsistency; **E**lse (normal operation), choose **L**atency or **C**onsistency.

- **PostgreSQL async replication** is **PA/EL** for reads from replicas (low latency, eventual consistency), while the **Primary alone** is **PC/EC** for strongly consistent writes.
- **Raft / etcd / CockroachDB** are **PC/EC**: even when the network is healthy, every write pays the latency of a quorum round-trip to preserve linearizability.

---

## Consensus Intuition: How Raft Prevents Split Brain

Suppose you have 3 database nodes (`Node A`, `Node B`, `Node C`) and you want exactly one active **Leader** so you never suffer **split brain** (two primaries accepting conflicting writes simultaneously).

**Raft** achieves fault-tolerant consensus across $2f + 1$ nodes (tolerating up to $f$ crashes—so 3 nodes tolerate 1 crash, 5 nodes tolerate 2 crashes) using three clear mechanisms:

```mermaid
sequenceDiagram
    participant C as "Client"
    participant L as "Node A (Leader, Term 4)"
    participant F1 as "Node B (Follower, Term 4)"
    participant F2 as "Node C (Partitioned / Down)"
    C->>L: "Write: SET quota = 500"
    L->>L: "Append entry (Term 4, Index 12) to local log"
    L->>F1: "AppendEntries RPC (Term 4, Index 12)"
    L--xF2: "AppendEntries RPC (timeout - unreachable)"
    F1-->>L: "Success (persisted to disk)"
    L->>L: "Majority Quorum reached (2 of 3)! Commit Index 12"
    L-->>C: "200 OK (Committed)"
```

1. **Leader Election with Monotonic Terms**: Time is divided into numbered **terms** (Term 1, Term 2, ...). If a follower stops receiving heartbeats from the leader, it increments its term, votes for itself, and requests votes from peers. A node wins leadership only by securing votes from a **strict majority quorum** ($\lfloor N/2 \rfloor + 1$). Because any two majorities of $N$ nodes must overlap in at least one node—and each node votes at most once per term—it is mathematically impossible to elect two leaders in the same term.
2. **Quorum Log Replication**: Clients send writes to the Leader. The Leader appends the entry to its replicated log and ships it to followers. Once a majority confirms durability on disk, the entry is **committed** and applied to the state machine.
3. **Automatic Step-Down on Higher Term**: If an old leader wakes up from a network partition (still thinking it is Leader of Term 3) and sees any message carrying Term 4, it immediately steps down to Follower.

---

## Distributed Locks and Why Fencing Tokens Still Matter

A classic production disaster happens when engineers protect a shared storage system (like S3 or a database) using a lease-based distributed lock (such as Redis `SET lock_key worker_id NX PX 10000`) without **fencing**:

```mermaid
sequenceDiagram
    participant W1 as "Worker 1"
    participant Lock as "Lock Service (Redis / etcd)"
    participant Storage as "Storage / Database"
    participant W2 as "Worker 2"
    W1->>Lock: "Acquire lock -> GRANTED (token = 33, TTL 10s)"
    Note over W1: "GC pause freezes Worker 1 for 15 seconds!"
    Note over Lock: "TTL expires at t = 10s"
    W2->>Lock: "Acquire lock -> GRANTED (token = 34)"
    W2->>Storage: "Write state (token = 34) -> ACCEPTED"
    Note over W1: "Worker 1 wakes up, unaware lock expired!"
    W1->>Storage: "Write stale state (token = 33) -> REJECTED (33 < 34)!"
```

Without a **fencing token** (a monotonically increasing number issued by the lock service on every acquisition, such as `attempts` in DocuFlow's Milestone 6 job leasing!), the storage layer has no way to tell that Worker 1's late write came from an expired lock—so Worker 1 silently clobbers Worker 2's fresh write!

With fencing, the storage layer checks `WHERE id = $1 AND fencing_token < $2` (or `AND attempts = $expectedAttempt` in DocuFlow's SQL `UPDATE`). Even if Worker 1 freezes for an hour and wakes up sending stale writes, PostgreSQL rejects them with `0 rows updated`. **Never rely on a client-side timeout alone to protect shared state—always enforce fencing at the storage layer.**

---

## Executable Local Experiment: Lamport Clocks + Fencing Token Protection

Let's run a self-contained Node.js 24 simulation demonstrating both (1) **Lamport logical clocks** correctly preserving causal order despite severe physical clock skew, and (2) a **fenced storage engine** stopping a paused zombie worker from corrupting state after its lease expires.

**Filename**: `distributed-fencing-lab.mjs`
**Dependencies**: Node.js 24 built-ins only
**Run command**: `node distributed-fencing-lab.mjs`

**Build `distributed-systems-consistency-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 4 · distributed-fencing-lab.mjs.** Add this immediately after the preceding part in `distributed-systems-consistency-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-distributed-systems-consistency-0143
// distributed-fencing-lab.mjs

// --- Part 1: Lamport Logical Clocks vs Skewed Wall Clocks ---
class NodeWithClocks {
  constructor(name, wallClockSkewMs) {
    this.name = name;
    this.wallClockSkewMs = wallClockSkewMs;
    this.lamport = 0;
  }

  wallNow() {
    return Date.now() + this.wallClockSkewMs;
  }

  localEvent(label) {
    this.lamport += 1;
    return { node: this.name, label, wallMs: this.wallNow(), lamport: this.lamport };
  }

  send(label) {
    this.lamport += 1;
    return { from: this.name, label, wallMs: this.wallNow(), lamport: this.lamport };
  }

  receive(msg, label) {
    this.lamport = Math.max(this.lamport, msg.lamport) + 1;
    return { node: this.name, label, wallMs: this.wallNow(), lamport: this.lamport };
  }
}

```

**Check this part.** distributed-fencing-lab.mjs - Part 1: Lamport Logical Clocks vs Skewed Wall Clocks --- Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-distributed-systems-consistency-0143-practice-1" type="testing-challenge" title="Verify the failure boundary in distributed-systems-consistency-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `distributed-systems-consistency-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 4 · console.log('=== Part 1: Lamport Clocks Overcome Physical Clock Skew ===');.** Add this immediately after the preceding part in `distributed-systems-consistency-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-distributed-systems-consistency-0143
console.log('=== Part 1: Lamport Clocks Overcome Physical Clock Skew ===');
const apiNode = new NodeWithClocks('api-1', +5000); // Wall clock is 5 seconds FAST!
const workerNode = new NodeWithClocks('worker-1', -2000); // Wall clock is 2 seconds SLOW!

const ev1 = apiNode.send('enqueue(QUEUED)');
const ev2 = workerNode.receive(ev1, 'start(PROCESSING)');
const ev3 = workerNode.localEvent('complete(INDEXED)');

console.log('Event 1 (causal first) :', { label: ev1.label, wallMs: ev1.wallMs, lamport: ev1.lamport });
console.log('Event 2 (causal second):', { label: ev2.label, wallMs: ev2.wallMs, lamport: ev2.lamport });
console.log('Event 3 (causal third) :', { label: ev3.label, wallMs: ev3.wallMs, lamport: ev3.lamport });
console.log(`Wall-clock ordering says ev1 < ev3?    ${ev1.wallMs < ev3.wallMs}  (WRONG due to NTP skew!)`);
console.log(`Lamport ordering says ev1 < ev3?       ${ev1.lamport < ev3.lamport}  (GUARANTEED CORRECT)`);

// --- Part 2: Distributed Lock Lease Pause + Fencing Token Defense ---
class LeaseService {
  constructor() {
    this.tokenSeq = 0;
    this.holder = null;
    this.expiresAt = 0;
  }

  acquire(workerId, ttlMs, nowMs) {
    if (this.holder && nowMs < this.expiresAt) return null;
    this.tokenSeq += 1;
    this.holder = workerId;
    this.expiresAt = nowMs + ttlMs;
    return { workerId, token: this.tokenSeq, expiresAt: this.expiresAt };
  }
}

```

**Check this part.** console.log('=== Part 1: Lamport Clocks Overcome Physical Clock Skew ==='); const apiNode = new NodeWithClocks('api-1', +5000); // Wall clock is 5 seconds FAST! Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 4 · class FencedDocumentStore {.** Add this immediately after the preceding part in `distributed-systems-consistency-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-distributed-systems-consistency-0143
class FencedDocumentStore {
  constructor() {
    this.status = 'QUEUED';
    this.highestToken = 0;
  }

  write(workerId, token, newStatus) {
    if (token < this.highestToken) {
      return {
        accepted: false,
        reason: `STALE_FENCING_TOKEN (got ${token}, store already saw ${this.highestToken})`,
        currentStatus: this.status,
      };
    }
    this.highestToken = token;
    this.status = newStatus;
    return { accepted: true, currentStatus: this.status, appliedToken: token };
  }
}

console.log('\n=== Part 2: Fencing Token Defeating a Paused Zombie Worker ===');
const leaseSvc = new LeaseService();
const store = new FencedDocumentStore();

let simClock = 1000;
const lease1 = leaseSvc.acquire('worker-A', 5000, simClock);
console.log('t=1000ms worker-A acquires lease:', lease1);

```

**Check this part.** class FencedDocumentStore { write(workerId, token, newStatus) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 4 · worker-A experiences a 7000ms GC pause; simClock advances past its 5000ms TTL.** Add this immediately after the preceding part in `distributed-systems-consistency-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-distributed-systems-consistency-0143
// worker-A experiences a 7000ms GC pause; simClock advances past its 5000ms TTL
simClock += 7000;
const lease2 = leaseSvc.acquire('worker-B', 5000, simClock);
console.log('t=8000ms worker-B acquires lease after worker-A TTL expired:', lease2);

// worker-B finishes cleanly and writes INDEXED with token=2
console.log('t=8500ms worker-B writes INDEXED:', store.write('worker-B', lease2.token, 'INDEXED'));

// worker-A wakes up from GC pause and tries to write FAILED with stale token=1
console.log('t=9000ms worker-A wakes up and attempts stale write:', store.write('worker-A', lease1.token, 'FAILED'));
console.log('Final protected store state:', { status: store.status, highestToken: store.highestToken });
```

**Check this part.** worker-A experiences a 7000ms GC pause; simClock advances past its 5000ms TTL const lease2 = leaseSvc.acquire('worker-B', 5000, simClock); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-distributed-systems-consistency-0143" file="distributed-systems-consistency-lab.mjs" title="Complete distributed-systems-consistency-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// distributed-fencing-lab.mjs

// --- Part 1: Lamport Logical Clocks vs Skewed Wall Clocks ---
class NodeWithClocks {
  constructor(name, wallClockSkewMs) {
    this.name = name;
    this.wallClockSkewMs = wallClockSkewMs;
    this.lamport = 0;
  }

  wallNow() {
    return Date.now() + this.wallClockSkewMs;
  }

  localEvent(label) {
    this.lamport += 1;
    return { node: this.name, label, wallMs: this.wallNow(), lamport: this.lamport };
  }

  send(label) {
    this.lamport += 1;
    return { from: this.name, label, wallMs: this.wallNow(), lamport: this.lamport };
  }

  receive(msg, label) {
    this.lamport = Math.max(this.lamport, msg.lamport) + 1;
    return { node: this.name, label, wallMs: this.wallNow(), lamport: this.lamport };
  }
}

console.log('=== Part 1: Lamport Clocks Overcome Physical Clock Skew ===');
const apiNode = new NodeWithClocks('api-1', +5000); // Wall clock is 5 seconds FAST!
const workerNode = new NodeWithClocks('worker-1', -2000); // Wall clock is 2 seconds SLOW!

const ev1 = apiNode.send('enqueue(QUEUED)');
const ev2 = workerNode.receive(ev1, 'start(PROCESSING)');
const ev3 = workerNode.localEvent('complete(INDEXED)');

console.log('Event 1 (causal first) :', { label: ev1.label, wallMs: ev1.wallMs, lamport: ev1.lamport });
console.log('Event 2 (causal second):', { label: ev2.label, wallMs: ev2.wallMs, lamport: ev2.lamport });
console.log('Event 3 (causal third) :', { label: ev3.label, wallMs: ev3.wallMs, lamport: ev3.lamport });
console.log(`Wall-clock ordering says ev1 < ev3?    ${ev1.wallMs < ev3.wallMs}  (WRONG due to NTP skew!)`);
console.log(`Lamport ordering says ev1 < ev3?       ${ev1.lamport < ev3.lamport}  (GUARANTEED CORRECT)`);

// --- Part 2: Distributed Lock Lease Pause + Fencing Token Defense ---
class LeaseService {
  constructor() {
    this.tokenSeq = 0;
    this.holder = null;
    this.expiresAt = 0;
  }

  acquire(workerId, ttlMs, nowMs) {
    if (this.holder && nowMs < this.expiresAt) return null;
    this.tokenSeq += 1;
    this.holder = workerId;
    this.expiresAt = nowMs + ttlMs;
    return { workerId, token: this.tokenSeq, expiresAt: this.expiresAt };
  }
}

class FencedDocumentStore {
  constructor() {
    this.status = 'QUEUED';
    this.highestToken = 0;
  }

  write(workerId, token, newStatus) {
    if (token < this.highestToken) {
      return {
        accepted: false,
        reason: `STALE_FENCING_TOKEN (got ${token}, store already saw ${this.highestToken})`,
        currentStatus: this.status,
      };
    }
    this.highestToken = token;
    this.status = newStatus;
    return { accepted: true, currentStatus: this.status, appliedToken: token };
  }
}

console.log('\n=== Part 2: Fencing Token Defeating a Paused Zombie Worker ===');
const leaseSvc = new LeaseService();
const store = new FencedDocumentStore();

let simClock = 1000;
const lease1 = leaseSvc.acquire('worker-A', 5000, simClock);
console.log('t=1000ms worker-A acquires lease:', lease1);

// worker-A experiences a 7000ms GC pause; simClock advances past its 5000ms TTL
simClock += 7000;
const lease2 = leaseSvc.acquire('worker-B', 5000, simClock);
console.log('t=8000ms worker-B acquires lease after worker-A TTL expired:', lease2);

// worker-B finishes cleanly and writes INDEXED with token=2
console.log('t=8500ms worker-B writes INDEXED:', store.write('worker-B', lease2.token, 'INDEXED'));

// worker-A wakes up from GC pause and tries to write FAILED with stale token=1
console.log('t=9000ms worker-A wakes up and attempts stale write:', store.write('worker-A', lease1.token, 'FAILED'));
console.log('Final protected store state:', { status: store.status, highestToken: store.highestToken });
```
::::
**Expected output**:

```text
=== Part 1: Lamport Clocks Overcome Physical Clock Skew ===
Event 1 (causal first) : { label: 'enqueue(QUEUED)', wallMs: ..., lamport: 1 }
Event 2 (causal second): { label: 'start(PROCESSING)', wallMs: ..., lamport: 2 }
Event 3 (causal third) : { label: 'complete(INDEXED)', wallMs: ..., lamport: 3 }
Wall-clock ordering says ev1 < ev3?    false  (WRONG due to NTP skew!)
Lamport ordering says ev1 < ev3?       true  (GUARANTEED CORRECT)

=== Part 2: Fencing Token Defeating a Paused Zombie Worker ===
t=1000ms worker-A acquires lease: { workerId: 'worker-A', token: 1, expiresAt: 6000 }
t=8000ms worker-B acquires lease after worker-A TTL expired: { workerId: 'worker-B', token: 2, expiresAt: 13000 }
t=8500ms worker-B writes INDEXED: { accepted: true, currentStatus: 'INDEXED', appliedToken: 2 }
t=9000ms worker-A wakes up and attempts stale write: { accepted: false, reason: 'STALE_FENCING_TOKEN (got 1, store already saw 2)', currentStatus: 'INDEXED' }
Final protected store state: { status: 'INDEXED', highestToken: 2 }
```

---

## Common Mistakes and Production Failure Scenarios

1. **Running a 2-node consensus cluster**: A 2-node cluster has a quorum size of $\lfloor 2/2 \rfloor + 1 = 2$. Losing *either* node kills availability—strictly worse availability than a single node! Consensus clusters always use an **odd number** of voting members (3 or 5).
2. **Using `Date.now()` for lease expiry or backoff timers**: An NTP jump on a host causes leases to vanish prematurely or freeze for hours. Always use monotonic time (`performance.now()`) for local durations, and let a single authoritative database clock (`now()` on PostgreSQL Primary) govern cross-worker leases.
3. **Treating Redis Redlock as a correctness guarantee without fencing**: Even with Redlock across 5 Redis masters, a GC pause on the lock-holding worker *after* acquiring the lock still allows stale writes to reach your database unless your database enforces a monotonic fencing token or conditional CAS (`WHERE attempts = $expected`).
4. **Assuming "idempotent" means "no duplicates ever arrive"**: Over an unreliable network, at-least-once delivery guarantees duplicates *will* happen. Correctness comes from designing operations so applying the same request twice produces the same end state (idempotency keys, `ON CONFLICT DO NOTHING`, fencing tokens).

---

## Exercises and Knowledge Checks

1. **Unfenced Failure Demo**: Remove the `if (token < this.highestToken)` check in `FencedDocumentStore` in `distributed-fencing-lab.mjs` and observe how `worker-A` silently corrupts an already-`INDEXED` document back to `FAILED`.
2. **Quorum Failure Math**: Calculate the quorum size and maximum tolerable simultaneous node failures ($f$) for Raft clusters of size 1, 2, 3, 4, 5, and 7. Explain why 4 nodes gives no better fault tolerance than 3 nodes while costing more network traffic.
3. **PACELC Classification**: Classify DocuFlow's three data layers—(a) PostgreSQL `documents` table on Primary, (b) Redis `/counts` cache, and (c) PostgreSQL async read replica—in terms of consistency model and PACELC trade-offs.

---

::::exercise{id="ex-m10-clock-order" type="predict-output" title="Two replicas report timestamps that differ by 800 ms. Predict which write wins under last-write-wins and describe a safer invariant for a bank balance update."}
**Your task.** Wall-clock order can differ from causal order and replica clocks drift.

**Constraints.** Use only concepts introduced in this lesson. Keep the example isolated and state the assumption behind your answer.

**Acceptance criteria.** Your response includes a reproducible check, the expected result, and one limitation of the chosen approach.

:::hint{title="Start with the invariant"}
Write down which state or behavior must remain true when the request is repeated or a dependency fails.
:::

:::hint{title="Choose one observable check"}
Turn the invariant into an assertion, query result, route status, or measured plan that another learner can reproduce.
:::

:::solution
Last-write-wins selects the value paired with the greatest timestamp, regardless of which update was causally later. An 800 ms clock skew can therefore let an older write overwrite a newer one. A bank balance should preserve an invariant such as “a debit succeeds only when the current balance is at least the debit amount”; use a transactional conditional update or a serialized ledger operation instead of wall-clock ordering. Verify with two concurrent debits whose sum exceeds the balance: at most one may succeed. This assumes one authoritative transaction boundary; multi-region ledgers need a stronger coordination design.

**Trade-off.** The reference answer assumes the scale and failure model stated in the prompt. Different workloads can justify another design if the same invariant is verified.

**Verification.** Complete the task in the lesson’s existing lab or test file, run its stated command, and compare the observed result with the acceptance criteria.
:::
::::

## References and Further Reading

- [Ongaro & Ousterhout: In Search of an Understandable Consensus Algorithm (Raft Paper)](https://raft.github.io/raft.pdf)
- [Martin Kleppmann: How to Do Distributed Locking (Fencing Tokens)](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)
- [MIT 6.5840 Distributed Systems Course Notes](https://pdos.csail.mit.edu/6.824/)
- [Lamport: Time, Clocks, and the Ordering of Events in a Distributed System (1978)](https://lamport.azurewebsites.net/pubs/time-clocks.pdf)
