## Prerequisites and Learning Objectives

Before starting this lesson, complete [Database Storage Engines, WAL, and B-Tree Indexes](/lesson/storage-pages-wal-btrees) and [Query Execution, Cost Estimation, and EXPLAIN ANALYZE](/lesson/query-execution-explain-plans).

By the end of this lesson, you will be able to:

- Define **Atomicity**, **Consistency**, **Isolation**, and **Durability (ACID)** in concrete database-engine terms rather than marketing slogans.
- Explain how PostgreSQL's **Multi-Version Concurrency Control (MVCC)** uses `xmin` and `xmax` tuple headers plus **transaction snapshots** to decide row visibility.
- Trace exactly why, in PostgreSQL, **readers never block writers and writers never block readers**.
- Explain why `UPDATE` and `DELETE` create **dead tuples (bloat)** on heap pages, how **HOT (Heap-Only Tuple)** updates optimize index maintenance, and why **`VACUUM` / `autovacuum`** and **transaction ID wraparound** matter in production.
- Simulate MVCC snapshot visibility and dead-tuple cleanup in a runnable Node.js experiment.

---

## The Motivating Engineering Problem: Half-Finished Writes and Reader-Writer Gridlock

::::visualization{id="trace-database-row-locks" kind="database" title="Two transactions and a contested row"}
::::

Consider what happens in DocuFlow when a user finishes uploading a 4 MB PDF document:

1. Insert (or update) the row in `documents` with `byte_size = 4194304`, `status = 'QUEUED'`, `object_key = '...'`.
2. Increment `workspaces.used_bytes = used_bytes + 4194304`.
3. (Later in Module 10) Insert a webhook event into `webhook_deliveries` when indexing completes.

Without **transactions**, suppose Step 1 succeeds and then the Node.js process crashes (or the network drops) right before Step 2. Now `documents` claims a 4 MB file is stored, while `workspaces.used_bytes` never incremented—your quota accounting is permanently corrupted!

Now consider a second problem: **concurrency**. Suppose an analytics query is scanning 500,000 rows in `documents` for 3 seconds to generate a workspace report. Meanwhile, 100 users try to upload or rename documents. In naive locking databases from the 1980s, readers acquired shared locks that **blocked all writers**, and writers acquired exclusive locks that **blocked all readers**. Every long report froze the entire application.

Transactions (**ACID**) solve partial failure, and **MVCC** solves reader-writer contention.

---

## ACID Guarantees Demystified

A **transaction** (`BEGIN` ... `COMMIT` or `ROLLBACK`) groups one or more SQL statements into a single logical unit of work.

| Property | Precise Engineering Meaning | How PostgreSQL Enforces It |
| :--- | :--- | :--- |
| **Atomicity** | *All or nothing.* Either every write in the transaction becomes visible on `COMMIT`, or zero writes take effect on `ROLLBACK` or crash. | Transaction commit log (`pg_xact` / CLOG) flips a single transaction status bit (`IN_PROGRESS` -> `COMMITTED` or `ABORTED`) + WAL. |
| **Consistency** | *Invariants hold before and after every transaction.* A transaction transitions the database from one valid state to another. | Enforced cooperatively: PostgreSQL checks `PRIMARY KEY`, `FOREIGN KEY`, `UNIQUE`, `CHECK`, `NOT NULL`; your application logic upholds multi-row business rules. |
| **Isolation** | *Concurrent transactions do not corrupt each other's view of reality.* Controlled by configurable isolation levels. | MVCC snapshots + row/predicate locks (covered deeply in [Isolation Levels, Concurrency Anomalies, Locks, and Deadlocks](/lesson/isolation-locking-deadlocks)). |
| **Durability** | *Once `COMMIT` returns OK, the changes survive crashes and power loss.* | Write-Ahead Log (WAL) record flushed via `fsync()` to persistent storage before acknowledging `COMMIT`. |

> **Critical Subtlety on Consistency:** Notice that **A, I, and D** are pure storage-engine guarantees provided by PostgreSQL, whereas **C** is a shared responsibility. If your code accidentally subtracts bytes from the wrong workspace ID without violating a `CHECK` constraint, PostgreSQL will faithfully commit that logically wrong state. Always encode as many invariants as possible into schema constraints (`CHECK`, `UNIQUE`, `FOREIGN KEY`) so PostgreSQL enforces **C** automatically.

