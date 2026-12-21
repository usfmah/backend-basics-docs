## What We Are Building in This Lesson & Why

**Where We Left Off:** In [Lesson 44 — Practical](/lesson/44-practical), you scaled DocuFlow across multiple stateless API instances behind Nginx, and back in [Lesson 28 — Practical](/lesson/28-practical), you built a BullMQ background worker to process documents asynchronously.

Now that multiple requests and background workers can touch the same workspace at the exact same millisecond, two classic concurrency bugs show up—just like Sriniously demonstrated in [Lesson 45 — Concepts](/lesson/45-concepts):

1. **Race Conditions Across `await`:** Even though Node.js is single-threaded, two requests can both read `workspace.usedBytes = 0` before either writes! If a workspace has a 10 MB quota and two 8 MB uploads arrive at once, both pass the check and save 16 MB—breaking your quota! Similarly, two status updates (`PROCESSING -> INDEXED` and `PROCESSING -> FAILED`) can silently overwrite each other.
2. **Event-Loop Freezes:** If you hash a huge PDF buffer or run heavy text extraction directly on Node's main thread, the whole server freezes—even `GET /health/live` stalls!

Today, we will protect DocuFlow with three rock-solid concurrency tools:
1. **Pessimistic Row Locking (`SELECT ... FOR UPDATE`)** inside a PostgreSQL transaction so workspace quota checks are 100% atomic.
2. **Optimistic Locking (`@VersionColumn()`)** on `DocumentEntity` so concurrent status updates never silently overwrite each other.
3. **CPU Worker Isolation (`node:worker_threads`)** so heavy SHA-256 hashing and text extraction run on a separate CPU core, keeping your API fast and responsive.

---

## Plain-English Primer: Transactions, Locking & Worker Threads

If you have never used database locks or Node worker threads before, here is the simple mental model for all four tools you'll use today:

1. **PostgreSQL Transaction (`dataSource.transaction(...)`):** Wraps several SQL statements into an **all-or-nothing** bundle. If anything throws an error halfway through, PostgreSQL automatically undoes every earlier change—so you never end up charging a workspace's quota for a document that failed to save.
2. **Pessimistic Write Lock (`lock: { mode: 'pessimistic_write' }`):** Think of this like a **single-person coffee shop bathroom key**. When Request 1 runs `SELECT * FROM workspaces WHERE id = $1 FOR UPDATE`, PostgreSQL hands it the key to that workspace row. If Request 2 arrives for the *same* workspace, it **waits politely in line** until Request 1 commits and hands the key back—then Request 2 sees the fresh, updated `usedBytes`! (Other workspaces aren't blocked at all because each row has its own key.)
3. **Optimistic Locking (`@VersionColumn()`):** Instead of locking the row up front, we add a `version` number (`1`, `2`, `3`...) to every document. When updating a document's status, we say: *"Update this row **only if** `version` is still `1`, and bump it to `2`."* If someone else already bumped it to `2`, zero rows match, and we return `409 Conflict` instead of silently clobbering their work.
4. **Node.js `worker_threads`:** Node's main event loop is like a super-fast receptionist who answers phones and hands out forms—great at I/O, terrible if you ask them to count every word in a 500-page book while the phone rings. `worker_threads` lets you hand that heavy CPU work to a helper in the back room on another CPU core, who messages you back when done!

> [!TIP]
> **Read the Official Docs (5–10 minutes):**
> - [TypeORM — Transactions](https://typeorm.io/transactions)
> - [PostgreSQL Docs — Explicit Locking (`FOR UPDATE`)](https://www.postgresql.org/docs/current/explicit-locking.html)
> - [TypeORM — `@VersionColumn()`](https://typeorm.io/decorator-reference#versioncolumn)
> - [Node.js Docs — `worker_threads`](https://nodejs.org/api/worker_threads.html)

---

## Requirements & Expected Behavior

1. **Atomic Workspace Quota Reservation (Pessimistic Lock):**
   - `WorkspaceEntity` tracks `planQuotaBytes` (default 100 MB) and `usedBytes` (default `0`).
   - Creating a document locks the workspace row with `pessimistic_write` inside a transaction, checks `usedBytes + sizeBytes <= planQuotaBytes`, updates `usedBytes`, and inserts the document atomically.
   - Firing 5–10 simultaneous requests that exceed quota must accept **only** what fits and reject the rest with `403 Forbidden`—`usedBytes` must **never** exceed `planQuotaBytes`.
2. **Safe Document Status Transitions (Optimistic Lock):**
   - `DocumentEntity` includes `@VersionColumn() version: number`.
   - Updating status requires `expectedVersion` and fails with `409 Conflict` if another writer already changed the row.
3. **Event-Loop Protection (`worker_threads`):**
   - `CpuComputeService` runs SHA-256 checksumming and text word-counting inside a `node:worker_threads` worker.
   - Even while heavy compute jobs run in parallel, `GET /health/live` stays `< 15 ms`.

---

## Step-by-Step Implementation Guidance

### Step 1 — Add Quota Columns & `@VersionColumn()` via a Migration

Add the quota fields to `src/workspaces/entities/workspace.entity.ts` and `@VersionColumn()` to `src/documents/entities/document.entity.ts`:

```typescript
// src/workspaces/entities/workspace.entity.ts (excerpt)
@Column({ type: 'bigint', default: 0 })
usedBytes: string; // Postgres bigint comes back as a string in node-pg (safe for BigInt!)

@Column({ type: 'bigint', default: 104_857_600 }) // 100 MB default
planQuotaBytes: string;
```

```typescript
// src/documents/entities/document.entity.ts (excerpt)
import { VersionColumn } from 'typeorm';

@VersionColumn()
version: number;
```

Generate and run your TypeORM migration:

```bash
npm run migration:generate -- src/migrations/AddQuotaAndVersion
npm run migration:run
```

### Step 2 — Worked Example (Line-by-Line): Atomic Quota Check with `pessimistic_write`

Let's walk through `createDocumentWithQuota` in `src/documents/documents.service.ts` completely so you see how TypeORM transactions and row locks fit together:

```typescript
// src/documents/documents.service.ts
async createDocumentWithQuota(
  workspaceId: string,
  dto: CreateDocumentDto,
): Promise<DocumentEntity> {
  return this.dataSource.transaction(async (manager) => {
    // 1. Lock ONLY this workspace row (SELECT ... FOR UPDATE) until the transaction ends
    const workspace = await manager.findOne(WorkspaceEntity, {
      where: { id: workspaceId },
      lock: { mode: 'pessimistic_write' },
    });

    if (!workspace) {
      throw new NotFoundException('Workspace not found');
    }

    // 2. Use BigInt so large byte totals never lose precision
    const used = BigInt(workspace.usedBytes);
    const quota = BigInt(workspace.planQuotaBytes);
    const incoming = BigInt(dto.sizeBytes);

    // 3. Safe check-then-act: no other request can edit this workspace row right now
    if (used + incoming > quota) {
      throw new ForbiddenException('Workspace storage quota exceeded');
    }

    // 4. Save the new usedBytes and insert the document in the SAME transaction
    workspace.usedBytes = (used + incoming).toString();
    await manager.save(WorkspaceEntity, workspace);

    const doc = manager.create(DocumentEntity, {
      workspaceId,
      title: dto.title,
      mimeType: dto.mimeType,
      sizeBytes: dto.sizeBytes,
      status: 'PENDING_UPLOAD',
    });

    return manager.save(DocumentEntity, doc);
  });
}
```

**Line-by-line walkthrough of why this kills the race condition:**
- **`this.dataSource.transaction(async (manager) => ...)`:** Notice we use `manager` (not `this.workspaceRepo`) for every query inside the callback! Using `manager` guarantees every query runs on the **exact same database connection and transaction**.
- **`lock: { mode: 'pessimistic_write' }`:** Appends `FOR UPDATE` to the `SELECT`. If two 8 MB uploads arrive at once for a 10 MB workspace, PostgreSQL forces Request 2 to wait until Request 1 commits:

```mermaid
sequenceDiagram
    participant R1 as Request 1 (8 MB)
    participant R2 as Request 2 (8 MB)
    participant PG as Postgres (Quota 10 MB, Used 0 MB)

    R1->>PG: BEGIN; SELECT * FROM workspaces FOR UPDATE
    Note over PG: Row locked by R1
    R2->>PG: BEGIN; SELECT * FROM workspaces FOR UPDATE
    Note over R2,PG: R2 waits in line for R1 to finish
    R1->>PG: UPDATE used_bytes = 8 MB; INSERT doc; COMMIT
    Note over PG: Lock released
    PG-->>R2: Returns fresh row (used_bytes = 8 MB)
    R2->>PG: 8 MB + 8 MB > 10 MB → ROLLBACK (403 Quota Exceeded)
```

### Step 3 — Guard Document Status Transitions with Optimistic Locking

Now add `transitionStatus` to `DocumentsService`. Instead of locking the row while reading, we check `version = :version` right inside the `UPDATE`:

```typescript
// src/documents/documents.service.ts
async transitionStatus(
  workspaceId: string,
  documentId: string,
  expectedVersion: number,
  nextStatus: DocumentStatus,
): Promise<DocumentEntity> {
  const result = await this.dataSource
    .createQueryBuilder()
    .update(DocumentEntity)
    .set({
      status: nextStatus,
      version: () => 'version + 1',
    })
    .where('id = :id AND workspace_id = :workspaceId AND version = :version', {
      id: documentId,
      workspaceId,
      version: expectedVersion,
    })
    .returning('*')
    .execute();

  if (result.affected === 0) {
    throw new ConflictException(
      'Document was modified concurrently; fetch latest version and retry',
    );
  }

  return result.raw[0];
}
```

### Step 4 — Now Your Turn: Move CPU-Heavy Work into `node:worker_threads`

Now follow the pattern to keep your NestJS event loop (and your Lesson 28 BullMQ worker) from freezing during heavy hashing or text extraction:

1. **Create `src/workers/cpu-extract.worker.ts`:**
   - Import `{ parentPort, workerData }` from `'node:worker_threads'` and `{ createHash }` from `'node:crypto'`.
   - Read `const buffer: Uint8Array = workerData.buffer;`.
   - Compute `sha256` with `createHash('sha256').update(buffer).digest('hex')` and count words with `Buffer.from(buffer).toString('utf8').split(/\s+/).filter(Boolean).length`.
   - Send the result back with `parentPort?.postMessage({ sha256, wordCount })`.
2. **Create `src/workers/cpu-compute.service.ts`:**
   - Build an `@Injectable()` service with `extractInWorker(buffer: Buffer): Promise<{ sha256: string; wordCount: number }>`.
   - Inside a `new Promise(...)`, spawn `new Worker(join(__dirname, 'cpu-extract.worker.js'), { workerData: { buffer } })`.
   - Resolve on `worker.once('message', resolve)`, reject on `worker.once('error', reject)`, and reject if `worker.once('exit', code => ...)` exits with `code !== 0`.
3. **Wire it in:** Call `cpuComputeService.extractInWorker(buffer)` inside your Lesson 28 BullMQ ingestion processor instead of hashing directly on the main thread!

---

## Exercises & Independent Challenges

### Exercise 1 — Break It on Purpose, Then Prove Your Fix!
1. Temporarily remove `lock: { mode: 'pessimistic_write' }` from `createDocumentWithQuota` and add `await new Promise((r) => setTimeout(r, 150))` between reading `workspace` and saving `usedBytes`.
2. Set a test workspace to `planQuotaBytes = 10_000_000` (10 MB) and `usedBytes = 0`.
3. Fire 5 simultaneous `POST` requests of `6_000_000` bytes each. Watch **multiple** requests slip through and corrupt `usedBytes` past 10 MB!
4. Restore `lock: { mode: 'pessimistic_write' }` and re-run the exact same test: verify **exactly 1** returns `201` and **4** return `403`, with `usedBytes === 6_000_000`.

### Exercise 2 — Measure Event-Loop Lag Before vs. After `worker_threads`
Run a tiny script that pings `GET /health/live` every 20 ms while triggering a 50 MB SHA-256 + word-count job:
- First run the work on the main thread and note the max `/health/live` response time.
- Switch to `CpuComputeService.extractInWorker()` and watch `/health/live` stay snappy (`< 15 ms`)!

---

## Testing & Verification Instructions

```bash
# 1. Test Optimistic Locking (assume document starts at version 1)
curl -s -X PATCH http://localhost:3001/api/v1/workspaces/<ws>/documents/<doc>/status \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <jwt>" \
  -d '{"expectedVersion": 1, "status": "QUEUED"}'
# Expected: 200 OK (version becomes 2)

# Send the stale version 1 again -> expect 409 Conflict!
curl -i -X PATCH http://localhost:3001/api/v1/workspaces/<ws>/documents/<doc>/status \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <jwt>" \
  -d '{"expectedVersion": 1, "status": "PROCESSING"}'

# 2. Fire 5 concurrent quota requests (6 MB each against a 10 MB quota)
for i in {1..5}; do
  curl -s -o /dev/null -w "Req $i: %{http_code}\n" \
    -X POST http://localhost:3001/api/v1/workspaces/<ws>/documents \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer <jwt>" \
    -d "{\"title\":\"doc-$i\",\"mimeType\":\"application/pdf\",\"sizeBytes\":6000000}" &
done
wait
# Expected: exactly one 201 and four 403s
```

---

## Acceptance Criteria

- [ ] `WorkspaceEntity` has `usedBytes` and `planQuotaBytes`, and `DocumentEntity` has `@VersionColumn()`.
- [ ] `createDocumentWithQuota` runs inside `dataSource.transaction(...)` with `lock: { mode: 'pessimistic_write' }` and never lets `usedBytes` exceed `planQuotaBytes` under concurrent load.
- [ ] `transitionStatus` checks `expectedVersion` atomically and returns `409 Conflict` when a stale version is sent.
- [ ] `CpuComputeService` offloads SHA-256 hashing and text word-counting to `node:worker_threads`, keeping `GET /health/live` under `15 ms` during heavy compute.
- [ ] I reproduced the quota race condition in Exercise 1 and confirmed `pessimistic_write` eliminates it completely.
- [ ] I read [TypeORM Transactions](https://typeorm.io/transactions) and [PostgreSQL Explicit Locking](https://www.postgresql.org/docs/current/explicit-locking.html) and committed my changes.
