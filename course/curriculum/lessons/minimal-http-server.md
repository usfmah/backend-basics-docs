## Foundation Lab: Where We Stand and What We Are Building

**Optional first build.** This guided raw `node:http` server comes before the dedicated JavaScript/TypeScript and Node runtime lessons in the current sequence. Every implementation step explains the Node API behavior it needs, but you do not need to create this application now. If the runtime is unfamiliar, use the route/response contract and request-lifecycle explanations as a conceptual review, skip hands-on construction, then return after [JavaScript and TypeScript Transition Guide for Programmers](/lesson/js-ts-for-programmers) and [Node.js Runtime, Event Loop, and Concurrency Model](/lesson/nodejs-runtime-event-loop). Later DocuFlow implementation milestones remain the required project-building path.

Across the first seven lessons of Module 1, you traced every layer beneath a backend application:
- Trust boundaries and authoritative server-owned state ([What Backend Engineering Is and Client-Server Architecture](/lesson/what-is-backend)),
- Processes, threads, and non-blocking I/O ([Processes, Threads, and CPU-Bound vs I/O-Bound Work](/lesson/processes-threads-io)),
- Volatile memory vs. durable storage ([Memory, Persistence, and How File Systems Work](/lesson/memory-persistence-filesystems)),
- Interfaces, ports, sockets, and DNS ([IP Addresses, Ports, Sockets, and DNS Resolution](/lesson/networking-ip-sockets-dns)),
- TCP byte streams and framing ([Network Protocol Layering, TCP, and UDP](/lesson/protocol-layers-tcp-udp)),
- HTTP/1.1 wire semantics and TLS ([HTTP, HTTPS, TLS, and the End-to-End Request Lifecycle](/lesson/http-https-tls)), and
- Reverse proxies and health checks ([Reverse Proxies, API Gateways, and Load Balancers](/lesson/proxies-load-balancers)).

Before we touch TypeScript or any web framework like NestJS in Module 2, every serious backend engineer should build a clean HTTP API server **directly on top of raw `node:http`**—with **zero third-party packages**. When you manually parse URLs, match route parameters, read raw request byte streams with size caps, enforce `Content-Type`, handle `404`/`405`/`413`/`415` status codes, and write automated HTTP assertions, frameworks stop feeling like magic. You will know *exactly* what every framework decorator and middleware is doing under the hood.

In this **Foundation Lab**, you will build a complete, testable raw HTTP inventory API supporting:
- `GET /health` — liveness probe returning server status and uptime,
- `GET /items` — list all items stored in server memory,
- `POST /items` — create a validated item with server-generated ID and timestamp (`201 Created` + `Location` header),
- `GET /items/:id` — fetch a single item by ID (`200 OK` or `404 Not Found`),
- `PATCH /items/:id` — partially update an item with strict validation (`200 OK`, `400`, or `404`),
- `DELETE /items/:id` — remove an item (`204 No Content` or `404 Not Found`).

---

## Architecture and Project Layout

Notice one critical design decision we apply even in this tiny framework-free lab: **decouple server construction from binding to a fixed port**.

If your `server.mjs` immediately calls `server.listen(3000)` at import time, your automated tests cannot spin up isolated server instances in parallel without colliding with `EADDRINUSE`! Instead, we split our lab into three clean files:

```text
foundation-http-lab/
├── package.json        # Enables native ESM ("type": "module") and test scripts
├── server.mjs          # Pure createServer() factory + ItemStore + routing + bounded JSON parser
├── index.mjs           # Entry point: binds to 127.0.0.1:3000 and handles SIGINT/SIGTERM shutdown
└── server.test.mjs     # Automated HTTP integration tests using node:test + node:assert/strict
```

Here is the request pipeline inside `server.mjs`:

```mermaid
flowchart TD
    REQ["Incoming HTTP Request (node:http IncomingMessage)"] --> PARSE["Parse Method + URL Pathname (new URL)"]
    PARSE --> ROUTE{"Route Dispatch"}

    ROUTE -->|"GET /health"| HEALTH["Return 200 OK JSON (status, uptimeSeconds)"]
    ROUTE -->|"/items"| ITEMS_COL{"Method Check"}
    ROUTE -->|"/items/:id"| ITEMS_ONE{"Method Check"}
    ROUTE -->|"Unknown Path"| R404["Return 404 Not Found"]

    ITEMS_COL -->|"GET"| LIST["ItemStore.list() -> 200 OK"]
    ITEMS_COL -->|"POST"| BODY1["readJsonBody() (Check Content-Type, 16KB Limit, JSON.parse)"]
    ITEMS_COL -->|"Other"| R405A["Return 405 + Allow: GET, POST"]

    BODY1 -->|"Valid Payload"| CREATE["ItemStore.create() -> 201 Created + Location"]
    BODY1 -->|"Bad Type / Too Large / Invalid JSON"| ERR["Return 415 / 413 / 400 JSON Error"]

    ITEMS_ONE -->|"GET"| GET1["ItemStore.get(id) -> 200 or 404"]
    ITEMS_ONE -->|"PATCH"| PATCH1["readJsonBody() -> Validate -> 200, 400, or 404"]
    ITEMS_ONE -->|"DELETE"| DEL1["ItemStore.delete(id) -> 204 or 404"]
    ITEMS_ONE -->|"Other"| R405B["Return 405 + Allow: GET, PATCH, DELETE"]
```

---

## Dependencies and Environment Setup

- **Runtime**: Node.js 24 LTS (`node -v` should report `v24.x`).
- **Packages**: **None!** Uses only Node.js 24 built-in modules (`node:http`, `node:crypto`, `node:test`, `node:assert/strict`).