---

## PostgreSQL MVCC Internals: `xmin`, `xmax`, and Snapshots

To understand how PostgreSQL achieves **non-blocking reads and writes**, remember from [Database Storage Engines, WAL, and B-Tree Indexes](/lesson/storage-pages-wal-btrees) that every row (tuple) on an 8 KB heap page carries hidden system header fields:

- **`xmin`:** The 32-bit transaction ID (`xid`) that **inserted** this tuple version.
- **`xmax`:** The transaction ID (`xid`) that **deleted or updated** this tuple version (`0` if the tuple is still live).

### The Key Insight: `UPDATE` Is `DELETE + INSERT`

In PostgreSQL, an `UPDATE` does **not** overwrite the old row in place! Instead, PostgreSQL:
1. Marks the existing tuple version's `xmax` with the updating transaction's `xid` (signaling "this version expires when `xid` commits").
2. Appends a **brand-new tuple version** with `xmin = xid` and `xmax = 0`.

Let's trace an exact example. Suppose transaction `xid = 100` inserted document `doc_1` (`title = 'Draft v1'`) and committed.

1. At `t = 1`, **Transaction A (`xid = 101`)** runs `BEGIN; SELECT title FROM documents WHERE id = 'doc_1';`. PostgreSQL takes a **snapshot**:
   - `xmin_snap = 101` (all `xid < 101` are finished)
   - `xmax_snap = 102` (all `xid >= 102` had not started yet)
   - `xip_list = [101]` (active in-flight transactions)
2. At `t = 2`, **Transaction B (`xid = 102`)** starts `BEGIN; UPDATE documents SET title = 'Final v2' WHERE id = 'doc_1';` (not yet committed!).
   - On the heap page, there are now **two physical versions** of `doc_1`:
     - Version 1: `(xmin=100, xmax=102, title='Draft v1')`
     - Version 2: `(xmin=102, xmax=0, title='Final v2')`
3. At `t = 3`, **Transaction A** reads `doc_1` again (or a brand-new **Transaction C (`xid = 103`)** reads `doc_1` while B is still uncommitted):
   - Version 1: `xmin=100` is committed and visible; `xmax=102` is **not committed** (and in flight), so Version 1 is **visible** (`'Draft v1'`)!
   - Version 2: `xmin=102` is **not committed**, so Version 2 is **invisible**!
   - Neither reader waits for Transaction B's write lock, and Transaction B never waits for Transaction A or C's reads!
4. At `t = 4`, **Transaction B** executes `COMMIT` (flipping `xid=102` to `COMMITTED` in `pg_xact`).
   - Any new snapshot taken after `t = 4` now sees Version 1 as expired (`xmax=102` committed) and Version 2 as live (`xmin=102` committed -> `'Final v2'`).
   - If Transaction B had executed `ROLLBACK` instead, `xid=102` is marked `ABORTED`: Version 1 remains live (`xmax=102` aborted = ignored!), and Version 2 is immediately dead. Rollback in PostgreSQL is **O(1) instant**—no undo log needs to be replayed!

```mermaid
sequenceDiagram
    participant TxA as Tx 101 (Reader, Repeatable Read)
    participant Heap as Heap Page (Tuple Versions)
    participant TxB as Tx 102 (Writer)

    Note over Heap: v1 xmin=100, xmax=0, title=Draft v1
    TxA->>Heap: BEGIN + Snapshot (sees committed xid < 101)
    TxA-->>TxA: Reads v1 -> Draft v1 (no lock held)
    TxB->>Heap: BEGIN and UPDATE title = Final v2
    Note over Heap: v1 xmin=100, xmax=102 | v2 xmin=102, xmax=0
    TxA->>Heap: SELECT title (unblocked while TxB writes)
    Heap-->>TxA: v1 still visible to snapshot -> Draft v1
    TxB->>Heap: COMMIT (pg_xact marks 102 COMMITTED)
    TxA->>Heap: SELECT title (same Repeatable Read snapshot)
    Heap-->>TxA: Still sees v1 -> Draft v1
```

### What Does Block in PostgreSQL?

