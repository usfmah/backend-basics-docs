## Prerequisites and Learning Objectives

Before starting this lesson, you should have completed [HTTP, HTTPS, TLS, and the End-to-End Request Lifecycle](/lesson/http-https-tls), [Building a Minimal HTTP Server Without a Framework](/lesson/minimal-http-server), and [DocuFlow Milestone 1: Modular Architecture and Test Harness](/lesson/docuflow-modular-architecture). You already understand how HTTP/1.1 messages travel over TCP as a start-line, headers, and an optional body, and you have a running NestJS workspace with automated Supertest assertions.

By the end of this lesson, you will be able to:

- Distinguish **safe**, **idempotent**, and **cacheable** HTTP methods according to RFC 9110 and explain how proxies, browsers, and retry libraries rely on those guarantees.
- Choose the exact HTTP status code across the `2xx`, `3xx`, `4xx`, and `5xx` families without conflating authentication (`401`) with authorization (`403`), syntax errors (`400`) with semantic conflicts (`409`/`412`/`422`), or upstream failures (`502`/`503`/`504`).
- Emit required companion headers (`Location`, `Allow`, `Content-Type`, `Retry-After`) so HTTP clients and intermediaries behave predictably.
- Incrementally build and verify a runnable local HTTP server enforcing `GET`, `HEAD`, `POST`, `PUT`, `DELETE`, `405` + `Allow`, `409`, and `204` semantics.

---

## The Motivating Engineering Problem

Consider an API written by a team that treats HTTP as nothing more than a dumb pipe for JSON:

- Every endpoint uses `POST /api/action` or `GET /api/deleteDocument?id=42`.
- Every response returns `200 OK`, even when something fails, with a body like `{ "ok": false, "error": "Document not found" }`.
- Malformed user input triggers an uncaught exception that returns `500 Internal Server Error`.

This style of API breaks almost every piece of infrastructure sitting between the client and your server:

1. **Link prefetchers and crawlers destroy data.** Browsers, corporate email security scanners, and search crawlers assume `GET` requests are safe to issue automatically. Putting a destructive action behind `GET /api/deleteDocument?id=42` lets a browser prefetcher or security scanner wipe user records without the user clicking anything.
2. **Load balancers and monitoring alert on user typos.** Reverse proxies, API gateways, and alerting pipelines track `5xx` error rates as server outages. Returning `500` when a client sends a missing field triggers false-positive pages at 3:00 AM, while returning `200 OK` on database crashes hides real outages from every HTTP metric and risks poisoning CDN caches with error payloads.
3. **Retry logic either duplicates work or gives up blindly.** When a mobile client loses Wi-Fi mid-request, an HTTP client library can automatically retry a `GET` or `PUT` because the protocol guarantees safety or idempotence. It must *not* automatically retry a `POST`, because repeating a `POST` may charge a credit card twice or create duplicate documents.

HTTP is not just a transport pipe; it is a **standardized application protocol** whose methods, status codes, and headers form a shared contract between browsers, SDKs, CDNs, reverse proxies, and origin servers.

---

## HTTP Methods: Safe, Idempotent, and Cacheable

RFC 9110 defines three formal properties for HTTP request methods:

- **Safe**: Calling the method does not request any state change on the server. The server may still write access logs or increment telemetry counters, because the *client* did not ask for those side effects and should not be held accountable for them.
- **Idempotent**: Issuing the same request once or multiple times leaves the **server state** identical after the first successful application. Crucially, idempotence is defined on *server state*, not on receiving the exact same response status code every time.
- **Cacheable**: Responses to the method may be stored by caches (browsers, CDNs, proxies) and reused for future requests, subject to cache-control headers.

| Method | Purpose | Request Body | Safe | Idempotent | Cacheable | Typical Success Codes |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `GET` | Retrieve a representation of a resource | No (ignored) | Yes | Yes | Yes | `200`, `304` |
| `HEAD` | Retrieve response headers identical to `GET` without the body | No | Yes | Yes | Yes | `200`, `304` |
| `OPTIONS` | Query supported communication options (e.g., CORS preflight) | No | Yes | Yes | No | `200`, `204` |
| `PUT` | Replace (or create at a client-chosen URI) the entire target resource | Yes | No | Yes | No | `200`, `201`, `204` |
| `DELETE` | Remove the target resource | Optional (avoid) | No | Yes | No | `204`, `200`, `202` |
| `POST` | Process the payload according to the target resource's semantics (usually create a subordinate resource or execute a command) | Yes | No | **No** | Only with explicit freshness headers | `201`, `200`, `202` |
| `PATCH` | Apply a partial modification to a resource | Yes | No | **Not guaranteed** | No | `200`, `204` |

### Why `DELETE` Is Idempotent Even When the Second Call Returns `404`

A frequent source of confusion is `DELETE /api/v1/workspaces/ws_1/documents/doc_99`.

- The first `DELETE` removes `doc_99` and returns `204 No Content`. Server state: `doc_99` does not exist.
- Suppose the `204` response is lost on the network, so the client retries the exact same `DELETE`.
- The second `DELETE` finds that `doc_99` is already gone and returns `404 Not Found`. Server state: `doc_99` still does not exist.

Because the resulting server state after 1, 2, or 10 calls is identical, `DELETE` is idempotent. Never judge idempotence solely by whether the HTTP status code stays `204`.

### Why `PATCH` Is Not Guaranteed Idempotent

Whether a `PATCH` request is idempotent depends on the patch instruction itself:

- `{ "title": "Q4 Architecture" }` (a merge patch assigning an absolute value) happens to be idempotent: setting `title` to `"Q4 Architecture"` twice leaves the same title.
- `{ "op": "increment", "field": "retries", "by": 1 }` or `{ "op": "append", "tag": "urgent" }` is **not** idempotent: replaying it produces different state every time.