Create a fresh directory for this lab:

```bash
mkdir foundation-http-lab
cd foundation-http-lab
```

Create `package.json` to enable standard ECMAScript Modules (`import`/`export`) and convenient npm scripts:

```json
{
  "name": "foundation-http-lab",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "start": "node index.mjs",
    "test": "node --test server.test.mjs"
  }
}
```

---

## Step 1: Implement the Raw HTTP Server (`server.mjs`)

Read through the implementation carefully before saving it—every helper solves a real backend failure mode you studied in Module 1:

1. **Bounded streaming body parser (`readJsonBody`)**: Remember from [Memory, Persistence, and How File Systems Work](/lesson/memory-persistence-filesystems) that an attacker can stream 500 MB of garbage bytes to crash your server with an OOM kill. We track `totalBytes` chunk-by-chunk and immediately abort with `413 Payload Too Large` if the body exceeds `MAX_BODY_BYTES` (`16 * 1024` bytes = 16 KB).
2. **`Content-Type` enforcement**: Before parsing a body on `POST` or `PATCH`, we check that the `Content-Type` media type is `application/json` (allowing optional parameters like `; charset=utf-8`); otherwise we return `415 Unsupported Media Type`.
3. **Strict UTF-8 and JSON parsing**: We decode chunks cleanly via `Buffer.concat(chunks).toString('utf8')`, verify the parsed value is a plain JSON object (not `null`, an array, or a primitive string), and reject malformed JSON with `400 Bad Request`.
4. **Trust boundary & mass-assignment safety**: `POST /items` and `PATCH /items/:id` explicitly check against allowed fields (`name`, `quantity`) and reject unknown fields like `id` or `createdAt`. Server-owned metadata (`id` via `crypto.randomUUID()`, `createdAt`, `updatedAt`) is always generated on the server.
5. **Correct `Content-Length` byte calculation**: `sendJson()` uses `Buffer.byteLength(body, 'utf8')`—never `body.length`—so multi-byte UTF-8 characters never corrupt HTTP/1.1 framing.
6. **HTTP `405 Method Not Allowed` with `Allow` header**: Per RFC 9110, if a path exists (like `/health`) but the client sends `DELETE /health`, returning `405` with `Allow: GET` tells the client the path is valid while the method is forbidden.

Create `server.mjs`:

**Assembly guide for `server.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Define a byte budget and a typed failure carrying the information needed at the HTTP boundary.**

```js part=build-minimal-http-server-server-mjs
// Filename: server.mjs
// Dependencies: Node.js 24 built-ins only
import http from 'node:http';
import crypto from 'node:crypto';

export const MAX_BODY_BYTES = 16 * 1024; // 16 KiB cap against memory exhaustion

// Custom error carrying an explicit HTTP status code and optional headers
class HttpError extends Error {
  constructor(statusCode, message, headers = {}) {
    super(message);
    this.statusCode = statusCode;
    this.headers = headers;
  }
}
```

Only anticipated errors should control status or headers. Check that a plain Error cannot pass the instanceof check you will add later. Sixteen KiB caps a single body, leaving concurrent memory use a separate concern.

**2 · Keep records in a map owned by each store and give absent keys an explicit null result.**

```js part=build-minimal-http-server-server-mjs
// In-memory store (isolated per createServer() instance for clean testing)
export class ItemStore {
  constructor() {
    this.items = new Map();
  }

  list() {
    return Array.from(this.items.values());
  }

  get(id) {
    return this.items.get(id) ?? null;
  }
```

A fresh store isolates one server from another. list copies the collection but shares its objects. Keep callers from modifying those objects in place. Check a new store returns an empty array.

**3 · Allocate identity and timestamps only after the input has passed validation.**

```js part=build-minimal-http-server-server-mjs
  create({ name, quantity }) {
    const now = new Date().toISOString();
    const item = {
      id: crypto.randomUUID(),
      name,
      quantity,
      createdAt: now,
      updatedAt: now,
    };
    this.items.set(item.id, item);
    return item;
  }
```

A generated ID becomes both the map key and the client’s resource identifier. Two creates of the same input still allocate two resources. Check that createdAt and updatedAt initially match.

::::exercise{id="build-minimal-http-server-server-mjs-4" type="your-turn" title="Preserve omitted fields in a patch"}

Continue `server.mjs` at the current insertion point. Implement update(id, patch) inside ItemStore. Return null if absent, preserve identity and creation time, apply only supplied name and quantity, refresh updatedAt and store the returned object.

:::hint
Quantity zero is valid. A truthiness check would silently discard it.
:::

:::hint
Copy existing first, then add each allowed field only when its value differs from undefined.
:::

:::solution
```js part=build-minimal-http-server-server-mjs
  update(id, patch) {
    const existing = this.items.get(id);
    if (!existing) return null;

    const updated = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.quantity !== undefined ? { quantity: patch.quantity } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.items.set(id, updated);
    return updated;
  }
```

After completing the class, create an item with quantity 5 and patch it to 0. Read it back and check that the name survives. An unconditional spread of untrusted keys could also replace id.
:::
::::

**5 · Finish store deletion and define separate writers for JSON and empty responses.**

```js part=build-minimal-http-server-server-mjs
  delete(id) {
    return this.items.delete(id);
  }
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body, 'utf8'),
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function sendNoContent(res) {
  res.writeHead(204, { 'x-content-type-options': 'nosniff' });
  res.end();
}
```

Map.delete returns whether a key existed. Preserve that signal for 404. Verify that a successful deletion uses 204 with no JSON bytes. A Location or Allow header must survive the JSON writer.

**6 · Reject an incompatible media type or an obviously oversized body before retaining any chunks.**

```js part=build-minimal-http-server-server-mjs
// Reads and validates a bounded JSON object body from the raw TCP/HTTP stream
function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const rawContentType = req.headers['content-type'] ?? '';
    const mediaType = rawContentType.split(';')[0].trim().toLowerCase();
    if (mediaType !== 'application/json') {
      // Drain incoming stream so keep-alive connection stays clean before rejecting
      req.resume();
      return reject(new HttpError(415, 'Content-Type must be application/json'));
    }

    // Fast-fail if the client honestly declared an oversized Content-Length
    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      req.resume();
      return reject(new HttpError(413, `Payload exceeds ${maxBytes} byte limit`));
    }
