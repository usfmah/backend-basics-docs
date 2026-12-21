## Prerequisites and Learning Objectives

This lesson builds directly on [HTTP Methods, Status Codes, and Wire Semantics](/lesson/http-methods-status-codes) and [Why Backend Frameworks Exist and NestJS Architecture](/lesson/why-frameworks-nestjs-architecture). You already know how HTTP verbs and status codes encode intent on the wire and how NestJS maps controller decorators to HTTP routes.

By the end of this lesson, you will be able to:

- Explain the core architectural constraints of REST without falling into rigid dogma.
- Model clean resource hierarchies, separating collection endpoints, singleton endpoints, sub-resources, and multi-tenant URL namespaces like `/api/v1/workspaces/:workspaceId/documents/:documentId`.
- Explain how production HTTP routers match paths using compressed prefix trees (radix trees) rather than linear regular-expression loops, and avoid route precedence ambiguities.
- Recognize when RPC-style action endpoints are cleaner than forced CRUD abstractions.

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

---

## Executable Local Experiment: Building a Segment-Trie HTTP Router

Let us implement a clean, zero-dependency segment-trie router in Node.js 24 that supports static segments, `:param` extraction, static-before-param precedence, automatic `404` vs `405` with `Allow` headers, and URI decoding.

Save this file as `radix-router-lab.mjs` (dependencies: Node.js 24 built-ins only):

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

    const upperMethod = method.toUpperCase();
    const handler = node.handlers.get(upperMethod);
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

// Notice we deliberately register the parameterized route BEFORE the static route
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
  ['POST', '/api/v1/workspaces/ws_alpha/documents'],
  ['DELETE', '/api/v1/workspaces/ws_alpha/documents'],
  ['GET', '/api/v1/workspaces/ws_alpha/documents/export'],
  ['GET', '/api/v1/workspaces/ws_alpha/documents/doc_42'],
  ['GET', '/api/v1/workspaces/ws%20beta/documents/doc_99'],
  ['PUT', '/api/v1/workspaces/ws_alpha/documents/doc_42/content'],
  ['GET', '/api/v1/workspaces/ws_alpha/unknown'],
  ['GET', '/api/v1/workspaces/%E0%A4%A/documents'],
];

for (const [method, path] of cases) {
  const result = router.match(method, path);
  console.log(`${method.padEnd(6)} ${path} =>`, result);
}

