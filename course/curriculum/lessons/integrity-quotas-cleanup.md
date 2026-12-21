## Prerequisites and Learning Objectives

This lesson builds on [Binary Data, Character Encodings, Buffers, and Magic Bytes](/lesson/binary-data-buffers-encodings), [Presigned URLs, Direct-to-Storage Uploads, and S3 Multipart Uploads](/lesson/presigned-urls-multipart-s3), [Transactions, ACID Guarantees, and MVCC Internals](/lesson/transactions-acid-mvcc), and [Isolation Levels, Concurrency Anomalies, Locks, and Deadlocks](/lesson/isolation-locking-deadlocks). Once clients upload directly to private object storage, your backend faces three classic distributed-systems hazards: **unverified bytes**, **concurrent storage quota bypasses**, and **orphaned objects**.

By the end of this lesson, you will be able to:

- Explain why an S3 `HeadObject` check alone cannot prove file format validity or byte integrity.
- Use **SHA-256 cryptographic digests** for content verification, idempotent upload completion, and end-to-end integrity guarantees across storage and background workers.
- Diagnose the **Time-of-Check to Time-of-Use (TOCTOU) quota race condition** under PostgreSQL's default `READ COMMITTED` isolation and eliminate it using atomic per-workspace `SELECT ... FOR UPDATE` row locking.
- Design crash-safe **two-phase deletion** between PostgreSQL and S3 so a database row never points to a missing blob.
- Architect an **orphan cleanup sweep** combining expired upload-intent pruning, grace-period prefix reconciliation, and S3 lifecycle rules.

---

## The Engineering Problem: Three Silent Failure Modes in File Storage

When a system coordinates two separate stateful engines—**PostgreSQL** (metadata, quotas, permissions) and **S3** (raw binary blobs)—there is no distributed two-phase commit transaction spanning both services. Without careful protocol design, three bugs inevitably appear in production:

1. **The `HEAD`-only illusion**: During `POST /complete-upload`, a server calls S3 `HeadObject` to confirm the object exists and its `ContentLength` is `4096` bytes. It never inspects the bytes. A user uploads 4,096 bytes of random binary garbage (or a renamed `.exe`) claiming `application/pdf`, passes `HeadObject`, and crashes the background PDF parser repeatedly until the dead-letter queue overflows.
2. **The concurrent quota bypass**: Workspace `acme` has a `10 MB` quota and `4 MB` used (`6 MB` remaining). A user opens two browser tabs and completes two `5 MB` uploads at the exact same millisecond. Both requests read `used_bytes = 4 MB`, both verify `4 + 5 <= 10`, and both commit `used_bytes = used_bytes + 5`—leaving `acme` at `14 MB / 10 MB`!
3. **Leaked storage and ghost files**: A user requests a presigned URL, uploads a 10 MB PDF to S3, and closes their laptop before calling `/complete-upload`. Or a server deletes an S3 object first and then crashes before committing `DELETE FROM documents`, leaving a broken document record in PostgreSQL whose download returns S3 `404 NoSuchKey`.

Each of these failures has a clean, deterministic engineering solution.

---

## Why `HEAD` Is Not Enough: Byte Verification and SHA-256 Integrity

S3's `HeadObject` API returns only metadata stored alongside the object: `ContentLength`, `ContentType`, `ETag`, and `LastModified`. Look at what `HeadObject` **cannot** tell you:

- It does **not** verify magic bytes (`%PDF-`)—S3 stores whatever `Content-Type` header the client sent.
- It does **not** verify valid UTF-8 or the absence of `0x00` NUL bytes in `text/plain` documents.
- Its `ETag` is **not** a reliable SHA-256 content hash! For single-part unencrypted uploads, S3's `ETag` is an MD5 hash; for SSE-KMS encrypted uploads or multipart uploads, `ETag` is *not* the MD5 of the file at all (for multipart uploads it is `<md5-of-part-md5s>-<part-count>`).