```

Splitting at the semicolon permits a charset parameter. resume drains unused data. A missing length can occur with streaming requests, so this early check cannot enforce the budget on its own.

**7 · Count every incoming byte before retaining it.**

```js part=build-minimal-http-server-server-mjs
    const chunks = [];
    let totalBytes = 0;
    let rejected = false;

    req.on('data', (chunk) => {
      if (rejected) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        rejected = true;
        req.resume();
        reject(new HttpError(413, `Payload exceeds ${maxBytes} byte limit`));
        return;
      }
      chunks.push(chunk);
    });
```

Once over budget, reject once and discard further chunks. Trace two 300-byte chunks against a 512-byte test budget. The second must never reach the array even without Content-Length.

**8 · Parse only complete bodies and separate syntax from shape.**

```js part=build-minimal-http-server-server-mjs
    req.on('end', () => {
      if (rejected) return;
      if (totalBytes === 0) {
        return reject(new HttpError(400, 'Request body must not be empty'));
      }
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return reject(new HttpError(400, 'Malformed JSON payload'));
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return reject(new HttpError(400, 'JSON body must be an object'));
      }
      resolve(parsed);
    });

    req.on('error', (err) => {
      if (!rejected) reject(err);
    });
  });
}
```

The end handler leaves an earlier rejection intact. Empty input, malformed JSON, arrays and null cannot satisfy an object contract. Check that an empty object gets through to field validation while an empty stream fails here.

**9 · Convert a new item request into exactly the fields accepted by the store.**

```js part=build-minimal-http-server-server-mjs
function validateCreatePayload(body) {
  const allowed = new Set(['name', 'quantity']);
  const unknown = Object.keys(body).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new HttpError(400, `Unexpected fields: ${unknown.join(', ')}`);
  }
  if (typeof body.name !== 'string' || body.name.trim().length === 0 || body.name.length > 120) {
    throw new HttpError(400, 'name must be a non-empty string (max 120 characters)');
  }
  if (!Number.isInteger(body.quantity) || body.quantity < 0 || body.quantity > 1_000_000) {
    throw new HttpError(400, 'quantity must be an integer between 0 and 1000000');
  }
  return { name: body.name.trim(), quantity: body.quantity };
}
```

The allowlist catches unexpected keys even when required fields are valid. A string of spaces fails after trimming. Try the limits 0 and 1000001 and trace which reaches create.

::::exercise{id="build-minimal-http-server-server-mjs-10" type="refactoring" title="Adapt the create rules to partial updates"}

Continue `server.mjs` at the current insertion point. Implement validatePatchPayload(body). Reject empty patches and unknown keys with HttpError(400). Apply the same constraints as creation only to present properties and return a normalized patch.

:::hint
Check Object.keys first so a request cannot silently succeed without changes.
:::

:::hint
Build an empty patch. Check field presence separately from field validity for both name and quantity.
:::

:::solution
```js part=build-minimal-http-server-server-mjs
function validatePatchPayload(body) {
  const allowed = new Set(['name', 'quantity']);
  const keys = Object.keys(body);
  if (keys.length === 0) {
    throw new HttpError(400, 'PATCH body must include at least one of: name, quantity');
  }
  const unknown = keys.filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new HttpError(400, `Unexpected fields: ${unknown.join(', ')}`);
  }

  const patch = {};
  if ('name' in body) {
    if (typeof body.name !== 'string' || body.name.trim().length === 0 || body.name.length > 120) {
      throw new HttpError(400, 'name must be a non-empty string (max 120 characters)');
    }
    patch.name = body.name.trim();
  }
  if ('quantity' in body) {
    if (!Number.isInteger(body.quantity) || body.quantity < 0 || body.quantity > 1_000_000) {
      throw new HttpError(400, 'quantity must be an integer between 0 and 1000000');
    }
    patch.quantity = body.quantity;
  }
  return patch;
}
```

Trace a quantity-only update and a supplied blank name. The former keeps the old name and the latter fails. Shared field validators can reduce drift, provided the patch still distinguishes absence from invalid input.
:::
::::

**11 · Inject the store and size limit once per server. Route the first request by pathname and method.**

```js part=build-minimal-http-server-server-mjs
export function createServer({ store = new ItemStore(), maxBodyBytes = MAX_BODY_BYTES } = {}) {
  const startedAt = Date.now();

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method ?? 'GET';
      // Parse URL safely (req.url is path + query only, so supply a dummy base origin)
      const url = new URL(req.url ?? '/', 'http://localhost');
      const pathname = url.pathname;

      // Route 1: /health
      if (pathname === '/health') {
        if (method !== 'GET') {
          throw new HttpError(405, `Method ${method} not allowed`, { allow: 'GET' });
        }
        return sendJson(res, 200, {
          status: 'ok',
          uptimeSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
          timestamp: new Date().toISOString(),
        });
      }
```

A base origin lets URL parse relative request targets. A query string should leave /health reachable. Try DELETE on the same path and check that 405 advertises GET.

**12 · Give collection reads and creates separate paths through validation.**

```js part=build-minimal-http-server-server-mjs
      // Route 2: /items (collection)
      if (pathname === '/items') {
        if (method === 'GET') {
          return sendJson(res, 200, { items: store.list() });
        }
        if (method === 'POST') {
          const body = await readJsonBody(req, maxBodyBytes);
          const validated = validateCreatePayload(body);
          const created = store.create(validated);
          return sendJson(res, 201, created, { location: `/items/${created.id}` });
        }
        throw new HttpError(405, `Method ${method} not allowed`, { allow: 'GET, POST' });
      }
```

The create branch awaits the body, validates it and only then stores a record. Use Location from the 201 response for a read. A rejected body must leave the listing unchanged.

**13 · Capture a single identifier and map each store outcome to an HTTP response.**

```js part=build-minimal-http-server-server-mjs
      // Route 3: /items/:id (single item)
      const itemMatch = /^\/items\/([^/]+)$/.exec(pathname);
      if (itemMatch) {
        const id = decodeURIComponent(itemMatch[1]);

        if (method === 'GET') {
          const item = store.get(id);
          if (!item) throw new HttpError(404, `Item '${id}' not found`);
          return sendJson(res, 200, item);
        }

        if (method === 'PATCH') {
          const body = await readJsonBody(req, maxBodyBytes);
          const patch = validatePatchPayload(body);
          const updated = store.update(id, patch);
          if (!updated) throw new HttpError(404, `Item '${id}' not found`);
          return sendJson(res, 200, updated);
        }

        if (method === 'DELETE') {
          const existed = store.delete(id);
          if (!existed) throw new HttpError(404, `Item '${id}' not found`);
          return sendNoContent(res);
        }

        throw new HttpError(405, `Method ${method} not allowed`, { allow: 'GET, PATCH, DELETE' });
      }
```

The anchored expression excludes extra path segments. A missing record returns 404 even on a repeated delete. Verify a second DELETE leaves state unchanged despite a different response code.

**14 · Centralize error translation and bound the server’s connection lifecycle.**

```js part=build-minimal-http-server-server-mjs
      // Fallback: unknown path
      throw new HttpError(404, `Route ${method} ${pathname} not found`);
    } catch (err) {
      if (err instanceof HttpError) {
        return sendJson(res, err.statusCode, { error: err.message }, err.headers);
      }
      // Never leak raw internal stack traces to untrusted clients
      console.error('Unhandled server error:', err);
      return sendJson(res, 500, { error: 'Internal server error' });
    }
  });

  // Defensive HTTP timeouts against slow-client / Slowloris resource exhaustion
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 65_000;

  return server;
}
```

Unexpected failures receive a generic 500 while the process logs details locally. Header, whole-request and idle keep-alive timers cover different waits. Run node --check server.mjs now, then exercise the routes below. These timers do not cancel arbitrary handler work.

::::complete-implementation{id="build-minimal-http-server-server-mjs" file="server.mjs" title="server.mjs" assembled="true"}
```js
// Filename: server.mjs
// Dependencies: Node.js 24 built-ins only
import http from 'node:http';
import crypto from 'node:crypto';

