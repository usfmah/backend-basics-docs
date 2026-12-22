## Prerequisites and Learning Objectives

This is the first lesson of the curriculum. It assumes you can already write programs in at least one programming language—such as Python, Java, C++, C#, or JavaScript—and that you understand variables, control flow, data structures (arrays, maps, sets), and object-oriented fundamentals (classes, objects, encapsulation, interfaces). It assumes **zero** prior experience with backend systems, networking, operating systems, or Node.js.

By the end of this lesson, you will be able to:

- Explain what a backend system is and why non-trivial software cannot live solely inside a browser or mobile app.
- Identify the **trust boundary** between untrusted clients and authoritative backend servers, and predict the security failures that occur when invariants are enforced only on the client.
- Trace the client-server request-response model, distinguishing transient in-memory computation from durable state ownership.
- Contrast **stateless** and **stateful** server processes and explain why production backends separate application compute from durable storage.
  - Reason about a local client-server experiment that demonstrates why a backend must reject tampered client payloads and recompute authoritative state itself. (Running the optional Node.js experiment is not required yet.)

---

## The Engineering Problem: Why Code on the User's Device Is Not Enough

Suppose you build a document collaboration tool—we will call our course-long system **DocuFlow**—where teams upload PDFs and plain-text files, organize them into shared workspaces, search across extracted text, and control who is allowed to read or delete each document.

If you tried to write DocuFlow purely as a desktop program or a browser-side application without a backend, you would immediately collide with four fundamental engineering walls:

1. **Shared state across users and devices**: Alice creates a document on her laptop in Berlin. Bob opens the app on his phone in Tokyo two seconds later. Neither device can directly reach the other's local disk—home routers block unsolicited inbound connections, laptops sleep, and phones switch networks constantly. There must be a continuously reachable coordination point that owns the authoritative copy of the data.
2. **Untrusted execution environments**: Any code running on a user's machine—JavaScript in a browser, a compiled mobile binary, or a desktop executable—runs on hardware controlled by the user. Anyone can open browser DevTools, attach a debugger, intercept network traffic with a local proxy, or send hand-crafted network packets directly to your servers without ever running your user interface.
3. **Secret protection**: To verify user identities, sign tokens, connect to a database, or call third-party billing APIs, your system needs cryptographic keys and credentials. If you ship a secret inside client code, every user who downloads the app possesses that secret.
4. **Compute and storage limits**: Parsing a 10 MB PDF, building a full-text search index over 500,000 documents, or retaining audit logs for five years cannot rely on the battery, memory, or ephemeral storage of a client device.

A **backend** exists to solve these four problems. Formally, a backend is the collection of server-side programs, data stores, and network infrastructure that runs in an environment controlled by the engineering organization, accepts requests over a network from untrusted clients, enforces business rules and security policies, coordinates shared durable state, and returns structured responses.

---

## Client-Server Architecture and the Trust Boundary

In **client-server architecture**, responsibilities are partitioned into two distinct roles communicating over a network:

- **Client**: Initiates communication. A client might be a web browser running React, an iOS app, a command-line tool like `curl`, or even another backend service. Clients render interfaces, collect user input, and display results.
- **Server**: Runs continuously on a machine (physical server, virtual machine, or container), listens on a network address, waits for incoming requests, processes them according to authoritative rules, reads or mutates persistent state, and returns a response.

Between the client and the server sits the single most important concept in backend engineering: the **trust boundary**.

```mermaid
flowchart LR
    subgraph Untrusted["Untrusted Zone (User Controlled)"]
        B["Web Browser / Mobile App"]
        C["Attacker Script (curl / Custom Client)"]
    end

    subgraph Boundary["Network (Public Internet)"]
        N["Untrusted Requests (Bytes on the Wire)"]
    end

    subgraph Trusted["Trusted Zone (Operator Controlled)"]
        API["Backend Application Server"]
        DB["Database (Authoritative State)"]
        OBJ["Object Storage (Files / Blobs)"]
    end

    B -->|"Request"| N
    C -->|"Tampered Request"| N
    N -->|"Crosses Trust Boundary"| API
    API -->|"Validate, Authorize, Enforce Rules"| DB
    API -->|"Read / Write Blobs"| OBJ
    API -->|"Response"| N
```