Because of MVCC:
- **Readers do NOT block writers.**
- **Writers do NOT block readers.**
- **Writers DO block other writers targeting the same row.** If Transaction B (`xid=102`) updates `doc_1` and has not yet committed, and Transaction D (`xid=104`) also tries to `UPDATE` or `DELETE` `doc_1`, Transaction D **blocks** waiting on Transaction B's row lock until B either `COMMIT`s or `ROLLBACK`s. We dissect row locking in the next lesson.

---

## Tuple Visibility, Bloat, HOT Updates, and `VACUUM`

Keeping old tuple versions on heap pages is brilliant for concurrency, but it introduces a housekeeping cost: **dead tuples**.

Once every running transaction's snapshot has moved past `xid = 102`, nobody in the universe can ever see Version 1 (`xmin=100, xmax=102`). Version 1 is now a **dead tuple**.

If a heavily updated table (such as a job queue or status column updated 10,000 times per minute) never cleaned up dead tuples:
1. **Table Bloat:** A table with 50,000 live rows could accumulate 5,000,000 dead tuple versions, bloating from 10 MB to 1 GB. Sequential scans and index scans waste I/O wading through dead versions.
2. **Index Bloat:** Every standard `UPDATE` creates a new CTID on a heap page, meaning **every single index on the table** must receive a new pointer entry pointing to the new CTID—even if none of the indexed columns changed!

### How PostgreSQL Mitigates Bloat

1. **HOT (Heap-Only Tuple) Updates:** If an `UPDATE` modifies only **non-indexed columns** (for example, changing `extracted_text` when no index covers it) AND there is free space on the **same 8 KB heap page**, PostgreSQL places the new tuple version on the same page and chains it internally from the old tuple's line pointer. **Zero index entries are added!** That is why avoiding unnecessary indexes speeds up updates dramatically.
2. **`VACUUM` and `autovacuum`:** PostgreSQL runs a background daemon called **`autovacuum`** that periodically scans tables with enough dead tuples (default threshold: `50 + 0.2 * live_tuples`, tunable per table):
   - Marks dead tuple slots as **reusable free space** for future inserts/updates (note: normal `VACUUM` does *not* shrink the OS file size back to disk; `VACUUM FULL` rewrites the entire table under an exclusive lock and should almost never be run on live production tables).
   - Removes dead pointers from B-tree indexes.
   - Updates the **Visibility Map (VM)** bit for pages whose tuples are visible to all transactions—which is what unlocks **Index-Only Scans**!
3. **Freezing & Transaction ID Wraparound:** Because PostgreSQL transaction IDs (`xid`) are 32-bit unsigned integers (~4.2 billion values, treated as a circular clock of ~2.1 billion past / ~2.1 billion future), a table left un-vacuumed for 2 billion transactions would wrap around and make old committed rows suddenly look like they belong to the future! `autovacuum` prevents this by **freezing** old committed tuples (`xmin` marked permanently visible to all snapshots). **Never disable `autovacuum` globally.**
4. **The Long-Running Transaction Hazard:** `VACUUM` can only reclaim dead tuples older than the **oldest active transaction snapshot** across the entire database. If a developer leaves an open `BEGIN;` sitting idle in `psql` (`idle in transaction`) for 12 hours, `autovacuum` cannot clean *any* dead tuples created during those 12 hours on busy tables, triggering runaway table bloat! Always set `idle_in_transaction_session_timeout` in production (e.g., 30 seconds).

---

## Executable Local Experiment: Simulating MVCC Snapshots and `VACUUM`

Run this self-contained Node.js script to inspect exact `xmin`/`xmax` tuple versions, verify snapshot visibility rules across overlapping transactions, and watch `VACUUM` reclaim dead tuples once old snapshots close.

- **Filename:** `mvcc-simulator-lab.mjs`
- **Dependencies:** Node.js 24 built-ins only
- **Command:** `node mvcc-simulator-lab.mjs`

**Assembly guide for `mvcc-simulator-lab.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Assign transaction IDs and capture a stable snapshot at begin.**

```js part=build-transactions-acid-mvcc-mvcc-simulator-lab-mjs
class MvccEngine {
  constructor() {
    this.nextXid = 100;
    this.txStatus = new Map(); // xid -> 'IN_PROGRESS' | 'COMMITTED' | 'ABORTED'
    this.activeTx = new Set();
    this.heap = []; // Array of tuple versions: { id, title, xmin, xmax }
  }