export const MAX_BODY_BYTES = 16 * 1024; // 16 KiB cap against memory exhaustion

// Custom error carrying an explicit HTTP status code and optional headers
class HttpError extends Error {
  constructor(statusCode, message, headers = {}) {
    super(message);
    this.statusCode = statusCode;
    this.headers = headers;
  }
}
// In-memory store (isolated per createServer() instance for clean testing)
export class ItemStore {
  constructor() {
    this.items = new Map();
  }

  list() {
    return Array.from(this.items.values());
  }

  get(id) {
    return this.items.get(id) ?? null;
  }
  create({ name, quantity }) {
    const now = new Date().toISOString();
    const item = {
      id: crypto.randomUUID(),
      name,
      quantity,
      createdAt: now,
      updatedAt: now,
    };
    this.items.set(item.id, item);
    return item;
  }
  update(id, patch) {
    const existing = this.items.get(id);
    if (!existing) return null;

    const updated = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.quantity !== undefined ? { quantity: patch.quantity } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.items.set(id, updated);
    return updated;
  }
  delete(id) {
    return this.items.delete(id);
  }
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body, 'utf8'),
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function sendNoContent(res) {
  res.writeHead(204, { 'x-content-type-options': 'nosniff' });
  res.end();
}
// Reads and validates a bounded JSON object body from the raw TCP/HTTP stream
function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const rawContentType = req.headers['content-type'] ?? '';
    const mediaType = rawContentType.split(';')[0].trim().toLowerCase();
    if (mediaType !== 'application/json') {
      // Drain incoming stream so keep-alive connection stays clean before rejecting
      req.resume();
      return reject(new HttpError(415, 'Content-Type must be application/json'));
    }

    // Fast-fail if the client honestly declared an oversized Content-Length
    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      req.resume();
      return reject(new HttpError(413, `Payload exceeds ${maxBytes} byte limit`));
    }
    const chunks = [];
    let totalBytes = 0;
    let rejected = false;

    req.on('data', (chunk) => {
      if (rejected) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        rejected = true;
        req.resume();
        reject(new HttpError(413, `Payload exceeds ${maxBytes} byte limit`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (rejected) return;
      if (totalBytes === 0) {
        return reject(new HttpError(400, 'Request body must not be empty'));
      }
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return reject(new HttpError(400, 'Malformed JSON payload'));
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return reject(new HttpError(400, 'JSON body must be an object'));
      }
      resolve(parsed);
    });

    req.on('error', (err) => {
      if (!rejected) reject(err);
    });
  });
}
function validateCreatePayload(body) {
  const allowed = new Set(['name', 'quantity']);
  const unknown = Object.keys(body).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new HttpError(400, `Unexpected fields: ${unknown.join(', ')}`);
  }
  if (typeof body.name !== 'string' || body.name.trim().length === 0 || body.name.length > 120) {
    throw new HttpError(400, 'name must be a non-empty string (max 120 characters)');
  }
  if (!Number.isInteger(body.quantity) || body.quantity < 0 || body.quantity > 1_000_000) {
    throw new HttpError(400, 'quantity must be an integer between 0 and 1000000');
  }
  return { name: body.name.trim(), quantity: body.quantity };
}
function validatePatchPayload(body) {
  const allowed = new Set(['name', 'quantity']);
  const keys = Object.keys(body);
  if (keys.length === 0) {
    throw new HttpError(400, 'PATCH body must include at least one of: name, quantity');
  }
  const unknown = keys.filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new HttpError(400, `Unexpected fields: ${unknown.join(', ')}`);
  }

  const patch = {};
  if ('name' in body) {
    if (typeof body.name !== 'string' || body.name.trim().length === 0 || body.name.length > 120) {
      throw new HttpError(400, 'name must be a non-empty string (max 120 characters)');
    }
    patch.name = body.name.trim();
  }
  if ('quantity' in body) {
    if (!Number.isInteger(body.quantity) || body.quantity < 0 || body.quantity > 1_000_000) {
      throw new HttpError(400, 'quantity must be an integer between 0 and 1000000');
    }
    patch.quantity = body.quantity;
  }
  return patch;
}
export function createServer({ store = new ItemStore(), maxBodyBytes = MAX_BODY_BYTES } = {}) {
  const startedAt = Date.now();

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method ?? 'GET';
      // Parse URL safely (req.url is path + query only, so supply a dummy base origin)
      const url = new URL(req.url ?? '/', 'http://localhost');
      const pathname = url.pathname;

      // Route 1: /health
      if (pathname === '/health') {
        if (method !== 'GET') {
          throw new HttpError(405, `Method ${method} not allowed`, { allow: 'GET' });
        }
        return sendJson(res, 200, {
          status: 'ok',
          uptimeSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
          timestamp: new Date().toISOString(),
        });
      }
      // Route 2: /items (collection)
      if (pathname === '/items') {
        if (method === 'GET') {
          return sendJson(res, 200, { items: store.list() });
        }
        if (method === 'POST') {
          const body = await readJsonBody(req, maxBodyBytes);
          const validated = validateCreatePayload(body);
          const created = store.create(validated);
          return sendJson(res, 201, created, { location: `/items/${created.id}` });
        }
        throw new HttpError(405, `Method ${method} not allowed`, { allow: 'GET, POST' });
      }
      // Route 3: /items/:id (single item)
      const itemMatch = /^\/items\/([^/]+)$/.exec(pathname);
      if (itemMatch) {
        const id = decodeURIComponent(itemMatch[1]);

        if (method === 'GET') {
          const item = store.get(id);
          if (!item) throw new HttpError(404, `Item '${id}' not found`);
          return sendJson(res, 200, item);
        }

        if (method === 'PATCH') {
          const body = await readJsonBody(req, maxBodyBytes);
          const patch = validatePatchPayload(body);
          const updated = store.update(id, patch);
          if (!updated) throw new HttpError(404, `Item '${id}' not found`);
          return sendJson(res, 200, updated);
        }

        if (method === 'DELETE') {
          const existed = store.delete(id);
          if (!existed) throw new HttpError(404, `Item '${id}' not found`);
          return sendNoContent(res);
        }

        throw new HttpError(405, `Method ${method} not allowed`, { allow: 'GET, PATCH, DELETE' });
      }
      // Fallback: unknown path
      throw new HttpError(404, `Route ${method} ${pathname} not found`);
    } catch (err) {
      if (err instanceof HttpError) {
        return sendJson(res, err.statusCode, { error: err.message }, err.headers);
      }
      // Never leak raw internal stack traces to untrusted clients
      console.error('Unhandled server error:', err);
      return sendJson(res, 500, { error: 'Internal server error' });
    }
  });

  // Defensive HTTP timeouts against slow-client / Slowloris resource exhaustion
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 65_000;

  return server;
}
```
::::

---

## Step 2: Create the Process Entry Point (`index.mjs`)

Now create `index.mjs` to bind our server to `127.0.0.1` (safe loopback interface by default, configurable via `HOST` and `PORT` environment variables) and handle `SIGINT` (`Ctrl+C`) and `SIGTERM` cleanly so in-flight requests drain before the OS process exits.

```js
// Filename: index.mjs
// Dependencies: Node.js 24 built-ins only
import { createServer } from './server.mjs';

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3000);

