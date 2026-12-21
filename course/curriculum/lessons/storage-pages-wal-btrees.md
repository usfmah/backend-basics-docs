## Prerequisites and Learning Objectives

Before starting this lesson, review [Memory, Persistence, and How File Systems Work](/lesson/memory-persistence-filesystems) and [Relationships, Integrity Constraints, and Normalization](/lesson/constraints-relationships-normalization).

By the end of this lesson, you will be able to:

- Explain how PostgreSQL stores rows inside fixed **8 KB heap pages** using page headers, line pointers, and tuple headers.
- Trace how the **shared buffer pool** (`shared_buffers`) and **Write-Ahead Logging (WAL)** deliver both high throughput and crash-safe durability (`fsync`).
- Draw and traverse a **B-tree index**, explaining why B-trees are wide and shallow (3–4 levels for tens of millions of rows) and what happens during a **page split**.
- Apply the **leftmost-prefix rule** to design composite indexes (such as DocuFlow's `(workspace_id, updated_at DESC, id)` feed index).
- Evaluate **covering indexes (`INCLUDE`)**, **partial indexes (`WHERE`)**, and the write-amplification cost of adding too many indexes.

---

## The Motivating Engineering Problem: Disk Physics and O(N) Scans

As you learned in [Memory, Persistence, and How File Systems Work](/lesson/memory-persistence-filesystems), reading from RAM takes ~100 nanoseconds, whereas reading from an NVMe SSD takes ~50–100 microseconds (500–1,000x slower) and spinning disks take ~5–10 milliseconds (50,000x slower). Furthermore, operating systems and disks transfer data in fixed blocks (typically 4 KB or 8 KB), never individual bytes.

Suppose DocuFlow's `documents` table grows to 5,000,000 rows (~2 GB on disk). Without an index, executing:

```sql
SELECT id, title FROM documents WHERE workspace_id = 'ws_acme' AND id = 'doc_98213';
```

forces PostgreSQL to read **every single 8 KB page** of that 2 GB table (~262,144 pages) from disk into memory, inspect every row, and discard 4,999,999 of them. That is an **O(N) sequential scan** taking seconds per request.

At the same time, writing directly to random 8 KB pages on disk on every `INSERT` or `UPDATE` would be both slow (random I/O) and fragile (a power failure mid-write would corrupt table and index structures).

PostgreSQL solves both problems using three coordinated subsystems: **slotted 8 KB heap pages**, **Write-Ahead Logging + a buffer pool**, and **B-tree indexes**.

---

## Inside a PostgreSQL 8 KB Heap Page

A table in PostgreSQL is stored on disk as one or more files (split into 1 GB segments) divided into fixed-size **8,192-byte (8 KB) pages** (also called blocks).

```mermaid
flowchart TD
    Page["8 KB Heap Page (8,192 bytes)"] --> Header["Page Header (24 bytes: LSN, lower, upper, checksum)"]
    Page --> Pointers["ItemId Line Pointers (4 bytes each, grow downward)"]
    Page --> Free["Free Space (Shrinks from both ends)"]
    Page --> Tuples["Heap Tuples / Rows (23+ byte header + data, grow upward)"]
```

Look closely at how this **slotted page** layout works:

1. **Page Header (24 bytes):** Stores metadata including the **LSN** (Log Sequence Number of the last WAL record modifying this page), offsets marking the start and end of free space (`pd_lower`, `pd_upper`), and optional page checksums to detect silent disk corruption.
2. **Line Pointers (`ItemIdData`, 4 bytes each):** An array starting right after the header and growing **downward**. Entry #1 points to the byte offset of tuple #1 inside the page.
3. **Tuple Storage (Rows):** Actual row payloads are packed starting from the **bottom** of the page (byte 8,192) and grow **upward**.
4. **Why the indirection via line pointers?** Every index entry points to a row's physical location called a **CTID** (Current Tuple ID), written as `(page_number, line_pointer_index)`—for example `(42, 7)`. Because indexes reference slot `#7` rather than a raw byte offset, PostgreSQL can compact and defragment tuples inside page `42` without updating a single index!
5. **Tuple Header (~23 bytes per row):** Every single row carries metadata including `t_xmin` (transaction ID that created this row version) and `t_xmax` (transaction ID that deleted or updated it). Those two fields are the foundation of PostgreSQL MVCC, which we explore in [Transactions, ACID Guarantees, and MVCC Internals](/lesson/transactions-acid-mvcc).
6. **Large Columns (TOAST):** What if a document's `extracted_text` is 500 KB, far larger than an 8 KB page? PostgreSQL automatically compresses and moves oversized column values into a hidden side table called **TOAST** (*The Oversized-Attribute Storage Technique*), leaving a tiny 18-byte pointer in the main heap page. That keeps main table scans fast when you do not select `extracted_text`.

---

## The Buffer Pool and Write-Ahead Logging (WAL)

When a query reads or modifies a page, PostgreSQL never edits the table file on disk directly.

```mermaid
sequenceDiagram
    participant Client as "Backend Query"
    participant Buf as "shared_buffers (RAM)"
    participant WAL as "WAL Log (Sequential Append + fsync)"
    participant Heap as "Heap/Index Files (Random Disk Pages)"

    Client->>Buf: "UPDATE documents SET status = 'QUEUED' WHERE id = 'doc_1'"
    Buf->>Buf: "Modify 8 KB page in RAM (mark page dirty)"
    Buf->>WAL: "Append compact redo record (LSN 0/1A4F200)"
    WAL->>WAL: "fsync() WAL segment to durable disk"
    WAL-->>Client: "COMMIT acknowledged (Durable!)"
    Note over Buf,Heap: "Later (background writer / checkpoint)"
    Buf->>Heap: "Flush dirty 8 KB pages to table files on disk"
```

### Why Write-Ahead Logging Works

The **Write-Ahead Logging (WAL)** rule is one of the most important invariants in systems engineering:

> **The WAL Rule:** A modified data page in `shared_buffers` must **never** be written to its heap/index file on disk until the corresponding WAL record describing that modification has been flushed (`fsync`) to disk, AND a transaction is **never** acknowledged as `COMMIT`ted until its commit WAL record is safely `fsync`ed.

This gives PostgreSQL two huge advantages at once:
1. **Sequential I/O on the critical path:** Updating 10 rows scattered across 10 different heap pages and 3 indexes would require 13+ random disk writes. With WAL, PostgreSQL appends a few hundred bytes **sequentially** to the end of the active WAL file and calls `fsync()` once. Sequential writes are orders of magnitude faster than random writes.
2. **Automatic crash recovery:** Suppose power fails 2 seconds after `COMMIT`, before the dirty heap pages were flushed to disk. When PostgreSQL restarts, it finds the last completed **checkpoint** (a known point where all prior dirty pages were safely on disk) and replays every committed WAL record after that checkpoint. Committed transactions are restored; uncommitted transactions are ignored. Zero data is lost, and zero half-written pages corrupt the database.

---

## B-Tree Indexes from First Principles

To avoid scanning millions of heap pages, PostgreSQL's default index structure is a **Lehman-Yao B+-Tree** (commonly referred to simply as a **B-tree**).

Unlike a binary search tree (where each node holds 1 key and 2 children, leading to tall trees with ~23 disk reads for 8 million rows), a PostgreSQL B-tree node is an **8 KB page** holding **hundreds of sorted keys and child pointers**.

```mermaid
flowchart TD
    Root["Root Page (Level 2): keys ws_m"] --> Int1["Internal Page A (Level 1): ws_d, ws_h"]
    Root --> Int2["Internal Page B (Level 1): ws_q, ws_u"]
    Int1 --> Leaf1["Leaf Page 1: ws_acme..ws_c -> CTIDs"]
    Int1 --> Leaf2["Leaf Page 2: ws_d..ws_g -> CTIDs"]
    Int2 --> Leaf3["Leaf Page 3: ws_m..ws_p -> CTIDs"]
    Int2 --> Leaf4["Leaf Page 4: ws_q..ws_z -> CTIDs"]
    Leaf1 <--> Leaf2
    Leaf2 <--> Leaf3
    Leaf3 <--> Leaf4
```

### Why B-Trees Are So Fast: Fan-Out Math

Suppose each 8 KB B-tree internal page stores ~300 keys and child pointers (a **fan-out** of 300):
- **Height 1 (Root only):** 300 entries
- **Height 2:** $300^2 = 90,000$ entries
- **Height 3:** $300^3 = 27,000,000$ entries
- **Height 4:** $300^4 = 8,100,000,000$ entries

Finding a single document among **27 million rows** requires traversing just **3 B-tree pages** (root -> internal -> leaf) plus 1 heap page fetch—and the root and top internal pages are almost always already hot in `shared_buffers` RAM!

Because all **leaf pages are doubly linked** in sorted key order, B-trees accelerate not only exact equality (`=`), but also:
- Range queries (`<`, `<=`, `>`, `>=`, `BETWEEN`)
- Sorted reads (`ORDER BY`) without an explicit in-memory sort step
- Prefix text matches (`title LIKE 'Q4%'`, when using `text_pattern_ops` or C collation)

### Page Splits and Why Random UUIDs Hurt Write Throughput

What happens when you insert a new key into a B-tree leaf page that is already full? PostgreSQL performs a **page split**: it allocates a new 8 KB leaf page, moves half the keys to the new page, updates sibling pointers, and inserts a new separator key into the parent internal page.

- **Monotonically increasing keys** (like timestamps or UUIDv7 / `bigint` identity keys) always append to the rightmost leaf page. Pages stay nearly 90%+ full and cache locality is excellent.
- **Purely random keys** (like UUIDv4) scatter inserts across the entire leaf layer. Every leaf page sits around ~69% average occupancy, page splits happen across the whole tree, and more index pages must stay resident in `shared_buffers` to avoid disk reads. (Note: For moderate scale or external URLs, random UUIDs are still completely fine for security/unpredictability, and DocuFlow's feed index leads with `workspace_id, updated_at DESC, id`, which clusters writes per workspace by timestamp!)

---

## Composite Indexes and the Leftmost-Prefix Rule

A **composite (multi-column) index** sorts entries by the first column, breaks ties by the second column, and breaks remaining ties by the third column—just like a phone book sorted by `(last_name, first_name)`.

Consider DocuFlow's feed index from our canonical schema:

```sql
CREATE INDEX idx_documents_workspace_feed
  ON documents (workspace_id, updated_at DESC, id);
```

Think of the sorted leaf entries as tuples:

```text
('ws_acme', '2026-05-10 14:30:00Z', 'doc_09') -> CTID (12, 4)
('ws_acme', '2026-05-10 14:25:00Z', 'doc_03') -> CTID (8, 11)
('ws_acme', '2026-05-09 09:00:00Z', 'doc_01') -> CTID (2, 1)
('ws_beta', '2026-05-11 08:00:00Z', 'doc_14') -> CTID (19, 2)
```

### The Leftmost-Prefix Rule

A B-tree index on `(A, B, C)` can directly serve queries filtering or ordering on:
- `(A)` -> **YES** (`WHERE workspace_id = 'ws_acme'`)
- `(A, B)` -> **YES** (`WHERE workspace_id = 'ws_acme' ORDER BY updated_at DESC`)
- `(A, B, C)` -> **YES** (`WHERE workspace_id = 'ws_acme' ORDER BY updated_at DESC, id ASC`)
- `(B)` alone -> **NO** (`WHERE updated_at > now() - interval '1 day'` cannot jump to a contiguous leaf range because `updated_at` values are scattered inside every `workspace_id` bucket!)
- `(C)` alone -> **NO** (`WHERE id = 'doc_09'` uses the primary key index on `id`, not this composite index.)

### The Equality-First Rule (ESR: Equality, Sort, Range)

When ordering columns in a composite index, place **equality (`=`) columns first**, followed by **sort (`ORDER BY`) or range (`>`, `<`, `BETWEEN`) columns**:

- **Good:** `(workspace_id, updated_at DESC, id)` for `WHERE workspace_id = $1 ORDER BY updated_at DESC, id LIMIT 20`. PostgreSQL jumps straight to `'ws_acme'` and reads the first 20 leaf entries in pre-sorted order—zero sorting required!
- **Bad:** `(updated_at DESC, workspace_id)` for the same query. Within the most recent timestamps across 10,000 workspaces, rows for `'ws_acme'` are scattered everywhere, forcing PostgreSQL to scan thousands of unrelated workspace rows.

### Covering Indexes (`INCLUDE`) and Partial Indexes (`WHERE`)

1. **Covering Index (`INCLUDE`):** Normally, an Index Scan finds matching CTIDs in the B-tree leaf and then fetches each row from the heap table to read non-indexed columns like `title` and `status`. If you attach extra payload columns using `INCLUDE`:
   ```sql
   CREATE INDEX idx_docs_feed_covering
     ON documents (workspace_id, updated_at DESC, id)
     INCLUDE (title, status);
   ```
   PostgreSQL can satisfy `SELECT id, title, status FROM documents WHERE workspace_id = $1 ORDER BY updated_at DESC, id LIMIT 20` using an **Index-Only Scan**—never touching the heap pages at all (assuming the page's visibility map bit is set by `VACUUM`).
2. **Partial Index (`WHERE`):** Suppose 99.5% of documents are `INDEXED`, and a background worker polls only the 0.5% that are `QUEUED` or `PROCESSING`. Indexing all 5 million rows wastes gigabytes of RAM. A **partial index** indexes only the small active subset:
   ```sql
   CREATE INDEX idx_documents_runnable
     ON documents (next_run_at)
     WHERE status IN ('QUEUED', 'PROCESSING');
   ```
   This index stays tiny (kilobytes instead of gigabytes), stays permanently hot in RAM, and adds zero maintenance overhead when updating `INDEXED` rows.

### The Cost of Indexes: Write Amplification

Indexes are **not free**. Every index on a table must be updated whenever a row is inserted, deleted, or has an indexed column updated (and every index modification writes additional WAL bytes and consumes `shared_buffers` memory). A table with 15 overlapping indexes can slow write throughput by 5x–10x. Create indexes intentionally for actual query patterns, and verify them with `EXPLAIN` (next lesson).

---

## Executable Local Experiment: Measuring O(N) Table Scan vs O(log N) B-Tree Search

Let's write a standalone Node.js benchmark that simulates a 200,000-row table packed into 8 KB pages versus a sorted B-tree index (fan-out 128) and measures both **pages touched** and **elapsed microseconds**.

- **Filename:** `btree-vs-heap-lab.mjs`
- **Dependencies:** Node.js 24 built-ins only (`node:perf_hooks`)
- **Command:** `node btree-vs-heap-lab.mjs`

**Assembly guide for `btree-vs-heap-lab.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Assign each mock row a heap location and a lookup key.**

```js part=build-storage-pages-wal-btrees-btree-vs-heap-lab-mjs
import { performance } from 'node:perf_hooks';

const TOTAL_ROWS = 200_000;
const ROWS_PER_HEAP_PAGE = 40; // ~200 bytes/row inside an 8 KB heap page
const BTREE_FANOUT = 128;

// Build heap pages: array of pages, each containing up to 40 rows
const heapPages = [];
const allKeys = [];

for (let i = 0; i < TOTAL_ROWS; i += 1) {
  const workspaceId = `ws_${String(i % 500).padStart(4, '0')}`;
  const docId = `doc_${String(i).padStart(7, '0')}`;
  const key = `${workspaceId}|${docId}`;
  const pageIdx = Math.floor(i / ROWS_PER_HEAP_PAGE);
  if (!heapPages[pageIdx]) heapPages[pageIdx] = [];
  const slotIdx = heapPages[pageIdx].length;

  heapPages[pageIdx].push({ key, workspaceId, docId, title: `Document ${i}` });
  allKeys.push({ key, ctid: [pageIdx, slotIdx] });
}
```

Inspect the first entry after a page boundary. A location identifies a page and slot. The counters model logical visits, so they cannot tell whether a physical disk was involved.

**2 · Pack sorted entries into leaves and summarize child ranges up to one root.**

```js part=build-storage-pages-wal-btrees-btree-vs-heap-lab-mjs
// Build a bottom-up static B+-Tree (leaf pages + internal levels)
allKeys.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

function buildBTree(sortedEntries, fanout) {
  let level = [];
  for (let i = 0; i < sortedEntries.length; i += fanout) {
    level.push({ isLeaf: true, entries: sortedEntries.slice(i, i + fanout) });
  }
  let height = 1;
  while (level.length > 1) {
    const parents = [];
    for (let i = 0; i < level.length; i += fanout) {
      const children = level.slice(i, i + fanout);
      const maxKeys = children.map((child) =>
        child.isLeaf
          ? child.entries[child.entries.length - 1].key
          : child.maxKeys[child.maxKeys.length - 1],
      );
      parents.push({ isLeaf: false, children, maxKeys });
    }
    level = parents;
    height += 1;
  }
  return { root: level[0], height };
}
```

Each separator is its child’s maximum. Check the last partial group. Dropping that group would make the greatest keys unreachable. A fanout above one is necessary for termination.

::::exercise{id="build-storage-pages-wal-btrees-btree-vs-heap-lab-mjs-3" type="your-turn" title="Count a sequential lookup"}

Continue `btree-vs-heap-lab.mjs` at the current insertion point. Implement seqScan(targetKey) over heapPages, returning row and pagesRead. Stop on equality and report null after a complete miss.

:::hint
Count each page once before visiting its rows.
:::

:::hint
Use nested loops with an early return. Keep the count for the missing-key path.
:::

:::solution
```js part=build-storage-pages-wal-btrees-btree-vs-heap-lab-mjs
function seqScan(targetKey) {
  let pagesRead = 0;
  for (const page of heapPages) {
    pagesRead += 1;
    for (const row of page) {
      if (row.key === targetKey) return { row, pagesRead };
    }
  }
  return { row: null, pagesRead };
}
```

Look up the first key and a missing one. The first visits one page, the second every page. Counting rows instead would exaggerate the cost of a sequential scan.
:::
::::

**4 · Choose the first child whose upper bound can contain the requested key.**

```js part=build-storage-pages-wal-btrees-btree-vs-heap-lab-mjs
function btreeLookup(tree, targetKey) {
  let node = tree.root;
  let pagesRead = 0;

  while (!node.isLeaf) {
    pagesRead += 1;
    // Binary search separator keys inside this 8 KB internal page
    let lo = 0;
    let hi = node.maxKeys.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (node.maxKeys[mid] < targetKey) lo = mid + 1;
      else hi = mid;
    }
    node = node.children[lo];
  }
```

Equality goes left at a separator. Trace a target exactly equal to a child maximum. Moving right would lose a valid boundary key.

::::exercise{id="build-storage-pages-wal-btrees-btree-vs-heap-lab-mjs-5" type="your-turn" title="Finish a leaf lookup"}

Continue `btree-vs-heap-lab.mjs` at the current insertion point. Binary search node.entries for targetKey. Count the leaf, then fetch heapPages using entry.ctid only on a hit. Return the same shape as seqScan and close the function.

:::hint
Each entry has key and ctid. The location contains page and slot indices.
:::

:::hint
Advance past the midpoint after a mismatch. Count a second visit only when dereferencing the location.
:::

:::solution
```js part=build-storage-pages-wal-btrees-btree-vs-heap-lab-mjs
  // Search leaf page
  pagesRead += 1;
  let lo = 0;
  let hi = node.entries.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const entry = node.entries[mid];
    if (entry.key === targetKey) {
      // Fetch the single heap page using the CTID
      pagesRead += 1;
      const [pageIdx, slotIdx] = entry.ctid;
      return { row: heapPages[pageIdx][slotIdx], pagesRead };
    }
    if (entry.key < targetKey) lo = mid + 1;
    else hi = mid - 1;
  }
  return { row: null, pagesRead };
}
```

Compare both functions on the greatest key and on a miss. A miss still visits the leaf but saves the heap lookup. A covering entry could save that lookup even on success at a storage cost.
:::
::::

**6 · Compare logical work on identical input.**

```js part=build-storage-pages-wal-btrees-btree-vs-heap-lab-mjs
const tree = buildBTree(allKeys, BTREE_FANOUT);
const targetKey = 'ws_0412|doc_0189412';

const t0 = performance.now();
const seq = seqScan(targetKey);
const t1 = performance.now();
const idx = btreeLookup(tree, targetKey);
const t2 = performance.now();

console.log(`Dataset: ${TOTAL_ROWS.toLocaleString()} rows across ${heapPages.length.toLocaleString()} heap pages`);
console.log(`B-Tree height: ${tree.height} levels (fan-out ${BTREE_FANOUT})`);
console.log(`Seq Scan    -> found=${seq.row?.docId}, pagesRead=${seq.pagesRead}, time=${(t1 - t0).toFixed(3)} ms`);
console.log(`B-Tree Scan -> found=${idx.row?.docId}, pagesRead=${idx.pagesRead}, time=${(t2 - t1).toFixed(3)} ms`);
console.log(`I/O Reduction: ${(seq.pagesRead / idx.pagesRead).toFixed(1)}x fewer pages touched`);
```

Record tree height and visits separately from timing. Construction is paid in advance. A faster single lookup cannot justify an index without considering maintenance.

::::complete-implementation{id="build-storage-pages-wal-btrees-btree-vs-heap-lab-mjs" file="btree-vs-heap-lab.mjs" title="btree-vs-heap-lab.mjs" assembled="true"}
```js
import { performance } from 'node:perf_hooks';

const TOTAL_ROWS = 200_000;
const ROWS_PER_HEAP_PAGE = 40; // ~200 bytes/row inside an 8 KB heap page
const BTREE_FANOUT = 128;

// Build heap pages: array of pages, each containing up to 40 rows
const heapPages = [];
const allKeys = [];

for (let i = 0; i < TOTAL_ROWS; i += 1) {
  const workspaceId = `ws_${String(i % 500).padStart(4, '0')}`;
  const docId = `doc_${String(i).padStart(7, '0')}`;
  const key = `${workspaceId}|${docId}`;
  const pageIdx = Math.floor(i / ROWS_PER_HEAP_PAGE);
  if (!heapPages[pageIdx]) heapPages[pageIdx] = [];
  const slotIdx = heapPages[pageIdx].length;

  heapPages[pageIdx].push({ key, workspaceId, docId, title: `Document ${i}` });
  allKeys.push({ key, ctid: [pageIdx, slotIdx] });
}
// Build a bottom-up static B+-Tree (leaf pages + internal levels)
allKeys.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

function buildBTree(sortedEntries, fanout) {
  let level = [];
  for (let i = 0; i < sortedEntries.length; i += fanout) {
    level.push({ isLeaf: true, entries: sortedEntries.slice(i, i + fanout) });
  }
  let height = 1;
  while (level.length > 1) {
    const parents = [];
    for (let i = 0; i < level.length; i += fanout) {
      const children = level.slice(i, i + fanout);
      const maxKeys = children.map((child) =>
        child.isLeaf
          ? child.entries[child.entries.length - 1].key
          : child.maxKeys[child.maxKeys.length - 1],
      );
      parents.push({ isLeaf: false, children, maxKeys });
    }
    level = parents;
    height += 1;
  }
  return { root: level[0], height };
}
function seqScan(targetKey) {
  let pagesRead = 0;
  for (const page of heapPages) {
    pagesRead += 1;
    for (const row of page) {
      if (row.key === targetKey) return { row, pagesRead };
    }
  }
  return { row: null, pagesRead };
}
function btreeLookup(tree, targetKey) {
  let node = tree.root;
  let pagesRead = 0;

  while (!node.isLeaf) {
    pagesRead += 1;
    // Binary search separator keys inside this 8 KB internal page
    let lo = 0;
    let hi = node.maxKeys.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (node.maxKeys[mid] < targetKey) lo = mid + 1;
      else hi = mid;
    }
    node = node.children[lo];
  }
  // Search leaf page
  pagesRead += 1;
  let lo = 0;
  let hi = node.entries.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const entry = node.entries[mid];
    if (entry.key === targetKey) {
      // Fetch the single heap page using the CTID
      pagesRead += 1;
      const [pageIdx, slotIdx] = entry.ctid;
      return { row: heapPages[pageIdx][slotIdx], pagesRead };
    }
    if (entry.key < targetKey) lo = mid + 1;
    else hi = mid - 1;
  }
  return { row: null, pagesRead };
}
const tree = buildBTree(allKeys, BTREE_FANOUT);
const targetKey = 'ws_0412|doc_0189412';