  begin() {
    const xid = this.nextXid++;
    // Snapshot captures all currently active xids + high-water mark nextXid
    const snapshot = {
      ownerXid: xid,
      xmaxLimit: this.nextXid,
      inProgressAtStart: new Set(this.activeTx),
    };
    this.txStatus.set(xid, 'IN_PROGRESS');
    this.activeTx.add(xid);
    return { xid, snapshot };
  }
```

A snapshot needs both a future boundary and transactions already in flight. Check which identifiers the reader records before starting a writer. This simulator keeps one snapshot per transaction.

**2 · Resolve each transaction’s visibility independently of the tuple it touched.**

```js part=build-transactions-acid-mvcc-mvcc-simulator-lab-mjs
  commit(tx) {
    this.txStatus.set(tx.xid, 'COMMITTED');
    this.activeTx.delete(tx.xid);
  }

  rollback(tx) {
    this.txStatus.set(tx.xid, 'ABORTED');
    this.activeTx.delete(tx.xid);
  }

  isXidVisible(xid, snapshot) {
    if (xid === 0) return false;
    if (xid === snapshot.ownerXid) return true; // A transaction always sees its own writes
    if (this.txStatus.get(xid) !== 'COMMITTED') return false;
    if (xid >= snapshot.xmaxLimit) return false;
    if (snapshot.inProgressAtStart.has(xid)) return false;
    return true;
  }
```

Current status alone would let an old reader see a later commit. Follow a writer active at snapshot creation and verify that it remains excluded after commit.

::::exercise{id="build-transactions-acid-mvcc-mvcc-simulator-lab-mjs-3" type="your-turn" title="Compose creation and removal visibility"}

Continue `mvcc-simulator-lab.mjs` at the current insertion point. Implement isTupleVisible(tuple, snapshot) using this.isXidVisible. Accept only visible creations with no visible deleting transaction. Zero xmax denotes no deletion.

:::hint
Check xmin first. A missing deletion cannot make an uncommitted insert visible.
:::

:::hint
A nonzero xmax can still name a writer hidden from this reader.
:::

:::solution
```js part=build-transactions-acid-mvcc-mvcc-simulator-lab-mjs
  isTupleVisible(tuple, snapshot) {
    const createdVisible = this.isXidVisible(tuple.xmin, snapshot);
    if (!createdVisible) return false;
    if (tuple.xmax === 0) return true;
    // Tuple is visible if the deleting/updating transaction is NOT visible to our snapshot
    const deletedVisible = this.isXidVisible(tuple.xmax, snapshot);
    return !deletedVisible;
  }
```

Trace a committed creation with an in-progress delete. The old reader must retain it. A later snapshot after deletion must drop it. Testing xmax for zero alone would expose the change too early.
:::
::::

**4 · Append versions and query them through the visibility rule.**

```js part=build-transactions-acid-mvcc-mvcc-simulator-lab-mjs
  insert(tx, id, title) {
    this.heap.push({ id, title, xmin: tx.xid, xmax: 0 });
  }

  update(tx, id, newTitle) {
    const liveTuple = this.heap.find(
      (t) => t.id === id && this.isTupleVisible(t, tx.snapshot),
    );
    if (!liveTuple) throw new Error(`Row ${id} not found`);
    liveTuple.xmax = tx.xid;
    this.heap.push({ id, title: newTitle, xmin: tx.xid, xmax: 0 });
  }

  selectAll(tx) {
    return this.heap
      .filter((t) => this.isTupleVisible(t, tx.snapshot))
      .map(({ id, title, xmin, xmax }) => ({ id, title, xmin, xmax }));
  }
```

An update marks the old tuple then appends a replacement. Check that a rollback hides the replacement and restores the old version’s visibility. Real write conflicts require additional coordination.

**5 · Reclaim unreachable versions in this simplified transaction history.**

```js part=build-transactions-acid-mvcc-mvcc-simulator-lab-mjs
  vacuum() {
    // Oldest active xid horizon: cannot remove tuples still needed by active snapshots
    const oldestActiveXid =
      this.activeTx.size > 0 ? Math.min(...this.activeTx) : this.nextXid;

    const before = this.heap.length;
    this.heap = this.heap.filter((t) => {
      if (this.txStatus.get(t.xmin) === 'ABORTED') return false; // Aborted insert -> dead
      if (t.xmax !== 0 && this.txStatus.get(t.xmax) === 'COMMITTED' && t.xmax < oldestActiveXid) {
        return false; // Expired before oldest active snapshot -> dead
      }
      return true;
    });
    return { removed: before - this.heap.length, remaining: this.heap.length, oldestActiveXid };
  }
}
```

Keep versions needed by the older reader and drop aborted inserts. The age comparison here models the supplied schedule only. A general implementation must account for every retained snapshot, including writers active when it was taken.

**6 · Run a reader across a concurrent update and commit.**

```js part=build-transactions-acid-mvcc-mvcc-simulator-lab-mjs
const db = new MvccEngine();

