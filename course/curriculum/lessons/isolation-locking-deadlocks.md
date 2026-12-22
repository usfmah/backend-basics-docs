## Prerequisites and Learning Objectives

Before starting this lesson, complete [Transactions, ACID Guarantees, and MVCC Internals](/lesson/transactions-acid-mvcc).

By the end of this lesson, you will be able to:

- Define and reproduce the five classic concurrency anomalies: **Dirty Read**, **Non-Repeatable Read**, **Phantom Read**, **Lost Update**, and **Write Skew**.
- Compare PostgreSQL's three effective isolation levels (**Read Committed**, **Repeatable Read**, and **Serializable / SSI**) and explain how PostgreSQL's snapshot timing differs from the legacy SQL-92 table.
- Apply **pessimistic row locking** (`SELECT ... FOR UPDATE`, `FOR SHARE`, `NOWAIT`, `SKIP LOCKED`) versus **optimistic concurrency control** (version columns / `If-Match` ETags).
- Understand PostgreSQL table-level lock conflicts (especially why `ALTER TABLE` can stall live traffic).
- Reproduce a real **deadlock** (`40P01`) in a two-session SQL experiment and prevent deadlocks structurally via **consistent lock ordering**.

---

## The Motivating Engineering Problem: MVCC Alone Does Not Prevent Logic Bugs

::::visualization{id="trace-database-deadlock" kind="database" title="A deadlock cycle and database recovery"}
::::

In Lesson 30 you learned that MVCC lets readers and writers run concurrently without blocking. That feels magical—until two concurrent transactions each read valid data, make a locally valid decision, and commit a **globally invalid state**.

Consider a workspace storage quota in DocuFlow (`quota_bytes = 100 MB`, `used_bytes = 95 MB`):

1. Upload A starts a transaction, reads `used_bytes = 95 MB`, sees that adding a 4 MB file yields `99 MB <= 100 MB`.
2. Upload B starts a transaction concurrently, reads `used_bytes = 95 MB`, sees that adding a 4 MB file yields `99 MB <= 100 MB`.
3. Upload A writes `UPDATE workspaces SET used_bytes = 99` -> commits.
4. Upload B writes `UPDATE workspaces SET used_bytes = 99` -> commits!

Notice what happened: two 4 MB files (8 MB total) were uploaded, yet `used_bytes` ended up at **99 MB instead of 103 MB** (a **Lost Update**), silently bypassing the 100 MB quota!

To design bug-free multi-user backends, you must understand **isolation levels**, **explicit locks**, and **deadlocks**.

---

## The Five Concurrency Anomalies

1. **Dirty Read:** Transaction A reads uncommitted changes written by Transaction B, and B later rolls back. *PostgreSQL **never** allows dirty reads at any isolation level (even if you ask for `READ UNCOMMITTED`, PostgreSQL silently runs `READ COMMITTED`).*
2. **Non-Repeatable Read:** Inside Transaction A, `SELECT title FROM documents WHERE id = 'doc_1'` returns `'v1'`. Transaction B updates it to `'v2'` and commits. Transaction A runs the exact same `SELECT` again and now gets `'v2'`.
3. **Phantom Read:** Transaction A runs `SELECT count(*) FROM documents WHERE workspace_id = 'ws_acme'` and gets `5`. Transaction B inserts a 6th document and commits. Transaction A re-runs the count and gets `6`.
4. **Lost Update:** Transactions A and B both read value `X = 10`, compute `X + 1` in application code, and both execute `UPDATE ... SET val = 11`. One increment vanishes silently.
5. **Write Skew (The Sneakiest Anomaly):** Transactions A and B read an overlapping set of rows, check a multi-row invariant, and then update **disjoint** rows so neither triggers a row-lock conflict—yet together they break the invariant!
   - *Classic example:* Hospital on-call rule requires at least 1 doctor on call. Alice and Bob are both on call (`count = 2`). Both concurrently check `SELECT count(*) FROM doctors WHERE on_call = true` (both see `2`), then Alice sets `alice.on_call = false` while Bob sets `bob.on_call = false`. Both commit—leaving **0 doctors on call**!

---

## PostgreSQL Isolation Levels Compared

