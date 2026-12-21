## Prerequisites and Learning Objectives

Before starting this lesson, you should have completed [HTTP, HTTPS, TLS, and the End-to-End Request Lifecycle](/lesson/http-https-tls), [Building a Minimal HTTP Server Without a Framework](/lesson/minimal-http-server), and [DocuFlow Milestone 1: Modular Architecture and Test Harness](/lesson/docuflow-modular-architecture). You already understand how HTTP/1.1 messages travel over TCP as a start-line, headers, and an optional body, and you have a running NestJS workspace with automated Supertest assertions.

By the end of this lesson, you will be able to:

- Distinguish **safe**, **idempotent**, and **cacheable** HTTP methods according to RFC 9110 and explain how proxies, browsers, and retry libraries rely on those guarantees.
- Choose the exact HTTP status code across the `2xx`, `3xx`, `4xx`, and `5xx` families without conflating authentication (`401`) with authorization (`403`), syntax errors (`400`) with semantic conflicts (`409`/`412`/`422`), or upstream failures (`502`/`503`/`504`).
- Emit required companion headers (`Location`, `Allow`, `Content-Type`, `Retry-After`) so HTTP clients and intermediaries behave predictably.
- Verify method and status-code semantics against a runnable local HTTP server.

---

## The Motivating Engineering Problem

Consider an API written by a team that treats HTTP as nothing more than a dumb pipe for JSON:

- Every endpoint uses `POST /api/action` or `GET /api/deleteDocument?id=42`.
- Every response returns `200 OK`, even when something fails, with a body like `{ "ok": false, "error": "Document not found" }`.
- Malformed user input triggers an uncaught exception that returns `500 Internal Server Error`.

This style of API breaks almost every piece of infrastructure sitting between the client and your server:

1. **Link prefetchers and crawlers destroy data.** Browsers, corporate email security scanners, and search crawlers assume `GET` requests are safe to issue automatically. Putting a destructive action behind `GET /api/deleteDocument?id=42` lets a browser prefetcher or security scanner wipe user records without the user clicking anything.
2. **Load balancers and monitoring alert on user typos.** Reverse proxies, API gateways, and alerting pipelines track `5xx` error rates as server outages. Returning `500` when a client sends a missing field triggers false-positive pages at 3:00 AM, while returning `200 OK` on database crashes hides real outages from every HTTP metric.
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

---

## Executable Local Experiment: Verifying HTTP Method and Status Semantics

Let us build a self-contained experiment using only Node.js 24 built-ins (`node:http`, `node:assert/strict`) that implements proper `GET`, `HEAD`, `POST`, `PUT`, `DELETE`, `405` + `Allow`, `409`, and `204` semantics and exercises every contract with live HTTP requests over loopback.

Save this file as `http-semantics-lab.mjs` (dependencies: Node.js 24 built-ins only):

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

  // Collection endpoint: /documents
  if (url.pathname === '/documents') {
    if (method === 'GET' || method === 'HEAD') {
      const body = JSON.stringify({ data: Array.from(docs.values()) });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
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

  // Singleton endpoint: /documents/:id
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
  // 1. POST creates resource with 201 + Location
  const created = await fetch(`${base}/documents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Architecture Spec' }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('location'), '/documents/doc_1');
  const createdJson = await created.json();
  console.log('1. POST /documents ->', created.status, created.headers.get('location'), createdJson);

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
} finally {
  server.close();
}
```

Run the experiment:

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

---

## Common Mistakes and Production Failure Scenarios

1. **Mutating state inside `GET` endpoints.** Email clients, Slack link unfurlers, and browser prefetchers issue `GET` requests automatically. A classic real-world outage happens when a password-reset or unsubscribe confirmation executes on `GET /confirm?token=...`: the recipient's corporate antivirus scans every URL in the email via `GET`, consuming the one-time token before the user ever clicks it. State-changing actions must require `POST`, `PUT`, `PATCH`, or `DELETE`.
2. **Returning `204 No Content` with a body.** Some developers write `res.status(204).json({ deleted: true })`. HTTP/1.1 keep-alive connections frame responses using status code rules: proxies and clients immediately finish reading a `204` after the header block, so any leftover body bytes corrupt the *next* HTTP response on that persistent TCP connection (a form of response desynchronization).
3. **Returning `401` when a logged-in user lacks permission.** Frontend SPAs typically intercept `401` responses to trigger automatic token refresh or redirect the user to `/login`. Returning `401` instead of `403` for a permission denial traps legitimate users in an infinite login-redirect loop.
4. **Leaking `403` vs `404` across tenant boundaries.** If Workspace A requests `/api/v1/workspaces/ws_a/documents/doc_from_ws_b`, returning `403` confirms that `doc_from_ws_b` exists in another tenant. Returning `404 Not Found` prevents cross-tenant existence probing.
5. **Omitting `Allow` on `405 Method Not Allowed`.** Returning `405` without `Allow` violates RFC 9110 §15.5.6 and breaks automated API clients and conformance suites.

---

## Exercises and Knowledge Checks

1. **Classification Drill**: For each scenario below, specify the exact HTTP method, status code, and required companion header (if any):
   - A client creates a new document and the server assigns its ID.
   - A client sends `POST` with `Content-Type: text/plain` to a JSON-only endpoint.
   - A client sends a valid Bearer token for a `reader` member and tries to `PATCH` a document title.
   - A client sends `DELETE` to `/api/v1/workspaces/ws_1/documents` (the collection URI, not a single document).
   - A client sends `PATCH` with `If-Match: "abc123"`, but the document's current `ETag` is `"def456"`.
2. **Experiment Extension**: Extend `http-semantics-lab.mjs` to support `PATCH /documents/:id` with strict `Content-Type: application/json` checking (returning `415` on non-JSON) and add `PATCH` to the singleton's `Allow` header. Verify with an automated assertion that sending `POST /documents/doc_1` returns `405` with `Allow: GET, HEAD, PUT, PATCH, DELETE`.
3. **Failure Analysis**: Why does returning `200 OK` with `{ "error": "Database timeout" }` break upstream CDN caching and Prometheus HTTP error-rate alerts? Trace both consequences.

---

## References and Further Reading

- [RFC 9110: HTTP Semantics](https://www.rfc-editor.org/rfc/rfc9110)
- [MDN: HTTP Request Methods](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Methods)
- [MDN: HTTP Response Status Codes](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status)