const server = createServer();

server.listen(port, host, () => {
  console.log(`Minimal HTTP server listening on http://${host}:${port} (PID ${process.pid})`);
});

function shutdown(signal) {
  console.log(`\nReceived ${signal}. Closing listening socket and draining active requests...`);
  server.close((err) => {
    if (err) {
      console.error('Error during shutdown:', err);
      process.exit(1);
    }
    console.log('Shutdown complete.');
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
```

---

## Step 3: Run the Server and Inspect Wire Traffic With `curl -i`

Start the server in one terminal:

```bash
node index.mjs
```

Expected output:

```text
Minimal HTTP server listening on http://127.0.0.1:3000 (PID 24110)
```

In a second terminal, use `curl -i` (`-i` prints the raw HTTP status line and response headers alongside the body) to exercise every endpoint and inspect the exact wire behavior:

### 1. Check Liveness (`GET /health`)

```bash
curl -i http://127.0.0.1:3000/health
```

Expected wire output:

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8
content-length: 78
x-content-type-options: nosniff
Date: Sun, 21 Dec 2026 15:00:00 GMT
Connection: keep-alive
Keep-Alive: timeout=65

{"status":"ok","uptimeSeconds":4.12,"timestamp":"2026-12-21T15:00:00.120Z"}
```

### 2. Create an Item (`POST /items`)

```bash
curl -i -X POST http://127.0.0.1:3000/items \
  -H "Content-Type: application/json" \
  -d '{"name":"Server Rack","quantity":4}'
```

Expected wire output (note `201 Created` and the `location` header pointing to the newly generated UUID):

```http
HTTP/1.1 201 Created
content-type: application/json; charset=utf-8
content-length: 147
x-content-type-options: nosniff
location: /items/9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d
Date: Sun, 21 Dec 2026 15:00:12 GMT
Connection: keep-alive
Keep-Alive: timeout=65

{"id":"9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d","name":"Server Rack","quantity":4,"createdAt":"2026-12-21T15:00:12.011Z","updatedAt":"2026-12-21T15:00:12.011Z"}
```

### 3. Verify Method Not Allowed (`DELETE /health`) and Missing Content-Type (`415`)

```bash
curl -i -X DELETE http://127.0.0.1:3000/health
```

```http
HTTP/1.1 405 Method Not Allowed
content-type: application/json; charset=utf-8
content-length: 39
x-content-type-options: nosniff
allow: GET
...

{"error":"Method DELETE not allowed"}
```

```bash
curl -i -X POST http://127.0.0.1:3000/items -d '{"name":"No Header","quantity":1}'
```

```http
HTTP/1.1 415 Unsupported Media Type
...

{"error":"Content-Type must be application/json"}
```

Stop the running server in your first terminal with `Ctrl+C` and observe the graceful shutdown message.

---

## Step 4: Write Automated Integration Tests (`server.test.mjs`)

Manual `curl` commands are great for exploration, but real backend engineering verifies every happy path and failure mode automatically. Node.js 24 includes a built-in test runner (`node:test`) and strict assertions (`node:assert/strict`)—zero external test libraries required!

Notice how each test suite spins up a fresh `createServer()` bound to ephemeral port `0`, so tests never collide with port `3000` and never leak state between runs.

Create `server.test.mjs`:

**Assembly guide for `server.test.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Start a private listener for this suite with a small body limit and arrange teardown.**

```js part=build-minimal-http-server-server-test-mjs
// Filename: server.test.mjs
// Dependencies: Node.js 24 built-ins only
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from './server.mjs';

describe('Minimal raw node:http server', () => {
  let server;
  let baseUrl;

  before(async () => {
    // Use a small 512-byte body cap in tests so we can verify 413 fast and cleanly
    server = createServer({ maxBodyBytes: 512 });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });
```

Read the port only after binding. Tests share the same store in this suite, so each mutation test should create its own fixture. A missing close can leave Node waiting after assertions pass.

::::exercise{id="build-minimal-http-server-server-test-mjs-2" type="testing-challenge" title="Prove the health contract over HTTP"}

Continue `server.test.mjs` at the current insertion point. Write a node:test case for GET /health using baseUrl. Assert status, JSON type, status value, numeric uptimeSeconds and a parseable timestamp without hardcoding the time.

:::hint
Use fetch and read the media type before consuming the body once with json().
:::

:::hint
Date.parse should produce a number other than NaN. Compare status with ok.
:::

:::solution
```js part=build-minimal-http-server-server-test-mjs
  it('GET /health returns 200 OK with liveness metadata', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/);

    const data = await res.json();
    assert.equal(data.status, 'ok');
    assert.equal(typeof data.uptimeSeconds, 'number');
    assert.ok(!Number.isNaN(Date.parse(data.timestamp)));
  });
```

Change the handler temporarily to omit timestamp. The test must fail even though HTTP still returns 200. Restore it and rerun. Checking shape allows the clock to advance.
:::
::::

**3 · Create a fixture and follow its identity through both read paths.**

```js part=build-minimal-http-server-server-test-mjs
  it('full CRUD lifecycle: POST -> GET -> LIST -> PATCH -> DELETE -> 404', async () => {
    // 1. Create
    const createRes = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '  NVMe Drive 🚀 ', quantity: 5 }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.ok(created.id);
    assert.equal(created.name, 'NVMe Drive 🚀');
    assert.equal(created.quantity, 5);
    assert.equal(createRes.headers.get('location'), `/items/${created.id}`);

    // 2. Get single item
    const getRes = await fetch(`${baseUrl}/items/${created.id}`);
    assert.equal(getRes.status, 200);
    const fetched = await getRes.json();
    assert.deepEqual(fetched, created);

    // 3. List collection
    const listRes = await fetch(`${baseUrl}/items`);
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.items.length, 1);
    assert.equal(listData.items[0].id, created.id);
```

A success response alone could come from an echo handler. The second request checks stored state. Check the normalized name and use the generated identifier to find the record in the list.

**4 · Extend that same case through update, removal and a final negative read.**

```js part=build-minimal-http-server-server-test-mjs
    // 4. Partial update via PATCH
    const patchRes = await fetch(`${baseUrl}/items/${created.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ quantity: 12 }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.name, 'NVMe Drive 🚀');
    assert.equal(patched.quantity, 12);

    // 5. Delete
    const delRes = await fetch(`${baseUrl}/items/${created.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 204);
    assert.equal(await delRes.text(), '');

    // 6. Confirm deleted returns 404
    const afterDelRes = await fetch(`${baseUrl}/items/${created.id}`);
    assert.equal(afterDelRes.status, 404);
  });
```

A partial update must preserve untouched fields. The read after deletion catches implementations that acknowledge a delete without removing anything. Verify it receives 404.

**5 · Distinguish routing errors from media-type and JSON errors.**

```js part=build-minimal-http-server-server-test-mjs
  it('rejects unknown routes with 404 and unsupported methods with 405 + Allow header', async () => {
    const notFound = await fetch(`${baseUrl}/does-not-exist`);
    assert.equal(notFound.status, 404);

    const wrongMethod = await fetch(`${baseUrl}/health`, { method: 'DELETE' });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'GET');
  });

  it('rejects non-JSON Content-Type with 415 and malformed JSON with 400', async () => {
    const wrongType = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{"name":"x","quantity":1}',
    });
    assert.equal(wrongType.status, 415);

    const badJson = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"name": unquoted}',
    });
    assert.equal(badJson.status, 400);
  });