Everything to the left of the trust boundary is **untrusted**. That does not mean your users are malicious; it means your backend cannot mathematically verify *which* program constructed the incoming bytes. A request arriving at your server claiming to come from your official web interface could just as easily have been typed by hand in a terminal.

Before touching Node.js, trace the same idea as a system behavior. This simulation is conceptual: the labels describe responsibilities, not a required implementation stack.

::::visualization{id="trace-backend-request-boundary" kind="backend" title="A request crosses the trust boundary"}
::::

### Client-Side Validation vs. Server-Side Enforcement

New programmers often confuse **usability validation** with **security enforcement**:

- **Client-side validation** exists strictly for user experience. Highlighting a missing email address or disabling a "Delete Workspace" button for a read-only user saves the user a round-trip over the network.
- **Server-side enforcement** exists for correctness and security. Even if the browser hides the "Delete" button, the backend *must* verify on every incoming request: (1) Who is making this request? (2) Are they a member of this workspace with permission to delete? (3) Does the request payload satisfy every business invariant?

Consider an e-commerce checkout request. A naive design sends this JSON payload from the browser to the server:

```json
{
  "itemId": "sku-900",
  "quantity": 2,
  "unitPriceCents": 4999,
  "totalCents": 9998
}
```

Because the client sits outside the trust boundary, a user can intercept that request and change `"totalCents": 1` or `"quantity": -5`. If the server blindly trusts `unitPriceCents` or `totalCents`, the system suffers an immediate financial exploit. An authoritative backend accepts only the user's *intent* (`itemId` and `quantity`), validates that `quantity` is a positive integer, looks up the authoritative price of `sku-900` from its own database, and computes `totalCents` server-side.

The same principle governs DocuFlow: when a user uploads a document into a workspace, the client cannot be trusted to declare `"role": "admin"` or `"byteSize": 100` to bypass a storage quota. The backend resolves the caller's role from its own session and membership records and counts the actual bytes received on the wire.

---

## Request-Response Mechanics and State Ownership

Most web backends follow a **request-response** communication cycle. The client sends a self-contained request message specifying *what* operation it wants to perform and *on which resource*. The server executes a deterministic pipeline and sends back a response message indicating success or failure along with any resulting data.

```mermaid
sequenceDiagram
    participant Client as Client Application
    participant Server as Backend Server
    participant Store as Durable Store (DB / Disk)

    Client->>Server: Request (Operation + Target + Credentials + Payload)
    Server->>Server: Parse bytes and validate input structure
    Server->>Store: Verify caller identity and permissions
    Store-->>Server: Caller context and role
    Server->>Store: Execute state read or atomic mutation
    Store-->>Server: Committed result
    Server-->>Client: Response (Status Code + Headers + Body)
```

Use the trace to follow where a request becomes authoritative: the client supplies intent, the application checks identity and policy, and storage supplies persisted facts. The response travels back only after those checks.

::::visualization{id="trace-backend-request-response" kind="backend" title="Request, state lookup, and response"}
::::

Notice the separation between the **Backend Server** (compute) and the **Durable Store** (state). Understanding *where state lives* is the cornerstone of scalable backend design.

### Transient Memory vs. Authoritative Durable State

When a backend program runs, it allocates variables, objects, maps, and arrays in **RAM (Random Access Memory)**. That in-memory state has two severe limitations:

1. **Volatility**: If the process crashes, restarts for a deployment, or loses power, everything in RAM disappears immediately. (We examine RAM, filesystems, and durability in depth in [Memory, Persistence, and How File Systems Work](/lesson/memory-persistence-filesystems).)
2. **Process isolation**: When traffic grows beyond what a single machine can handle, you run multiple copies (instances) of your backend server in parallel. Instance A's RAM is completely invisible to Instance B.

This leads to the fundamental distinction between **stateful** and **stateless** application servers:

- **Stateful server process**: Stores long-lived user data (such as active login sessions, shopping carts, or uploaded files) inside its own local memory or local disk. If Alice logs into Instance A and her next request lands on Instance B, Instance B has no idea who Alice is. Upgrading or crashing Instance A destroys user state.
- **Stateless server process**: Holds *no* durable user state between requests. Every request carries enough context (such as a session token) for *any* server instance to fetch the authoritative state from a shared external data store (like PostgreSQL, Redis, or S3-compatible object storage), process the request, write back any changes, and return the response.

Let's be precise: the *system as a whole* is still stateful—users certainly expect their documents to exist tomorrow! What becomes **stateless** is the *application compute tier*. By pushing durable state into specialized storage engines designed for crash recovery, indexing, and concurrent access, you can restart, replace, or horizontally scale application servers freely without losing data.

---

## Anatomy of a Real-World Backend System

When you interact with a modern web product, a single HTTP request rarely hits just one monolithic script. Instead, production backends are composed of cooperating layers, each with a sharp responsibility:

| Component | Primary Responsibility | Typical Failure Mode if Missing |
| :--- | :--- | :--- |
| **Reverse Proxy / Load Balancer** | Terminates encrypted TLS connections, distributes requests across multiple app servers, blocks malformed traffic | Single point of failure, exposed internal ports, unencrypted traffic |
| **Application Server (API)** | Parses requests, authenticates callers, enforces authorization and business invariants, orchestrates workflows | No central rule enforcement; clients manipulate storage directly |
| **Relational Database** | Stores structured authoritative records with transactions, integrity constraints, and fast indexed queries | Data corruption under concurrent writes, lost updates, slow lookups |
| **Object / Blob Storage** | Stores large binary files (PDFs, images, videos) durably and cheaply outside database rows | Bloated database backups, high memory consumption, disk exhaustion |
| **Cache (In-Memory Store)** | Stores hot read results or rate-limit counters in RAM shared across app instances | Database overload under read-heavy traffic spikes |
| **Background Worker** | Executes slow work asynchronously (PDF text extraction, sending emails, delivering webhooks) | Request timeouts, exhausted server capacity during heavy processing |

You will build and integrate *every single one* of these components from scratch over the course of this curriculum—starting with raw OS processes and network sockets in Module 1, moving into Node.js, TypeScript, and NestJS in Module 2, and progressively building the complete DocuFlow platform through PostgreSQL, Redis, S3 object storage, background queues, full-text search, observability, and containerized production deployment.

---

## Concrete Examples: Mapping Domain Rules to Backend Responsibilities

To make these ideas concrete, trace how three progressively complex actions flow through a backend.

### Example 1: Read-Only Health Check (Zero State)
A monitoring system sends `GET /health` to verify the backend process is alive.
- **Input**: None.
- **Trust check**: Public endpoint (no credentials required), though it must never leak internal secrets or stack traces.
- **State touched**: None (or a lightweight database ping for readiness checks).
- **Output**: Status `200 OK` with `{ "status": "ok" }`.

### Example 2: Authoritative Computation (Trust Boundary Enforcement)
A client sends a request to purchase 3 copies of an item.
- **Untrusted input**: `{ "sku": "book-101", "quantity": 3 }`.
- **Backend actions**:
  1. Verify `quantity` is an integer between `1` and `100`.
  2. Look up `"book-101"` in the server's catalog store to find its real price (`2500` cents) and available stock (`10`).
  3. Compute `totalCents = 2500 * 3 = 7500` on the server—ignoring any `price` or `total` field the client might have injected.
  4. Atomically decrement stock and record the order.
  5. Return `201 Created` with the server-generated `orderId` and authoritative `totalCents`.

