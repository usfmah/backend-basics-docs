## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed [Serialization, Deserialization, DTOs, and Runtime Validation](/lesson/serialization-validation-dtos) and [Controllers, Services, Repositories, and Exception Handling](/lesson/layered-architecture-errors).

By the end of this lesson, you will be able to:

- Distinguish backward-compatible API changes from breaking changes and compare URI, header, and query versioning trade-offs.
- Explain why unbounded collection endpoints cause production outages and evaluate **offset/limit** pagination against **keyset (cursor)** pagination.
- Trace the exact duplicate-row and skipped-row anomalies that occur under offset pagination during concurrent writes.
- Implement strict integer query-parameter parsing that rejects floating-point strings (`1.1`), trailing garbage (`10px`), empty strings, and duplicate parameters, alongside whitelist-based filtering and sorting.

---

## The Motivating Engineering Problem

Suppose DocuFlow launches with `GET /api/v1/workspaces/:workspaceId/documents` returning every document in the workspace as a single JSON array, with no `limit`, no `status` filter, and loose query parsing like `parseInt(req.query.limit, 10) || 20`.

Three failures occur as soon as real workspaces grow:

1. **Memory and latency collapse.** When an enterprise workspace uploads 50,000 documents, a single `GET /documents` request loads all 50,000 rows into PostgreSQL RAM, transfers them over the database socket into V8 heap memory, serializes a 25 MB JSON string on the single JavaScript thread (blocking the event loop for hundreds of milliseconds), and crashes mobile clients.
2. **Silent query corruption.** A client accidentally sends `?limit=1.5` or `?limit=10px` or `?offset=-5`. JavaScript's `parseInt("1.5", 10)` silently returns `1`, `parseInt("10px", 10)` silently returns `10`, and `Number("")` silently returns `0`—hiding client bugs until subtle data-loss tickets arrive.
3. **Breaking API changes strand existing clients.** Six months later, the team renames `mimeType` to `contentType` on the existing endpoint. Every deployed mobile app, CLI script, and webhook consumer breaks simultaneously because there is no versioning strategy.

Production APIs guard against all three failures from day one with explicit versioning, bounded pagination, strict query validation, and whitelisted filters.

---

## API Versioning and Backward Compatibility

API evolution starts with knowing which changes require a new version and which do not.

### Backward-Compatible (Additive) vs Breaking Changes

| Backward-Compatible (Safe within `v1`) | Breaking (Requires `v2` or deprecation window) |
| :--- | :--- |
| Adding a new optional response property (clients ignore unknown fields) | Removing or renaming an existing response property |
| Adding a new optional query parameter with a backward-compatible default | Changing a field's data type (e.g., `string` -> `number` or object -> array) |
| Adding a new endpoint or new enum value that clients handle gracefully | Adding a new *required* field to an existing `POST`/`PATCH` request body |
| Relaxing validation limits (e.g., increasing `maxLength` from `160` to `255`) | Tightening validation limits or changing a success status code (`200` -> `204`) |

### Comparing Versioning Mechanisms

| Strategy | Example | Pros | Cons |
| :--- | :--- | :--- | :--- |
| **URI Path Versioning** | `/api/v1/workspaces/:workspaceId/documents` | Immediately visible in logs, `curl`, browser URLs, and reverse-proxy routing; trivial CDN cache keys | Changes the resource URI across major versions |
| **Header Versioning** | `API-Version: 2026-05-01` or `Accept: application/vnd.docuflow.v2+json` | Keeps resource URIs stable across versions; supports date-based incremental evolution (Stripe style) | Harder to test in browsers/links; requires `Vary: API-Version` on every cacheable response so proxies do not serve v2 JSON to v1 clients |
| **Query Parameter** | `/api/workspaces/:workspaceId/documents?version=1` | Easy to type in `curl` | Easy to omit accidentally; clutters filter parameters and cache normalization |

