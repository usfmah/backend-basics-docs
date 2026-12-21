## Prerequisites and Learning Objectives

Before starting this lesson, review [HTTP Methods, Status Codes, and Wire Semantics](/lesson/http-methods-status-codes) and [API Versioning, Pagination, and Filtering Patterns](/lesson/versioning-pagination-filtering).

By the end of this lesson, you will be able to:

- Make non-idempotent `POST` requests safely retryable using `Idempotency-Key` headers paired with cryptographic request-payload fingerprints.
- Explain strong vs weak `ETag` validators and implement `If-None-Match` conditional reads returning `304 Not Modified`.
- Prevent lost updates under concurrent writes using `If-Match` optimistic concurrency control (`412 Precondition Failed`).
- Select the exact `Cache-Control` header (`private, must-revalidate` vs `no-store`) for multi-tenant APIs without risking cross-tenant cache leaks.

---

## The Motivating Engineering Problem

Every HTTP request travels over an unreliable network where packets drop, laptops sleep, mobile cells hand off, and load balancers time out. Three failure modes hit almost every real-world REST API:

1. **Duplicate creation on retry**: A client sends `POST /api/v1/workspaces/ws_alpha/documents` with `{ "title": "Q4 Report", "mimeType": "application/pdf" }`. The server inserts the document and transmits `201 Created`, but the Wi-Fi drops before the client receives the response. The client retries the `POST`. Without idempotency protection, the retry either creates a duplicate document (if titles are not unique) or fails with `409 Conflict`, leaving the client unsure whether its creation succeeded or someone else already took that title.
2. **Wasted bandwidth on unchanged reads**: A dashboard polls `GET /api/v1/workspaces/ws_alpha/documents` every 5 seconds. 98% of the time nothing changed, yet the server re-transmits the full JSON payload and the client re-parses it every single time.
3. **Silent Lost Updates**: Alice and Bob both fetch `doc_42` (`title: "Draft"`). Alice renames it to `"Q4 Spec — Final"`. Two seconds later, Bob (still viewing the stale screen) submits a `PATCH` renaming it to `"Draft v2"`. Bob's write silently overwrites Alice's change without warning.

HTTP provides native, battle-tested mechanisms for all three problems: **Idempotency Keys**, **Conditional Revalidation (`ETag` + `If-None-Match`)**, and **Optimistic Concurrency (`ETag` + `If-Match`)**.

---

## Making `POST` Retry-Safe with `Idempotency-Key`

Recall from [HTTP Methods, Status Codes, and Wire Semantics](/lesson/http-methods-status-codes) that `POST` is not inherently idempotent. To make a `POST` creation endpoint safely retryable without changing HTTP semantics, clients generate a fresh, high-entropy key (typically a UUID v4) per logical user action and send it in an `Idempotency-Key` header:

```http
POST /api/v1/workspaces/ws_alpha/documents HTTP/1.1
Content-Type: application/json
Idempotency-Key: 550e8400-e29b-41d4-a716-446655440000

{"title": "Q4 Report", "mimeType": "application/pdf"}
```

### The Server-Side Idempotency Protocol

A naive implementation only caches `idempotencyKey -> response`. That hides a dangerous bug: what if a buggy client accidentally reuses the same `Idempotency-Key` for a **completely different payload** (`{ "title": "HR Policy", "mimeType": "text/plain" }`)? Silently returning the `"Q4 Report"` response would trick the client into thinking `"HR Policy"` was created!

A production idempotency layer computes a **SHA-256 request fingerprint** over the canonical request attributes (HTTP method, scoped workspace ID, and canonicalized request body) and stores:

```text
Key:    (workspaceId, idempotencyKey)
Value:  { requestHash, statusCode, headers, body, expiresAt }
```

When a request arrives with `Idempotency-Key`:

1. **Key does not exist**: Execute the creation normally. Save `{ requestHash, statusCode: 201, headers: { Location, ETag }, body }` under `(workspaceId, idempotencyKey)` with a retention TTL (typically 24 hours), and return `201 Created`.
2. **Key exists and `stored.requestHash === currentHash`**: Do **not** execute the mutation again! Replay the exact stored `statusCode`, `Location`, `ETag`, and `body`. The client receives the same `doc_...` ID it missed on the first attempt.
3. **Key exists and `stored.requestHash !== currentHash`**: Immediately reject with **`409 Conflict`** (`code: "IDEMPOTENCY_CONFLICT"`). Never silently reuse an idempotency key for different input data.
4. **Key is currently in-flight** (in multi-request/database deployments where a second retry arrives milliseconds before the first transaction commits): Reject with `409 Conflict` (`code: "IDEMPOTENCY_IN_PROGRESS"`) so the client retries after a brief backoff.

```mermaid
sequenceDiagram
    participant C as "Client"
    participant S as "Documents API + Idempotency Store"

    C->>S: "POST /documents (Idempotency-Key: k1, title: Q4)"
    Note over S: "Key k1 new -> create doc_1, save (hash(Q4), 201, doc_1)"
    S--xC: "201 Created (dropped on network!)"

    C->>S: "Retry POST /documents (Idempotency-Key: k1, title: Q4)"
    Note over S: "Key k1 hit & hash matches -> replay stored 201 without creating doc_2"
    S-->>C: "201 Created (same doc_1, Location, ETag)"

    C->>S: "Buggy POST /documents (Idempotency-Key: k1, title: Different)"
    Note over S: "Key k1 hit & hash MISMATCH!"
    S-->>C: "409 Conflict (IDEMPOTENCY_CONFLICT)"
```

Notice why the key is scoped by **`(workspaceId, idempotencyKey)`**: Workspace A's idempotency keys must never collide with or leak responses into Workspace B.

---

## ETags and Conditional Requests (`If-None-Match` and `If-Match`)

An **`ETag`** (Entity Tag) is an opaque string assigned by the server to a specific version of a resource representation. Every time the representation changes, the `ETag` changes.

### Strong vs Weak ETags

RFC 9110 defines two flavors of `ETag`:

- **Strong ETag**: Quoted string without prefix, e.g., `"9f86d081884c7d65"`. Guarantees **byte-for-byte** equivalence of the response payload. Computed by hashing the exact serialized JSON representation with SHA-256 (`createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 32)`). Safe for both read caching (`If-None-Match`) and optimistic write locking (`If-Match`).
- **Weak ETag**: Prefixed with `W/`, e.g., `W/"42-a1b2c3"`. Indicates **semantic equivalence** (two representations are close enough for caching even if bytes differ, such as gzip compression differences or timestamp formatting). Express's built-in default ETag generator produces weak ETags—which are **forbidden** by RFC 9110 for `If-Match` write preconditions!

### 1. Bandwidth Savings with `If-None-Match` -> `304 Not Modified`

On a `GET` or `HEAD` response, the server attaches the current `ETag`:

```http
HTTP/1.1 200 OK
Content-Type: application/json; charset=utf-8
ETag: "3f2a10c9e8d7b6a5"
Cache-Control: private, must-revalidate
```

On the next poll, the client sends that tag back in `If-None-Match`:

```http
GET /api/v1/workspaces/ws_alpha/documents HTTP/1.1
If-None-Match: "3f2a10c9e8d7b6a5"
```

The server computes the current `ETag`. If it matches `If-None-Match` (note: RFC 9110 specifies **weak comparison** for `If-None-Match`, meaning `W/"abc"` matches `"abc"`, and the header may contain a comma-separated list like `"old", "3f2a10c9e8d7b6a5"` or `*`):

- The server responds with **`304 Not Modified`**, includes the `ETag` and `Cache-Control` headers, and sends **zero body bytes**.
- If the representation changed (say, a document was renamed), the tags differ, so the server responds with **`200 OK`**, the fresh `ETag`, and the updated JSON body.

### 2. Preventing Lost Updates with `If-Match` -> `412 Precondition Failed`

To prevent Bob from silently overwriting Alice's edit, the client sends the `ETag` it last observed inside an **`If-Match`** header on `PATCH` or `DELETE`:

```http
PATCH /api/v1/workspaces/ws_alpha/documents/doc_42 HTTP/1.1
Content-Type: application/json
If-Match: "3f2a10c9e8d7b6a5"

{"title": "Draft v2"}
```