### End-to-End SHA-256 Verification

When finalizing a bounded document upload (in DocuFlow, `<= 10 MB`), your backend streams the object from S3 once (`GetObject`) and computes three things in a single pass:

1. **Exact byte count** (verifying `actualBytes === expectedByteSize` and `actualBytes <= MAX_DOCUMENT_BYTES`).
2. **Format validity**:
   - For `application/pdf`: leading 5 bytes equal `%PDF-` (`25 50 44 46 2D`), valid version marker (`1.` or `2.`), and trailing `%%EOF` marker.
   - For `text/plain`: zero `0x00` NUL bytes and strict `new TextDecoder('utf-8', { fatal: true })` decoding.
3. **Cryptographic digest (`content_sha256`)**: A 64-character lowercase hexadecimal **SHA-256** hash of the exact stored bytes, persisted in PostgreSQL (`documents.content_sha256`).

Storing `content_sha256` in PostgreSQL buys you three major engineering advantages:

- **Tamper & corruption detection**: Later, when a background ingestion worker in Module 7 reads `object_key` from S3, it recomputes SHA-256 on the streamed bytes and asserts `actualHash === document.content_sha256` before extracting text.
- **Content-addressed deduplication & idempotency**: If a client retries `complete-upload` after a network timeout, you can verify whether the document already completed with the exact same `upload_id` / `content_sha256` (returning `200 OK` idempotently) versus a different file (returning `409 Conflict`).
- **Auditable provenance**: Security and compliance teams can prove mathematically which exact byte sequence was uploaded and indexed at `uploaded_at`.

*(Note: For very large files such as 500 MB–5 GB videos where reading the whole object back inside a synchronous HTTP request is impractical, you offload byte inspection and SHA-256 verification to an asynchronous quarantine worker using S3 event notifications or a background queue, keeping the object quarantined until the worker promotes it.)*

---

## Atomic Workspace Storage Quotas: Defeating the TOCTOU Race

Every multi-tenant SaaS application enforces per-workspace storage limits (`workspaces.quota_bytes` vs. `workspaces.used_bytes`) to prevent one tenant from running up unbounded storage bills or exhausting shared resources.

### Why Naive Check-Then-Update Fails (TOCTOU)

Consider what happens under PostgreSQL's default **`READ COMMITTED`** isolation level when two `complete-upload` requests for the same workspace (`quota_bytes = 100`, `used_bytes = 0`) arrive concurrently with two `70`-byte files:

```mermaid
sequenceDiagram
    participant T1 as "Tx 1 (70-byte upload)"
    participant T2 as "Tx 2 (70-byte upload)"
    participant PG as "PostgreSQL (workspaces: used=0, quota=100)"

    T1->>PG: "SELECT used_bytes, quota_bytes WHERE id='acme'"
    PG-->>T1: "used=0, quota=100 (0 + 70 <= 100 -> OK!)"
    T2->>PG: "SELECT used_bytes, quota_bytes WHERE id='acme'"
    PG-->>T2: "used=0, quota=100 (0 + 70 <= 100 -> OK!)"
    T1->>PG: "UPDATE workspaces SET used_bytes = used_bytes + 70"
    T1->>PG: "COMMIT (used=70)"
    T2->>PG: "UPDATE workspaces SET used_bytes = used_bytes + 70"
    T2->>PG: "COMMIT (used=140 > 100 QUOTA BYPASSED!)"
```

This is a classic **Time-of-Check to Time-of-Use (TOCTOU)** race: between the time Tx 2 *checked* `used_bytes` and the time Tx 2 *updated* `used_bytes`, Tx 1 committed a change that invalidated Tx 2's assumption.

### The Two-Layer Solution: `SELECT ... FOR UPDATE` + Database `CHECK` Constraint

To enforce quotas with mathematical certainty while keeping *different* workspaces completely unblocked from each other, combine **pessimistic per-workspace row locking** with a **database `CHECK` constraint**:

```sql
-- Layer 1 (Schema invariant — last line of defense against any bug):
ALTER TABLE workspaces
  ADD CONSTRAINT chk_workspaces_quota_bounds
  CHECK (used_bytes >= 0 AND used_bytes <= quota_bytes);
```

```sql
-- Layer 2 (Atomic transaction inside complete-upload):
BEGIN;

-- Acquire an exclusive row lock ONLY on this single workspace row.
-- Any concurrent upload to workspace 'acme' blocks here until we COMMIT or ROLLBACK.
-- Uploads to workspace 'beta' proceed in parallel with zero contention!
SELECT quota_bytes, used_bytes
FROM workspaces
WHERE id = $1
FOR UPDATE;

-- Application verifies: Number(used_bytes) + actualBytes <= Number(quota_bytes)
-- If exceeded -> ROLLBACK, delete the S3 object, return 409 / 413 Quota Exceeded.

UPDATE workspaces
SET used_bytes = used_bytes + $2
WHERE id = $1;

UPDATE documents
SET object_key = $3,
    byte_size = $2,
    content_sha256 = $4,
    uploaded_at = now(),
    status = 'QUEUED',
    updated_at = now()
WHERE workspace_id = $1
  AND id = $5
  AND status = 'PENDING_UPLOAD';

COMMIT;
```

Trace the exact same concurrent race with `FOR UPDATE` in place:

1. Tx 1 executes `SELECT ... WHERE id = 'acme' FOR UPDATE` and acquires the row lock on `acme`.
2. Tx 2 executes `SELECT ... WHERE id = 'acme' FOR UPDATE` and **blocks** waiting for Tx 1's lock.
3. Tx 1 sees `used_bytes = 0`, checks `0 + 70 <= 100`, updates `used_bytes = 70`, marks Document 1 `QUEUED`, and executes `COMMIT` (releasing the row lock).
4. Tx 2 wakes up immediately, re-reads the **newly committed row** (`used_bytes = 70`), checks `70 + 70 <= 100` -> **FALSE**, executes `ROLLBACK`, deletes Document 2's S3 object, and returns `409 Conflict` / `413 Payload Too Large` (`WORKSPACE_QUOTA_EXCEEDED`).

#### Deadlock Prevention Rule

Always acquire locks in a **strict consistent order** across all transactions that touch both `workspaces` and `documents`:
1. Lock the parent `workspaces` row first (`SELECT ... FROM workspaces WHERE id = $1 FOR UPDATE`).
2. Then mutate child `documents` / `upload_intents` rows.

Both `complete-upload` and `DELETE /documents/:id` follow this exact parent-then-child lock ordering, making circular deadlocks impossible.

---

## Two-Phase Deletion and Orphan Object Cleanup

Because PostgreSQL and S3 cannot share an ACID transaction, the **order of operations** during deletion determines what fails if your server crashes mid-request:

| Order | Crash After Step 1 Result | Safe? |
| :--- | :--- | :--- |
| **Wrong**: 1. Delete S3 object -> 2. Delete PostgreSQL row | PostgreSQL still shows the document exists, quota still charged, `/download` returns broken S3 `404 NoSuchKey`! | **NO** — user-visible corruption |
| **Correct**: 1. Delete PostgreSQL row & release quota (`COMMIT`) -> 2. Delete S3 object | User immediately sees document deleted and quota restored; if S3 delete fails, only an invisible orphan blob remains in S3 until cleaned up. | **YES** — self-healing |

```mermaid
flowchart TD
    REQ["DELETE /documents/:id"] --> TX["1. PostgreSQL TX: Lock workspace FOR UPDATE -> DELETE document RETURNING object_key, byte_size -> Decrement used_bytes -> COMMIT"]
    TX --> DEL["2. Best-Effort S3 DeleteObject(object_key)"]
    DEL -->|Success| DONE["204 No Content (Clean)"]
    DEL -->|Network Error / Crash| ORPHAN["Unreferenced S3 Object"]
    SWEEP["Periodic Orphan Cleanup Sweep"] --> ORPHAN
    ORPHAN --> CLEAN["Deleted Safely After Grace Period"]
```