DocuFlow uses **URI path versioning** (`/api/v1/...`) because it makes routing, access logs, reverse-proxy rules, and cache isolation immediately obvious while letting us evolve cleanly inside `v1` through additive changes. NestJS also supports URI, header, and media-type versioning natively via `app.enableVersioning(...)`.

---

## Pagination Patterns: Offset/Limit vs Keyset (Cursor)

Every collection endpoint must enforce a **default page size** (e.g., `limit = 20`) and a **hard upper bound** (e.g., `maxLimit = 100`). There are two primary pagination models in backend engineering.

### 1. Offset / Limit Pagination

The client requests a slice starting at a zero-based index:

```http
GET /api/v1/workspaces/ws_alpha/documents?limit=20&offset=40 HTTP/1.1
```

The server returns a structured envelope containing both the page items and pagination metadata:

```json
{
  "data": [ "...20 items..." ],
  "pagination": {
    "total": 135,
    "limit": 20,
    "offset": 40,
    "hasMore": true
  }
}
```

**Why offset pagination is useful**:
- Simple mental model and trivial URLs (`?limit=20&offset=0`, `?limit=20&offset=20`).
- Supports random page jumping ("Jump to page 4") and exact total counts for small-to-medium admin tables.
- Works identically on in-memory arrays and SQL `LIMIT ... OFFSET ...` queries.

**The two serious flaws of offset pagination**:

1. **Deep-offset performance degradation ($O(\text{offset} + \text{limit})$)**: In PostgreSQL, `ORDER BY updated_at DESC, id LIMIT 20 OFFSET 100000` still has to walk and discard the first 100,000 index entries before returning 20 rows. Latency grows linearly with page depth.
2. **Page drift under concurrent writes (duplicates and skipped rows)**: Because offset counts *positions* from the start of a shifting list rather than anchoring to a *record*, inserting or deleting items while a user paginates shifts every subsequent index!

#### Concrete Trace of Concurrent-Write Drift

Suppose a workspace has 5 documents ordered newest-first (`updatedAt DESC`): `[D5, D4, D3, D2, D1]`, and the client pages with `limit=2`:

- **Duplicate-row anomaly (concurrent INSERT)**:
  1. Client fetches `offset=0&limit=2` -> receives `[D5, D4]`.
  2. Another user creates `D6` at the top. The list is now `[D6, D5, D4, D3, D2, D1]`.
  3. Client fetches `offset=2&limit=2` -> skips `[D6, D5]` and receives `[D4, D3]`.
  4. **`D4` appeared twice** (on both Page 1 and Page 2)!

- **Skipped-row anomaly (concurrent DELETE)**:
  1. Client fetches `offset=0&limit=2` -> receives `[D5, D4]`.
  2. Another user deletes `D5`. The list is now `[D4, D3, D2, D1]`.
  3. Client fetches `offset=2&limit=2` -> skips `[D4, D3]` and receives `[D2, D1]`.
  4. **`D3` was silently skipped** and never seen by the client!

```mermaid
sequenceDiagram
    participant C as "Client (limit=2)"
    participant S as "Server State (Newest First)"

    Note over S: "Initial list: [D5, D4, D3, D2, D1]"
    C->>S: "GET /documents?limit=2&offset=0"
    S-->>C: "Page 1: [D5, D4]"
    Note over S: "Concurrent write inserts D6 -> [D6, D5, D4, D3, D2, D1]"
    C->>S: "GET /documents?limit=2&offset=2"
    S-->>C: "Page 2: [D4, D3] (D4 duplicated!)"
```

### 2. Keyset (Cursor) Pagination

Instead of saying "skip 40 rows," keyset pagination asks: **"Give me the next 20 rows strictly after the last item I saw."**

To break ties when two documents share the exact same `updatedAt` timestamp, we order by a **deterministic composite key**: `(updatedAt DESC, id ASC)` (or `(updatedAt DESC, id DESC)`).

The server encodes the last returned row's sort tuple—e.g., `{ updatedAt: "2026-05-01T10:00:00.000Z", id: "doc_4" }`—into an opaque base64url token (`nextCursor`). On the next request (`?limit=20&cursor=...`), the server decodes the cursor and executes an index seek:

```sql
-- Conceptual PostgreSQL keyset query (we will index this in Module 4)
SELECT id, workspace_id, title, mime_type, status, updated_at
FROM documents
WHERE workspace_id = $1
  AND (updated_at, id) < ($2::timestamptz, $3::text)
ORDER BY updated_at DESC, id DESC
LIMIT $4; -- fetch limit + 1 to compute hasMore without COUNT(*)
```

```mermaid
flowchart LR
    Off["Offset Pagination (OFFSET 100000)"] --> Scan["Scans & discards 100,000 rows: O(offset + limit)"]
    Key["Keyset Pagination (cursor = updatedAt, id)"] --> Seek["B-tree index seek directly to boundary: O(log N + limit)"]
```

Look at what happens in the concurrent-insert scenario with keyset pagination:
1. Page 1 returns `[D5, D4]` with cursor anchored at `D4`.
2. Concurrent write inserts `D6` at the top.
3. Page 2 requests items strictly older than `D4` -> receives `[D3, D2]`. Zero duplicates! Zero skipped rows on deletes either!

**Engineering trade-off**: Use **offset/limit** when datasets per tenant are bounded (e.g., capped `offset <= 100000`) and users need page numbers and `total` counts (DocuFlow Milestone 2 starts with validated `limit`/`offset` so you master strict query parsing and pagination envelopes). Switch to **keyset/cursor** pagination for infinite-scroll feeds, large event logs, or high-write tables where deep offsets and duplicate items are unacceptable.

---

## Safe Strict Integer Query Parsing and Whitelist Filtering

Query strings arrive over HTTP as raw strings (or arrays of strings if a client repeats the same parameter, like `?limit=10&limit=50`). Never trust JavaScript's built-in loose coercion on query parameters:

| Raw Query Input | `Number(raw)` | `parseInt(raw, 10)` | Strict `/^[0-9]+$/` Parser |
| :--- | :--- | :--- | :--- |
| `"20"` | `20` | `20` | `20` (valid) |
| `"1.1"` | `1.1` (float!) | `1` (silent truncation!) | `400 Bad Request` |
| `"10px"` | `NaN` | `10` (silent truncation!) | `400 Bad Request` |
| `""` (empty string) | `0` (silent zero!) | `NaN` | `400 Bad Request` |
| `"-5"` | `-5` | `-5` | `400 Bad Request` |
| `"0x10"` | `16` (hex!) | `0` | `400 Bad Request` |
| `["10", "20"]` (repeated param) | `NaN` | `10` (silently drops second!) | `400 Bad Request` |

A rock-solid integer parser checks **all five invariants** in order:

1. If `raw === undefined`, return `fallback`.
2. Verify `typeof raw === 'string'` (automatically rejects repeated query parameters passed as `string[]` by Express!).
3. Match strictly against `/^[0-9]+$/` (rejects negatives, decimals, whitespace, hex prefixes, scientific notation like `"1e3"`, and empty strings).
4. Convert via `Number(raw)` and verify `Number.isSafeInteger(parsed)`.
5. Enforce `[min, max]` bounds (`limit`: `1..100`, `offset`: `0..100000`).

### Whitelist-Based Filtering and Sorting

When accepting filter parameters like `?status=INDEXED` or sort parameters like `?sort=updatedAt:desc`:

- **Validate filter enums against a `Set`**: Check `VALID_STATUSES.has(status)`. Reject unknown values (`?status=DELETED` or `?status=pending`) with `400 Bad Request` rather than silently returning an empty list—otherwise a typo in a frontend query looks indistinguishable from "you have zero documents."
- **Never interpolate sort keys into SQL**: Map allowed client sort names through a static lookup table (`const SORT_MAP = { updatedAt: 'updated_at', title: 'title' }`). Reject any key not present in `Object.hasOwn(SORT_MAP, key)`. This eliminates SQL injection in `ORDER BY` clauses completely (since SQL bind parameters `$1` cannot parameterize column names or sort directions).