Before applying the mutation, the server compares `If-Match` against the document's current `ETag` using RFC 9110 **strong comparison** (both must be strong ETags without `W/`, and match character-for-character):

- **Match**: Apply the update and return `200 OK` with the **new** `ETag`.
- **Mismatch**: Abort the update without touching storage and return **`412 Precondition Failed`**. The client now knows another collaborator modified the document and can refresh before re-applying its edit.

```mermaid
sequenceDiagram
    participant A as "Alice"
    participant B as "Bob"
    participant S as "Documents Server"

    A->>S: "GET /documents/doc_42"
    S-->>A: "200 OK (ETag: v1, title: Draft)"
    B->>S: "GET /documents/doc_42"
    S-->>B: "200 OK (ETag: v1, title: Draft)"

    A->>S: "GET /documents/doc_42 (If-None-Match: v1)"
    S-->>A: "304 Not Modified (0 bytes body)"

    A->>S: "PATCH /documents/doc_42 (If-Match: v1, title: Final)"
    S-->>A: "200 OK (ETag: v2, title: Final)"

    B->>S: "PATCH /documents/doc_42 (If-Match: v1, title: Draft v2)"
    S-->>B: "412 Precondition Failed (Lost update prevented!)"
```

---

## `Cache-Control` for Multi-Tenant APIs

Choosing the wrong `Cache-Control` header on an authenticated multi-tenant API is a severe security bug. Understand these three directives precisely:

- **`Cache-Control: private, must-revalidate`**:
  - `private`: Tells **shared caches** (CDNs, corporate HTTP proxies, reverse-proxy caches) that this response belongs to a single user and **must never be stored or served to another user**.
  - `must-revalidate` (often paired with `no-cache` or `max-age=0` when immediate freshness is required): Instructs the user's private browser/SDK cache to store the representation alongside its `ETag` and revalidate with the origin via `If-None-Match` before reusing stale data.
  - Ideal for DocuFlow's JSON document metadata and collection endpoints (`GET /documents`, `GET /documents/:documentId`, `HEAD /documents/:documentId`).
- **`Cache-Control: no-store`**:
  - Forbids *any* cache—neither shared CDNs nor the user's own browser disk cache—from storing the response bytes at all.
  - Mandatory for authentication/session responses, secrets, and raw document file downloads (`GET /documents/:documentId/download`) where sensitive PDFs or text files must not linger on shared workstations.
- **Why `Cache-Control: public, max-age=300` is catastrophic on tenant endpoints**: A CDN in front of your API will cache Workspace A's document list under `/api/v1/workspaces/ws_alpha/documents` and serve it to an unauthenticated or revoked caller for five minutes without even hitting your `WorkspaceAccessGuard`.

---

## API Contracts and Contract Testing

Everything we built across Module 3—methods, status codes, URL templates, input/output DTOs, Problem Details error envelopes, pagination metadata, `ETag`/`304`, `Cache-Control`, and `Idempotency-Key`—forms your service's **API Contract**.

A contract is only as trustworthy as its automated verification. Instead of verifying only happy paths in unit tests, **contract tests** exercise the full HTTP wire layer (status codes, exact headers, JSON field shapes, strict rejection of unknown fields, malformed query parameters, conditional `304`/`412`, and idempotent replay) on every commit. In [OpenAPI 3.1 Specifications, Contract Testing, and API Evolution](/lesson/openapi-contracts), we will formalize this contract into a machine-readable OpenAPI 3.1 document.

---

## Executable Local Experiment: Idempotency Keys, `ETag`/`304`, and `If-Match`/`412`

Let us build a self-contained Node.js 24 HTTP server and automated client test exercising all three protocols end-to-end.

Save this file as `idempotency-etag-lab.mjs` (dependencies: Node.js 24 built-ins only):

**Assembly guide for `idempotency-etag-lab.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Separate the representation fingerprint from the request replay map.**

```js part=build-idempotency-etags-contracts-idempotency-etag-lab-mjs
// idempotency-etag-lab.mjs — Node.js 24 built-ins only
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const docs = new Map();
const idempotencyRecords = new Map(); // key -> { requestHash, status, headers, body }
let nextId = 1;