// Seed committed row (xid 100)
const txSeed = db.begin();
db.insert(txSeed, 'doc_1', 'Draft v1');
db.commit(txSeed);

// Long-running reader starts (xid 101)
const txReader = db.begin();
console.log('1. Reader (xid 101) initial view:', db.selectAll(txReader));

// Writer updates doc_1 (xid 102) but has NOT committed yet
const txWriter = db.begin();
db.update(txWriter, 'doc_1', 'Final v2');
console.log('2. Writer (xid 102) own uncommitted view:', db.selectAll(txWriter));
console.log('3. Reader (xid 101) while writer is uncommitted:', db.selectAll(txReader));

// Writer commits
db.commit(txWriter);

// Brand-new reader (xid 103) sees Final v2; old reader (xid 101) STILL sees Draft v1
const txNewReader = db.begin();
console.log('4. New Reader (xid 103) after commit:', db.selectAll(txNewReader));
console.log('5. Old Reader (xid 101) still isolated:', db.selectAll(txReader));
```

Compare selectAll before and after the writer commits. The old reader retains its view. A fresh reader gets the replacement without waiting for the old snapshot to finish.

::::exercise{id="build-transactions-acid-mvcc-mvcc-simulator-lab-mjs-7" type="predict-output" title="Predict the reclamation boundary"}

Continue `mvcc-simulator-lab.mjs` at the current insertion point. Call vacuum while both readers are active, finish the readers and call vacuum again. Predict which pass removes the old version and compare the reported remaining counts.

:::hint
Look at the oldest active transaction on each pass.
:::

:::hint
Commit both reader objects using db.commit before the second call.
:::

:::solution
```js part=build-transactions-acid-mvcc-mvcc-simulator-lab-mjs
// VACUUM while txReader (xid 101) is still open CANNOT reclaim Draft v1!
console.log('6. VACUUM while xid 101 is still open:', db.vacuum());

// Close both readers, then VACUUM reclaims the dead Draft v1 tuple
db.commit(txReader);
db.commit(txNewReader);
console.log('7. VACUUM after all old snapshots close:', db.vacuum());
console.log('8. Physical heap tuples remaining:', db.heap);
```

The first pass retains the old version because an older reader can see it. The second can remove it in this schedule. Compare removed and remaining separately to avoid confusing logical deletion with physical reclamation.
:::
::::

::::complete-implementation{id="build-transactions-acid-mvcc-mvcc-simulator-lab-mjs" file="mvcc-simulator-lab.mjs" title="mvcc-simulator-lab.mjs" assembled="true"}
```js
class MvccEngine {
  constructor() {
    this.nextXid = 100;
    this.txStatus = new Map(); // xid -> 'IN_PROGRESS' | 'COMMITTED' | 'ABORTED'
    this.activeTx = new Set();
    this.heap = []; // Array of tuple versions: { id, title, xmin, xmax }
  }

  begin() {
    const xid = this.nextXid++;
    // Snapshot captures all currently active xids + high-water mark nextXid
    const snapshot = {
      ownerXid: xid,
      xmaxLimit: this.nextXid,
      inProgressAtStart: new Set(this.activeTx),
    };
    this.txStatus.set(xid, 'IN_PROGRESS');
    this.activeTx.add(xid);
    return { xid, snapshot };
  }
  commit(tx) {
    this.txStatus.set(tx.xid, 'COMMITTED');
    this.activeTx.delete(tx.xid);
  }

  rollback(tx) {
    this.txStatus.set(tx.xid, 'ABORTED');
    this.activeTx.delete(tx.xid);
  }

