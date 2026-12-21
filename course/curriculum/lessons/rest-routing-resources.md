## Prerequisites and Learning Objectives

This lesson builds directly on [HTTP Methods, Status Codes, and Wire Semantics](/lesson/http-methods-status-codes) and [Why Backend Frameworks Exist and NestJS Architecture](/lesson/why-frameworks-nestjs-architecture). You already know how HTTP verbs and status codes encode intent on the wire and how NestJS maps controller decorators to HTTP routes.

By the end of this lesson, you will be able to:

- Explain the core architectural constraints of REST without falling into rigid dogma.
- Model clean resource hierarchies, separating collection endpoints, singleton endpoints, sub-resources, and multi-tenant URL namespaces like `/api/v1/workspaces/:workspaceId/documents/:documentId`.
- Explain how production HTTP routers match paths using compressed prefix trees (radix trees) rather than linear regular-expression loops, and avoid route precedence ambiguities.
- Recognize when RPC-style action endpoints are cleaner than forced CRUD abstractions.
- Incrementally build a zero-dependency segment-trie HTTP router (`radix-router-lab.mjs`) enforcing static-over-param precedence, safe URI decoding, and automatic `405 + Allow`.

---

## The Motivating Engineering Problem

Imagine a growing document platform whose endpoints were added ad hoc over twelve months:

```text
POST /createDocument
GET  /getWorkspaceDocuments?ws=ws_1
POST /renameDoc
POST /deleteDocById
GET  /docDownload?id=doc_7&workspace=ws_1
```

As soon as the team introduces access control, audit logging, caching, or rate limiting, this URL layout becomes painful to operate:

- **Authorization guards cannot infer ownership uniformly.** One endpoint passes the workspace in a query parameter (`ws=ws_1`), another puts `workspaceId` inside the JSON body, and a third looks up the workspace only after querying the database. Every endpoint reinvents tenant scoping, increasing the chance of a cross-tenant data leak.
- **HTTP caching breaks.** Because reads and mutations share `POST` and arbitrary URLs, neither browsers nor CDNs know which URLs represent the same underlying entity or when a write invalidates a cached read.
- **Route proliferation explodes.** Every new operation invents a new verb name (`/archiveDoc`, `/unarchiveDoc`, `/updateDocTitle`, `/changeDocMimeType`), forcing every client engineer to memorize dozens of bespoke endpoints instead of a small, uniform grammar.

Resource-oriented API design solves these problems by aligning your URL namespace with the domain's **nouns** and delegating operations to HTTP's **verbs**.

---

## REST Architectural Constraints (Demystified)

Representational State Transfer (REST) was formalized by Roy Fielding in his 2000 doctoral dissertation as the architectural style behind the World Wide Web. Many tutorials reduce REST to "use nouns in URLs," missing the deeper engineering constraints that actually make large web systems scalable:

1. **Client–Server Separation**: The client owns user interface state; the server owns durable domain state and business invariants. Either side can evolve independently as long as the HTTP contract remains stable.
2. **Statelessness**: Every HTTP request contains all context the server needs to understand and authorize it (credentials in headers, tenant scope in the URL, query parameters for filtering). The server does not keep per-connection conversational memory in RAM between requests, allowing any load-balanced backend replica to serve any request.
3. **Cacheability**: Responses explicitly declare whether and how they may be cached (`Cache-Control`, `ETag`), reducing origin load and latency.
4. **Uniform Interface**: Resources are identified by stable URIs, manipulated through standard representations (e.g., JSON) and standard HTTP methods (`GET`, `POST`, `PATCH`, `DELETE`), with self-descriptive messages (`Content-Type`, status codes).
5. **Layered System**: Clients cannot tell (and do not need to care) whether they are speaking directly to the NestJS origin server or through TLS-terminating reverse proxies, load balancers, and caches (see [Reverse Proxies, API Gateways, and Load Balancers](/lesson/proxies-load-balancers)).

Notice how practical these five constraints are. You do not need hypermedia-driven browser-like links (`HATEOAS`) on every JSON field to reap 95% of REST's operational benefits: statelessness, uniform resource addressing, explicit cacheability, and standard HTTP semantics do the heavy lifting.

---

## Resource Modeling: Collections, Singletons, and Multi-Tenant Namespaces

A **resource** is any conceptual entity or collection of entities that clients address by URI. Good resource design follows four concrete rules.

### 1. Plural Nouns for Collections, Identifiers for Singletons

- **Collection URI**: `/api/v1/workspaces/:workspaceId/documents`
  - `GET` lists documents in that workspace (supports filtering and pagination).
  - `POST` creates a new document inside that workspace and returns `201 Created` with a `Location` header pointing to the new singleton URI.