function makeStrongEtag(data) {
  const hash = crypto
    .createHash('sha256')
    .update(JSON.stringify(data))
    .digest('hex')
    .slice(0, 32);
  return `"${hash}"`;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}
```

The first answers whether content changed. The second remembers a prior operation. Check that identical serialization yields the same quoted tag. Property order matters for a byte-based fingerprint.

**2 · Implement weak comparison for revalidation.**

```js part=build-idempotency-etags-contracts-idempotency-etag-lab-mjs
// RFC 9110 weak comparison for If-None-Match (supports *, comma-separated lists, W/)
function ifNoneMatchMatches(headerValue, currentEtag) {
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (trimmed === '*') return true;
  const stripWeak = (tag) => tag.trim().replace(/^W\//, '');
  const currentNorm = stripWeak(currentEtag);
  return trimmed.split(',').some((candidate) => stripWeak(candidate) === currentNorm);
}
```

For the generated hex tags, stripping the weak prefix allows equivalent cache validators. Test a list with one matching entry. General entity tags can contain commas, so this limited parser assumes the lab’s alphabet.

::::exercise{id="build-idempotency-etags-contracts-idempotency-etag-lab-mjs-3" type="your-turn" title="Protect writes with strong comparison"}

Continue `idempotency-etag-lab.mjs` at the current insertion point. Implement ifMatchMatches(headerValue, currentEtag) for an existing document. This lab permits omission and wildcard. For a comma-separated list accept only a matching strong tag.

:::hint
Keep quotes around the opaque tag. Trim surrounding whitespace.
:::

:::hint
Reject each candidate starting with W/ before testing equality. Use some to accept any match.
:::

:::solution
```js part=build-idempotency-etags-contracts-idempotency-etag-lab-mjs
// RFC 9110 strong comparison for If-Match (weak tags W/ never match)
function ifMatchMatches(headerValue, currentEtag) {
  if (!headerValue) return true; // no precondition supplied
  const trimmed = headerValue.trim();
  if (trimmed === '*') return true;
  return trimmed
    .split(',')
    .map((t) => t.trim())
    .some((candidate) => !candidate.startsWith('W/') && candidate === currentEtag);
}
```

Try a weak copy of the current tag. The read helper accepts it while the write helper refuses it. If lost updates are unacceptable, require a precondition explicitly instead of permitting omission.
:::
::::

**4 · Read a small request and centralize response encoding.**

```js part=build-idempotency-etags-contracts-idempotency-etag-lab-mjs
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}
```

The helper buffers input for the loopback lab. Verify it terminates a response exactly once. A production route needs a byte cap and error translation for malformed input.

**5 · Fingerprint a create request and check for a stored outcome before writing.**

```js part=build-idempotency-etags-contracts-idempotency-etag-lab-mjs
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const method = req.method ?? 'GET';

  if (url.pathname === '/documents' && method === 'POST') {
    const rawBody = await readBody(req);
    const parsed = JSON.parse(rawBody);
    const idempKey = req.headers['idempotency-key'];
    const canonicalHash = sha256(
      JSON.stringify({ title: parsed.title, mimeType: parsed.mimeType }),
    );

    if (typeof idempKey === 'string' && idempKey.trim()) {
      const existing = idempotencyRecords.get(idempKey);
      if (existing) {
        if (existing.requestHash !== canonicalHash) {
          sendJson(res, 409, {
            code: 'IDEMPOTENCY_CONFLICT',
            detail: 'Idempotency-Key was already used with a different request payload',
          });
          return;
        }
        sendJson(res, existing.status, existing.body, existing.headers);
        return;
      }
    }
```

A matching replay must return the original identity. A different payload with the same key signals a conflict. Trace both paths and confirm neither reaches insertion.

**6 · Persist the new record and remember enough of the reply to replay it.**

```js part=build-idempotency-etags-contracts-idempotency-etag-lab-mjs
    const record = {
      id: `doc_${nextId++}`,
      title: parsed.title,
      mimeType: parsed.mimeType,
      version: 1,
    };
    docs.set(record.id, record);
    const etag = makeStrongEtag(record);
    const headers = {
      Location: `/documents/${record.id}`,
      ETag: etag,
      'Cache-Control': 'private, must-revalidate',
    };

    if (typeof idempKey === 'string' && idempKey.trim()) {
      idempotencyRecords.set(idempKey, {
        requestHash: canonicalHash,
        status: 201,
        headers,
        body: record,
      });
    }

    sendJson(res, 201, record, headers);
    return;
  }