---

## Executable Local Experiment: Offset Drift vs Keyset Stability & Strict Query Parsing

Save this file as `pagination-filtering-lab.mjs` (dependencies: Node.js 24 built-ins only):

**Assembly guide for `pagination-filtering-lab.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Parse the entire numeric query value before applying range checks.**

```js part=build-versioning-pagination-filtering-pagination-filtering-lab-mjs
// pagination-filtering-lab.mjs — Node.js 24 built-ins only
import assert from 'node:assert/strict';

// --- Part 1: Strict Query Parameter Parsers ---
const VALID_STATUSES = new Set([
  'PENDING_UPLOAD',
  'QUEUED',
  'PROCESSING',
  'INDEXED',
  'FAILED',
]);

function parseStrictInt(raw, name, fallback, min, max) {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) {
    throw new Error(`Invalid integer for "${name}": ${JSON.stringify(raw)}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`"${name}" must be between ${min} and ${max}`);
  }
  return value;
}
```

Partial conversion can accept a numeric prefix followed by junk. Check omitted, zero and repeated values separately because they imply different client intentions.

::::exercise{id="build-versioning-pagination-filtering-pagination-filtering-lab-mjs-2" type="your-turn" title="Distinguish omission from an invalid status"}

Continue `pagination-filtering-lab.mjs` at the current insertion point. Implement parseStatus(raw). Return undefined only when absent. Otherwise require one string in VALID_STATUSES and throw on any other value.

:::hint
An empty string is still supplied input.
:::

:::hint
Test typeof before Set.has. Return the original valid string.
:::

:::solution
```js part=build-versioning-pagination-filtering-pagination-filtering-lab-mjs
function parseStatus(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !VALID_STATUSES.has(raw)) {
    throw new Error(`Invalid status filter: ${JSON.stringify(raw)}`);
  }
  return raw;
}
```

Try undefined, an empty string and a one-element array. Only omission can silently remove filtering. Rejecting invalid values avoids accidental broad queries.
:::
::::

**3 · Prove invalid values fail and encode both components of a page boundary.**

```js part=build-versioning-pagination-filtering-pagination-filtering-lab-mjs
// Verify strict parser rejects every classic JS coercion trap
for (const bad of ['1.1', '10px', '', ' ', '-1', '0', '101', 'NaN', '0x10', '1e2', ['10', '20']]) {
  assert.throws(() => parseStrictInt(bad, 'limit', 20, 1, 100));
}
assert.equal(parseStrictInt(undefined, 'limit', 20, 1, 100), 20);
assert.equal(parseStrictInt('25', 'limit', 20, 1, 100), 25);
assert.equal(parseStatus('INDEXED'), 'INDEXED');
assert.throws(() => parseStatus('indexed')); // strict case check
assert.throws(() => parseStatus(['INDEXED', 'FAILED']));
console.log('1. Strict integer and enum query parser passed all edge-case checks.');

// --- Part 2: Offset Pagination Drift vs Keyset (Cursor) Stability ---
function encodeCursor(item) {
  return Buffer.from(JSON.stringify({ ts: item.updatedAt, id: item.id }), 'utf8').toString('base64url');
}

function decodeCursor(token) {
  const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  if (typeof parsed.ts !== 'string' || typeof parsed.id !== 'string') {
    throw new Error('Invalid cursor');
  }
  return parsed;
}
```

Decoding must recover the original timestamp and ID. Inspect a decoded token. Encoding makes a cursor portable without making it confidential or trustworthy.

**4 · Establish a deterministic descending order and offset baseline.**

```js part=build-versioning-pagination-filtering-pagination-filtering-lab-mjs
// Sort descending by (updatedAt DESC, id DESC)
function compareDesc(a, b) {
  if (a.updatedAt !== b.updatedAt) return b.updatedAt.localeCompare(a.updatedAt);
  return b.id.localeCompare(a.id);
}

function queryOffset(dataset, limit, offset) {
  const sorted = [...dataset].sort(compareDesc);
  const items = sorted.slice(offset, offset + limit);
  return { items, total: sorted.length, hasMore: offset + items.length < sorted.length };
}
```

Copy before sorting so both algorithms see the same fixture. Equal timestamps require the ID tie-breaker. Check that offset counts rows in the current order.

::::exercise{id="build-versioning-pagination-filtering-pagination-filtering-lab-mjs-5" type="your-turn" title="Implement seek pagination"}

Continue `pagination-filtering-lab.mjs` at the current insertion point. Define queryKeyset(dataset, limit, cursorToken). Sort a copy by compareDesc. Return items, hasMore and nextCursor strictly after the supplied boundary. Avoid a second count query.

:::hint
A decoded cursor has ts and id. Descending order requires a smaller timestamp or an equal timestamp with a smaller ID.
:::

:::hint
Take limit plus one, trim the extra row and encode the last returned row only if another page exists.
:::

:::solution
```js part=build-versioning-pagination-filtering-pagination-filtering-lab-mjs
function queryKeyset(dataset, limit, cursorToken) {
  const sorted = [...dataset].sort(compareDesc);
  let filtered = sorted;
  if (cursorToken) {
    const cursor = decodeCursor(cursorToken);
    filtered = sorted.filter(
      (item) =>
        item.updatedAt < cursor.ts ||
        (item.updatedAt === cursor.ts && item.id < cursor.id),
    );
  }
  const window = filtered.slice(0, limit + 1);
  const hasMore = window.length > limit;
  const items = hasMore ? window.slice(0, limit) : window;
  const nextCursor = hasMore ? encodeCursor(items[items.length - 1]) : null;
  return { items, hasMore, nextCursor };
}
```

Try equal timestamps and a limit of one. The tie-breaker avoids skipping the second record. Using the extra row as the cursor would lose it. Updating the ordering key can still move a row between pages.
:::
::::

**6 · Fetch the same first page, insert a record and compare continuations.**

```js part=build-versioning-pagination-filtering-pagination-filtering-lab-mjs
// Initial dataset: 5 documents newest-first
const docs = [
  { id: 'doc_5', updatedAt: '2026-05-01T10:05:00.000Z' },
  { id: 'doc_4', updatedAt: '2026-05-01T10:04:00.000Z' },
  { id: 'doc_3', updatedAt: '2026-05-01T10:03:00.000Z' },
  { id: 'doc_2', updatedAt: '2026-05-01T10:02:00.000Z' },
  { id: 'doc_1', updatedAt: '2026-05-01T10:01:00.000Z' },
];

// Fetch Page 1 (limit=2) under both strategies
const offPage1 = queryOffset(docs, 2, 0);
const keyPage1 = queryKeyset(docs, 2, null);

// Concurrent write: doc_6 inserted at the top between Page 1 and Page 2!
docs.push({ id: 'doc_6', updatedAt: '2026-05-01T10:06:00.000Z' });

// Fetch Page 2
const offPage2 = queryOffset(docs, 2, 2);
const keyPage2 = queryKeyset(docs, 2, keyPage1.nextCursor);

const offsetSeen = [...offPage1.items, ...offPage2.items].map((d) => d.id);
const keysetSeen = [...keyPage1.items, ...keyPage2.items].map((d) => d.id);

console.log('2. Offset pages after concurrent INSERT:', offsetSeen, '-> doc_4 duplicated!');
console.log('3. Keyset pages after concurrent INSERT:', keysetSeen, '-> zero duplicates!');
assert.deepEqual(offsetSeen, ['doc_5', 'doc_4', 'doc_4', 'doc_3']);
assert.deepEqual(keysetSeen, ['doc_5', 'doc_4', 'doc_3', 'doc_2']);
```

Find which row shifted across the offset and which boundary remained fixed. Compare IDs across both pages. The keyset result is a continuation, not a historical snapshot.

::::complete-implementation{id="build-versioning-pagination-filtering-pagination-filtering-lab-mjs" file="pagination-filtering-lab.mjs" title="pagination-filtering-lab.mjs" assembled="true"}
```js
// pagination-filtering-lab.mjs — Node.js 24 built-ins only
import assert from 'node:assert/strict';

// --- Part 1: Strict Query Parameter Parsers ---
const VALID_STATUSES = new Set([
  'PENDING_UPLOAD',
  'QUEUED',
  'PROCESSING',
  'INDEXED',
  'FAILED',
]);

function parseStrictInt(raw, name, fallback, min, max) {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) {
    throw new Error(`Invalid integer for "${name}": ${JSON.stringify(raw)}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`"${name}" must be between ${min} and ${max}`);
  }
  return value;
}
function parseStatus(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !VALID_STATUSES.has(raw)) {
    throw new Error(`Invalid status filter: ${JSON.stringify(raw)}`);
  }
  return raw;
}
// Verify strict parser rejects every classic JS coercion trap
for (const bad of ['1.1', '10px', '', ' ', '-1', '0', '101', 'NaN', '0x10', '1e2', ['10', '20']]) {
  assert.throws(() => parseStrictInt(bad, 'limit', 20, 1, 100));
}
assert.equal(parseStrictInt(undefined, 'limit', 20, 1, 100), 20);
assert.equal(parseStrictInt('25', 'limit', 20, 1, 100), 25);
assert.equal(parseStatus('INDEXED'), 'INDEXED');
assert.throws(() => parseStatus('indexed')); // strict case check
assert.throws(() => parseStatus(['INDEXED', 'FAILED']));
console.log('1. Strict integer and enum query parser passed all edge-case checks.');