```

Change one property of the request at a time. Inspect Allow for a known path with an unsupported method. A malformed JSON test needs the correct media type or it only reaches 415.

**6 · Challenge the allowlist and numeric bounds with syntactically valid JSON.**

```js part=build-minimal-http-server-server-test-mjs
  it('blocks mass assignment and invalid field values with 400', async () => {
    const massAssign = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'forged-id', name: 'Cable', quantity: 2 }),
    });
    assert.equal(massAssign.status, 400);
    const body = await massAssign.json();
    assert.match(body.error, /Unexpected fields: id/);

    const negativeQty = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Cable', quantity: -1 }),
    });
    assert.equal(negativeQty.status, 400);
  });
```

These requests reach the field validator. Remove the unexpected key or correct the quantity independently to isolate each rejection. A successful write here would let the client bypass a domain rule.

::::exercise{id="build-minimal-http-server-server-test-mjs-7" type="testing-challenge" title="Prove that a large request hits the byte budget"}

Continue `server.test.mjs` at the current insertion point. Add an it case sending a JSON item with a name longer than the 512-byte cap. Require 413 and close the suite.

:::hint
Generate padding with repeat. Provide a valid JSON content type.
:::

:::hint
A field-length rejection would be 400. Check the status before interpreting any body.
:::

:::solution
```js part=build-minimal-http-server-server-test-mjs
  it('enforces bounded body size and rejects oversized payloads with 413', async () => {
    const hugePayload = JSON.stringify({ name: 'A'.repeat(600), quantity: 1 });
    const res = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: hugePayload,
    });
    assert.equal(res.status, 413);
  });
});
```

Run node --test server.test.mjs. A 400 means the oversized request reached validation. Because fetch can set Content-Length, this test alone cannot prove streaming enforcement. For that, send several chunks with node:http and omit the length.
:::
::::

::::complete-implementation{id="build-minimal-http-server-server-test-mjs" file="server.test.mjs" title="server.test.mjs" assembled="true"}
```js
// Filename: server.test.mjs
// Dependencies: Node.js 24 built-ins only
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from './server.mjs';