### Three Sources of Orphan Objects and How to Clean Them Safely

Even with clean two-phase deletion, unreferenced objects accumulate in S3 from three sources:

1. **Abandoned presigned uploads**: A client called `POST /upload-url` (creating an `upload_intents` row), executed `PUT` to S3, and never called `POST /complete-upload`.
   - **Cleanup strategy**: Run a periodic sweep querying `upload_intents WHERE completed_at IS NULL AND expires_at < now() - interval '5 minutes'`. For each row, call `S3.DeleteObject(object_key)` (which is **idempotent** in S3—deleting a key that was never uploaded returns `204 No Content` without error!) and then delete the `upload_intents` row.
2. **Failed post-delete S3 calls**: PostgreSQL committed the document deletion, then the API process crashed before calling `S3.DeleteObject`.
   - **Cleanup strategy**: Either record a `pending_object_deletions(object_key)` row inside the *same* PostgreSQL delete transaction (an outbox for S3 deletions!) or run a periodic reconciliation sweep that lists S3 keys via `ListObjectsV2` whose `LastModified` is older than a **grace period** (for example, 1 hour—strictly longer than any presigned `PUT` TTL!) and deletes any key not referenced by either `documents.object_key` or an active `upload_intents.object_key`.
3. **Abandoned S3 Multipart Uploads**: Incomplete parts from interrupted multi-gigabyte uploads.
   - **Cleanup strategy**: Configure an S3 bucket lifecycle policy with `AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 }`.

> **Critical Safety Rule — Always Enforce a Grace Period on Reconciliation Sweeps**: Never delete an S3 object just because it isn't in `documents.object_key` yet! A client might have *just* finished `PUT` to S3 200 milliseconds ago and be in the middle of sending `POST /complete-upload`. Checking both `upload_intents` AND a minimum object age (grace period > upload URL expiry) guarantees the sweeper never races with a legitimate live upload.

---

## Executable Local Experiment: Reproducing the TOCTOU Quota Race and Proving Serialized Lock Safety

Let's run a pure Node.js 24 simulation (`quota-integrity-lab.mjs`) demonstrating:
1. A concurrent TOCTOU quota race where two 70-byte uploads both pass a naive non-atomic check against a 100-byte quota, corrupting `usedBytes` to 140.
2. The exact same concurrent race protected by an exclusive per-workspace lock (mirroring PostgreSQL `SELECT ... FOR UPDATE`), ensuring exactly 1 upload succeeds (`usedBytes = 70`), 1 is rejected (`WORKSPACE_QUOTA_EXCEEDED`), and the rejected object is cleaned from mock S3.
3. An orphan cleanup sweep that deletes expired abandoned uploads while sparing active in-flight uploads.

Save as `quota-integrity-lab.mjs`:

**Build `quota-integrity-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 5 · quota-integrity-lab.mjs.** Add this immediately after the preceding part in `quota-integrity-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-integrity-quotas-cleanup-0185
// quota-integrity-lab.mjs
// Dependencies: Node.js 24 built-ins only
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

class SimulatedStorageAndDb {
  constructor(quotaBytes) {
    this.workspace = { id: 'acme', quotaBytes, usedBytes: 0 };
    this.documents = new Map();
    this.s3 = new Map(); // key -> { bytes: Buffer, uploadedAtMs: number }
    this.intents = new Map(); // uploadId -> { key, expiresAtMs, completed: boolean }
    this.lockTail = Promise.resolve();
  }