// --- Part 2: Offset Pagination Drift vs Keyset (Cursor) Stability ---
function encodeCursor(item) {
  return Buffer.from(JSON.stringify({ ts: item.updatedAt, id: item.id }), 'utf8').toString('base64url');
}

function decodeCursor(token) {
  const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  if (typeof parsed.ts !== 'string' || typeof parsed.id !== 'string') {
    throw new Error('Invalid cursor');
  }
  return parsed;
}
// Sort descending by (updatedAt DESC, id DESC)
function compareDesc(a, b) {
  if (a.updatedAt !== b.updatedAt) return b.updatedAt.localeCompare(a.updatedAt);
  return b.id.localeCompare(a.id);
}

function queryOffset(dataset, limit, offset) {
  const sorted = [...dataset].sort(compareDesc);
  const items = sorted.slice(offset, offset + limit);
  return { items, total: sorted.length, hasMore: offset + items.length < sorted.length };
}
function queryKeyset(dataset, limit, cursorToken) {
  const sorted = [...dataset].sort(compareDesc);
  let filtered = sorted;
  if (cursorToken) {
    const cursor = decodeCursor(cursorToken);
    filtered = sorted.filter(
      (item) =>
        item.updatedAt < cursor.ts ||
        (item.updatedAt === cursor.ts && item.id < cursor.id),
    );
  }
  const window = filtered.slice(0, limit + 1);
  const hasMore = window.length > limit;
  const items = hasMore ? window.slice(0, limit) : window;
  const nextCursor = hasMore ? encodeCursor(items[items.length - 1]) : null;
  return { items, hasMore, nextCursor };
}
// Initial dataset: 5 documents newest-first
const docs = [
  { id: 'doc_5', updatedAt: '2026-05-01T10:05:00.000Z' },
  { id: 'doc_4', updatedAt: '2026-05-01T10:04:00.000Z' },
  { id: 'doc_3', updatedAt: '2026-05-01T10:03:00.000Z' },
  { id: 'doc_2', updatedAt: '2026-05-01T10:02:00.000Z' },
  { id: 'doc_1', updatedAt: '2026-05-01T10:01:00.000Z' },
];