describe('Minimal raw node:http server', () => {
  let server;
  let baseUrl;

  before(async () => {
    // Use a small 512-byte body cap in tests so we can verify 413 fast and cleanly
    server = createServer({ maxBodyBytes: 512 });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });
  it('GET /health returns 200 OK with liveness metadata', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/);

    const data = await res.json();
    assert.equal(data.status, 'ok');
    assert.equal(typeof data.uptimeSeconds, 'number');
    assert.ok(!Number.isNaN(Date.parse(data.timestamp)));
  });
  it('full CRUD lifecycle: POST -> GET -> LIST -> PATCH -> DELETE -> 404', async () => {
    // 1. Create
    const createRes = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '  NVMe Drive 🚀 ', quantity: 5 }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.ok(created.id);
    assert.equal(created.name, 'NVMe Drive 🚀');
    assert.equal(created.quantity, 5);
    assert.equal(createRes.headers.get('location'), `/items/${created.id}`);

    // 2. Get single item
    const getRes = await fetch(`${baseUrl}/items/${created.id}`);
    assert.equal(getRes.status, 200);
    const fetched = await getRes.json();
    assert.deepEqual(fetched, created);

    // 3. List collection
    const listRes = await fetch(`${baseUrl}/items`);
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.items.length, 1);
    assert.equal(listData.items[0].id, created.id);
    // 4. Partial update via PATCH
    const patchRes = await fetch(`${baseUrl}/items/${created.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ quantity: 12 }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.name, 'NVMe Drive 🚀');
    assert.equal(patched.quantity, 12);

    // 5. Delete
    const delRes = await fetch(`${baseUrl}/items/${created.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 204);
    assert.equal(await delRes.text(), '');

    // 6. Confirm deleted returns 404
    const afterDelRes = await fetch(`${baseUrl}/items/${created.id}`);
    assert.equal(afterDelRes.status, 404);
  });
  it('rejects unknown routes with 404 and unsupported methods with 405 + Allow header', async () => {
    const notFound = await fetch(`${baseUrl}/does-not-exist`);
    assert.equal(notFound.status, 404);

    const wrongMethod = await fetch(`${baseUrl}/health`, { method: 'DELETE' });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'GET');
  });

  it('rejects non-JSON Content-Type with 415 and malformed JSON with 400', async () => {
    const wrongType = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{"name":"x","quantity":1}',
    });
    assert.equal(wrongType.status, 415);

    const badJson = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"name": unquoted}',
    });
    assert.equal(badJson.status, 400);
  });
  it('blocks mass assignment and invalid field values with 400', async () => {
    const massAssign = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'forged-id', name: 'Cable', quantity: 2 }),
    });
    assert.equal(massAssign.status, 400);
    const body = await massAssign.json();
    assert.match(body.error, /Unexpected fields: id/);

    const negativeQty = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Cable', quantity: -1 }),
    });
    assert.equal(negativeQty.status, 400);
  });
  it('enforces bounded body size and rejects oversized payloads with 413', async () => {
    const hugePayload = JSON.stringify({ name: 'A'.repeat(600), quantity: 1 });
    const res = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: hugePayload,
    });
    assert.equal(res.status, 413);
  });
});
```
::::

Run the test suite:

```bash
node --test server.test.mjs
```

Expected output:

```text
✔ Minimal raw node:http server (45.2ms)
  ✔ GET /health returns 200 OK with liveness metadata
  ✔ full CRUD lifecycle: POST -> GET -> LIST -> PATCH -> DELETE -> 404
  ✔ rejects unknown routes with 404 and unsupported methods with 405 + Allow header
  ✔ rejects non-JSON Content-Type with 415 and malformed JSON with 400
  ✔ blocks mass assignment and invalid field values with 400
  ✔ enforces bounded body size and rejects oversized payloads with 413