### Example 3: Multi-Tenant Document Creation (State + Authorization)
In DocuFlow, a user requests to create a document titled `"Q4 Budget"` inside workspace `ws_42`.
- **Untrusted input**: Authentication token in a header, workspace ID in the URL, JSON body `{ "title": "Q4 Budget", "mimeType": "application/pdf" }`.
- **Backend actions**:
  1. Hash the caller's bearer token and look up the active session in the database. If expired or missing, reject with `401 Unauthorized`.
  2. Check the caller's membership in `ws_42`. If they are not a member or only have the `reader` role, reject with `403 Forbidden`.
  3. Validate `title` is non-empty and `mimeType` is in the allowed set (`application/pdf` or `text/plain`).
  4. Verify workspace storage quota has not been exceeded.
  5. Generate a server-owned UUID for the document, force initial status to `PENDING_UPLOAD` (ignoring any `"status": "INDEXED"` supplied by the client), persist the row, and return `201 Created`.

Notice a recurring pattern called **mass-assignment protection**: whenever a client sends extra fields like `"role": "admin"` or `"status": "INDEXED"` or `"priceCents": 0`, the backend must explicitly pick only the allowed input fields and ignore or reject everything else.

---

::::exercise{id="ex-m01-trust-boundary-design" type="design-challenge" title="Decide which facts the server must own"}

A browser sends `POST /orders` with an item identifier, quantity, unit price, total, and requested role. Without writing code, separate the fields into (a) user intent the server may accept as input and (b) facts the server must derive or verify from authoritative state. Then trace what the server should do when the item is out of stock, the quantity is negative, or the caller has no active identity.

**Constraints:** Explain the trust boundary and state one invariant that remains true after every accepted request. Do not assume a database, framework, language, or particular authentication technology.

**Acceptance criteria:** Your design rejects invalid quantities, ignores client-supplied price/role, checks identity before protected effects, and describes an explicit success or error response for each case.

:::hint{title="Separate intent from authority"}
The client can express which item and how many it wants. It cannot establish the current price, stock, identity, or role by including those values in JSON.
:::

:::hint{title="Name the invariant"}
For example, accepted orders must never make inventory negative, and the amount charged must equal the server's current catalog price multiplied by an allowed quantity.
:::

:::solution
Accept only `itemId` and `quantity` as the requested intent. Reject a non-integer quantity outside the allowed positive range before changing state. Resolve the caller from a server-verified identity/session, load the catalog price and stock from authoritative storage, and reject an unknown item or insufficient stock. Apply stock decrement and order creation atomically so concurrent accepted requests cannot oversell. Ignore or reject client-supplied `unitPrice`, `total`, and `role`; return a created order with server-computed values only after durable success. Use an unauthenticated response when identity is absent, a validation response for an invalid quantity, and a conflict response for insufficient stock. Other designs can be valid if they preserve the same trust boundary and invariants.

**Verification:** Re-read each field in the request and ask whether a malicious client can change it. Every derived fact must come from a trusted lookup or operation, not from the browser payload.
:::
::::

## Optional Local Experiment: Observing the Trust Boundary in Action

This experiment is optional at this point. The required learning activity is the conceptual trace above and the design exercise below; no Node.js, terminal, or framework knowledge is assumed. If you already have Node.js 24 and are comfortable running a small JavaScript program, the lab is self-contained and uses built-in modules only. Otherwise, continue with the explanation and return after [JavaScript and TypeScript Transition Guide for Programmers](/lesson/js-ts-for-programmers) and [Node.js Runtime, Event Loop, and Concurrency Model](/lesson/nodejs-runtime-event-loop).

In this experiment, a single script starts a genuine backend HTTP server listening on your local machine (`127.0.0.1`), then acts as two different clients sending requests over the local network interface:
1. A **legitimate client** sending a valid order intent.
2. A **tampered client** trying to exploit the server by injecting `"unitPriceCents": 1`, `"totalCents": 1`, and `"role": "admin"`, followed by a request with a negative quantity.

The exercise blocks embedded in this optional lab are only for learners who choose to run it. They do not gate progress through the curriculum.

Create a file named `trust-boundary-demo.mjs` with the following exact contents:

**Assembly guide for `trust-boundary-demo.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Put prices and inventory on the server. Use Node’s HTTP module for transport and a map keyed by SKU for the trusted lookup.**

```js part=build-what-is-backend-trust-boundary-demo-mjs
// Filename: trust-boundary-demo.mjs
// Dependencies: Node.js 24 built-ins only (no npm install required)
import http from 'node:http';