```

The application owns both maps in one process. A restart loses them together. A durable implementation must couple record creation and replay storage transactionally.

**7 · Resolve the item and evaluate a cache validator before sending body bytes.**

```js part=build-idempotency-etags-contracts-idempotency-etag-lab-mjs
  const match = url.pathname.match(/^\/documents\/(doc_[0-9]+)$/);
  if (match) {
    const id = match[1];
    const record = docs.get(id);
    if (!record) {
      sendJson(res, 404, { code: 'DOCUMENT_NOT_FOUND' });
      return;
    }

    const currentEtag = makeStrongEtag(record);

    if (method === 'GET' || method === 'HEAD') {
      const baseHeaders = {
        ETag: currentEtag,
        'Cache-Control': 'private, must-revalidate',
      };
      if (ifNoneMatchMatches(req.headers['if-none-match'], currentEtag)) {
        res.writeHead(304, baseHeaders);
        res.end();
        return;
      }
      const body = JSON.stringify(record);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        ...baseHeaders,
      });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }
```

If the tag matches, 304 saves transmission. HEAD also avoids bytes but can still describe the representation. Inspect the response headers for both branches.

**8 · Check the supplied version before changing the document.**

```js part=build-idempotency-etags-contracts-idempotency-etag-lab-mjs
    if (method === 'PATCH') {
      if (!ifMatchMatches(req.headers['if-match'], currentEtag)) {
        sendJson(res, 412, {
          code: 'PRECONDITION_FAILED',
          detail: 'Resource has been modified since the ETag you supplied',
        });
        return;
      }
      const parsed = JSON.parse(await readBody(req));
      const updated = { ...record, title: parsed.title, version: record.version + 1 };
      docs.set(id, updated);
      sendJson(res, 200, updated, {
        ETag: makeStrongEtag(updated),
        'Cache-Control': 'private, must-revalidate',
      });
      return;
    }
  }

  sendJson(res, 404, { code: 'ROUTE_NOT_FOUND' });
});
```

An old version must fail before the mutation. With a real asynchronous database, use a conditional UPDATE so another writer cannot intervene between comparison and persistence.

**9 · Replay one request and compare identities.**

```js part=build-idempotency-etags-contracts-idempotency-etag-lab-mjs
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

try {
  // 1. Idempotent POST creation + exact retry replay
  const key = 'idem-key-001';
  const post1 = await fetch(`${base}/documents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ title: 'Q4 Report', mimeType: 'application/pdf' }),
  });
  const doc1 = await post1.json();
  const etag1 = post1.headers.get('etag');

  const postRetry = await fetch(`${base}/documents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ title: 'Q4 Report', mimeType: 'application/pdf' }),
  });
  const docRetry = await postRetry.json();
  assert.equal(post1.status, 201);
  assert.equal(postRetry.status, 201);
  assert.equal(docRetry.id, doc1.id);
  assert.equal(docs.size, 1);
  console.log('1. Idempotency replay -> same ID:', docRetry.id, 'total stored:', docs.size);
```

Send the same key twice and check that both responses describe the original document. A matching status alone cannot prove deduplication.

**10 · Vary payload, then validator, then stored representation.**

```js part=build-idempotency-etags-contracts-idempotency-etag-lab-mjs
  // 2. Reusing Idempotency-Key with a DIFFERENT payload -> 409 Conflict
  const postConflict = await fetch(`${base}/documents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ title: 'HR Policy', mimeType: 'text/plain' }),
  });
  assert.equal(postConflict.status, 409);
  console.log('2. Idempotency payload mismatch ->', postConflict.status, await postConflict.json());

  // 3. Conditional GET with If-None-Match -> 304 Not Modified
  const notMod = await fetch(`${base}/documents/${doc1.id}`, {
    headers: { 'If-None-Match': etag1 },
  });
  assert.equal(notMod.status, 304);
  assert.equal(await notMod.text(), '');
  assert.equal(notMod.headers.get('cache-control'), 'private, must-revalidate');
  console.log('3. Conditional GET with matching ETag ->', notMod.status, 'ETag:', notMod.headers.get('etag'));

  // 4. Optimistic PATCH with current If-Match succeeds and changes ETag
  const patchAlice = await fetch(`${base}/documents/${doc1.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'If-Match': etag1 },
    body: JSON.stringify({ title: 'Q4 Report — Final' }),
  });
  assert.equal(patchAlice.status, 200);
  const etag2 = patchAlice.headers.get('etag');
  assert.notEqual(etag2, etag1);
  console.log('4. Alice PATCH with fresh If-Match ->', patchAlice.status, 'new ETag:', etag2);