ℹ tests 6
ℹ pass 6
ℹ fail 0
```

---

## Troubleshooting and Debugging Guide

- **`SyntaxError: Cannot use import statement outside a module`**: You either omitted `"type": "module"` in `package.json` or saved the file with `.js` instead of `.mjs`.
- **`Error: listen EADDRINUSE: address already in use 127.0.0.1:3000`**: An earlier run of `node index.mjs` is still running in another terminal. Stop it with `Ctrl+C`, or start on another port via `PORT=3001 node index.mjs`.
- **`415 Unsupported Media Type` from `curl`**: Remember `curl -d '...'` defaults to `Content-Type: application/x-www-form-urlencoded` unless you explicitly pass `-H "Content-Type: application/json"`.
- **Test hangs and never exits after passing**: Usually caused by forgetting `server.close()` in `after()` (leaving the listening socket open in the event loop) or leaving an unconsumed keep-alive connection open.

---

## Independent Challenges and Acceptance Criteria

Once all 6 baseline tests pass, push your understanding further with these independent challenges:

1. **Query Filtering on `GET /items`**: Support an optional query parameter `?minQuantity=5` parsed via `url.searchParams.get('minQuantity')`. Return `400 Bad Request` if `minQuantity` is not a valid non-negative integer, and write two tests covering both valid filtering and invalid query rejection.
2. **Request Logging Middleware Pattern**: Wrap your request handler so every completed response logs one structured JSON line to stdout containing `{ method, path, statusCode, durationMs }` using `res.on('finish', ...)` and `performance.now()`.
3. **JSON File Persistence (Applying Lesson 3)**: Persist the `ItemStore` to a local `items.json` file using the atomic write-temp + `fsync` + `rename` pattern from [Memory, Persistence, and How File Systems Work](/lesson/memory-persistence-filesystems) so items survive a server restart.

### Acceptance Criteria Checklist

- [ ] `node index.mjs` binds cleanly to `127.0.0.1:3000` and shuts down cleanly on `Ctrl+C` (`SIGINT`).
- [ ] `curl -i` confirms valid HTTP/1.1 status lines, `content-type`, accurate UTF-8 `content-length`, and `location` headers on `201 Created`.
- [ ] Malformed JSON returns `400`, unknown routes return `404`, wrong HTTP methods return `405` with an `Allow` header, wrong media types return `415`, and bodies exceeding `maxBodyBytes` return `413`.
- [ ] Multi-byte UTF-8 characters (such as `'NVMe Drive 🚀'`) round-trip cleanly without truncation.
- [ ] `node --test server.test.mjs` passes all 6 automated tests with `0` failures and exits cleanly without hanging.

---

## Bridging Into Module 2

Pause and notice how much manual plumbing you just wrote for **two** routes (`/health` and `/items`): regex URL matching, manual method branching, streaming body collection, ad-hoc validation functions, and manual `HttpError` try/catch wrapping. Imagine maintaining 40 routes, authentication guards, PostgreSQL transactions, and background workers that way!

You now understand *firsthand* why backend engineers use TypeScript and structured frameworks—and what those abstractions actually compile down to at the OS and HTTP layer. Continue into Module 2 with [JavaScript and TypeScript Transition Guide for Programmers](/lesson/js-ts-for-programmers), where we transition cleanly into modern JavaScript, strict TypeScript, Node.js internals, and NestJS to begin building **DocuFlow**.

---

## References and Further Reading

- [Node.js Documentation: `node:http` Module](https://nodejs.org/api/http.html)
- [Node.js Documentation: Built-in Test Runner (`node:test`)](https://nodejs.org/api/test.html)
- [Build Your Own X — HTTP Server Resources](https://github.com/codecrafters-io/build-your-own-x)