// Authoritative server-side state (never exposed for direct client mutation)
const CATALOG = new Map([
  ['sku-book', { name: 'Systems Architecture', unitPriceCents: 3500, stock: 5 }],
  ['sku-course', { name: 'Backend Foundations', unitPriceCents: 9900, stock: 2 }],
]);

const orders = [];
```

A map entry holds the mutable inventory object. Read the initial stock now and track it on paper. A process restart reconstructs the map, so this experiment cannot preserve orders across restarts.

**2 · Turn the request stream into one value the order handler can await.**

```js part=build-what-is-backend-trust-boundary-demo-mjs
// Helper to read raw bytes from an incoming network request stream
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}
```

A chunk may stop halfway through a character. Joining bytes before decoding handles that split. Only the end event proves the body is complete. Parse failures and stream errors reject the promise. Keep inputs tiny here because this teaching reader has no size limit.

::::exercise{id="build-what-is-backend-trust-boundary-demo-mjs-3" type="your-turn" title="Send a response with an exact byte count"}

Continue `trust-boundary-demo.mjs` at the current insertion point. Implement sendJson(res, statusCode, payload). Serialize once, send the JSON media type and byte length, then finish the response with that same body.

:::hint
The response exposes writeHead(statusCode, headers) and end(body).
:::

:::hint
Buffer.byteLength measures the UTF-8 representation. Compare it with string length for é.
:::

:::solution
```js part=build-what-is-backend-trust-boundary-demo-mjs
function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}
```

Content-Length describes transmitted bytes. A larger value can leave a client waiting for more. Check that Buffer.byteLength('é') gives 2 while 'é'.length gives 1. The return in the caller will also stop further processing.
:::
::::

**4 · Open the request handler and reject the wrong route before spending time decoding an order.**

```js part=build-what-is-backend-trust-boundary-demo-mjs
// The Backend Server: enforces every invariant behind the trust boundary
const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/orders') {
    return sendJson(res, 404, { error: 'Route not found' });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return sendJson(res, 400, { error: 'Malformed JSON body' });
  }
```

The listener runs once per request. Await suspends this handler while other requests can proceed. A malformed request must finish with 400. Trace the return to confirm that no mutation follows.

**5 · Separate intent from authority. Validate identity of the product and bound the requested quantity before touching stock.**

```js part=build-what-is-backend-trust-boundary-demo-mjs
  // 1. Extract ONLY allowed intent fields; ignore client-injected price/total/role
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return sendJson(res, 400, { error: 'Expected an order object' });
  }
  const { sku, quantity } = body;

  // 2. Enforce structural and domain invariants server-side
  if (typeof sku !== 'string' || !CATALOG.has(sku)) {
    return sendJson(res, 404, { error: 'Unknown SKU' });
  }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10) {
    return sendJson(res, 400, { error: 'quantity must be an integer between 1 and 10' });
  }

  const item = CATALOG.get(sku);
  if (item.stock < quantity) {
    return sendJson(res, 409, { error: 'Insufficient stock', available: item.stock });
  }
```

Selecting two properties drops a forged price. Test quantity as the string “2” and as the number 2. Only the latter survives the integer check. Stock may still be insufficient even for a valid quantity.

::::exercise{id="build-what-is-backend-trust-boundary-demo-mjs-6" type="your-turn" title="Record an order without trusting its price"}

Continue `trust-boundary-demo.mjs` at the current insertion point. Using item, quantity, sku and orders, deduct once, record a sequential orderId, unitPriceCents, totalCents and remainingStock, send 201, and close the handler.

:::hint
Read the catalogue entry by reference. Changing its stock changes the map’s value.
:::

:::hint
Build ord_ followed by the next array position. Multiply the trusted unit price by quantity before pushing the object.
:::

:::solution
```js part=build-what-is-backend-trust-boundary-demo-mjs
  // 3. Recompute authoritative values and mutate server-owned state
  item.stock -= quantity;
  const order = {
    orderId: `ord_${orders.length + 1}`,
    sku,
    quantity,
    unitPriceCents: item.unitPriceCents,
    totalCents: item.unitPriceCents * quantity,
    remainingStock: item.stock,
  };
  orders.push(order);

  return sendJson(res, 201, order);
});
```

No await separates the check from the write. This only serializes work in this JavaScript instance. Two processes would need shared coordination. Trace two accepted orders of sizes 2 and 1, then a refusal. Remaining stock must stay at 2.
:::
::::

**7 · Wait for a local listening address before constructing a client URL.**

```js part=build-what-is-backend-trust-boundary-demo-mjs
// Start listening on an OS-assigned ephemeral local port (0)
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;
console.log(`Backend listening on ${baseUrl}\n`);