  // Serializes operations on workspace 'acme' (mirrors PostgreSQL SELECT ... FOR UPDATE)
  async withWorkspaceLock(fn) {
    const prev = this.lockTail;
    let release;
    this.lockTail = new Promise((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

```

**Check this part.** Dependencies: Node.js 24 built-ins only import { createHash } from 'node:crypto'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-integrity-quotas-cleanup-0185-practice-1" type="testing-challenge" title="Verify the failure boundary in quota-integrity-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `quota-integrity-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 5 · async completeUploadUnsafe(docId, key) {.** Add this immediately after the preceding part in `quota-integrity-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-integrity-quotas-cleanup-0185
  async completeUploadUnsafe(docId, key) {
    const obj = this.s3.get(key);
    if (!obj) throw new Error('MISSING_OBJECT');
    const sha256 = createHash('sha256').update(obj.bytes).digest('hex');

    // Time-of-Check
    const currentUsed = this.workspace.usedBytes;
    if (currentUsed + obj.bytes.length > this.workspace.quotaBytes) {
      this.s3.delete(key);
      return { docId, ok: false, reason: 'QUOTA_EXCEEDED' };
    }

    // Simulated async DB round-trip between check and update
    await delay(15);

    // Time-of-Use (BUG: another transaction may have committed in between!)
    this.workspace.usedBytes += obj.bytes.length;
    this.documents.set(docId, { key, byteSize: obj.bytes.length, sha256 });
    return { docId, ok: true };
  }

  async completeUploadSafe(docId, key) {
    const obj = this.s3.get(key);
    if (!obj) throw new Error('MISSING_OBJECT');
    const sha256 = createHash('sha256').update(obj.bytes).digest('hex');

```

**Check this part.** async completeUploadUnsafe(docId, key) { const obj = this.s3.get(key); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 5 · const result = await this.withWorkspaceLock(async () => {.** Add this immediately after the preceding part in `quota-integrity-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-integrity-quotas-cleanup-0185
    const result = await this.withWorkspaceLock(async () => {
      if (this.workspace.usedBytes + obj.bytes.length > this.workspace.quotaBytes) {
        return { docId, ok: false, reason: 'QUOTA_EXCEEDED' };
      }
      await delay(15);
      this.workspace.usedBytes += obj.bytes.length;
      this.documents.set(docId, { key, byteSize: obj.bytes.length, sha256 });
      return { docId, ok: true };
    });

    if (!result.ok) {
      // Clean up the rejected object outside the DB transaction
      this.s3.delete(key);
    }
    return result;
  }

  sweepOrphans(nowMs) {
    let deleted = 0;
    for (const [uploadId, intent] of this.intents.entries()) {
      if (!intent.completed && intent.expiresAtMs < nowMs) {
        this.s3.delete(intent.key);
        this.intents.delete(uploadId);
        deleted += 1;
      }
    }
    return deleted;
  }
}

```

**Check this part.** const result = await this.withWorkspaceLock(async () => { if (this.workspace.usedBytes + obj.bytes.length > this.workspace.quotaBytes) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-integrity-quotas-cleanup-0185-practice-2" type="testing-challenge" title="Verify the failure boundary in quota-integrity-lab.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `quota-integrity-lab.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 4 of 5 · Experiment 1: Unsafe TOCTOU race.** Add this immediately after the preceding part in `quota-integrity-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-integrity-quotas-cleanup-0185
// Experiment 1: Unsafe TOCTOU race
const unsafe = new SimulatedStorageAndDb(100);
unsafe.s3.set('k1', { bytes: Buffer.alloc(70, 0x41), uploadedAtMs: Date.now() });
unsafe.s3.set('k2', { bytes: Buffer.alloc(70, 0x42), uploadedAtMs: Date.now() });

const unsafeResults = await Promise.all([
  unsafe.completeUploadUnsafe('doc-1', 'k1'),
  unsafe.completeUploadUnsafe('doc-2', 'k2'),
]);
console.log('--- 1. Unsafe (No Row Lock) ---');
console.log({
  results: unsafeResults,
  finalUsedBytes: unsafe.workspace.usedBytes,
  quotaBytes: unsafe.workspace.quotaBytes,
  quotaViolated: unsafe.workspace.usedBytes > unsafe.workspace.quotaBytes,
});

// Experiment 2: Safe serialized lock (mirrors SELECT ... FOR UPDATE)
const safe = new SimulatedStorageAndDb(100);
safe.s3.set('k1', { bytes: Buffer.alloc(70, 0x41), uploadedAtMs: Date.now() });
safe.s3.set('k2', { bytes: Buffer.alloc(70, 0x42), uploadedAtMs: Date.now() });

```

**Check this part.** Experiment 1: Unsafe TOCTOU race const unsafe = new SimulatedStorageAndDb(100); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 5 · const safeResults = await Promise.all([.** Add this immediately after the preceding part in `quota-integrity-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-integrity-quotas-cleanup-0185
const safeResults = await Promise.all([
  safe.completeUploadSafe('doc-1', 'k1'),
  safe.completeUploadSafe('doc-2', 'k2'),
]);
console.log('\n--- 2. Safe (Per-Workspace Exclusive Lock) ---');
console.log({
  results: safeResults,
  finalUsedBytes: safe.workspace.usedBytes,
  quotaBytes: safe.workspace.quotaBytes,
  remainingS3Objects: [...safe.s3.keys()],
  quotaViolated: safe.workspace.usedBytes > safe.workspace.quotaBytes,
});

// Experiment 3: Orphan Cleanup Sweep
const now = Date.now();
safe.s3.set('expired-orphan', { bytes: Buffer.alloc(50), uploadedAtMs: now - 600_000 });
safe.intents.set('u-old', { key: 'expired-orphan', expiresAtMs: now - 300_000, completed: false });

safe.s3.set('active-inflight', { bytes: Buffer.alloc(50), uploadedAtMs: now - 1_000 });
safe.intents.set('u-live', { key: 'active-inflight', expiresAtMs: now + 299_000, completed: false });

const sweptCount = safe.sweepOrphans(now);
console.log('\n--- 3. Orphan Cleanup Sweep ---');
console.log({
  sweptCount,
  remainingS3Objects: [...safe.s3.keys()],
  remainingIntents: [...safe.intents.keys()],
});
```

**Check this part.** const safeResults = await Promise.all([ safe.completeUploadSafe('doc-1', 'k1'), Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-integrity-quotas-cleanup-0185" file="quota-integrity-lab.mjs" title="Complete quota-integrity-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// quota-integrity-lab.mjs
// Dependencies: Node.js 24 built-ins only
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

class SimulatedStorageAndDb {
  constructor(quotaBytes) {
    this.workspace = { id: 'acme', quotaBytes, usedBytes: 0 };
    this.documents = new Map();
    this.s3 = new Map(); // key -> { bytes: Buffer, uploadedAtMs: number }
    this.intents = new Map(); // uploadId -> { key, expiresAtMs, completed: boolean }
    this.lockTail = Promise.resolve();
  }

  // Serializes operations on workspace 'acme' (mirrors PostgreSQL SELECT ... FOR UPDATE)
  async withWorkspaceLock(fn) {
    const prev = this.lockTail;
    let release;
    this.lockTail = new Promise((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async completeUploadUnsafe(docId, key) {
    const obj = this.s3.get(key);
    if (!obj) throw new Error('MISSING_OBJECT');
    const sha256 = createHash('sha256').update(obj.bytes).digest('hex');

    // Time-of-Check
    const currentUsed = this.workspace.usedBytes;
    if (currentUsed + obj.bytes.length > this.workspace.quotaBytes) {
      this.s3.delete(key);
      return { docId, ok: false, reason: 'QUOTA_EXCEEDED' };
    }

    // Simulated async DB round-trip between check and update
    await delay(15);

    // Time-of-Use (BUG: another transaction may have committed in between!)
    this.workspace.usedBytes += obj.bytes.length;
    this.documents.set(docId, { key, byteSize: obj.bytes.length, sha256 });
    return { docId, ok: true };
  }

  async completeUploadSafe(docId, key) {
    const obj = this.s3.get(key);
    if (!obj) throw new Error('MISSING_OBJECT');
    const sha256 = createHash('sha256').update(obj.bytes).digest('hex');

    const result = await this.withWorkspaceLock(async () => {
      if (this.workspace.usedBytes + obj.bytes.length > this.workspace.quotaBytes) {
        return { docId, ok: false, reason: 'QUOTA_EXCEEDED' };
      }
      await delay(15);
      this.workspace.usedBytes += obj.bytes.length;
      this.documents.set(docId, { key, byteSize: obj.bytes.length, sha256 });
      return { docId, ok: true };
    });

    if (!result.ok) {
      // Clean up the rejected object outside the DB transaction
      this.s3.delete(key);
    }
    return result;
  }

  sweepOrphans(nowMs) {
    let deleted = 0;
    for (const [uploadId, intent] of this.intents.entries()) {
      if (!intent.completed && intent.expiresAtMs < nowMs) {
        this.s3.delete(intent.key);
        this.intents.delete(uploadId);
        deleted += 1;
      }
    }
    return deleted;
  }
}

// Experiment 1: Unsafe TOCTOU race
const unsafe = new SimulatedStorageAndDb(100);
unsafe.s3.set('k1', { bytes: Buffer.alloc(70, 0x41), uploadedAtMs: Date.now() });
unsafe.s3.set('k2', { bytes: Buffer.alloc(70, 0x42), uploadedAtMs: Date.now() });

const unsafeResults = await Promise.all([
  unsafe.completeUploadUnsafe('doc-1', 'k1'),
  unsafe.completeUploadUnsafe('doc-2', 'k2'),
]);
console.log('--- 1. Unsafe (No Row Lock) ---');
console.log({
  results: unsafeResults,
  finalUsedBytes: unsafe.workspace.usedBytes,
  quotaBytes: unsafe.workspace.quotaBytes,
  quotaViolated: unsafe.workspace.usedBytes > unsafe.workspace.quotaBytes,
});

// Experiment 2: Safe serialized lock (mirrors SELECT ... FOR UPDATE)
const safe = new SimulatedStorageAndDb(100);
safe.s3.set('k1', { bytes: Buffer.alloc(70, 0x41), uploadedAtMs: Date.now() });
safe.s3.set('k2', { bytes: Buffer.alloc(70, 0x42), uploadedAtMs: Date.now() });

const safeResults = await Promise.all([
  safe.completeUploadSafe('doc-1', 'k1'),
  safe.completeUploadSafe('doc-2', 'k2'),
]);
console.log('\n--- 2. Safe (Per-Workspace Exclusive Lock) ---');
console.log({
  results: safeResults,
  finalUsedBytes: safe.workspace.usedBytes,
  quotaBytes: safe.workspace.quotaBytes,
  remainingS3Objects: [...safe.s3.keys()],
  quotaViolated: safe.workspace.usedBytes > safe.workspace.quotaBytes,
});

// Experiment 3: Orphan Cleanup Sweep
const now = Date.now();
safe.s3.set('expired-orphan', { bytes: Buffer.alloc(50), uploadedAtMs: now - 600_000 });
safe.intents.set('u-old', { key: 'expired-orphan', expiresAtMs: now - 300_000, completed: false });

safe.s3.set('active-inflight', { bytes: Buffer.alloc(50), uploadedAtMs: now - 1_000 });
safe.intents.set('u-live', { key: 'active-inflight', expiresAtMs: now + 299_000, completed: false });

const sweptCount = safe.sweepOrphans(now);
console.log('\n--- 3. Orphan Cleanup Sweep ---');
console.log({
  sweptCount,
  remainingS3Objects: [...safe.s3.keys()],
  remainingIntents: [...safe.intents.keys()],
});
```
::::
Run it:

```bash
node quota-integrity-lab.mjs
```

Expected output:

```text
--- 1. Unsafe (No Row Lock) ---
{
  results: [ { docId: 'doc-1', ok: true }, { docId: 'doc-2', ok: true } ],
  finalUsedBytes: 140,
  quotaBytes: 100,
  quotaViolated: true
}

--- 2. Safe (Per-Workspace Exclusive Lock) ---
{
  results: [
    { docId: 'doc-1', ok: true },
    { docId: 'doc-2', ok: false, reason: 'QUOTA_EXCEEDED' }
  ],
  finalUsedBytes: 70,
  quotaBytes: 100,
  remainingS3Objects: [ 'k1' ],
  quotaViolated: false
}

--- 3. Orphan Cleanup Sweep ---
{
  sweptCount: 1,
  remainingS3Objects: [ 'k1', 'active-inflight' ],
  remainingIntents: [ 'u-live' ]
}
```

---

## Common Mistakes and Production Failure Scenarios

1. **Holding a PostgreSQL `FOR UPDATE` lock while downloading from S3**: Never call `s3.getObject()` *inside* a PostgreSQL transaction that holds a `workspaces` row lock! Slow S3 network I/O would stall every other upload and delete in that workspace and exhaust your PostgreSQL connection pool. Always read and validate the S3 bytes **before** opening the short quota transaction.
2. **Forgetting to release quota on `DELETE`**: If you delete a document row without decrementing `workspaces.used_bytes` inside the same transaction, tenants permanently lose quota every time they delete files until they hit 100% full with zero visible documents.
3. **Subtracting client-supplied `byteSize` instead of persisted `documents.byte_size`**: Always use the database's own recorded `RETURNING byte_size` when decrementing `used_bytes`, and guard against negative drift with `GREATEST(0, used_bytes - $2)`.
4. **Deleting S3 objects before committing the DB delete**: If the database transaction fails or rolls back after S3 deletion, you have created a permanent dangling reference. Always commit PostgreSQL first, then delete from S3.
5. **Running an orphan sweeper without a grace period**: Sweeping any S3 key absent from `documents` immediately will delete files belonging to active uploads currently halfway between Step 2 (`PUT` to S3) and Step 3 (`POST /complete-upload`).

---

## Exercises and Knowledge Checks

1. **Three-Way Concurrency Test**: Modify `quota-integrity-lab.mjs` to set `quotaBytes = 100` and fire three simultaneous `40`-byte uploads (`k1`, `k2`, `k3`). Predict how many succeed, what `finalUsedBytes` will be, and how many objects remain in S3—then run it to verify.
2. **Lock Ordering Analysis**: Suppose `complete-upload` locks `documents` first and then `workspaces`, while `DELETE /documents/:id` locks `workspaces` first and then `documents`. Trace the exact sequence of events that triggers a PostgreSQL deadlock (`40P01`).
3. **Two-Phase Delete Failure Mode**: Suppose `DELETE /documents/:id` commits in PostgreSQL (freeing 2 MB of quota) and then the container receives `SIGKILL` 1 millisecond before `s3.deleteObject(key)` runs. Explain why users experience zero broken behavior and how the reconciliation sweeper recovers the 2 MB in S3 later.
4. **Why Not Trust `HeadObject`?**: Give two concrete examples of malicious or corrupted uploads that would pass an S3 `HeadObject` check (`ContentLength: 2048, ContentType: application/pdf`) yet fail byte-level validation.

---

## References and Further Reading

- [OWASP File Upload Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html)
- [PostgreSQL Documentation: Explicit Locking (Row-Level Locks)](https://www.postgresql.org/docs/current/explicit-locking.html)
- [AWS S3 Documentation: Managing Your Storage Lifecycle](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lifecycle-mgmt.html)
- [AWS S3 Documentation: Checking Object Integrity with Checksums](https://docs.aws.amazon.com/AmazonS3/latest/userguide/checking-object-integrity.html)