- **Singleton URI**: `/api/v1/workspaces/:workspaceId/documents/:documentId`
  - `GET` retrieves one document's metadata representation.
  - `HEAD` retrieves its headers (`ETag`, `Cache-Control`) without a body.
  - `PATCH` partially updates mutable attributes (such as `title`).
  - `DELETE` deletes that specific document and returns `204 No Content`.

### 2. Multi-Tenant Scoping in the URL Path

DocuFlow is a multi-tenant system: every document belongs to exactly one workspace. Placing `:workspaceId` directly in the URL path—`/api/v1/workspaces/:workspaceId/documents/:documentId`—gives us four architectural advantages:

1. **Uniform Authorization**: A single `WorkspaceAccessGuard` can inspect `req.params.workspaceId` on *every* route under `/api/v1/workspaces/:workspaceId/*` before the controller even executes, without parsing request bodies or querying child tables first.
2. **Defense-in-Depth Query Scoping**: Every repository method receives `(workspaceId, documentId)` explicitly, making it structurally awkward to write an unscoped `SELECT * FROM documents WHERE id = $1`.
3. **Observability and Rate Limiting**: Reverse proxy logs, metrics, and per-tenant rate limiters can bucket traffic by workspace directly from the URL path.
4. **Future Horizontal Partitioning**: If DocuFlow ever shards workspaces across database clusters, an API gateway can route requests by `:workspaceId` without inspecting the body.

### 3. Keep Nesting Shallow

Nesting expresses ownership, not every possible relationship in your database. Two levels of ownership (`/workspaces/:workspaceId/documents/:documentId`) plus an optional sub-resource (`/content` for binary upload, `/download` for content retrieval, `/search` for workspace-scoped full-text search) stay readable and unambiguous. Avoid deep four-level chains like `/orgs/:o/teams/:t/workspaces/:w/folders/:f/documents/:d/comments/:c`—once a resource has a globally unique or workspace-unique ID, flatten unnecessary intermediate segments.

```mermaid
flowchart LR
    API["/api/v1"] --> Health["/health/live & /health/ready"]
    API --> Sessions["/sessions (Auth collection)"]
    API --> WS["/workspaces/:workspaceId (Tenant scope)"]
    WS --> Docs["/documents (Collection: GET, POST)"]
    WS --> Search["/search (Query endpoint: GET)"]
    WS --> Webhooks["/webhooks (Collection: GET, POST)"]
    Docs --> Doc["/:documentId (Singleton: GET, HEAD, PATCH, DELETE)"]
    Doc --> Content["/content (Sub-resource: PUT)"]
    Doc --> Download["/download (Sub-resource: GET)"]
```

### 4. Sub-Resources vs Query Parameters

Use a **sub-resource** when the target has a distinct media type, lifecycle, or access pattern—for example, `GET /api/v1/workspaces/:workspaceId/documents/:documentId` returns JSON metadata (`application/json`), whereas `GET /api/v1/workspaces/:workspaceId/documents/:documentId/download` streams raw binary bytes (`application/pdf` or `text/plain`) with `Cache-Control: no-store`.

Use **query parameters** for filtering, sorting, and pagination over a collection—for example, `GET /api/v1/workspaces/:workspaceId/documents?status=INDEXED&limit=20&offset=0`. Query parameters narrow or shape a view of the collection rather than identifying a separate entity.

---

## When RPC-Style Action Endpoints Make Sense

Not every backend operation maps naturally onto CRUD on a noun. Forcing an imperative workflow into artificial CRUD nouns often creates worse APIs than an explicit action endpoint.

Consider these real examples:

- **Session logout**: `POST /api/v1/sessions/logout` (or `DELETE /api/v1/sessions/current`).
- **Re-triggering a failed background extraction job**: `POST /api/v1/workspaces/:workspaceId/documents/:documentId/reprocess`.
- **Workspace-wide full-text search**: `GET /api/v1/workspaces/:workspaceId/search?q=architecture`.
- **Transferring funds between two accounts**: `POST /api/v1/transfers` (modeling the *command* itself as a first-class resource—which gives you a `transferId` and an audit log!).

A good rule of thumb:

1. First ask whether the action is actually a **noun** in your domain (a `Transfer`, an `ExportJob`, a `ReprocessRequest`). Modeling a long-running job as `POST /exports` -> `202 Accepted` with `Location: /exports/exp_91` gives clients a clean URL to poll status.
2. If it is a lightweight state-transition command with no independent lifecycle, attach a clear `POST` action sub-path (`/documents/:documentId/reprocess`) and document its idempotency and preconditions clearly.

::::exercise{id="ex-m03-webhook-resource-design" type="design-challenge" title="Design Multi-Tenant Webhook Resource Endpoints"}
DocuFlow is adding **Webhook Endpoints** so each workspace can receive HTTP callbacks when documents finish indexing. Design the exact **HTTP method**, **URL template**, and **success status code** for all six operations below:

1. Register a new webhook URL for a workspace.
2. List active webhooks in a workspace.
3. Inspect a single webhook's configuration.
4. Disable a webhook or update its target URL.
5. Delete a webhook permanently.
6. Trigger a synthetic test event delivery to a specific webhook (justify why this should be an action sub-path or command resource rather than a `PATCH`).

**Constraints:**
- Every endpoint must live under `/api/v1/workspaces/:workspaceId/...` so `WorkspaceAccessGuard` enforces tenant scoping uniformly.
- Never use verbs in collection/singleton CRUD paths.

:::hint{title="Start with the plural noun collection"}
Model webhooks as a collection `/api/v1/workspaces/:workspaceId/webhooks` with singletons at `/api/v1/workspaces/:workspaceId/webhooks/:webhookId`. Then assign standard HTTP verbs (`POST`, `GET`, `PATCH`, `DELETE`).
:::

:::hint{title="Think about the synthetic test delivery"}
Delivering a test ping does not modify the webhook's configuration fields; it triggers an outbound HTTP side effect (or queues a delivery job). Should that use `POST`, and what status code fits synchronous (`200`) vs asynchronous (`202`) delivery?
:::

:::solution
| Operation | Method & URL Template | Success Code & Headers |
| :--- | :--- | :--- |
| 1. Register webhook | `POST /api/v1/workspaces/:workspaceId/webhooks` | `201 Created` + `Location: /api/v1/workspaces/:workspaceId/webhooks/:webhookId` |
| 2. List webhooks | `GET /api/v1/workspaces/:workspaceId/webhooks` | `200 OK` (paginated `{ data, pagination }`) |
| 3. Inspect webhook | `GET /api/v1/workspaces/:workspaceId/webhooks/:webhookId` | `200 OK` |
| 4. Update / disable | `PATCH /api/v1/workspaces/:workspaceId/webhooks/:webhookId` | `200 OK` (partial update of `url` / `enabled`) |
| 5. Delete webhook | `DELETE /api/v1/workspaces/:workspaceId/webhooks/:webhookId` | `204 No Content` (empty body) |
| 6. Trigger test event | `POST /api/v1/workspaces/:workspaceId/webhooks/:webhookId/test` (or `POST .../deliveries` with `{ "type": "test" }`) | `202 Accepted` (if queued) or `200 OK` (if executed synchronously and returning delivery latency/status) |

**Trade-off justification for operation 6:** Triggering a synthetic delivery is an imperative command with external network side effects, not a field mutation on the webhook entity (`PATCH` would be semantically wrong, and `GET` would let crawlers fire webhook spam). If you want clients to inspect past test results by ID, model it as `POST .../webhooks/:webhookId/deliveries` returning `202 Accepted` with `Location: .../deliveries/:deliveryId`; if it is a lightweight fire-and-return diagnostic check, `POST .../webhooks/:webhookId/test` is clean and self-documenting.
:::
::::

---

## How HTTP Routing Works Under the Hood: Linear Scan vs Radix Trees

When an HTTP request arrives with path `/api/v1/workspaces/ws_alpha/documents/doc_42`, how does the server find the matching controller method and extract `{ workspaceId: "ws_alpha", documentId: "doc_42" }`?

### Approach 1: Linear Route Array (Express)

Express stores registered routes in an ordered array of layers, each holding a compiled regular expression. For every incoming request, Express iterates through the array from index `0` until a regex matches.

- **Time complexity**: $O(R)$ where $R$ is the number of registered routes.
- **Order sensitivity**: Whichever route was registered first wins! If you register `GET /documents/:documentId` *before* `GET /documents/summary`, a request for `/documents/summary` will match `:documentId = "summary"` and never reach the summary handler.

### Approach 2: Compressed Prefix Tree / Radix Tree (Fastify, Go `httprouter`, Hono)

High-throughput routers compile routes into a **trie** (prefix tree) or **radix tree** (compressed trie), partitioned by HTTP method or storing method maps at terminal nodes.

Instead of scanning every route, the router splits the incoming path into segments and walks down the tree one segment at a time:

```mermaid
flowchart TD
    Root["/"] --> Api["api"]
    Root --> Health["health"]
    Health --> Live["live (GET)"]
    Health --> Ready["ready (GET)"]
    Api --> Ver1["v1"]
    Ver1 --> WS["workspaces"]
    WS --> WSParam[":workspaceId"]
    WSParam --> Docs["documents (GET, POST)"]
    WSParam --> Search["search (GET)"]
    Docs --> Export["export (GET - static priority)"]
    Docs --> DocParam[":documentId (GET, HEAD, PATCH, DELETE)"]
    DocParam --> Content["content (PUT)"]
    DocParam --> Download["download (GET)"]
```