const t0 = performance.now();
const seq = seqScan(targetKey);
const t1 = performance.now();
const idx = btreeLookup(tree, targetKey);
const t2 = performance.now();

console.log(`Dataset: ${TOTAL_ROWS.toLocaleString()} rows across ${heapPages.length.toLocaleString()} heap pages`);
console.log(`B-Tree height: ${tree.height} levels (fan-out ${BTREE_FANOUT})`);
console.log(`Seq Scan    -> found=${seq.row?.docId}, pagesRead=${seq.pagesRead}, time=${(t1 - t0).toFixed(3)} ms`);
console.log(`B-Tree Scan -> found=${idx.row?.docId}, pagesRead=${idx.pagesRead}, time=${(t2 - t1).toFixed(3)} ms`);
console.log(`I/O Reduction: ${(seq.pagesRead / idx.pagesRead).toFixed(1)}x fewer pages touched`);
```
::::

### Expected Output

```text
Dataset: 200,000 rows across 5,000 heap pages
B-Tree height: 3 levels (fan-out 128)
Seq Scan    -> found=doc_0189412, pagesRead=4736, time=6.842 ms
B-Tree Scan -> found=doc_0189412, pagesRead=4, time=0.029 ms
I/O Reduction: 1184.0x fewer pages touched
```

Look at that page count: **4,736 heap pages** vs **4 pages** (3 B-tree levels + 1 heap page)—over **1,180x less I/O** on a 200,000-row table, and the gap widens linearly as your table grows into tens of millions of rows!

---

## Common Mistakes and Production Failure Scenarios

1. **Wrapping an indexed column in a function in `WHERE`.** If you have an index on `(workspace_id, title)` and query `WHERE workspace_id = $1 AND lower(title) = $2`, PostgreSQL **cannot** use the plain `title` index because the B-tree keys are not lowercased. You must create an expression index on `(workspace_id, lower(title))` so the query predicate matches the index expression verbatim.
2. **Creating redundant single-column indexes.** If you already have `INDEX (workspace_id, updated_at DESC, id)`, adding a separate `INDEX (workspace_id)` is pure waste: the composite index already satisfies leftmost-prefix lookups on `workspace_id`.
3. **Leading with low-selectivity booleans or wrong column order.** Putting `(status, workspace_id)` instead of `(workspace_id, status)` works poorly when 98% of rows have `status = 'INDEXED'`.
4. **Disabling `fsync` or `synchronous_commit` carelessly.** Turning `fsync = off` in PostgreSQL benchmarks makes writes look fast, but a single OS crash corrupts the entire data directory unrecoverably. Never disable `fsync` on any database whose data matters.
5. **Forgetting `LIKE '%term%'` cannot use a normal B-tree.** A B-tree sorts from the **left** of the string. `'report%'` is a contiguous range; `'%report%'` matches anywhere in the string and forces a sequential scan. Full-text and substring search require GIN/trigram indexes (covered in Module 8).

---

## Exercises and Knowledge Checks

1. **Leftmost-Prefix Drill:** You have an index `ON documents (workspace_id, status, updated_at DESC)`. For each query below, state whether this index can satisfy the filter/sort efficiently:
   - Query A: `WHERE workspace_id = 'ws_1' AND status = 'INDEXED' ORDER BY updated_at DESC`
   - Query B: `WHERE status = 'FAILED'`
   - Query C: `WHERE workspace_id = 'ws_1' ORDER BY updated_at DESC`
   *Verifiable outcome:* Query A: Full match (equality on prefix + pre-sorted order). Query B: Cannot use index efficiently (`workspace_id` omitted). Query C: Uses `workspace_id` equality to narrow rows, but must still sort or merge across multiple `status` buckets because `status` sits between `workspace_id` and `updated_at`.
2. **Fan-Out Calculation:** If a B-tree page holds 250 pointers per internal node and 200 entries per leaf page, what is the maximum number of rows a 3-level tree (root + 1 internal level + leaf level) can index?
   *Verifiable outcome:* $250 \times 250 \times 200 = 12,500,000$ rows—accessible in 3 page reads!
3. **Crash Recovery Trace:** A transaction executes `UPDATE documents SET title = 'Final' WHERE id = 'doc_1'` and receives `COMMIT` OK. Five milliseconds later, the server loses power before the dirty heap page is flushed to disk. Explain step by step why `'Final'` is NOT lost when PostgreSQL boots back up.
   *Verifiable outcome:* Before returning `COMMIT` OK, PostgreSQL appended the redo record and commit record to the WAL and called `fsync()`. On startup, recovery scans WAL forward from the last checkpoint LSN and replays the modification onto the heap page.

---

## References and Further Reading

- [CMU 15-445: Database Storage and B+Tree Indexes](https://15445.courses.cs.cmu.edu/)
- [PostgreSQL Documentation: Database Page Layout](https://www.postgresql.org/docs/current/storage-page-layout.html)
- [PostgreSQL Documentation: Write-Ahead Logging (WAL)](https://www.postgresql.org/docs/current/wal-intro.html)
- [PostgreSQL Documentation: Indexes and Partial/Covering Indexes](https://www.postgresql.org/docs/current/indexes.html)
- [Use The Index, Luke! — A Guide to Database Performance](https://use-the-index-luke.com/)