  isXidVisible(xid, snapshot) {
    if (xid === 0) return false;
    if (xid === snapshot.ownerXid) return true; // A transaction always sees its own writes
    if (this.txStatus.get(xid) !== 'COMMITTED') return false;
    if (xid >= snapshot.xmaxLimit) return false;
    if (snapshot.inProgressAtStart.has(xid)) return false;
    return true;
  }
  isTupleVisible(tuple, snapshot) {
    const createdVisible = this.isXidVisible(tuple.xmin, snapshot);
    if (!createdVisible) return false;
    if (tuple.xmax === 0) return true;
    // Tuple is visible if the deleting/updating transaction is NOT visible to our snapshot
    const deletedVisible = this.isXidVisible(tuple.xmax, snapshot);
    return !deletedVisible;
  }
  insert(tx, id, title) {
    this.heap.push({ id, title, xmin: tx.xid, xmax: 0 });
  }

  update(tx, id, newTitle) {
    const liveTuple = this.heap.find(
      (t) => t.id === id && this.isTupleVisible(t, tx.snapshot),
    );
    if (!liveTuple) throw new Error(`Row ${id} not found`);
    liveTuple.xmax = tx.xid;
    this.heap.push({ id, title: newTitle, xmin: tx.xid, xmax: 0 });
  }

  selectAll(tx) {
    return this.heap
      .filter((t) => this.isTupleVisible(t, tx.snapshot))
      .map(({ id, title, xmin, xmax }) => ({ id, title, xmin, xmax }));
  }
  vacuum() {
    // Oldest active xid horizon: cannot remove tuples still needed by active snapshots
    const oldestActiveXid =
      this.activeTx.size > 0 ? Math.min(...this.activeTx) : this.nextXid;

    const before = this.heap.length;
    this.heap = this.heap.filter((t) => {
      if (this.txStatus.get(t.xmin) === 'ABORTED') return false; // Aborted insert -> dead
      if (t.xmax !== 0 && this.txStatus.get(t.xmax) === 'COMMITTED' && t.xmax < oldestActiveXid) {
        return false; // Expired before oldest active snapshot -> dead
      }
      return true;
    });
    return { removed: before - this.heap.length, remaining: this.heap.length, oldestActiveXid };
  }
}
const db = new MvccEngine();

// Seed committed row (xid 100)
const txSeed = db.begin();
db.insert(txSeed, 'doc_1', 'Draft v1');
db.commit(txSeed);

// Long-running reader starts (xid 101)
const txReader = db.begin();
console.log('1. Reader (xid 101) initial view:', db.selectAll(txReader));

// Writer updates doc_1 (xid 102) but has NOT committed yet
const txWriter = db.begin();
db.update(txWriter, 'doc_1', 'Final v2');
console.log('2. Writer (xid 102) own uncommitted view:', db.selectAll(txWriter));
console.log('3. Reader (xid 101) while writer is uncommitted:', db.selectAll(txReader));

// Writer commits
db.commit(txWriter);

// Brand-new reader (xid 103) sees Final v2; old reader (xid 101) STILL sees Draft v1
const txNewReader = db.begin();
console.log('4. New Reader (xid 103) after commit:', db.selectAll(txNewReader));
console.log('5. Old Reader (xid 101) still isolated:', db.selectAll(txReader));
// VACUUM while txReader (xid 101) is still open CANNOT reclaim Draft v1!
console.log('6. VACUUM while xid 101 is still open:', db.vacuum());