- **Time complexity**: $O(L)$ where $L$ is the number of path segments (or characters) in the request URL, independent of whether the application defines 10 routes or 2,000 routes.
- **Deterministic precedence**: At every tree node, routers check **static** child edges first, **parameterized** (`:param`) child edges second, and **wildcard** (`*`) edges last. Therefore `/documents/export` reliably beats `/documents/:documentId` regardless of registration order.
- **Automatic `405 Method Not Allowed`**: If the path walks to a valid node that has handlers for `GET` and `POST`, but the incoming request is `DELETE`, the tree immediately knows the path exists and constructs `405` with `Allow: GET, POST` automatically.

Because NestJS defaults to `@nestjs/platform-express` (Express's linear router), **always register static sub-paths before parameterized siblings in NestJS controllers** (for example, declare `@Get('export')` above `@Get(':documentId')`). Otherwise Express will swallow `/export` as `documentId = "export"`.

::::exercise{id="ex-m03-express-shadowing-bug" type="find-the-bug" title="Debug Express Route Shadowing in a NestJS Controller"}
A NestJS controller using the default Express adapter defines the following methods. In production, every request to `GET /api/v1/workspaces/ws_1/documents/export` returns `404 Not Found` with `"Document \"export\" was not found in workspace \"ws_1\""`. Trace exactly why this happens and fix the controller.

```ts
// Buggy NestJS controller snippet (Express adapter)
@Controller('api/v1/workspaces/:workspaceId/documents')
export class DocumentsController {
  @Get(':documentId')
  getDocument(
    @Param('workspaceId') workspaceId: string,
    @Param('documentId') documentId: string,
  ) {
    return this.documentsService.getDocument(workspaceId, documentId);
  }

  @Get('export')
  exportDocuments(@Param('workspaceId') workspaceId: string) {
    return this.documentsService.exportCsv(workspaceId);
  }
}
```

:::hint{title="Trace Express's route table order"}
NestJS registers controller methods with Express in the exact top-to-bottom declaration order they appear in the class. How does Express match `/documents/export` against the first registered regex?
:::

:::hint{title="Check what value :documentId captures"}
The parameterized route `:documentId` compiles to a pattern matching any single non-slash segment—including the literal word `"export"`.
:::

:::solution
**Root cause:** Express evaluates routes linearly in registration order. Because `@Get(':documentId')` is declared before `@Get('export')`, Express tests `/api/v1/workspaces/ws_1/documents/export` against `/:documentId` first. That pattern matches with `documentId = "export"`, so Express invokes `getDocument('ws_1', 'export')` and stops scanning. `DocumentsService.getDocument` searches for a document with ID `"export"`, finds none, and throws `DocumentNotFoundError` (`404`).

**Fix:** Always declare static sibling routes **above** parameterized routes in Express-backed NestJS controllers:

```ts
@Controller('api/v1/workspaces/:workspaceId/documents')
export class DocumentsController {
  @Get('export')
  exportDocuments(@Param('workspaceId') workspaceId: string) {
    return this.documentsService.exportCsv(workspaceId);
  }

  @Get(':documentId')
  getDocument(
    @Param('workspaceId') workspaceId: string,
    @Param('documentId') documentId: string,
  ) {
    return this.documentsService.getDocument(workspaceId, documentId);
  }
}
```

**Trade-off:** Switching NestJS to `@nestjs/platform-fastify` (which uses a radix tree via `find-my-way`) eliminates registration-order shadowing automatically, but declaring static routes above parameterized routes remains good defensive hygiene across both adapters.
:::
::::

---

## Incremental Lab: Building a Segment-Trie HTTP Router

Let us construct a clean, zero-dependency segment-trie router in Node.js 24 (`radix-router-lab.mjs`) across four incremental steps so you can see how static-first precedence, parameter conflict detection, safe percent-decoding, and automatic `405 + Allow` work under the hood.

### Step 1: Define `RouteNode` and the `TrieRouter` Root

- **File:** `radix-router-lab.mjs`
- **Action:** Create (**partial** — data structures)
- **Layer / Responsibility:** Tree node representation holding static child edges, a single parameterized child edge, and a per-node HTTP method table.
- **Dependencies:** Node.js 24 built-ins only (`node:assert/strict`).

Create `radix-router-lab.mjs` with `RouteNode` and `TrieRouter`'s constructor:

```js
// radix-router-lab.mjs (partial — Step 1: node & router skeleton)
import assert from 'node:assert/strict';

class RouteNode {
  constructor() {
    this.staticChildren = new Map(); // segment -> RouteNode
    this.paramChild = null;          // { name: string, node: RouteNode }
    this.handlers = new Map();       // HTTP method -> handler name/fn
  }
}

class TrieRouter {
  constructor() {
    this.root = new RouteNode();
  }

  // Step 2 (add) and Step 3 (match) go here
}
```

**Why each node holds at most one `paramChild`:** At any path depth (for example, right under `/documents/`), two different parameter names like `:id` and `:documentId` would match the exact same incoming URL segment. Storing a single `paramChild` slot forces the router to detect ambiguous parameter names at startup rather than silently shadowing one route at runtime.

### Step 2: Route Registration (`TrieRouter.add`)

- **File:** `radix-router-lab.mjs`
- **Action:** Modify (add `add(method, pattern, handler)` inside `TrieRouter` — **partial**)
- **Layer / Responsibility:** Compiling route templates into trie edges at boot time and rejecting conflicting parameter names at the same depth.
- **Dependencies:** Uses `RouteNode` from Step 1.

Add the `add()` method inside `TrieRouter`:

```js
// radix-router-lab.mjs (partial — Step 2: inside class TrieRouter)
  add(method, pattern, handler) {
    const segments = pattern.split('/').filter(Boolean);
    let node = this.root;

    for (const seg of segments) {
      if (seg.startsWith(':')) {
        const paramName = seg.slice(1);
        if (!node.paramChild) {
          node.paramChild = { name: paramName, node: new RouteNode() };
        } else if (node.paramChild.name !== paramName) {
          throw new Error(
            `Conflicting param names at same depth: :${node.paramChild.name} vs :${paramName}`,
          );
        }
        node = node.paramChild.node;
      } else {
        if (!node.staticChildren.has(seg)) {
          node.staticChildren.set(seg, new RouteNode());
        }
        node = node.staticChildren.get(seg);
      }
    }

    node.handlers.set(method.toUpperCase(), handler);
  }
```

**How it works:** Splitting by `'/'` and calling `.filter(Boolean)` strips leading/trailing empty segments so `/documents` and `/documents/` normalize to `['documents']`. Notice we attach `handler` to `node.handlers` keyed by uppercase HTTP method—this lets one path node cleanly hold `GET`, `HEAD`, `PATCH`, and `DELETE` simultaneously.

### Step 3: Route Resolution (`TrieRouter.match`)

- **File:** `radix-router-lab.mjs`
- **Action:** Modify (add `match(method, rawPathname)` inside `TrieRouter` — **partial**)
- **Layer / Responsibility:** $O(L)$ segment lookup with static-before-param precedence, safe URI percent-decoding (`URIError` -> `400`), `404 Not Found`, and automatic `405 Method Not Allowed` with a sorted `Allow` header.
- **Dependencies:** Uses `this.root` built in Step 2.

Add the `match()` method inside `TrieRouter`:

```js
// radix-router-lab.mjs (partial — Step 3: inside class TrieRouter)
  match(method, rawPathname) {
    const segments = rawPathname.split('/').filter(Boolean);
    let node = this.root;
    const params = {};

    for (const rawSeg of segments) {
      // Static edge always wins over parameter edge
      if (node.staticChildren.has(rawSeg)) {
        node = node.staticChildren.get(rawSeg);
      } else if (node.paramChild) {
        let decoded;
        try {
          decoded = decodeURIComponent(rawSeg);
        } catch {
          return { status: 400, error: 'Malformed percent-encoding in URL path' };
        }
        params[node.paramChild.name] = decoded;
        node = node.paramChild.node;
      } else {
        return { status: 404 };
      }
    }

    if (node.handlers.size === 0) {
      return { status: 404 };
    }

    const handler = node.handlers.get(method.toUpperCase());
    if (!handler) {
      return {
        status: 405,
        allow: Array.from(node.handlers.keys()).sort().join(', '),
      };
    }

    return { status: 200, handler, params };
  }
```

**Why checking `decodeURIComponent` inside `try/catch` is critical:** Malformed percent-encoded sequences like `%E0%A4%A` throw a `URIError` in JavaScript. Production routers catch `URIError` at the routing boundary and return `400 Bad Request` so a malformed URL can never escalate into an unhandled `500 Internal Server Error`.

### Step 4: Register DocuFlow Routes and Verify Guarantees

- **File:** `radix-router-lab.mjs`
- **Action:** Modify (append route registration and automated assertions — **partial**, completing the file)
- **Layer / Responsibility:** Proving registration-order independence (`export` beats `:documentId` even when registered second), URI decoding, `405 + Allow`, and `400` on malformed encoding.
- **Dependencies:** Uses `TrieRouter` and `assert`.

Append the route table and assertions to `radix-router-lab.mjs`:

```js
// radix-router-lab.mjs (partial — Step 4: register routes & run assertions)
const router = new TrieRouter();

// Deliberately register parameterized route BEFORE the static route
router.add('GET', '/api/v1/workspaces/:workspaceId/documents/:documentId', 'getDocument');
router.add('HEAD', '/api/v1/workspaces/:workspaceId/documents/:documentId', 'headDocument');
router.add('PATCH', '/api/v1/workspaces/:workspaceId/documents/:documentId', 'updateDocument');
router.add('DELETE', '/api/v1/workspaces/:workspaceId/documents/:documentId', 'deleteDocument');
router.add('GET', '/api/v1/workspaces/:workspaceId/documents/export', 'exportDocuments');
router.add('GET', '/api/v1/workspaces/:workspaceId/documents', 'listDocuments');
router.add('POST', '/api/v1/workspaces/:workspaceId/documents', 'createDocument');
router.add('PUT', '/api/v1/workspaces/:workspaceId/documents/:documentId/content', 'uploadContent');

const cases = [
  ['GET', '/api/v1/workspaces/ws_alpha/documents'],
  ['DELETE', '/api/v1/workspaces/ws_alpha/documents'],
  ['GET', '/api/v1/workspaces/ws_alpha/documents/export'],
  ['GET', '/api/v1/workspaces/ws%20beta/documents/doc_99'],
  ['PUT', '/api/v1/workspaces/ws_alpha/documents/doc_42/content'],
  ['GET', '/api/v1/workspaces/ws_alpha/unknown'],
  ['GET', '/api/v1/workspaces/%E0%A4%A/documents'],
];

for (const [method, path] of cases) {
  console.log(`${method.padEnd(6)} ${path} =>`, router.match(method, path));
}

assert.equal(router.match('GET', '/api/v1/workspaces/ws_alpha/documents/export').handler, 'exportDocuments');
assert.deepEqual(router.match('GET', '/api/v1/workspaces/ws%20beta/documents/doc_99').params, {
  workspaceId: 'ws beta',
  documentId: 'doc_99',
});
assert.equal(router.match('DELETE', '/api/v1/workspaces/ws_alpha/documents').status, 405);
assert.equal(router.match('DELETE', '/api/v1/workspaces/ws_alpha/documents').allow, 'GET, POST');
assert.equal(router.match('GET', '/api/v1/workspaces/%E0%A4%A/documents').status, 400);
console.log('All routing assertions passed.');
```

Run the experiment:

```bash
node radix-router-lab.mjs
```

Expected output:

```text
GET    /api/v1/workspaces/ws_alpha/documents => { status: 200, handler: 'listDocuments', params: { workspaceId: 'ws_alpha' } }
DELETE /api/v1/workspaces/ws_alpha/documents => { status: 405, allow: 'GET, POST' }
GET    /api/v1/workspaces/ws_alpha/documents/export => { status: 200, handler: 'exportDocuments', params: { workspaceId: 'ws_alpha' } }
GET    /api/v1/workspaces/ws%20beta/documents/doc_99 => { status: 200, handler: 'getDocument', params: { workspaceId: 'ws beta', documentId: 'doc_99' } }
PUT    /api/v1/workspaces/ws_alpha/documents/doc_42/content => { status: 200, handler: 'uploadContent', params: { workspaceId: 'ws_alpha', documentId: 'doc_42' } }
GET    /api/v1/workspaces/ws_alpha/unknown => { status: 404 }
GET    /api/v1/workspaces/%E0%A4%A/documents => { status: 400, error: 'Malformed percent-encoding in URL path' }
All routing assertions passed.
```

::::complete-implementation{id="impl-m03-radix-router-lab" file="radix-router-lab.mjs" title="Complete radix-router-lab.mjs"}
Compare your incrementally assembled segment-trie router against this complete synchronized version.

```js
// radix-router-lab.mjs — Node.js 24 built-ins only
import assert from 'node:assert/strict';

class RouteNode {
  constructor() {
    this.staticChildren = new Map(); // segment -> RouteNode
    this.paramChild = null;          // { name: string, node: RouteNode }
    this.handlers = new Map();       // HTTP method -> handler name/fn
  }
}

class TrieRouter {
  constructor() {
    this.root = new RouteNode();
  }

  add(method, pattern, handler) {
    const segments = pattern.split('/').filter(Boolean);
    let node = this.root;

    for (const seg of segments) {
      if (seg.startsWith(':')) {
        const paramName = seg.slice(1);
        if (!node.paramChild) {
          node.paramChild = { name: paramName, node: new RouteNode() };
        } else if (node.paramChild.name !== paramName) {
          throw new Error(
            `Conflicting param names at same depth: :${node.paramChild.name} vs :${paramName}`,
          );
        }
        node = node.paramChild.node;
      } else {
        if (!node.staticChildren.has(seg)) {
          node.staticChildren.set(seg, new RouteNode());
        }
        node = node.staticChildren.get(seg);
      }
    }

    node.handlers.set(method.toUpperCase(), handler);
  }

  match(method, rawPathname) {
    const segments = rawPathname.split('/').filter(Boolean);
    let node = this.root;
    const params = {};

    for (const rawSeg of segments) {
      if (node.staticChildren.has(rawSeg)) {
        node = node.staticChildren.get(rawSeg);
      } else if (node.paramChild) {
        let decoded;
        try {
          decoded = decodeURIComponent(rawSeg);
        } catch {
          return { status: 400, error: 'Malformed percent-encoding in URL path' };
        }
        params[node.paramChild.name] = decoded;
        node = node.paramChild.node;
      } else {
        return { status: 404 };
      }
    }

    if (node.handlers.size === 0) {
      return { status: 404 };
    }

    const handler = node.handlers.get(method.toUpperCase());
    if (!handler) {
      return {
        status: 405,
        allow: Array.from(node.handlers.keys()).sort().join(', '),
      };
    }

    return { status: 200, handler, params };
  }
}

const router = new TrieRouter();

router.add('GET', '/api/v1/workspaces/:workspaceId/documents/:documentId', 'getDocument');
router.add('HEAD', '/api/v1/workspaces/:workspaceId/documents/:documentId', 'headDocument');
router.add('PATCH', '/api/v1/workspaces/:workspaceId/documents/:documentId', 'updateDocument');
router.add('DELETE', '/api/v1/workspaces/:workspaceId/documents/:documentId', 'deleteDocument');
router.add('GET', '/api/v1/workspaces/:workspaceId/documents/export', 'exportDocuments');
router.add('GET', '/api/v1/workspaces/:workspaceId/documents', 'listDocuments');
router.add('POST', '/api/v1/workspaces/:workspaceId/documents', 'createDocument');
router.add('PUT', '/api/v1/workspaces/:workspaceId/documents/:documentId/content', 'uploadContent');

const cases = [
  ['GET', '/api/v1/workspaces/ws_alpha/documents'],
  ['DELETE', '/api/v1/workspaces/ws_alpha/documents'],
  ['GET', '/api/v1/workspaces/ws_alpha/documents/export'],
  ['GET', '/api/v1/workspaces/ws%20beta/documents/doc_99'],
  ['PUT', '/api/v1/workspaces/ws_alpha/documents/doc_42/content'],
  ['GET', '/api/v1/workspaces/ws_alpha/unknown'],
  ['GET', '/api/v1/workspaces/%E0%A4%A/documents'],
];

for (const [method, path] of cases) {
  console.log(`${method.padEnd(6)} ${path} =>`, router.match(method, path));
}

assert.equal(router.match('GET', '/api/v1/workspaces/ws_alpha/documents/export').handler, 'exportDocuments');
assert.deepEqual(router.match('GET', '/api/v1/workspaces/ws%20beta/documents/doc_99').params, {
  workspaceId: 'ws beta',
  documentId: 'doc_99',
});
assert.equal(router.match('DELETE', '/api/v1/workspaces/ws_alpha/documents').status, 405);
assert.equal(router.match('DELETE', '/api/v1/workspaces/ws_alpha/documents').allow, 'GET, POST');
assert.equal(router.match('GET', '/api/v1/workspaces/%E0%A4%A/documents').status, 400);
console.log('All routing assertions passed.');
```
::::

::::exercise{id="ex-m03-trie-wildcard-route" type="your-turn" title="Extend TrieRouter with Catch-All Wildcard Routes"}
**Target file:** `radix-router-lab.mjs` (modify `RouteNode`, `TrieRouter.add`, and `TrieRouter.match`)

Add support for catch-all wildcard segments such as `/static/*filepath` so a single route can capture multi-segment trailing paths.

**Constraints:**
- A wildcard segment (`*name`) must only appear as the **final** segment of a registered pattern (throw an `Error` if more segments follow it).
- Precedence at any node must strictly be: **static child** > **`:param` child** > **`*wildcard` child**.
- Matching `/static/docs/guide.pdf` must return `{ status: 200, handler: 'serveStatic', params: { filepath: 'docs/guide.pdf' } }`.
- Decode each captured wildcard segment safely with `decodeURIComponent`, returning `{ status: 400, ... }` on malformed percent-encoding.

```js
// Exercise starter (partial — inside RouteNode and TrieRouter.match)
// 1. Add this.wildcardChild = null; // { name: string, node: RouteNode } to RouteNode
// 2. In add(): detect seg.startsWith('*') and validate it is the last segment
// 3. In match(): use an index loop (for (let i = 0; i < segments.length; i++))
//    so when falling back to node.wildcardChild, you can capture segments.slice(i)
```

:::hint{title="Why an index loop helps in match()"}
Switching from `for (const rawSeg of segments)` to `for (let i = 0; i < segments.length; i++)` lets you slice the entire remainder `segments.slice(i)` when neither `staticChildren` nor `paramChild` matches but `node.wildcardChild` exists.
:::

:::hint{title="Decoding each segment separately"}
Decode each element of `segments.slice(i)` individually with `decodeURIComponent(s)` before joining with `'/'`—never join first and decode afterward, or `%2F` inside a filename could be misread as a directory separator.
:::

:::solution
```js
// Inside RouteNode constructor:
this.wildcardChild = null; // { name: string, node: RouteNode }

// Inside TrieRouter.add(method, pattern, handler):
for (let i = 0; i < segments.length; i++) {
  const seg = segments[i];
  if (seg.startsWith('*')) {
    if (i !== segments.length - 1) {
      throw new Error(`Wildcard segment "${seg}" must be the last segment`);
    }
    const name = seg.slice(1);
    if (!node.wildcardChild) {
      node.wildcardChild = { name, node: new RouteNode() };
    } else if (node.wildcardChild.name !== name) {
      throw new Error(`Conflicting wildcard names: *${node.wildcardChild.name} vs *${name}`);
    }
    node = node.wildcardChild.node;
    break;
  }
  // ... existing :param and static logic unchanged ...
}

// Inside TrieRouter.match(method, rawPathname) loop:
for (let i = 0; i < segments.length; i++) {
  const rawSeg = segments[i];
  if (node.staticChildren.has(rawSeg)) {
    node = node.staticChildren.get(rawSeg);
  } else if (node.paramChild) {
    let decoded;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return { status: 400, error: 'Malformed percent-encoding in URL path' };
    }
    params[node.paramChild.name] = decoded;
    node = node.paramChild.node;
  } else if (node.wildcardChild) {
    const decodedRest = [];
    for (const part of segments.slice(i)) {
      try {
        decodedRest.push(decodeURIComponent(part));
      } catch {
        return { status: 400, error: 'Malformed percent-encoding in URL path' };
      }
    }
    params[node.wildcardChild.name] = decodedRest.join('/');
    node = node.wildcardChild.node;
    break;
  } else {
    return { status: 404 };
  }
}
```

**Verification:** Register `router.add('GET', '/static/*filepath', 'serveStatic')` and `router.add('GET', '/static/health', 'staticHealth')`. Assert that `GET /static/health` matches `'staticHealth'` (static wins) and `GET /static/docs/guide.pdf` returns `{ status: 200, handler: 'serveStatic', params: { filepath: 'docs/guide.pdf' } }`.

**Security note:** In production static-file handlers, always normalize and verify that the resolved `filepath` stays inside the allowed root directory (preventing `../` path traversal).
:::
::::

---

## Common Mistakes and Production Failure Scenarios

1. **Trailing-slash inconsistency.** Treating `/documents` and `/documents/` inconsistently causes `404` errors for clients or duplicate cache entries in CDNs. Normalize or pick one canonical form (no trailing slash) across every endpoint and `Location` header.
2. **Route shadowing in Express/NestJS.** Declaring `@Get(':documentId')` before `@Get('stats')` in a NestJS controller causes `GET /documents/stats` to invoke `getDocument('stats')`, producing a confusing `404 Document not found` instead of returning workspace statistics.
3. **Conflicting parameter names at the same trie depth.** Registering `/documents/:id/content` alongside `/documents/:documentId/download` works in linear Express routers (with messy code) but throws a startup conflict in trie-based routers like Fastify. Keep parameter names consistent across the entire resource hierarchy.
4. **Trusting `workspaceId` in the JSON body instead of the URL path.** If the route is `/api/v1/workspaces/:workspaceId/documents` and the handler also accepts `body.workspaceId`, a subtle bug can authorize the user against `params.workspaceId` while inserting the row into `body.workspaceId`. The URL path (combined with authenticated membership checks) must be the sole source of truth for tenant scope.
5. **Leaking internal database auto-increment integers in URLs.** Sequential IDs like `/documents/1042` reveal total business volume to competitors and make enumeration attacks trivial. Prefixing random UUIDs (e.g., `doc_8f3e...`) prevents enumeration and makes IDs self-describing in logs and bug reports.

---

## References and Further Reading

- [Roy Fielding: Architectural Styles and the Design of Network-based Software Architectures (Chapter 5: REST)](https://ics.uci.edu/~fielding/pubs/dissertation/rest_arch_style.htm)
- [MDN: HTTP Overview](https://developer.mozilla.org/en-US/docs/Web/HTTP)
- [NestJS Controllers and Routing](https://docs.nestjs.com/controllers)