Because HTTP intermediaries cannot inspect arbitrary JSON patch semantics, RFC 9110 classifies `PATCH` as non-idempotent by default.

### Visualizing Safe Retries vs Non-Idempotent Duplication

```mermaid
sequenceDiagram
    participant C as "Client"
    participant S as "API Server"

    Note over C,S: "Idempotent PUT (safe to retry on timeout)"
    C->>S: "PUT /documents/doc_1 {title: 'Spec'}"
    S-->>C: "200 OK (packet dropped in transit)"
    C->>S: "Retry: PUT /documents/doc_1 {title: 'Spec'}"
    S-->>C: "200 OK (same single document state)"

    Note over C,S: "Non-idempotent POST (retry duplicates state)"
    C->>S: "POST /documents {title: 'Spec'}"
    S-->>C: "201 Created doc_1 (packet dropped in transit)"
    C->>S: "Retry: POST /documents {title: 'Spec'}"
    S-->>C: "201 Created doc_2 (duplicate created or 409 conflict)"
```

In [Idempotency Keys, Conditional Requests, ETags, and API Contracts](/lesson/idempotency-etags-contracts), we will solve the `POST` retry problem cleanly using `Idempotency-Key` headers.

---

## HTTP Status Code Semantics

Status codes are grouped into five classes by their leading digit:

- `1xx` (**Informational**): Protocol-level interim responses (`100 Continue`, `101 Switching Protocols`).
- `2xx` (**Success**): The request was received, understood, and accepted.
- `3xx` (**Redirection / Validation**): Further action or cache reuse is required.
- `4xx` (**Client Error**): The request cannot be fulfilled due to client-side input, credentials, permissions, or state preconditions. Retrying the exact same request unchanged will generally fail again (except `429` after waiting, or `408`).
- `5xx` (**Server Error**): The server or an upstream dependency failed to fulfill an apparently valid request.

```mermaid
flowchart TD
    Req["Incoming HTTP Request"] --> Route{"Route exists?"}
    Route -->|No| S404["404 Not Found"]
    Route -->|Yes| Method{"HTTP method allowed?"}
    Method -->|No| S405["405 Method Not Allowed (+ Allow header)"]
    Method -->|Yes| AuthN{"Valid credentials?"}
    AuthN -->|No| S401["401 Unauthorized (+ WWW-Authenticate)"]
    AuthN -->|Yes| AuthZ{"Permitted for workspace/action?"}
    AuthZ -->|No| S403["403 Forbidden"]
    AuthZ -->|Yes| Valid{"Payload & query valid?"}
    Valid -->|Syntax or schema error| S400["400 Bad Request / 422 Unprocessable Content"]
    Valid -->|Yes| Cond{"Precondition or state check?"}
    Cond -->|ETag unchanged on GET| S304["304 Not Modified"]
    Cond -->|If-Match failed| S412["412 Precondition Failed"]
    Cond -->|Duplicate or invalid state transition| S409["409 Conflict"]
    Cond -->|Passed| Exec{"Server execution succeeds?"}
    Exec -->|Unhandled failure or upstream down| S5XX["500 / 502 / 503 / 504"]
    Exec -->|Created resource| S201["201 Created (+ Location header)"]
    Exec -->|Deleted or empty success| S204["204 No Content"]
    Exec -->|Representation returned| S200["200 OK"]
```

### The Essential Status Codes Every Backend Engineer Must Know

#### Success (`2xx`) and Cache Revalidation (`3xx`)

- **`200 OK`**: Standard success response carrying a representation body (e.g., `GET` document, `GET` list, `PATCH` returning the updated record). On `HEAD`, returns `200 OK` with identical headers (`Content-Type`, `ETag`, `Cache-Control`) and zero body bytes.
- **`201 Created`**: A new resource was created (typically from `POST`). Always include a `Location` header containing the URI of the newly created resource, and return the created representation in the body.
- **`204 No Content`**: The server succeeded and intentionally sends **no response body**. Common for `DELETE` or state-acknowledgment updates. Never include a JSON body (or `Content-Type` header) with `204`; RFC 9110 forbids a message body on `204`, and strict HTTP clients will hang or throw a framing error if bytes arrive.
- **`304 Not Modified`**: Returned when a conditional `GET` or `HEAD` request includes `If-None-Match` (or `If-Modified-Since`) matching the resource's current version. Like `204`, `304` carries no response body, saving bandwidth and JSON parsing cost on the client.

#### Client Errors (`4xx`)