// Close both readers, then VACUUM reclaims the dead Draft v1 tuple
db.commit(txReader);
db.commit(txNewReader);
console.log('7. VACUUM after all old snapshots close:', db.vacuum());
console.log('8. Physical heap tuples remaining:', db.heap);
```
::::

### Expected Output

```text
1. Reader (xid 101) initial view: [ { id: 'doc_1', title: 'Draft v1', xmin: 100, xmax: 0 } ]
2. Writer (xid 102) own uncommitted view: [ { id: 'doc_1', title: 'Final v2', xmin: 102, xmax: 0 } ]
3. Reader (xid 101) while writer is uncommitted: [ { id: 'doc_1', title: 'Draft v1', xmin: 100, xmax: 102 } ]
4. New Reader (xid 103) after commit: [ { id: 'doc_1', title: 'Final v2', xmin: 102, xmax: 0 } ]
5. Old Reader (xid 101) still isolated: [ { id: 'doc_1', title: 'Draft v1', xmin: 100, xmax: 102 } ]
6. VACUUM while xid 101 is still open: { removed: 0, remaining: 2, oldestActiveXid: 101 }
7. VACUUM after all old snapshots close: { removed: 1, remaining: 1, oldestActiveXid: 104 }
8. Physical heap tuples remaining: [ { id: 'doc_1', title: 'Final v2', xmin: 102, xmax: 0 } ]
```

Inspect step 6 vs step 7 carefully: while `xid 101` remained open, `VACUUM` removed **0** dead tuples because `xid 101` still needed `Draft v1`! The moment `xid 101` closed, `VACUUM` reclaimed the dead tuple cleanly.

---

## Common Mistakes and Production Failure Scenarios

1. **Holding a transaction open while performing external network I/O.** Never run `BEGIN`, then upload a file to S3 or call Stripe's HTTP API, then `COMMIT`. If S3 stalls for 15 seconds, you hold a PostgreSQL connection, hold row locks, and pin the MVCC `VACUUM` horizon for 15 seconds. Keep transactions **short and strictly database-local**.
2. **Expecting `SELECT count(*)` to be O(1) instant.** Because every concurrent transaction has its own MVCC snapshot, PostgreSQL cannot maintain a single global row count header for a table—different transactions may legitimately see different counts at the exact same millisecond! `SELECT count(*)` must scan the table or an index visibility map.
3. **Leaving transactions `idle in transaction`.** If your application calls `BEGIN`, hits a JavaScript exception, and forgets to call `ROLLBACK` before returning the client to the pool (or leaks the client), that stuck session blocks `autovacuum` across the entire database. Always manage transactions with a `try / catch / finally` helper (Lesson 32 and Lesson 35).
4. **Updating unchanged rows needlessly.** Running `UPDATE documents SET title = $1` when the value did not change still writes a brand-new dead tuple version, generates WAL, and triggers `VACUUM` work. Add `AND title IS DISTINCT FROM $1` when appropriate.

---

## Exercises and Knowledge Checks

1. **Inspecting Hidden System Columns (When PG is Running):** In PostgreSQL, every table exposes `ctid`, `xmin`, and `xmax` as selectable system columns (`SELECT ctid, xmin, xmax, id, title FROM documents;`). Predict what happens to `ctid` and `xmin` after running an `UPDATE` on a row.
   *Verifiable outcome:* Both `ctid` (physical slot `(page, offset)`) and `xmin` (creating transaction ID) change to new values, proving PostgreSQL wrote a brand-new tuple version rather than overwriting in place.
2. **Rollback Cost Analysis:** Why does rolling back a 500,000-row `UPDATE` take milliseconds in PostgreSQL, whereas some other databases (like MySQL InnoDB with undo logs) can take minutes to roll back?
   *Verifiable outcome:* PostgreSQL merely records the transaction ID as `ABORTED` in `pg_xact`. The 500,000 new tuple versions become instantly invisible to all transactions and are cleaned up asynchronously later by `autovacuum`.
3. **Bloat Scenario:** Your team runs a background worker that updates a `heartbeat_at` column on a single 10-row `workers` table 100 times per second, while an analytics script holds a read transaction open for 4 hours. What happens to that 10-row table over those 4 hours?
   *Verifiable outcome:* $100 \times 3600 \times 4 = 1{,}440{,}000$ dead tuple versions accumulate because `autovacuum` cannot reclaim tuples newer than the 4-hour-old snapshot—turning a 1 KB table into hundreds of megabytes of dead bloat!

---

## References and Further Reading

- [PostgreSQL Documentation: Chapter 13 — Concurrency Control (MVCC)](https://www.postgresql.org/docs/current/mvcc.html)
- [PostgreSQL Documentation: Routine Vacuuming & Autovacuum](https://www.postgresql.org/docs/current/routine-vacuuming.html)
- [CMU 15-445: Multi-Version Concurrency Control](https://15445.courses.cs.cmu.edu/)
- [The Internals of PostgreSQL: Chapter 5 — Concurrency Control](https://www.interdb.jp/pg/pgsql05.html)