async function sendOrder(label, payload) {
  const response = await fetch(`${baseUrl}/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await response.json();
  console.log(`[${label}] HTTP ${response.status}`);
  console.log('  Sent    :', JSON.stringify(payload));
  console.log('  Received:', JSON.stringify(data), '\n');
}
```

Port zero requests a free port. The callback runs after binding, so address() is usable. The client inspects HTTP status explicitly because fetch can resolve normally for a 409. Check that both clients contact the same process.

**8 · Run the successful and tampered orders in a repeatable sequence and release the listener.**

```js part=build-what-is-backend-trust-boundary-demo-mjs
try {
  // Scenario A: Normal client request
  await sendOrder('Legitimate Client', { sku: 'sku-book', quantity: 2 });

  // Scenario B: Tampered client trying to override price and inject admin role
  await sendOrder('Tampered Price Client', {
    sku: 'sku-book',
    quantity: 1,
    unitPriceCents: 1,
    totalCents: 1,
    role: 'admin',
  });

  // Scenario C: Malicious negative quantity trying to add stock or earn credit
  await sendOrder('Negative Quantity Attack', { sku: 'sku-book', quantity: -5 });

  // Scenario D: Exceeding remaining stock (only 2 left out of 5)
  await sendOrder('Over-Stock Request', { sku: 'sku-book', quantity: 3 });
} finally {
  server.close();
}
```

Awaiting each call makes the inventory history reproducible. Finally releases the server even if decoding a response throws. Compare all four statuses below and watch for a process that fails to exit.

::::complete-implementation{id="build-what-is-backend-trust-boundary-demo-mjs" file="trust-boundary-demo.mjs" title="trust-boundary-demo.mjs" assembled="true"}
```js
// Filename: trust-boundary-demo.mjs
// Dependencies: Node.js 24 built-ins only (no npm install required)
import http from 'node:http';

// Authoritative server-side state (never exposed for direct client mutation)
const CATALOG = new Map([
  ['sku-book', { name: 'Systems Architecture', unitPriceCents: 3500, stock: 5 }],
  ['sku-course', { name: 'Backend Foundations', unitPriceCents: 9900, stock: 2 }],
]);

const orders = [];
// Helper to read raw bytes from an incoming network request stream
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}
function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}
// The Backend Server: enforces every invariant behind the trust boundary
const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/orders') {
    return sendJson(res, 404, { error: 'Route not found' });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return sendJson(res, 400, { error: 'Malformed JSON body' });
  }
  // 1. Extract ONLY allowed intent fields; ignore client-injected price/total/role
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return sendJson(res, 400, { error: 'Expected an order object' });
  }
  const { sku, quantity } = body;

  // 2. Enforce structural and domain invariants server-side
  if (typeof sku !== 'string' || !CATALOG.has(sku)) {
    return sendJson(res, 404, { error: 'Unknown SKU' });
  }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10) {
    return sendJson(res, 400, { error: 'quantity must be an integer between 1 and 10' });
  }

  const item = CATALOG.get(sku);
  if (item.stock < quantity) {
    return sendJson(res, 409, { error: 'Insufficient stock', available: item.stock });
  }
  // 3. Recompute authoritative values and mutate server-owned state
  item.stock -= quantity;
  const order = {
    orderId: `ord_${orders.length + 1}`,
    sku,
    quantity,
    unitPriceCents: item.unitPriceCents,
    totalCents: item.unitPriceCents * quantity,
    remainingStock: item.stock,
  };
  orders.push(order);

  return sendJson(res, 201, order);
});
// Start listening on an OS-assigned ephemeral local port (0)
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;
console.log(`Backend listening on ${baseUrl}\n`);

async function sendOrder(label, payload) {
  const response = await fetch(`${baseUrl}/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await response.json();
  console.log(`[${label}] HTTP ${response.status}`);
  console.log('  Sent    :', JSON.stringify(payload));
  console.log('  Received:', JSON.stringify(data), '\n');
}
try {
  // Scenario A: Normal client request
  await sendOrder('Legitimate Client', { sku: 'sku-book', quantity: 2 });

  // Scenario B: Tampered client trying to override price and inject admin role
  await sendOrder('Tampered Price Client', {
    sku: 'sku-book',
    quantity: 1,
    unitPriceCents: 1,
    totalCents: 1,
    role: 'admin',
  });

  // Scenario C: Malicious negative quantity trying to add stock or earn credit
  await sendOrder('Negative Quantity Attack', { sku: 'sku-book', quantity: -5 });

  // Scenario D: Exceeding remaining stock (only 2 left out of 5)
  await sendOrder('Over-Stock Request', { sku: 'sku-book', quantity: 3 });
} finally {
  server.close();
}
```
::::

Run the experiment from your terminal:

```bash
node trust-boundary-demo.mjs
```

Expected output (the port number will vary because the OS picks a free ephemeral port):

```text
Backend listening on http://127.0.0.1:41283

[Legitimate Client] HTTP 201
  Sent    : {"sku":"sku-book","quantity":2}
  Received: {"orderId":"ord_1","sku":"sku-book","quantity":2,"unitPriceCents":3500,"totalCents":7000,"remainingStock":3}

[Tampered Price Client] HTTP 201
  Sent    : {"sku":"sku-book","quantity":1,"unitPriceCents":1,"totalCents":1,"role":"admin"}
  Received: {"orderId":"ord_2","sku":"sku-book","quantity":1,"unitPriceCents":3500,"totalCents":3500,"remainingStock":2}

[Negative Quantity Attack] HTTP 400
  Sent    : {"sku":"sku-book","quantity":-5}
  Received: {"error":"quantity must be an integer between 1 and 10"}

[Over-Stock Request] HTTP 409
  Sent    : {"sku":"sku-book","quantity":3}
  Received: {"error":"Insufficient stock","available":2}
```

### Technical Analysis of What Happened

- In **Scenario B**, the client sent `unitPriceCents: 1`, `totalCents: 1`, and `role: "admin"`. Because the server explicitly extracted only `sku` and `quantity` and looked up the price in `CATALOG`, the client paid the real `3500` cents. (In stricter APIs, as we will build in Module 3, you can go a step further and reject any request containing unrecognized fields with `400 Bad Request`.)
- In **Scenario C**, validating `Number.isInteger(quantity) && quantity >= 1` blocked a classic business-logic exploit where subtracting `-5` from stock would have *increased* stock and yielded a negative invoice.
- In **Scenario D**, the server maintained authoritative stock state (`5 -> 3 -> 2`) across requests and returned `409 Conflict` when the invariant `stock >= quantity` could not be satisfied.
- Notice one flaw we intentionally left in this tiny script: `CATALOG` and `orders` live only in process RAM. The instant `server.close()` exits, both orders vanish. That limitation motivates our upcoming lessons on OS processes, durable storage, and databases.

---

## Architectural Trade-Offs: Thin Client vs. Thick Client, Monolith vs. Distributed Services

Backend engineering is rarely about finding one "correct" answer; it is about managing trade-offs deliberately.

### 1. Where Should Logic Live? (Thin Client vs. Thick Client)
- **Thick client (rich frontend)**: Moves UI rendering, sorting of small local lists, form formatting, and optimistic feedback onto the user's device. This reduces server CPU load and makes interactions feel instant, but **never** removes the need for server-side validation and authorization.
- **Thin client (server-rendered)**: The server produces complete HTML pages or pre-computed views. This simplifies client code and guarantees every client sees identical rules, at the cost of more server rendering work and less rich offline interactivity.

### 2. Single Backend Process (Modular Monolith) vs. Multiple Microservices
- **Modular monolith**: One deployable backend process organized internally into clean, isolated modules (for example: `AuthModule`, `WorkspacesModule`, `DocumentsModule`). Method calls between modules happen in nanoseconds inside one process, and a single database transaction can update multiple tables atomically.
- **Microservices**: Splits domains into separate deployable services communicating over the network. This allows independent scaling and team autonomy at large organizational scale, but introduces network latency, partial failures, distributed transactions, and heavy operational overhead.

Starting a new backend as a **well-structured modular monolith** (with separate background worker processes for heavy asynchronous tasks) is almost always the strongest engineering default—and it is the exact architecture we will build for DocuFlow.

---

## Common Mistakes and Production Failure Scenarios

1. **Relying on "Hidden" UI Elements for Security**: Hiding an admin button in React or mobile code does not protect the underlying endpoint. Attackers inspect network traffic or guess URLs (`DELETE /api/v1/workspaces/123`) and call the backend directly.
2. **Trusting Client-Supplied Metadata**: Accepting `userId`, `workspaceRole`, `createdAt`, `price`, or `fileSize` directly from a JSON request body lets any user impersonate another user or forge audit timestamps. Always derive identity from verified credentials and compute authoritative values server-side.
3. **Storing Durable State in Server RAM**: Keeping user sessions, uploaded files, or counters in an in-memory JavaScript `Map` works fine on your laptop with one process, then fails catastrophically in production the first time the server restarts or scales to two instances behind a load balancer.
4. **Assuming the Network Is Reliable**: Clients disconnect mid-upload, mobile networks drop packets, and users double-click "Submit" buttons. A production backend must assume every network call can time out, drop, or arrive twice.

---

## Exercises and Knowledge Checks

1. **Trust Boundary Audit**: Imagine a collaborative notes API where the client sends `PATCH /notes/42` with `{ "authorId": "user_1", "title": "Updated", "isPublished": true, "updatedAt": "2026-01-01T00:00:00Z" }`. Which of these four fields should the backend accept from the client, which must it reject or ignore, and why?
2. **Modify the Experiment**: Update `trust-boundary-demo.mjs` so that instead of silently ignoring unexpected keys like `unitPriceCents` or `role`, the server checks `Object.keys(body)` against an allowlist (`['sku', 'quantity']`) and immediately returns HTTP `400 Bad Request` with `{ "error": "Unexpected fields", "fields": [...] }`. Verify Scenario B now returns `400`.
3. **Stateless vs. Stateful Thought Experiment**: Suppose you deploy two copies of `trust-boundary-demo.mjs` behind a load balancer that alternates requests between Server 1 and Server 2. Both servers start with `stock: 5` for `sku-book`. A client sends three consecutive orders for `quantity: 3`. What happens, and what architectural change fixes it?

---

## Summary and Next Steps

A backend system exists behind a **trust boundary** to own shared state, protect secrets, execute heavy computation, and enforce business invariants against untrusted network input. By keeping application compute **stateless** and delegating persistence to durable data stores, backend systems can survive crashes and scale across multiple machines.

To understand what actually happens inside the operating system when your backend server starts up and handles concurrent requests, continue to [Processes, Threads, and CPU-Bound vs I/O-Bound Work](/lesson/processes-threads-io).

---

## References and Further Reading

- [MDN: Client-Server Overview](https://developer.mozilla.org/en-US/docs/Learn_web_development/Extensions/Server-side/First_steps/Client-Server_overview)
- [System Design Primer](https://github.com/donnemartin/system-design-primer)
- [OWASP Top 10 Web Application Security Risks](https://owasp.org/www-project-top-ten/)