// Fetch Page 1 (limit=2) under both strategies
const offPage1 = queryOffset(docs, 2, 0);
const keyPage1 = queryKeyset(docs, 2, null);

// Concurrent write: doc_6 inserted at the top between Page 1 and Page 2!
docs.push({ id: 'doc_6', updatedAt: '2026-05-01T10:06:00.000Z' });

// Fetch Page 2
const offPage2 = queryOffset(docs, 2, 2);
const keyPage2 = queryKeyset(docs, 2, keyPage1.nextCursor);

const offsetSeen = [...offPage1.items, ...offPage2.items].map((d) => d.id);
const keysetSeen = [...keyPage1.items, ...keyPage2.items].map((d) => d.id);

console.log('2. Offset pages after concurrent INSERT:', offsetSeen, '-> doc_4 duplicated!');
console.log('3. Keyset pages after concurrent INSERT:', keysetSeen, '-> zero duplicates!');
assert.deepEqual(offsetSeen, ['doc_5', 'doc_4', 'doc_4', 'doc_3']);
assert.deepEqual(keysetSeen, ['doc_5', 'doc_4', 'doc_3', 'doc_2']);
```
::::

Run the experiment:

```bash
node pagination-filtering-lab.mjs
```

Expected output:

```text
1. Strict integer and enum query parser passed all edge-case checks.
2. Offset pages after concurrent INSERT: [ 'doc_5', 'doc_4', 'doc_4', 'doc_3' ] -> doc_4 duplicated!
3. Keyset pages after concurrent INSERT: [ 'doc_5', 'doc_4', 'doc_3', 'doc_2' ] -> zero duplicates!
```

---

## Common Mistakes and Production Failure Scenarios

1. **Omitting a tie-breaker in `ORDER BY`.** Ordering solely by `updatedAt DESC` is non-deterministic whenever two documents are updated in the same millisecond. Without a unique secondary tie-breaker (`id ASC` or `id DESC`), PostgreSQL can return rows in different orders across consecutive pages, causing duplicates and skipped rows even with *zero* concurrent writes.
2. **Allowing `limit=1000000` (no upper cap).** Even when pagination exists, forgetting a server-side `maxLimit` lets a single misconfigured client script request one million rows and OOM your API server.
3. **Forgetting to handle repeated query parameters (`?limit=5&limit=50`).** Express parses `?limit=5&limit=50` into `req.query.limit = ['5', '50']` (HTTP Parameter Pollution). Always check `typeof raw === 'string'` before parsing.
4. **Computing `total` with an unscoped query.** When `?status=INDEXED` is active, `pagination.total` must reflect the number of *matching* documents in that workspace—not the unfiltered total across all statuses or all workspaces—otherwise `hasMore` (`offset + items.length < total`) will lie to clients.

---

## Exercises and Knowledge Checks

1. **Delete-Drift Verification**: Extend `pagination-filtering-lab.mjs` with a second simulation where `doc_5` is **deleted** between Page 1 and Page 2. Assert that offset pagination skips `doc_3`, whereas keyset pagination still returns `['doc_3', 'doc_2']`.
2. **Whitelist Sort Parser**: Write a pure function `parseSort(raw)` that accepts `'updatedAt:desc'` (default), `'updatedAt:asc'`, `'title:asc'`, and `'title:desc'`, returns `{ column, direction }`, and throws on any other input (including SQL injection attempts like `'title; DROP TABLE documents'`).
3. **API Compatibility Drill**: Decide whether each change to `GET /api/v1/workspaces/:workspaceId/documents` is backward-compatible within `v1` or a breaking change:
   - Adding a `byteSize` field to each document object in `data`.
   - Changing `pagination.total` from a `number` to a `string`.
   - Lowering the maximum allowed `limit` from `100` to `25`.
   - Adding an optional `?mimeType=application/pdf` query filter.

---

## References and Further Reading

- [NestJS API Versioning](https://docs.nestjs.com/techniques/versioning)
- [Use The Index, Luke: No Offset (Keyset Pagination)](https://use-the-index-luke.com/no-offset)
- [RFC 9110: HTTP Semantics — Query Components and Caching](https://www.rfc-editor.org/rfc/rfc9110)