- **`400 Bad Request`**: The request is syntactically malformed or violates wire-level input contracts (invalid JSON syntax, wrong field types, unknown fields rejected by strict validation, invalid query integer `limit=1.1`).
- **`401 Unauthorized`**: Despite its historical name, `401` means **unauthenticated**—the client did not provide valid identity credentials (missing token, expired session, malformed `Authorization` header). Include a `WWW-Authenticate` header (for example, `WWW-Authenticate: Bearer`) when appropriate.
- **`403 Forbidden`**: The server knows *who* the client is (authentication succeeded), but the authenticated identity lacks permission to perform the requested action on this resource (for example, a workspace `reader` attempting a `DELETE`). Re-authenticating with the same credentials will not help.
- **`404 Not Found`**: No resource exists at the target URI—or, in multi-tenant security designs, the server intentionally hides whether a resource exists in another tenant's workspace so attackers cannot enumerate foreign IDs.
- **`405 Method Not Allowed`**: The URL path exists, but this HTTP verb is not supported on it (for example, `DELETE /api/v1/workspaces/ws_1/documents` on a collection endpoint that only accepts `GET` and `POST`). **RFC 9110 requires an `Allow` header** listing the valid methods (e.g., `Allow: GET, HEAD, POST`).
- **`409 Conflict`**: The request is valid in format, and the caller is authorized, but the request conflicts with the **current state of the target resource**. Classic examples: creating a document whose title already exists in the same workspace (unique constraint violation), transitioning a document from `INDEXED` back to `PENDING_UPLOAD`, or reusing an `Idempotency-Key` with a different request payload.
- **`412 Precondition Failed`**: One or more conditional request headers (`If-Match`, `If-Unmodified-Since`) evaluated to false. Used for optimistic concurrency control when updating a resource whose `ETag` has changed since the client last read it.
- **`415 Unsupported Media Type`**: The server refuses to accept the request payload because its `Content-Type` header is not supported (for example, sending `text/plain` to a JSON-only endpoint).
- **`422 Unprocessable Content`**: The request syntax and JSON parsing succeeded, and the content type is understood, but the semantic content cannot be processed (for example, a date range where `endDate < startDate` or domain validation rules). Note: many REST APIs (including NestJS's default `ValidationPipe`) standardize on `400 Bad Request` for all DTO validation failures, while others use `400` for malformed JSON/types and `422` for semantic validation errors. Either choice is valid if applied consistently across your API contract.
- **`429 Too Many Requests`**: The client exceeded a rate-limiting budget. Include a `Retry-After` header (in seconds or HTTP-date format) so well-behaved clients back off cleanly.

#### Server Errors (`5xx`)

- **`500 Internal Server Error`**: An unexpected bug or unhandled failure inside the application process (e.g., null dereference, unhandled database error). Never expose raw stack traces or SQL text in the response body.
- **`502 Bad Gateway`**: A reverse proxy or gateway received an invalid, corrupted, or prematurely closed response from an upstream server (for example, Nginx received a TCP `RST` because your Node.js process crashed mid-request).
- **`503 Service Unavailable`**: The server is temporarily unable to handle requests due to overload, maintenance, or a failed readiness dependency (such as a down PostgreSQL database). Can include `Retry-After`.
- **`504 Gateway Timeout`**: A reverse proxy or gateway waited for an upstream server to respond and hit its configured upstream timeout before headers arrived.

### Subtle Status Code Distinctions

| Comparison | When to Use the First | When to Use the Second |
| :--- | :--- | :--- |
| `401` vs `403` | Missing, expired, or invalid credentials ("Who are you?") | Valid credentials, insufficient role/permission ("I know you, and you may not do this") |
| `400` vs `422` | Malformed JSON, wrong primitive types, invalid query syntax | Valid JSON schema, but violates domain semantics (or standardize on `400` with structured error codes) |
| `409` vs `412` | Conflicts with server domain state (duplicate unique key, bad state machine transition) | Explicit HTTP conditional header (`If-Match` / `If-Unmodified-Since`) evaluated to false |
| `502` vs `503` vs `504` | Upstream returned invalid/broken HTTP or reset connection | Server intentionally shedding load or dependency not ready | Upstream took too long and timed out |

---

## Essential Wire Headers for API Semantics

Status codes do not work in isolation; several HTTP headers complete the protocol contract:

1. **`Content-Type`**: Declares the exact media type of the body so parsers do not guess. For JSON APIs, return `application/json; charset=utf-8` (or `application/problem+json; charset=utf-8` for RFC 9457 error envelopes). On incoming requests with bodies (`POST`, `PUT`, `PATCH`), verify `Content-Type` is `application/json` (or `415 Unsupported Media Type` otherwise) to prevent MIME confusion. Always pair responses with `X-Content-Type-Options: nosniff` so browsers never MIME-sniff JSON or text into executable HTML/JavaScript.
2. **`Location`**: Required best practice on `201 Created` (pointing to the canonical URI of the new resource, e.g., `/api/v1/workspaces/ws_alpha/documents/doc_123`) and mandatory on `301`/`302`/`303`/`307`/`308` redirects.
3. **`Allow`**: Mandatory on `405 Method Not Allowed` (e.g., `Allow: GET, HEAD, POST`), informing clients which methods are legal on that URI.
4. **`Retry-After`**: Advisory backoff interval on `429 Too Many Requests` and `503 Service Unavailable` (e.g., `Retry-After: 30`), preventing thundering-herd retries.

::::exercise{id="ex-m03-http-status-triage" type="predict-output" title="Classify Wire Method, Status Code, and Companion Headers"}
Before writing our HTTP server lab, predict the exact **HTTP status code** and **required companion header** (if any) for each of these five production scenarios:

1. A client sends `POST /api/v1/workspaces/ws_1/documents` with valid JSON and the server assigns `doc_42`.
2. A client sends `POST /api/v1/workspaces/ws_1/documents` with `Content-Type: text/plain` to a JSON-only endpoint.
3. A client sends a valid Bearer token belonging to a workspace `reader` and attempts `PATCH /api/v1/workspaces/ws_1/documents/doc_42`.
4. A client sends `DELETE /api/v1/workspaces/ws_1/documents` (targeting the collection URI, which only supports `GET`, `HEAD`, and `POST`).
5. A client sends `PATCH /api/v1/workspaces/ws_1/documents/doc_42` with `If-Match: "abc123"`, but the document's current `ETag` is `"def456"`.

Also explain in 2 sentences why returning `200 OK` with `{ "error": "Database timeout" }` breaks both CDN caching and Prometheus alerting.

:::hint{title="Check RFC 9110 companion headers"}
Scenarios 1 and 4 both require specific response headers mandated or strongly recommended by RFC 9110: one points clients to the new resource URI, and the other tells clients which verbs are legal on that path.
:::

:::hint{title="Distinguish 401 vs 403 and 409 vs 412"}
In scenario 3, authentication already succeeded—the server knows *who* the caller is. In scenario 5, the conflict was triggered specifically by an explicit HTTP conditional header (`If-Match`), not an internal domain invariant.
:::

:::solution
1. **`201 Created`** with **`Location: /api/v1/workspaces/ws_1/documents/doc_42`** (plus `Content-Type: application/json; charset=utf-8` and the created JSON representation).
2. **`415 Unsupported Media Type`** (optionally with `Accept-Post: application/json`). Do not use `400` when the media type itself is rejected before JSON parsing.
3. **`403 Forbidden`** (no `WWW-Authenticate` header). Authentication succeeded; the caller simply lacks write permission. Returning `401` here would trap SPA clients in an infinite login/token-refresh loop.
4. **`405 Method Not Allowed`** with mandatory **`Allow: GET, HEAD, POST`**. The path exists, so `404` would be misleading.
5. **`412 Precondition Failed`**. Use `412` whenever an explicit HTTP precondition header (`If-Match` / `If-Unmodified-Since`) fails, reserving `409 Conflict` for domain-state conflicts like duplicate titles.

**Why `200 OK` with `{ "error": "Database timeout" }` breaks infrastructure:** First, reverse proxies and CDNs treat `200 OK` as a valid cacheable response (unless `Cache-Control: no-store` prevents it), potentially serving the transient database error to every subsequent user until the TTL expires. Second, HTTP-layer observability (Nginx access logs, API gateways, Prometheus `http_requests_total{status=~"5.."}` alerts) classifies `200` as healthy traffic, completely masking an active database outage from SLO dashboards and on-call pagers.
:::
::::

---

## Incremental Lab: Building `http-semantics-lab.mjs`

Rather than reading a 200-line script all at once, let us construct a self-contained Node.js 24 HTTP server and verification harness (`http-semantics-lab.mjs`) step by step. Each step adds one cohesive HTTP protocol capability so you can trace every wire decision before moving on.

### Step 1: In-Memory Store and Wire Helpers

- **File:** `http-semantics-lab.mjs`
- **Action:** Create (**partial** — foundation helpers)
- **Layer / Responsibility:** HTTP wire framing (`Content-Type`, exact UTF-8 `Content-Length`, `X-Content-Type-Options: nosniff`) and streaming JSON body deserialization.
- **Dependencies:** Node.js 24 built-ins only (`node:http`, `node:assert/strict`).

Create `http-semantics-lab.mjs` with the in-memory `docs` map, a JSON response writer, and a stream reader that distinguishes malformed JSON from socket errors:

```js
// http-semantics-lab.mjs (partial — Step 1: store & wire helpers)
import http from 'node:http';
import assert from 'node:assert/strict';

const docs = new Map();
let nextId = 1;

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}
```

**Why these details matter:**
- `Buffer.byteLength(body)` computes the exact UTF-8 **byte** length rather than `body.length` (UTF-16 code units). If a document title contains multi-byte emoji or accented characters, `body.length` under-reports `Content-Length`, causing HTTP/1.1 clients to truncate the JSON body mid-character.
- `X-Content-Type-Options: nosniff` prevents browsers from ignoring `application/json` and interpreting user-supplied strings as HTML.
- `readJsonBody` buffers incoming TCP chunks and wraps `JSON.parse` in `try/catch` so syntax errors reject deterministically with `INVALID_JSON` (which handlers translate to `400 Bad Request`) instead of crashing the server or turning into `500`.

### Step 2: Collection Endpoint — `GET` and `HEAD`

- **File:** `http-semantics-lab.mjs`
- **Action:** Modify (append `http.createServer` and `/documents` read handlers — **partial**)
- **Layer / Responsibility:** Safe, cacheable collection reads where `HEAD` computes the exact same `Content-Length` as `GET` without transmitting body bytes.
- **Dependencies:** Uses `http`, `docs`, and `sendJson` from Step 1.

Append the server skeleton and the `/documents` `GET`/`HEAD` branch:

```js
// http-semantics-lab.mjs (partial — Step 2: server skeleton + collection GET/HEAD)
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const method = req.method ?? 'GET';

  if (url.pathname === '/documents') {
    if (method === 'GET' || method === 'HEAD') {
      const body = JSON.stringify({ data: Array.from(docs.values()) });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }

    // Step 3 (POST and 405 + Allow) goes right here
  }

  // Step 4 & 5 (singleton /documents/:id and 404 fallback) go right here
});
```

**How it works:** Notice that `GET` and `HEAD` share the exact same header calculation, including `Content-Length: Buffer.byteLength(body)`. Only the final line differs: `res.end(undefined)` closes the response after the header block for `HEAD`. This honors RFC 9110 §9.3.2, allowing caches and clients to inspect metadata and byte size without paying body transfer cost.

### Step 3: Collection `POST` Creation and `405 Method Not Allowed`

- **File:** `http-semantics-lab.mjs`
- **Action:** Modify (replace the Step 3 placeholder inside `if (url.pathname === '/documents')` — **partial**)
- **Layer / Responsibility:** Enforcing media-type validation (`415`), JSON syntax & field validation (`400`), case-insensitive duplicate detection (`409`), resource creation (`201 + Location`), and method rejection (`405 + Allow`).
- **Dependencies:** Uses `readJsonBody`, `sendJson`, `docs`, and `nextId` from Step 1.

Insert the `POST` handler and the collection-level `405` fallback inside `if (url.pathname === '/documents')`:

```js
// http-semantics-lab.mjs (partial — Step 3: inside if (url.pathname === '/documents'))
    if (method === 'POST') {
      if (!req.headers['content-type']?.startsWith('application/json')) {
        sendJson(res, 415, { error: 'Expected application/json' });
        return;
      }

      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: 'Malformed JSON body' });
        return;
      }

      if (typeof body?.title !== 'string' || !body.title.trim()) {
        sendJson(res, 400, { error: 'title must be a non-empty string' });
        return;
      }

      const normalizedTitle = body.title.trim();
      const duplicate = Array.from(docs.values()).some(
        (d) => d.title.toLowerCase() === normalizedTitle.toLowerCase(),
      );
      if (duplicate) {
        sendJson(res, 409, { error: 'A document with that title already exists' });
        return;
      }

      const id = `doc_${nextId++}`;
      const record = { id, title: normalizedTitle };
      docs.set(id, record);
      sendJson(res, 201, record, { Location: `/documents/${id}` });
      return;
    }

    sendJson(res, 405, { error: `Method ${method} not allowed on /documents` }, {
      Allow: 'GET, HEAD, POST',
    });
    return;
```

**Why the checks run in this exact order:**
1. **`415` before parsing**: Checking `Content-Type` first avoids wasting CPU running `JSON.parse` on a `text/plain` or `multipart/form-data` stream.
2. **`400` before domain lookup**: Validating JSON syntax and verifying `title` is a non-empty string guarantees we never query storage with malformed data.
3. **`409` before mutating**: Checking case-insensitive duplicates returns `409 Conflict` cleanly without incrementing `nextId`.
4. **`201 + Location`**: Returning `Location: /documents/doc_1` tells the client the canonical URI of the newly minted resource.
5. **`405 + Allow`**: Any verb other than `GET`, `HEAD`, or `POST` (such as `DELETE /documents`) reaches the bottom of the `/documents` block and receives `405` paired with `Allow: GET, HEAD, POST`.

### Step 4: Singleton Reads (`GET`/`HEAD`) and Idempotent `PUT` Upsert

- **File:** `http-semantics-lab.mjs`
- **Action:** Modify (replace the Step 4 & 5 placeholder inside `http.createServer` — **partial**)
- **Layer / Responsibility:** Singleton resource retrieval (`200` / `404`), `HEAD` metadata inspection, and idempotent client-addressed replacement (`PUT` returning `201` on first create and `200` on subsequent identical replacements).
- **Dependencies:** Uses `docs`, `readJsonBody`, and `sendJson`.

Add the `/documents/:id` route matcher with `GET`, `HEAD`, and `PUT`:

```js
// http-semantics-lab.mjs (partial — Step 4: singleton GET/HEAD and PUT)
  const match = url.pathname.match(/^\/documents\/([a-zA-Z0-9_-]+)$/);
  if (match) {
    const id = match[1];

    if (method === 'GET' || method === 'HEAD') {
      const record = docs.get(id);
      if (!record) {
        sendJson(res, 404, { error: 'Document not found' });
        return;
      }
      const body = JSON.stringify(record);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }

```

The read path computes the same metadata for GET and HEAD but suppresses the latter’s body. Try both with a missing ID before tracing the successful branch.

Still inside the open match block in `http-semantics-lab.mjs`, append this partial PUT branch. Keep the reads above it. Check existence before replacing the map entry so the response distinguishes creation from replacement.

```js
    if (method === 'PUT') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: 'Malformed JSON body' });
        return;
      }
      if (typeof body?.title !== 'string' || !body.title.trim()) {
        sendJson(res, 400, { error: 'title must be a non-empty string' });
        return;
      }
      const existed = docs.has(id);
      const record = { id, title: body.title.trim() };
      docs.set(id, record);
      sendJson(res, existed ? 200 : 201, record, existed ? {} : { Location: `/documents/${id}` });
      return;
    }

    // Step 5 (DELETE and singleton 405) goes right here
  }
```

**Why `PUT` is idempotent here:** Unlike `POST`, the client chooses the exact resource URI (`/documents/doc_custom`) and sends the complete representation. The first call stores `{ id: 'doc_custom', title: 'Idempotent Doc' }` and returns `201 Created` + `Location`. Calling it a second or tenth time overwrites the same key with the identical record and returns `200 OK`—resulting server state is completely invariant under retries.

### Step 5: Singleton `DELETE` (`204` vs `404`), `405`, and Route `404` Fallback

- **File:** `http-semantics-lab.mjs`
- **Action:** Modify (finish `if (match)` and add the unknown-route `404` fallback — **partial**)
- **Layer / Responsibility:** Emitting a bodyless `204 No Content` on first delete, `404 Not Found` on subsequent deletes, `405 + Allow` on unsupported verbs, and `404` on unknown paths.
- **Dependencies:** Uses `docs` and `sendJson`.

Insert the `DELETE` handler and fallbacks:

```js
// http-semantics-lab.mjs (partial — Step 5: DELETE, singleton 405, and 404 fallback)
    if (method === 'DELETE') {
      if (!docs.delete(id)) {
        sendJson(res, 404, { error: 'Document not found' });
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    sendJson(res, 405, { error: `Method ${method} not allowed` }, {
      Allow: 'GET, HEAD, PUT, DELETE',
    });
    return;
  }

  sendJson(res, 404, { error: 'Route not found' });
```

**Failure-mode note:** Look at `res.writeHead(204); res.end();`. We intentionally pass zero headers for `Content-Type` and write zero bytes. Writing a JSON body after `204` violates HTTP/1.1 framing rules and desynchronizes persistent keep-alive TCP sockets on proxies and strict clients.

::::exercise{id="ex-m03-http-204-desync-bug" type="find-the-bug" title="Spot Three HTTP Protocol Bugs in a Document Handler"}
A teammate wrote the following Express-style handlers to "simplify" document deletion and method checking. Identify all **three** RFC 9110 protocol bugs in this code, explain what breaks in production for each bug, and write the corrected version:

```js
// Buggy snippet — find all 3 HTTP semantic violations
app.get('/documents/:id/delete', (req, res) => {
  const removed = docs.delete(req.params.id);
  if (!removed) {
    return res.status(200).json({ ok: false, error: 'Not found' });
  }
  return res.status(204).json({ deleted: true, id: req.params.id });
});

app.all('/documents', (req, res) => {
  return res.status(405).json({ error: 'Method not allowed' });
});
```

:::hint{title="Check method safety and response status codes"}
Look closely at the HTTP verb used for deletion, the status code returned when a record is missing, and what happens when `.json(...)` is chained onto `status(204)`.
:::

:::hint{title="Check RFC 9110 mandatory headers on 405"}
Look at the second handler (`app.all('/documents', ...)`). What header does RFC 9110 §15.5.6 *require* every `405 Method Not Allowed` response to include?
:::

:::solution
**The three protocol bugs:**
1. **Destructive state mutation behind `GET` (`/documents/:id/delete`)**: `GET` must be safe. Browser prefetchers, Slack link unfurlers, and corporate email security scanners automatically crawl `GET` links and will silently delete documents. Worse, returning `200 OK` on missing records lies to monitoring and clients.
2. **Sending a JSON body with `204 No Content`**: Calling `res.status(204).json({ deleted: true })` violates RFC 9110 §15.3.5. HTTP/1.1 keep-alive connections expect zero body bytes after `204` headers; leftover bytes can corrupt the next response on the same TCP socket (response desynchronization).
3. **Omitting the `Allow` header on `405 Method Not Allowed`**: RFC 9110 §15.5.6 requires an `Allow` header listing the supported methods on that target URI.

**Corrected version:**
```js
app.delete('/documents/:id', (req, res) => {
  const removed = docs.delete(req.params.id);
  if (!removed) {
    return res.status(404).json({ error: 'Document not found' });
  }
  return res.status(204).end();
});

app.all('/documents', (req, res) => {
  return res
    .status(405)
    .set('Allow', 'GET, HEAD, POST')
    .json({ error: `Method ${req.method} not allowed on /documents` });
});
```

**Verification:** Sending `DELETE /documents/doc_1` returns `204` with an empty body (`Content-Length` absent or `0`), a repeated `DELETE` returns `404`, and `DELETE /documents` returns `405` with `Allow: GET, HEAD, POST`.
:::
::::

### Step 6: Automated Loopback Verification Harness

- **File:** `http-semantics-lab.mjs`
- **Action:** Modify (append loopback server startup and live `fetch` assertions — **partial**, completing the file)
- **Layer / Responsibility:** End-to-end wire verification over ephemeral loopback port `0` (so tests never collide with port `3000`).
- **Dependencies:** Built-in `fetch` and `assert` from Step 1.

First, bind the server to port `0` and verify `POST` (`201 + Location`), duplicate `POST` (`409`), and `HEAD` (`200` with `Content-Length > 0` and empty body):

```js
// http-semantics-lab.mjs (partial — Step 6a: boot + POST / 409 / HEAD assertions)
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

try {
  // 1. POST creates resource with 201 + Location
  const created = await fetch(`${base}/documents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Architecture Spec' }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('location'), '/documents/doc_1');
  console.log('1. POST /documents ->', created.status, created.headers.get('location'), await created.json());

  // 2. Duplicate POST returns 409 Conflict
  const dup = await fetch(`${base}/documents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'architecture spec' }),
  });
  assert.equal(dup.status, 409);
  console.log('2. Duplicate POST ->', dup.status, await dup.json());

  // 3. HEAD returns identical Content-Length with empty body
  const headRes = await fetch(`${base}/documents/doc_1`, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.ok(Number(headRes.headers.get('content-length')) > 0);
  assert.equal(await headRes.text(), '');
  console.log('3. HEAD /documents/doc_1 ->', headRes.status, 'Content-Length:', headRes.headers.get('content-length'));

  // Step 6b (PUT, 405 + Allow, DELETE 204/404) goes right here
} finally {
  server.close();
}
```

Now insert the remaining assertions inside the `try` block to verify idempotent `PUT` (`201` then `200`), `405 + Allow` on `DELETE /documents`, and idempotent `DELETE` (`204` then `404`):

```js
// http-semantics-lab.mjs (partial — Step 6b: inside try { ... } after HEAD check)
  // 4. PUT is idempotent across repeated identical calls
  const put1 = await fetch(`${base}/documents/doc_custom`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Idempotent Doc' }),
  });
  const put2 = await fetch(`${base}/documents/doc_custom`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Idempotent Doc' }),
  });
  assert.equal(put1.status, 201);
  assert.equal(put2.status, 200);
  console.log('4. Repeated PUT /documents/doc_custom ->', put1.status, 'then', put2.status);

  // 5. Unsupported method on collection returns 405 + Allow
  const notAllowed = await fetch(`${base}/documents`, { method: 'DELETE' });
  assert.equal(notAllowed.status, 405);
  assert.equal(notAllowed.headers.get('allow'), 'GET, HEAD, POST');
  console.log('5. DELETE /documents ->', notAllowed.status, 'Allow:', notAllowed.headers.get('allow'));

  // 6. DELETE returns 204 No Content, second DELETE returns 404 (idempotent state)
  const del1 = await fetch(`${base}/documents/doc_1`, { method: 'DELETE' });
  assert.equal(del1.status, 204);
  assert.equal(await del1.text(), '');
  const del2 = await fetch(`${base}/documents/doc_1`, { method: 'DELETE' });
  assert.equal(del2.status, 404);
  console.log('6. DELETE /documents/doc_1 ->', del1.status, 'then', del2.status);
```

Run your assembled experiment:

```bash
node http-semantics-lab.mjs
```

Expected output:

```text
1. POST /documents -> 201 /documents/doc_1 { id: 'doc_1', title: 'Architecture Spec' }
2. Duplicate POST -> 409 { error: 'A document with that title already exists' }
3. HEAD /documents/doc_1 -> 200 Content-Length: 43
4. Repeated PUT /documents/doc_custom -> 201 then 200
5. DELETE /documents -> 405 Allow: GET, HEAD, POST
6. DELETE /documents/doc_1 -> 204 then 404
```

Notice step 3 closely: `HEAD` sends `Content-Length: 43` (the byte length of the JSON body that `GET` *would* have returned), while writing zero bytes to the socket. That lets clients inspect resource metadata, byte size, and `ETag` headers without transferring large payloads.

::::complete-implementation{id="impl-m03-http-semantics-lab" file="http-semantics-lab.mjs" title="Complete http-semantics-lab.mjs"}
Compare your incrementally assembled lab script against this synchronized complete version.

```js
// http-semantics-lab.mjs — Node.js 24 built-ins only
import http from 'node:http';
import assert from 'node:assert/strict';

const docs = new Map();
let nextId = 1;

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const method = req.method ?? 'GET';

  if (url.pathname === '/documents') {
    if (method === 'GET' || method === 'HEAD') {
      const body = JSON.stringify({ data: Array.from(docs.values()) });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }

    if (method === 'POST') {
      if (!req.headers['content-type']?.startsWith('application/json')) {
        sendJson(res, 415, { error: 'Expected application/json' });
        return;
      }

      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: 'Malformed JSON body' });
        return;
      }

      if (typeof body?.title !== 'string' || !body.title.trim()) {
        sendJson(res, 400, { error: 'title must be a non-empty string' });
        return;
      }

      const normalizedTitle = body.title.trim();
      const duplicate = Array.from(docs.values()).some(
        (d) => d.title.toLowerCase() === normalizedTitle.toLowerCase(),
      );
      if (duplicate) {
        sendJson(res, 409, { error: 'A document with that title already exists' });
        return;
      }

      const id = `doc_${nextId++}`;
      const record = { id, title: normalizedTitle };
      docs.set(id, record);
      sendJson(res, 201, record, { Location: `/documents/${id}` });
      return;
    }

    sendJson(res, 405, { error: `Method ${method} not allowed on /documents` }, {
      Allow: 'GET, HEAD, POST',
    });
    return;
  }

  const match = url.pathname.match(/^\/documents\/([a-zA-Z0-9_-]+)$/);
  if (match) {
    const id = match[1];

    if (method === 'GET' || method === 'HEAD') {
      const record = docs.get(id);
      if (!record) {
        sendJson(res, 404, { error: 'Document not found' });
        return;
      }
      const body = JSON.stringify(record);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }

    if (method === 'PUT') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: 'Malformed JSON body' });
        return;
      }
      if (typeof body?.title !== 'string' || !body.title.trim()) {
        sendJson(res, 400, { error: 'title must be a non-empty string' });
        return;
      }
      const existed = docs.has(id);
      const record = { id, title: body.title.trim() };
      docs.set(id, record);
      sendJson(res, existed ? 200 : 201, record, existed ? {} : { Location: `/documents/${id}` });
      return;
    }

    if (method === 'DELETE') {
      if (!docs.delete(id)) {
        sendJson(res, 404, { error: 'Document not found' });
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    sendJson(res, 405, { error: `Method ${method} not allowed` }, {
      Allow: 'GET, HEAD, PUT, DELETE',
    });
    return;
  }

  sendJson(res, 404, { error: 'Route not found' });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

try {
  const created = await fetch(`${base}/documents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Architecture Spec' }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('location'), '/documents/doc_1');
  console.log('1. POST /documents ->', created.status, created.headers.get('location'), await created.json());

  const dup = await fetch(`${base}/documents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'architecture spec' }),
  });
  assert.equal(dup.status, 409);
  console.log('2. Duplicate POST ->', dup.status, await dup.json());

  const headRes = await fetch(`${base}/documents/doc_1`, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.ok(Number(headRes.headers.get('content-length')) > 0);
  assert.equal(await headRes.text(), '');
  console.log('3. HEAD /documents/doc_1 ->', headRes.status, 'Content-Length:', headRes.headers.get('content-length'));

  const put1 = await fetch(`${base}/documents/doc_custom`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Idempotent Doc' }),
  });
  const put2 = await fetch(`${base}/documents/doc_custom`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Idempotent Doc' }),
  });
  assert.equal(put1.status, 201);
  assert.equal(put2.status, 200);
  console.log('4. Repeated PUT /documents/doc_custom ->', put1.status, 'then', put2.status);

  const notAllowed = await fetch(`${base}/documents`, { method: 'DELETE' });
  assert.equal(notAllowed.status, 405);
  assert.equal(notAllowed.headers.get('allow'), 'GET, HEAD, POST');
  console.log('5. DELETE /documents ->', notAllowed.status, 'Allow:', notAllowed.headers.get('allow'));

  const del1 = await fetch(`${base}/documents/doc_1`, { method: 'DELETE' });
  assert.equal(del1.status, 204);
  assert.equal(await del1.text(), '');
  const del2 = await fetch(`${base}/documents/doc_1`, { method: 'DELETE' });
  assert.equal(del2.status, 404);
  console.log('6. DELETE /documents/doc_1 ->', del1.status, 'then', del2.status);
} finally {
  server.close();
}
```
::::

::::exercise{id="ex-m03-http-patch-extension" type="your-turn" title="Add Strict PATCH /documents/:id and Verify Allow Header"}
**Target file:** `http-semantics-lab.mjs` (modify the singleton `/documents/:id` handler and test harness)

Extend `http-semantics-lab.mjs` to support `PATCH /documents/:id` with strict media-type checking and updated `Allow` metadata.

**Constraints:**
- Reject non-JSON `Content-Type` headers on `PATCH` with `415 Unsupported Media Type`.
- Return `404 Not Found` if `:id` does not exist (unlike `PUT`, `PATCH` modifies an existing resource rather than creating one).
- Validate that `title` is a non-empty string (`400 Bad Request` on invalid JSON or blank title), update the stored record, and return `200 OK`.
- Update the singleton `405` response's `Allow` header to `GET, HEAD, PUT, PATCH, DELETE`.
- Add automated assertions proving: (1) `PATCH` with `text/plain` returns `415`, (2) valid `PATCH` updates the title with `200`, and (3) `POST /documents/doc_custom` returns `405` with `Allow: GET, HEAD, PUT, PATCH, DELETE`.

```js
// Exercise starter (partial — inside if (match) in http-semantics-lab.mjs)
if (method === 'PATCH') {
  // 1. Check Content-Type -> 415
  // 2. Verify record exists -> 404
  // 3. Parse JSON & validate non-empty title -> 400
  // 4. Update record in docs Map & return 200
}
```

:::hint{title="Check existence and media type order"}
Reject `415 Unsupported Media Type` before reading the request stream, then check `const existing = docs.get(id)` so missing IDs return `404` before attempting any update.
:::

:::hint{title="Updating the Allow header"}
Remember to update the singleton `405` fallback right below `DELETE` from `Allow: 'GET, HEAD, PUT, DELETE'` to `Allow: 'GET, HEAD, PUT, PATCH, DELETE'`, then test with `fetch(\`${base}/documents/doc_custom\`, { method: 'POST' })`.
:::

:::solution
```js
// Inside if (match) in http-semantics-lab.mjs
if (method === 'PATCH') {
  if (!req.headers['content-type']?.startsWith('application/json')) {
    sendJson(res, 415, { error: 'Expected application/json' });
    return;
  }
  const existing = docs.get(id);
  if (!existing) {
    sendJson(res, 404, { error: 'Document not found' });
    return;
  }
  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    sendJson(res, 400, { error: 'Malformed JSON body' });
    return;
  }
  if (typeof body?.title !== 'string' || !body.title.trim()) {
    sendJson(res, 400, { error: 'title must be a non-empty string' });
    return;
  }
  const updated = { ...existing, title: body.title.trim() };
  docs.set(id, updated);
  sendJson(res, 200, updated);
  return;
}
```

Update the singleton `405` header to `Allow: 'GET, HEAD, PUT, PATCH, DELETE'` and add these assertions before `server.close()`:

```js
const badPatch = await fetch(`${base}/documents/doc_custom`, {
  method: 'PATCH',
  headers: { 'Content-Type': 'text/plain' },
  body: 'not json',
});
assert.equal(badPatch.status, 415);

const goodPatch = await fetch(`${base}/documents/doc_custom`, {
  method: 'PATCH',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ title: 'Patched Doc' }),
});
assert.equal(goodPatch.status, 200);
assert.equal((await goodPatch.json()).title, 'Patched Doc');

const badVerb = await fetch(`${base}/documents/doc_custom`, { method: 'POST' });
assert.equal(badVerb.status, 405);
assert.equal(badVerb.headers.get('allow'), 'GET, HEAD, PUT, PATCH, DELETE');
```

**Why this works:** `PATCH` preserves the distinction between partial updates on existing resources (`404` if missing) and full client-addressed replacement (`PUT`, which can upsert `201`). Checking `Content-Type` before parsing prevents MIME-confusion attacks and avoids buffering unsupported payloads.

**Verification:** Run `node http-semantics-lab.mjs` and confirm all assertions pass with exit code `0`.
:::
::::

---

## Common Mistakes and Production Failure Scenarios

1. **Mutating state inside `GET` endpoints.** Email clients, Slack link unfurlers, and browser prefetchers issue `GET` requests automatically. A classic real-world outage happens when a password-reset or unsubscribe confirmation executes on `GET /confirm?token=...`: the recipient's corporate antivirus scans every URL in the email via `GET`, consuming the one-time token before the user ever clicks it. State-changing actions must require `POST`, `PUT`, `PATCH`, or `DELETE`.
2. **Returning `204 No Content` with a body.** Some developers write `res.status(204).json({ deleted: true })`. HTTP/1.1 keep-alive connections frame responses using status code rules: proxies and clients immediately finish reading a `204` after the header block, so any leftover body bytes corrupt the *next* HTTP response on that persistent TCP connection (a form of response desynchronization).
3. **Returning `401` when a logged-in user lacks permission.** Frontend SPAs typically intercept `401` responses to trigger automatic token refresh or redirect the user to `/login`. Returning `401` instead of `403` for a permission denial traps legitimate users in an infinite login-redirect loop.
4. **Leaking `403` vs `404` across tenant boundaries.** If Workspace A requests `/api/v1/workspaces/ws_a/documents/doc_from_ws_b`, returning `403` confirms that `doc_from_ws_b` exists in another tenant. Returning `404 Not Found` prevents cross-tenant existence probing.
5. **Omitting `Allow` on `405 Method Not Allowed`.** Returning `405` without `Allow` violates RFC 9110 §15.5.6 and breaks automated API clients and conformance suites.

---

## References and Further Reading

- [RFC 9110: HTTP Semantics](https://www.rfc-editor.org/rfc/rfc9110)
- [MDN: HTTP Request Methods](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Methods)
- [MDN: HTTP Response Status Codes](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status)