// Verify key guarantees programmatically
assert.equal(
  router.match('GET', '/api/v1/workspaces/ws_alpha/documents/export').handler,
  'exportDocuments',
);
assert.deepEqual(
  router.match('GET', '/api/v1/workspaces/ws%20beta/documents/doc_99').params,
  { workspaceId: 'ws beta', documentId: 'doc_99' },
);
assert.equal(
  router.match('DELETE', '/api/v1/workspaces/ws_alpha/documents').status,
  405,
);
assert.equal(
  router.match('DELETE', '/api/v1/workspaces/ws_alpha/documents').allow,
  'GET, POST',
);
assert.equal(
  router.match('GET', '/api/v1/workspaces/%E0%A4%A/documents').status,
  400,
);
console.log('All routing assertions passed.');
```

Run the experiment:

```bash
node radix-router-lab.mjs
```

Expected output:

```text
GET    /api/v1/workspaces/ws_alpha/documents => { status: 200, handler: 'listDocuments', params: { workspaceId: 'ws_alpha' } }
POST   /api/v1/workspaces/ws_alpha/documents => { status: 200, handler: 'createDocument', params: { workspaceId: 'ws_alpha' } }
DELETE /api/v1/workspaces/ws_alpha/documents => { status: 405, allow: 'GET, POST' }
GET    /api/v1/workspaces/ws_alpha/documents/export => { status: 200, handler: 'exportDocuments', params: { workspaceId: 'ws_alpha' } }
GET    /api/v1/workspaces/ws_alpha/documents/doc_42 => { status: 200, handler: 'getDocument', params: { workspaceId: 'ws_alpha', documentId: 'doc_42' } }
GET    /api/v1/workspaces/ws%20beta/documents/doc_99 => { status: 200, handler: 'getDocument', params: { workspaceId: 'ws beta', documentId: 'doc_99' } }
PUT    /api/v1/workspaces/ws_alpha/documents/doc_42/content => { status: 200, handler: 'uploadContent', params: { workspaceId: 'ws_alpha', documentId: 'doc_42' } }
GET    /api/v1/workspaces/ws_alpha/unknown => { status: 404 }
GET    /api/v1/workspaces/%E0%A4%A/documents => { status: 400, error: 'Malformed percent-encoding in URL path' }
All routing assertions passed.
```

Look closely at the last test case (`%E0%A4%A`): malformed percent-encoding causes `decodeURIComponent` to throw a `URIError`. Production routers must catch `URIError` and return `400 Bad Request` rather than letting an unhandled exception turn into a `500 Internal Server Error`.

---

## Common Mistakes and Production Failure Scenarios

1. **Trailing-slash inconsistency.** Treating `/documents` and `/documents/` inconsistently causes `404` errors for clients or duplicate cache entries in CDNs. Normalize or pick one canonical form (no trailing slash) across every endpoint and `Location` header.
2. **Route shadowing in Express/NestJS.** Declaring `@Get(':documentId')` before `@Get('stats')` in a NestJS controller causes `GET /documents/stats` to invoke `getDocument('stats')`, producing a confusing `404 Document not found` instead of returning workspace statistics.
3. **Conflicting parameter names at the same trie depth.** Registering `/documents/:id/content` alongside `/documents/:documentId/download` works in linear Express routers (with messy code) but throws a startup conflict in trie-based routers like Fastify. Keep parameter names consistent across the entire resource hierarchy.
4. **Trusting `workspaceId` in the JSON body instead of the URL path.** If the route is `/api/v1/workspaces/:workspaceId/documents` and the handler also accepts `body.workspaceId`, a subtle bug can authorize the user against `params.workspaceId` while inserting the row into `body.workspaceId`. The URL path (combined with authenticated membership checks) must be the sole source of truth for tenant scope.
5. **Leaking internal database auto-increment integers in URLs.** Sequential IDs like `/documents/1042` reveal total business volume to competitors and make enumeration attacks trivial. Prefixing random UUIDs (e.g., `doc_8f3e...`) prevents enumeration and makes IDs self-describing in logs and bug reports.

---

## Exercises and Knowledge Checks

1. **API Design Workshop**: Design the HTTP methods and URLs for a DocuFlow **Webhook Endpoints** feature scoped to a workspace:
   - Register a new webhook URL for a workspace
   - List active webhooks in a workspace
   - Inspect one webhook's configuration
   - Disable or update a webhook's URL
   - Delete a webhook
   - Trigger a synthetic test event delivery to a specific webhook (justify why this is an action sub-path)
2. **Router Enhancement**: Extend `radix-router-lab.mjs` to support wildcard catch-all routes (such as `/static/*filepath`) with lower precedence than both static and `:param` edges, and verify that `/static/docs/guide.pdf` captures `{ filepath: 'docs/guide.pdf' }`.
3. **Express Shadowing Debug**: Suppose a NestJS controller defines `@Get(':documentId')` on line 30 and `@Get('export')` on line 60. Explain step by step what happens when a client sends `GET /api/v1/workspaces/ws_1/documents/export`, and how to fix it.

---

## References and Further Reading

- [Roy Fielding: Architectural Styles and the Design of Network-based Software Architectures (Chapter 5: REST)](https://ics.uci.edu/~fielding/pubs/dissertation/rest_arch_style.htm)
- [MDN: HTTP Overview](https://developer.mozilla.org/en-US/docs/Web/HTTP)
- [NestJS Controllers and Routing](https://docs.nestjs.com/controllers)