PostgreSQL maps isolation levels directly to **when snapshots are taken** and **whether serialization conflicts are tracked**:

| Isolation Level | Snapshot Timing | Dirty Read | Non-Repeatable Read | Phantom Read | Lost Update | Write Skew |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`READ COMMITTED`** (PostgreSQL default) | Fresh snapshot per **statement** | Impossible | Possible | Possible | Possible (if read-then-write in app) | Possible |
| **`REPEATABLE READ`** (Snapshot Isolation) | Single snapshot at first **query of transaction** | Impossible | Impossible | Impossible (in PostgreSQL!) | **Blocked** (`40001` error on concurrent update to same row) | Possible |
| **`SERIALIZABLE`** (SSI) | Single snapshot + **SIREAD predicate conflict tracking** | Impossible | Impossible | Impossible | **Blocked** (`40001`) | **Blocked** (`40001`) |

### Key PostgreSQL Behaviors to Know Cold

1. **In `READ COMMITTED`**, two separate `SELECT` statements inside one `BEGIN ... COMMIT` block see **different snapshots**! That is why DocuFlow uses a single CTE query for `total` + `items` pagination rather than two sequential queries.
2. **In `REPEATABLE READ`**, PostgreSQL actually prevents **phantom reads too** (stronger than the SQL-92 minimum requirement) because the entire transaction reads from one frozen MVCC snapshot. Furthermore, if Transaction B updates a row that Transaction A also tries to update after A's snapshot began, PostgreSQL aborts A with SQLSTATE **`40001` (`serialization_failure`)** instead of silently overwriting B's commit!
3. **In `SERIALIZABLE`**, PostgreSQL uses **Serializable Snapshot Isolation (SSI)**: it does not lock the whole table; instead, it tracks *which predicates each transaction read* (`SIREAD` locks) and *which rows each transaction wrote*. If it detects a dangerous dependency cycle (like Alice + Bob's write skew), it aborts one transaction with **`40001` (`serialization_failure`)**.
4. **Retry Requirement:** Whenever you use `REPEATABLE READ` or `SERIALIZABLE`, your application **must** catch SQLSTATE `40001` (and `40P01` deadlock) and **retry the entire transaction** with brief randomized backoff.

---

## Pessimistic Locking vs Optimistic Locking

When multiple requests may contend on the same record, you have two fundamental concurrency strategies:

### 1. Pessimistic Locking (`SELECT ... FOR UPDATE`)

Pessimistic locking assumes contention is likely and **acquires a row-level lock upfront** before computing the new state:

```sql
BEGIN;

-- Lock the workspace row so concurrent uploads for THIS workspace queue up cleanly
SELECT id, quota_bytes, used_bytes
FROM workspaces
WHERE id = $1
FOR UPDATE;

-- Now safe to check quota and update atomically
UPDATE workspaces
SET used_bytes = used_bytes + $2
WHERE id = $1;

COMMIT;
```

Even simpler when the math can happen inside SQL: an atomic relative update (`UPDATE workspaces SET used_bytes = used_bytes + $2 WHERE id = $1 AND used_bytes + $2 <= quota_bytes RETURNING used_bytes`) automatically acquires the row's exclusive lock and re-evaluates the latest committed `used_bytes` in `READ COMMITTED` without even needing an explicit `SELECT ... FOR UPDATE`!

**Row Lock Modes and Modifiers in PostgreSQL:**
- **`FOR UPDATE`:** Exclusive row lock. Blocks other `UPDATE`, `DELETE`, `FOR UPDATE`, and `FOR SHARE` on that row (still never blocks plain `SELECT`!).
- **`FOR NO KEY UPDATE`:** Slightly weaker than `FOR UPDATE`—allows concurrent foreign-key checks (`FOR KEY SHARE`) from child tables inserting rows that reference this parent.
- **`FOR SHARE`:** Shared row lock. Multiple transactions can hold `FOR SHARE` simultaneously, preventing anyone from modifying or deleting the row until all readers finish.
- **`NOWAIT`:** Fail immediately with error `55P03` (`lock_not_available`) instead of waiting if the row is already locked.
- **`SKIP LOCKED`:** Silently skip locked rows and lock the next unlocked matching row. This is the exact primitive powering PostgreSQL background job queues in Module 7!

### 2. Optimistic Locking (Version Column / HTTP `If-Match`)

Optimistic locking assumes conflicts are rare and holds **no database locks during user think-time** (for instance, while a user edits a document title in a browser tab for 10 minutes).

Instead, every row stores a monotonically increasing `version integer NOT NULL DEFAULT 1` (or an ETag derived from `updated_at` / `version`):

```sql
-- Client sends the version it previously read (e.g., version = 3)
UPDATE documents
SET title = $3, version = version + 1, updated_at = now()
WHERE workspace_id = $1 AND id = $2 AND version = $4
RETURNING id, title, version, updated_at;
```

- If `rowCount === 1`: Nobody else changed the row since the client read it -> commit succeeds (`200 OK`).
- If `rowCount === 0`: Either the row was deleted (`404`) or someone already bumped `version` to `4` -> reject with **`409 Conflict`** or **`412 Precondition Failed`** so the client can reload and merge changes instead of silently overwriting a colleague's edit!

| Strategy | Best For | Pros | Cons |
| :--- | :--- | :--- | :--- |
| **Pessimistic (`FOR UPDATE`)** | Short, high-contention transactions (inventory, quotas, job queues). | Guaranteed progress without retry storms on hot rows. | Holds locks across statements; can cause deadlocks if lock ordering is inconsistent. |
| **Optimistic (`version` / ETag)** | Human-speed edits across multiple HTTP requests, low contention. | Zero locks held across network/user think-time; cannot deadlock. | High contention causes many failed updates and client retries. |

---

## Table Locks and Schema Migration Hazards

Beyond row locks, PostgreSQL acquires **table-level locks** (`ACCESS SHARE` for `SELECT`, `ROW EXCLUSIVE` for `INSERT`/`UPDATE`/`DELETE`, and **`ACCESS EXCLUSIVE`** for DDL like `ALTER TABLE` or `DROP TABLE`).

An `ACCESS EXCLUSIVE` lock conflicts with **every other lock mode**, including plain `SELECT`! Worse, PostgreSQL uses a **FIFO lock queue**:
1. A slow 30-second analytics `SELECT` holds `ACCESS SHARE` on `documents`.
2. A migration runs `ALTER TABLE documents ADD COLUMN ...` and requests `ACCESS EXCLUSIVE`—it blocks waiting for the analytics query.
3. Now **every new `SELECT`, `INSERT`, and `UPDATE`** from your live API queues *behind* the waiting `ALTER TABLE`, freezing the entire application for 30 seconds!

In Module 11 you will combine `SET lock_timeout = '2s'` and `CREATE INDEX CONCURRENTLY` to perform zero-downtime production migrations safely.

---

## Deadlocks and Structural Prevention

A **deadlock** occurs when two (or more) transactions each hold a lock that the other needs, forming a cycle where neither can ever proceed.

```mermaid
sequenceDiagram
    participant S1 as Session 1
    participant DB as PostgreSQL Lock Manager
    participant S2 as Session 2

    S1->>DB: BEGIN then UPDATE documents SET title='S1-A' WHERE id='doc_A'
    Note over DB: Session 1 locks doc_A
    S2->>DB: BEGIN then UPDATE documents SET title='S2-B' WHERE id='doc_B'
    Note over DB: Session 2 locks doc_B
    S1->>DB: UPDATE documents SET title='S1-B' WHERE id='doc_B'
    Note over S1: Blocked waiting for doc_B (held by S2)
    S2->>DB: UPDATE documents SET title='S2-A' WHERE id='doc_A'
    Note over S2: Blocked waiting for doc_A (held by S1) -> CYCLE
    DB-->>S2: ERROR 40P01 deadlock detected (S2 aborted)
    Note over DB: doc_B released -> Session 1 unblocks and commits
```

PostgreSQL runs a **deadlock detector** after `deadlock_timeout` (default: 1 second). It traverses the wait-for graph, detects the cycle, and **aborts one victim transaction** with SQLSTATE **`40P01` (`deadlock_detected`)** so the other transaction can finish.

### How to Prevent Deadlocks Structurally

The golden rule of lock acquisition: **always acquire locks in a deterministic global canonical order** (for example, sorted ascending by `id`: `ORDER BY id ASC`).

If both Session 1 and Session 2 always lock `doc_A` first and `doc_B` second:
- Session 1 locks `doc_A`.
- Session 2 requests `doc_A` and cleanly waits.
- Session 1 locks `doc_B`, updates both, and commits.
- Session 2 wakes up, locks `doc_A`, locks `doc_B`, updates both, and commits.
- **Zero cycle, zero deadlock!**

When batch-updating multiple rows by ID in PostgreSQL, lock them in sorted order first:

```sql
SELECT id FROM documents
WHERE workspace_id = $1 AND id = ANY($2::text[])
ORDER BY id ASC
FOR UPDATE;
```

---

## Executable Two-Session Experiment: Reproducing Lost Update, Serializable Conflict, and Deadlock

You can run this experiment in two terminal windows against any PostgreSQL instance (including DocuFlow's PostgreSQL 17 container from Lesson 34), OR run the standalone Node.js `pg` two-session harness below once `pg` and PostgreSQL are available. Let's provide the exact two-terminal `psql` walkthrough first, followed by a zero-dependency Node.js lock-graph deadlock detector you can run right now!

### Part A: Two-Terminal PostgreSQL Deadlock & Isolation Experiment (`psql`)

Open **Terminal 1** and **Terminal 2**, each connected to your database (`psql "$DATABASE_URL"`).

**Setup (Terminal 1):**

```sql
CREATE TABLE IF NOT EXISTS lock_lab (
  id text PRIMARY KEY,
  balance integer NOT NULL
);
TRUNCATE lock_lab;
INSERT INTO lock_lab VALUES ('acct_a', 100), ('acct_b', 100);
```

**Step-by-step Deadlock Reproduction:**

| Step | Terminal 1 (`Session 1`) | Terminal 2 (`Session 2`) | What Happens |
| :--- | :--- | :--- | :--- |
| 1 | `BEGIN;` | `BEGIN;` | Both transactions start. |
| 2 | `UPDATE lock_lab SET balance = balance - 10 WHERE id = 'acct_a';` | *(wait)* | Session 1 locks `acct_a`. |
| 3 | *(wait)* | `UPDATE lock_lab SET balance = balance - 20 WHERE id = 'acct_b';` | Session 2 locks `acct_b`. |
| 4 | `UPDATE lock_lab SET balance = balance + 10 WHERE id = 'acct_b';` | *(wait)* | Session 1 **blocks** waiting on `acct_b`. |
| 5 | *(still blocked)* | `UPDATE lock_lab SET balance = balance + 20 WHERE id = 'acct_a';` | After ~1s, PostgreSQL detects the cycle and aborts one session with `ERROR: deadlock detected` (`40P01`)! |
| 6 | `COMMIT;` (on the surviving session) | `ROLLBACK;` (on the aborted session) | Cleanly verify `SELECT * FROM lock_lab;`. |

Now repeat Steps 1–6 using **canonical ascending order** (`acct_a` first in *both* terminals, then `acct_b`). Observe that Terminal 2 waits cleanly for Terminal 1 to `COMMIT`, then succeeds with **zero deadlock**!

### Part B: Runnable Deadlock Cycle & Lock-Ordering Simulator (Node.js Built-Ins Only)

- **Filename:** `deadlock-ordering-lab.mjs`
- **Dependencies:** Node.js 24 built-ins only
- **Command:** `node deadlock-ordering-lab.mjs`

**Assembly guide for `deadlock-ordering-lab.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Follow a waiting transaction to the row owner until the chain ends or repeats.**

```js part=build-isolation-locking-deadlocks-deadlock-ordering-lab-mjs
class RowLockManager {
  constructor() {
    this.owners = new Map(); // rowId -> txId
    this.waitingFor = new Map(); // txId -> rowId
  }

  hasCycle(startTx) {
    const visited = new Set();
    let curr = startTx;
    while (curr) {
      if (visited.has(curr)) return true;
      visited.add(curr);
      const wantedRow = this.waitingFor.get(curr);
      if (!wantedRow) return false;
      curr = this.owners.get(wantedRow);
    }
    return false;
  }
```

A visited set distinguishes a long queue from a loop. The model assumes one pending request per transaction. Draw the edges for two rows before simulating them.

**2 · Register contention before checking for a cycle.**

```js part=build-isolation-locking-deadlocks-deadlock-ordering-lab-mjs
  acquire(txId, rowId) {
    const currentOwner = this.owners.get(rowId);
    if (!currentOwner || currentOwner === txId) {
      this.owners.set(rowId, txId);
      this.waitingFor.delete(txId);
      return 'ACQUIRED';
    }
    this.waitingFor.set(txId, rowId);
    if (this.hasCycle(txId)) {
      this.waitingFor.delete(txId);
      const err = new Error(`Deadlock detected when ${txId} requested ${rowId} (held by ${currentOwner})`);
      err.code = '40P01';
      throw err;
    }
    return 'WAITING';
  }
```

A free or already owned row needs no wait. A newly inserted edge can close a cycle. Inspect the error code and notice that deleting the wait edge alone cannot free locks already held.

::::exercise{id="build-isolation-locking-deadlocks-deadlock-ordering-lab-mjs-3" type="your-turn" title="Release only the finishing transaction’s locks"}

Continue `deadlock-ordering-lab.mjs` at the current insertion point. Add releaseAll(txId). Remove every row owned by that transaction and clear its pending request, preserving other owners. Close the class.

:::hint
Iterate the owners map as row and owner pairs.
:::

:::hint
The waitingFor map uses transaction IDs as keys. The owners map uses row IDs.
:::

:::solution
```js part=build-isolation-locking-deadlocks-deadlock-ordering-lab-mjs
  releaseAll(txId) {
    for (const [rowId, owner] of this.owners.entries()) {
      if (owner === txId) this.owners.delete(rowId);
    }
    this.waitingFor.delete(txId);
  }
}
```

Give A two rows and B a third, then release A. Verify B still owns its row. Clearing the entire map could permit two concurrent writers to enter the same critical section.
:::
::::

**4 · Construct the smallest opposing-order cycle.**

```js part=build-isolation-locking-deadlocks-deadlock-ordering-lab-mjs
console.log('--- Case 1: Inconsistent Lock Order (A->B vs B->A) ---');
const mgr1 = new RowLockManager();
console.log('Tx1 lock doc_A:', mgr1.acquire('Tx1', 'doc_A'));
console.log('Tx2 lock doc_B:', mgr1.acquire('Tx2', 'doc_B'));
console.log('Tx1 lock doc_B:', mgr1.acquire('Tx1', 'doc_B'));
try {
  mgr1.acquire('Tx2', 'doc_A');
} catch (err) {
  console.log(`SQLSTATE ${err.code}: ${err.message}`);
}
```

Notice which request merely waits and which closes the loop. The simulator throws a database-like error. A real caller must roll back before retrying.

::::exercise{id="build-isolation-locking-deadlocks-deadlock-ordering-lab-mjs-5" type="refactoring" title="Remove the cycle by construction"}

Continue `deadlock-ordering-lab.mjs` at the current insertion point. Repeat with a new manager. Sort opposite input arrays containing doc_A and doc_B before requesting either row. Demonstrate waiting, release, then successful reacquisition.

:::hint
Both transactions need the same first lock. A waiting transaction must stop requesting more locks.
:::

:::hint
Let Tx1 finish both acquisitions and release before retrying Tx2’s first request.
:::

:::solution
```js part=build-isolation-locking-deadlocks-deadlock-ordering-lab-mjs
console.log('\n--- Case 2: Canonical Sorted Lock Order (A->B for both) ---');
const mgr2 = new RowLockManager();
const tx1Targets = ['doc_B', 'doc_A'].sort();
const tx2Targets = ['doc_A', 'doc_B'].sort();

console.log('Tx1 sorted order:', tx1Targets);
console.log('Tx2 sorted order:', tx2Targets);
console.log('Tx1 lock first:', mgr2.acquire('Tx1', tx1Targets[0]));
console.log('Tx2 lock first:', mgr2.acquire('Tx2', tx2Targets[0])); // WAITING, no cycle!
console.log('Tx1 lock second:', mgr2.acquire('Tx1', tx1Targets[1]));
mgr2.releaseAll('Tx1');
console.log('Tx1 committed and released locks.');
console.log('Tx2 unblocks lock first:', mgr2.acquire('Tx2', tx2Targets[0]));
console.log('Tx2 lock second:', mgr2.acquire('Tx2', tx2Targets[1]));
mgr2.releaseAll('Tx2');
console.log('Tx2 committed cleanly with zero deadlock.');
```

Trace one WAITING and no deadlock. The ordering reduces one class of cycles but can still serialize hot rows. A transaction can encounter other locks, so production callers still need bounded retries.
:::
::::

::::complete-implementation{id="build-isolation-locking-deadlocks-deadlock-ordering-lab-mjs" file="deadlock-ordering-lab.mjs" title="deadlock-ordering-lab.mjs" assembled="true"}
```js
class RowLockManager {
  constructor() {
    this.owners = new Map(); // rowId -> txId
    this.waitingFor = new Map(); // txId -> rowId
  }

  hasCycle(startTx) {
    const visited = new Set();
    let curr = startTx;
    while (curr) {
      if (visited.has(curr)) return true;
      visited.add(curr);
      const wantedRow = this.waitingFor.get(curr);
      if (!wantedRow) return false;
      curr = this.owners.get(wantedRow);
    }
    return false;
  }
  acquire(txId, rowId) {
    const currentOwner = this.owners.get(rowId);
    if (!currentOwner || currentOwner === txId) {
      this.owners.set(rowId, txId);
      this.waitingFor.delete(txId);
      return 'ACQUIRED';
    }
    this.waitingFor.set(txId, rowId);
    if (this.hasCycle(txId)) {
      this.waitingFor.delete(txId);
      const err = new Error(`Deadlock detected when ${txId} requested ${rowId} (held by ${currentOwner})`);
      err.code = '40P01';
      throw err;
    }
    return 'WAITING';
  }
  releaseAll(txId) {
    for (const [rowId, owner] of this.owners.entries()) {
      if (owner === txId) this.owners.delete(rowId);
    }
    this.waitingFor.delete(txId);
  }
}
console.log('--- Case 1: Inconsistent Lock Order (A->B vs B->A) ---');
const mgr1 = new RowLockManager();
console.log('Tx1 lock doc_A:', mgr1.acquire('Tx1', 'doc_A'));
console.log('Tx2 lock doc_B:', mgr1.acquire('Tx2', 'doc_B'));
console.log('Tx1 lock doc_B:', mgr1.acquire('Tx1', 'doc_B'));
try {
  mgr1.acquire('Tx2', 'doc_A');
} catch (err) {
  console.log(`SQLSTATE ${err.code}: ${err.message}`);
}
console.log('\n--- Case 2: Canonical Sorted Lock Order (A->B for both) ---');
const mgr2 = new RowLockManager();
const tx1Targets = ['doc_B', 'doc_A'].sort();
const tx2Targets = ['doc_A', 'doc_B'].sort();

console.log('Tx1 sorted order:', tx1Targets);
console.log('Tx2 sorted order:', tx2Targets);
console.log('Tx1 lock first:', mgr2.acquire('Tx1', tx1Targets[0]));
console.log('Tx2 lock first:', mgr2.acquire('Tx2', tx2Targets[0])); // WAITING, no cycle!
console.log('Tx1 lock second:', mgr2.acquire('Tx1', tx1Targets[1]));
mgr2.releaseAll('Tx1');
console.log('Tx1 committed and released locks.');
console.log('Tx2 unblocks lock first:', mgr2.acquire('Tx2', tx2Targets[0]));
console.log('Tx2 lock second:', mgr2.acquire('Tx2', tx2Targets[1]));
mgr2.releaseAll('Tx2');
console.log('Tx2 committed cleanly with zero deadlock.');
```
::::

### Expected Output

```text
--- Case 1: Inconsistent Lock Order (A->B vs B->A) ---
Tx1 lock doc_A: ACQUIRED
Tx2 lock doc_B: ACQUIRED
Tx1 lock doc_B: WAITING
SQLSTATE 40P01: Deadlock detected when Tx2 requested doc_A (held by Tx1)

--- Case 2: Canonical Sorted Lock Order (A->B for both) ---
Tx1 sorted order: [ 'doc_A', 'doc_B' ]
Tx2 sorted order: [ 'doc_A', 'doc_B' ]
Tx1 lock first: ACQUIRED
Tx2 lock first: WAITING
Tx1 lock second: ACQUIRED
Tx1 committed and released locks.
Tx2 unblocks lock first: ACQUIRED
Tx2 lock second: ACQUIRED
Tx2 committed cleanly with zero deadlock.
```

---

## Common Mistakes and Production Failure Scenarios

1. **Using `REPEATABLE READ` or `SERIALIZABLE` without a retry loop for `40001`.** Under concurrency, `40001` is *normal expected behavior* for Snapshot Isolation and SSI—not a bug! If your service does not catch `40001` and retry, users see spurious `500 Internal Server Error`s under load.
2. **Checking invariants in JavaScript before `UPDATE` in `READ COMMITTED`.** Reading `used_bytes`, adding in JS, and writing `SET used_bytes = $computed` causes lost updates. Always compute relative updates in SQL (`SET used_bytes = used_bytes + $delta`) or lock the row first with `FOR UPDATE`.
3. **Forgetting foreign-key lock interactions.** Inserting a child row into `documents` acquires a lightweight `FOR KEY SHARE` lock on the parent `workspaces` row. If another transaction holds `FOR UPDATE` (instead of `FOR NO KEY UPDATE`) on that workspace row, inserts into `documents` unexpectedly stall!
4. **Running `ALTER TABLE` or `CREATE INDEX` without `lock_timeout` in production.** An unguarded `ALTER TABLE` can queue behind one slow report query and bring the entire API down within seconds.

---

## Exercises and Knowledge Checks

1. **Anomaly Classification:** A reporting transaction runs `SELECT sum(byte_size) FROM documents WHERE workspace_id = 'ws_1'` twice under PostgreSQL's default `READ COMMITTED` level. Between the two queries, another user uploads a new document and commits. The second query returns a higher sum. Which anomaly occurred, and which single SQL statement fixes it?
   *Verifiable outcome:* Phantom Read (and Non-Repeatable Aggregate). Starting the reporting transaction with `BEGIN ISOLATION LEVEL REPEATABLE READ;` pins both queries to the exact same MVCC snapshot.
2. **Write Skew Detection:** Why does `REPEATABLE READ` NOT stop the "two doctors on call" write skew anomaly, whereas `SERIALIZABLE` stops it?
   *Verifiable outcome:* Under `REPEATABLE READ`, Alice updates row `alice` and Bob updates row `bob`. Because they modify *disjoint* rows, Snapshot Isolation sees no write-write conflict. `SERIALIZABLE` (SSI) tracks `SIREAD` predicate locks on the `WHERE on_call = true` read set, detects the mutual read-write cycle, and aborts one transaction with `40001`.
3. **Locking Strategy Selection:** For each DocuFlow scenario, pick **Optimistic Locking**, **Pessimistic `FOR UPDATE`**, or **Unique Index Constraint**:
   - (a) Preventing two concurrent `POST /documents` calls from creating duplicate titles `"Plan"` and `"plan"`.
   - (b) Preventing User B from overwriting User A's title edit in a web UI after User B left the form open for 20 minutes.
   - (c) Deducting workspace quota bytes during two concurrent file uploads.
   *Verifiable outcome:* (a) Expression Unique Index `(workspace_id, lower(title))` + catch `23505`; (b) Optimistic locking (`If-Match` ETag / `version` column); (c) Pessimistic row lock (`UPDATE workspaces SET used_bytes = used_bytes + $2` or `SELECT ... FOR UPDATE`).

---

## References and Further Reading

- [PostgreSQL Documentation: Transaction Isolation](https://www.postgresql.org/docs/current/transaction-iso.html)
- [PostgreSQL Documentation: Explicit Locking](https://www.postgresql.org/docs/current/explicit-locking.html)
- [Martin Kleppmann: Designing Data-Intensive Applications — Chapter 7 (Transactions)](https://dataintensive.net/)
- [Dan Ports & Kevin Grittner (VLDB 2012): Serializable Snapshot Isolation in PostgreSQL](https://drkp.net/papers/ssi-vldb12.pdf)