```

Check for a 409 on conflicting reuse and a 304 on the unchanged representation. Alice’s accepted PATCH must produce a new tag before testing a stale writer.

::::exercise{id="build-idempotency-etags-contracts-idempotency-etag-lab-mjs-11" type="testing-challenge" title="Prove that the second writer loses"}

Continue `idempotency-etag-lab.mjs` at the current insertion point. Send Bob’s PATCH to the same doc1.id under base with JSON title Bob Stale Overwrite and the original etag1. Assert the precondition failure and close the listener even on failure.

:::hint
Use If-Match with the earlier tag. Do not substitute the new tag from Alice.
:::

:::hint
Assert status 412 and put server.close in finally.
:::

:::solution
```js part=build-idempotency-etags-contracts-idempotency-etag-lab-mjs
  // 5. Bob's stale PATCH with old ETag -> 412 Precondition Failed
  const patchBob = await fetch(`${base}/documents/${doc1.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'If-Match': etag1 },
    body: JSON.stringify({ title: 'Bob Stale Overwrite' }),
  });
  assert.equal(patchBob.status, 412);
  console.log('5. Bob stale PATCH ->', patchBob.status, await patchBob.json());
} finally {
  server.close();
}
```

Use the new tag as a control and expect the assertion to fail because that write can succeed. Restore the old tag and verify 412. A client must reconcile the changes before attempting another write.
:::
::::

::::complete-implementation{id="build-idempotency-etags-contracts-idempotency-etag-lab-mjs" file="idempotency-etag-lab.mjs" title="idempotency-etag-lab.mjs" assembled="true"}
```js
// idempotency-etag-lab.mjs — Node.js 24 built-ins only
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const docs = new Map();
const idempotencyRecords = new Map(); // key -> { requestHash, status, headers, body }
let nextId = 1;

function makeStrongEtag(data) {
  const hash = crypto
    .createHash('sha256')
    .update(JSON.stringify(data))
    .digest('hex')
    .slice(0, 32);
  return `"${hash}"`;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}
// RFC 9110 weak comparison for If-None-Match (supports *, comma-separated lists, W/)
function ifNoneMatchMatches(headerValue, currentEtag) {
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (trimmed === '*') return true;
  const stripWeak = (tag) => tag.trim().replace(/^W\//, '');
  const currentNorm = stripWeak(currentEtag);
  return trimmed.split(',').some((candidate) => stripWeak(candidate) === currentNorm);
}
// RFC 9110 strong comparison for If-Match (weak tags W/ never match)
function ifMatchMatches(headerValue, currentEtag) {
  if (!headerValue) return true; // no precondition supplied
  const trimmed = headerValue.trim();
  if (trimmed === '*') return true;
  return trimmed
    .split(',')
    .map((t) => t.trim())
    .some((candidate) => !candidate.startsWith('W/') && candidate === currentEtag);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const method = req.method ?? 'GET';

  if (url.pathname === '/documents' && method === 'POST') {
    const rawBody = await readBody(req);
    const parsed = JSON.parse(rawBody);
    const idempKey = req.headers['idempotency-key'];
    const canonicalHash = sha256(
      JSON.stringify({ title: parsed.title, mimeType: parsed.mimeType }),
    );

    if (typeof idempKey === 'string' && idempKey.trim()) {
      const existing = idempotencyRecords.get(idempKey);
      if (existing) {
        if (existing.requestHash !== canonicalHash) {
          sendJson(res, 409, {
            code: 'IDEMPOTENCY_CONFLICT',
            detail: 'Idempotency-Key was already used with a different request payload',
          });
          return;
        }
        sendJson(res, existing.status, existing.body, existing.headers);
        return;
      }
    }
    const record = {
      id: `doc_${nextId++}`,
      title: parsed.title,
      mimeType: parsed.mimeType,
      version: 1,
    };
    docs.set(record.id, record);
    const etag = makeStrongEtag(record);
    const headers = {
      Location: `/documents/${record.id}`,
      ETag: etag,
      'Cache-Control': 'private, must-revalidate',
    };

    if (typeof idempKey === 'string' && idempKey.trim()) {
      idempotencyRecords.set(idempKey, {
        requestHash: canonicalHash,
        status: 201,
        headers,
        body: record,
      });
    }

    sendJson(res, 201, record, headers);
    return;
  }
  const match = url.pathname.match(/^\/documents\/(doc_[0-9]+)$/);
  if (match) {
    const id = match[1];
    const record = docs.get(id);
    if (!record) {
      sendJson(res, 404, { code: 'DOCUMENT_NOT_FOUND' });
      return;
    }

    const currentEtag = makeStrongEtag(record);

    if (method === 'GET' || method === 'HEAD') {
      const baseHeaders = {
        ETag: currentEtag,
        'Cache-Control': 'private, must-revalidate',
      };
      if (ifNoneMatchMatches(req.headers['if-none-match'], currentEtag)) {
        res.writeHead(304, baseHeaders);
        res.end();
        return;
      }
      const body = JSON.stringify(record);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        ...baseHeaders,
      });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }
    if (method === 'PATCH') {
      if (!ifMatchMatches(req.headers['if-match'], currentEtag)) {
        sendJson(res, 412, {
          code: 'PRECONDITION_FAILED',
          detail: 'Resource has been modified since the ETag you supplied',
        });
        return;
      }
      const parsed = JSON.parse(await readBody(req));
      const updated = { ...record, title: parsed.title, version: record.version + 1 };
      docs.set(id, updated);
      sendJson(res, 200, updated, {
        ETag: makeStrongEtag(updated),
        'Cache-Control': 'private, must-revalidate',
      });
      return;
    }
  }

  sendJson(res, 404, { code: 'ROUTE_NOT_FOUND' });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

try {
  // 1. Idempotent POST creation + exact retry replay
  const key = 'idem-key-001';
  const post1 = await fetch(`${base}/documents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ title: 'Q4 Report', mimeType: 'application/pdf' }),
  });
  const doc1 = await post1.json();
  const etag1 = post1.headers.get('etag');

  const postRetry = await fetch(`${base}/documents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ title: 'Q4 Report', mimeType: 'application/pdf' }),
  });
  const docRetry = await postRetry.json();
  assert.equal(post1.status, 201);
  assert.equal(postRetry.status, 201);
  assert.equal(docRetry.id, doc1.id);
  assert.equal(docs.size, 1);
  console.log('1. Idempotency replay -> same ID:', docRetry.id, 'total stored:', docs.size);
  // 2. Reusing Idempotency-Key with a DIFFERENT payload -> 409 Conflict
  const postConflict = await fetch(`${base}/documents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ title: 'HR Policy', mimeType: 'text/plain' }),
  });
  assert.equal(postConflict.status, 409);
  console.log('2. Idempotency payload mismatch ->', postConflict.status, await postConflict.json());

  // 3. Conditional GET with If-None-Match -> 304 Not Modified
  const notMod = await fetch(`${base}/documents/${doc1.id}`, {
    headers: { 'If-None-Match': etag1 },
  });
  assert.equal(notMod.status, 304);
  assert.equal(await notMod.text(), '');
  assert.equal(notMod.headers.get('cache-control'), 'private, must-revalidate');
  console.log('3. Conditional GET with matching ETag ->', notMod.status, 'ETag:', notMod.headers.get('etag'));

  // 4. Optimistic PATCH with current If-Match succeeds and changes ETag
  const patchAlice = await fetch(`${base}/documents/${doc1.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'If-Match': etag1 },
    body: JSON.stringify({ title: 'Q4 Report — Final' }),
  });
  assert.equal(patchAlice.status, 200);
  const etag2 = patchAlice.headers.get('etag');
  assert.notEqual(etag2, etag1);
  console.log('4. Alice PATCH with fresh If-Match ->', patchAlice.status, 'new ETag:', etag2);
  // 5. Bob's stale PATCH with old ETag -> 412 Precondition Failed
  const patchBob = await fetch(`${base}/documents/${doc1.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'If-Match': etag1 },
    body: JSON.stringify({ title: 'Bob Stale Overwrite' }),
  });
  assert.equal(patchBob.status, 412);
  console.log('5. Bob stale PATCH ->', patchBob.status, await patchBob.json());
} finally {
  server.close();
}
```
::::

Run the experiment:

```bash
node idempotency-etag-lab.mjs
```

Expected output:

```text
1. Idempotency replay -> same ID: doc_1 total stored: 1
2. Idempotency payload mismatch -> 409 { code: 'IDEMPOTENCY_CONFLICT', detail: 'Idempotency-Key was already used with a different request payload' }
3. Conditional GET with matching ETag -> 304 ETag: "3b0a..."
4. Alice PATCH with fresh If-Match -> 200 new ETag: "8c91..."
5. Bob stale PATCH -> 412 { code: 'PRECONDITION_FAILED', detail: 'Resource has been modified since the ETag you supplied' }
```

---

## Common Mistakes and Production Failure Scenarios

1. **Forgetting quotes around `ETag` values.** RFC 9110 requires entity tags to be enclosed in double quotes (`"9f86d081..."`), never bare strings (`9f86d081...`). Unquoted ETags are ignored or stripped by strict reverse proxies and browser fetch implementations.
2. **Using `If-Match` with Express's default weak ETag (`W/"..."`).** Express automatically computes weak `W/"..."` ETags on JSON responses unless disabled (`app.set('etag', false)`). If you emit weak ETags or let Express overwrite your strong `ETag`, RFC-compliant strong comparison for `If-Match` will reject valid updates with `412`.
3. **Hashing raw un-canonicalized JSON text for idempotency comparison.** If attempt 1 sends `{"title":"Spec","mimeType":"text/plain"}` and retry 2 re-serializes keys in a different order `{"mimeType":"text/plain","title":"Spec"}`, hashing raw body strings produces a false `409`! Always hash a **canonical object** with deterministic field order (after DTO validation).
4. **Never expiring idempotency records.** Storing idempotency entries in memory forever creates an unbounded memory leak. Always pair idempotency entries with a TTL (e.g., 24 hours) and periodic or lazy eviction (and in multi-replica production deployments, store them in PostgreSQL or Redis rather than single-process RAM).

---

## Exercises and Knowledge Checks

1. **Header Semantics Check**: Suppose a client sends `If-None-Match: W/"abc123", "def456"` and the resource's current ETag is `"abc123"`. Should a `GET` request return `304 Not Modified` or `200 OK`? Now suppose the client sends `If-Match: W/"abc123"` on a `PATCH` request—should it succeed or return `412`? Justify both using RFC 9110 weak vs strong comparison.
2. **Cache Leak Audit**: A teammate adds `Cache-Control: public, max-age=60` to `GET /api/v1/workspaces/:workspaceId/documents` to reduce database CPU. Explain the exact security vulnerability this introduces behind a CDN or shared corporate proxy, and write the safe replacement header.
3. **Extend the Experiment**: Add a `HEAD /documents/:id` check with `If-None-Match` to `idempotency-etag-lab.mjs` and assert that it returns `304 Not Modified` with zero body bytes when the ETag matches, and `200 OK` with `Content-Length > 0` and zero body bytes when `If-None-Match` is stale.

---

## References and Further Reading

- [RFC 9110: HTTP Conditional Requests (Section 13)](https://www.rfc-editor.org/rfc/rfc9110#section-13)
- [MDN: HTTP Conditional Requests](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Conditional_requests)
- [MDN: ETag Header](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/ETag)
- [IETF Draft: The Idempotency-Key HTTP Header Field](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/)
