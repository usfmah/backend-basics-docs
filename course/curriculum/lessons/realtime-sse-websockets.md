## Prerequisites and Learning Objectives

::::visualization{id="trace-sse-stream" kind="realtime" title="An SSE update travels from worker to browser"}
::::

Before starting this lesson, make sure you have completed [HTTP, HTTPS, TLS, and the End-to-End Request Lifecycle](/lesson/http-https-tls), [Streams, Backpressure, and Multipart Form Uploads](/lesson/streams-backpressure-multipart), and [Webhooks Architecture, HMAC Signatures, Replay Protection, and SSRF Defense](/lesson/webhooks-signatures-outbox).

By the end of this lesson, you will be able to:

1. Compare short polling, long polling, Server-Sent Events (SSE), and WebSockets across latency, directionality, proxy compatibility, and resource cost.
2. Read and emit the exact SSE wire format (`text/event-stream`, `id:`, `event:`, `data:`, `retry:`, heartbeat comments, and `Last-Event-ID` resumption).
3. Trace the WebSocket HTTP `101 Switching Protocols` handshake and binary frame structure, and know when full-duplex transport is genuinely required.
4. Enforce authentication and live session revocation on long-lived connections so logged-out or removed users are disconnected promptly.
5. Scale real-time streams horizontally across multiple backend instances using Redis Pub/Sub fan-out.

---

## The Engineering Problem: Pushing Live Updates to Connected Clients

In [Webhooks Architecture, HMAC Signatures, Replay Protection, and SSRF Defense](/lesson/webhooks-signatures-outbox), we solved server-to-server push notifications. Now consider a human sitting in a browser dashboard who just uploaded a 40-page PDF to DocuFlow. The document transitions from `PENDING_UPLOAD` -> `QUEUED` -> `PROCESSING` -> `INDEXED`.

A browser cannot expose a public HTTPS webhook endpoint—it sits behind home routers, corporate NATs, and dynamic IPs. Yet the user expects the progress badge in their UI to flip to `INDEXED` the moment the background worker finishes, without hitting Refresh.

HTTP was originally designed as a strict **client-initiated request-response protocol**: the client opens a request, the server sends a bounded response, and the exchange ends. Pushing events from server to browser requires bending or upgrading HTTP into one of four real-time transport patterns. Picking the wrong one either melts your database with useless polls or drags you into unnecessary stateful WebSocket infrastructure.

---

## Comparing Real-Time Transport Patterns

```mermaid
flowchart TD
    Need["Need live updates in client?"] --> Dir{"Does client also send high-frequency messages?"}
    Dir -->|"Yes (chat, multiplayer, collab editing)"| WS["WebSockets (Full-Duplex TCP over HTTP Upgrade)"]
    Dir -->|"No (status feeds, notifications, logs, AI tokens)"| Freq{"Updates frequent / latency-sensitive?"}
    Freq -->|"Yes"| SSE["Server-Sent Events (Unidirectional HTTP Stream)"]
    Freq -->|"No (every 30-60s is fine)"| Poll["Short Polling + ETag (304 Not Modified)"]
```

### 1. Short Polling

The client calls `GET /documents/:id` every $T$ seconds (e.g., every 2 seconds).

- **Mechanics**: Standard stateless HTTP. Works through every proxy, firewall, and CDN on earth, and pairs cleanly with `ETag` / `304 Not Modified` from [Idempotency Keys, Conditional Requests, ETags, and API Contracts](/lesson/idempotency-etags-contracts).
- **Hidden cost**: At 10,000 open browser tabs polling every 2 seconds, your backend handles 5,000 requests/second continuously even when *zero* documents change. Average update delay is $T / 2$.

### 2. Long Polling

The client sends `GET /documents/:id/wait?since=QUEUED`. Instead of replying immediately, the server holds the HTTP response open until either the status changes or a timeout (e.g., 25 seconds) expires. As soon as the client gets a response, it immediately opens the next request.

- **Mechanics**: Eliminates empty poll traffic and lowers latency to milliseconds.
- **Hidden cost**: Every single event tears down and re-establishes an HTTP request/response cycle, re-sending headers and cookies, and creating brief gaps between responses where events can be missed unless the server tracks cursors carefully.

### 3. Server-Sent Events (SSE)

The client sends one standard HTTP `GET` request with `Accept: text/event-stream`. The server responds with `200 OK`, `Content-Type: text/event-stream`, and **never closes the response body**. Whenever an event occurs, the server flushes a small UTF-8 text frame over the existing TCP stream.

- **Direction**: Strictly **unidirectional (server -> client)**. If the client needs to send a command (like cancelling a job), it simply makes a regular `POST`/`DELETE` HTTP call alongside the stream.
- **Advantages**: Plain HTTP/1.1 or HTTP/2 (over HTTP/2, multiple SSE streams multiplex over a single TCP connection, avoiding HTTP/1.1's 6-connections-per-origin browser limit), automatic browser reconnection built into `EventSource`, native event cursor recovery via `Last-Event-ID`, and trivial inspection with `curl -N`.

### 4. WebSockets

The client sends an HTTP/1.1 request with `Upgrade: websocket` and `Connection: Upgrade`. The server validates a challenge key (`Sec-WebSocket-Key` -> `Sec-WebSocket-Accept`) and responds with **`101 Switching Protocols`**. From that byte onward, the socket leaves HTTP completely and speaks the binary **RFC 6455 WebSocket framing protocol**: small 2-to-14-byte frame headers supporting both UTF-8 text frames (`opcode 0x1`), raw binary frames (`opcode 0x2`), ping/pong keepalives (`0x9`/`0xA`), and close handshakes (`0x8`).

- **Direction**: **Full-duplex bidirectional** over one persistent TCP socket.
- **Costs**: Proxies and load balancers must explicitly support WebSocket upgrades; HTTP middleware (rate limiters, request logging, standard auth headers) only runs once at upgrade time; no built-in auto-reconnect or `Last-Event-ID` cursor; browsers cannot send custom `Authorization` headers in the native `new WebSocket(url)` constructor.

| Property | Short Polling | Long Polling | SSE | WebSockets |
|---|---|---|---|---|
| **Direction** | Client -> Server | Client -> Server | Server -> Client | Bidirectional |
| **Protocol** | HTTP | HTTP | HTTP (`text/event-stream`) | RFC 6455 over TCP |
| **Binary frames** | Yes | Yes | No (UTF-8 text / Base64) | Yes (native) |
| **Auto-reconnect + cursor** | N/A | Manual | Built-in (`Last-Event-ID`) | Manual |
| **HTTP/2 multiplexing** | Yes | Yes | Yes | Separate RFC 8441 extension |
| **Best fit** | Infrequent checks | Legacy proxies | Status feeds, dashboards, LLM streaming | Chat, collaborative editors, games |

For DocuFlow's document processing status stream, **SSE is the ideal engineering choice**: updates flow strictly server-to-client, payloads are small JSON objects, and standard HTTP authentication, proxies, and `curl` tooling work seamlessly.

---

## Inside the SSE Wire Protocol

An SSE stream is deliberately human-readable UTF-8 text formatted as blocks of `field: value` lines separated by a **blank line (`\n\n`)**. Each blank line dispatches one event to the client.

```http
HTTP/1.1 200 OK
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-cache, no-transform
Connection: keep-alive
X-Accel-Buffering: no

retry: 3000

: heartbeat

id: 41
event: status
data: {"documentId":"doc_101","status":"PROCESSING","pageCount":null}

id: 42
event: status
data: {"documentId":"doc_101","status":"INDEXED","pageCount":12}

```

Every header and field serves a concrete operational purpose:

- **`Cache-Control: no-cache, no-transform`**: Prevents intermediate proxies from buffering, caching, or gzip-compressing chunks (gzip buffers kilobytes before flushing, which destroys real-time delivery!).
- **`X-Accel-Buffering: no`**: Tells Nginx reverse proxies to flush every chunk immediately rather than buffering the upstream response.
- **`id: <cursor>`**: Sets the client's last event ID. If the TCP connection drops (Wi-Fi switch, proxy idle timeout, server deploy), the client automatically reconnects and sends the HTTP request header **`Last-Event-ID: 42`**, allowing the server to replay missed events from `43` onward.
- **`event: <name>`**: Optional event type (defaults to `message` if omitted). Clients can subscribe selectively (`source.addEventListener('status', ...)`).
- **`data: <line>`**: Payload line. Multi-line payloads repeat `data:` on consecutive lines; the client joins them with `\n`. JSON is normally serialized on a single line.
- **`retry: <ms>`**: Advisory reconnection delay in milliseconds.
- **`: heartbeat` (colon comment)**: Any line starting with `:` is ignored by the client parser, yet writing bytes over the socket every 15–30 seconds prevents load balancers and NAT firewalls (which routinely kill idle TCP sockets after 60 seconds) from silently severing the stream.

---

## Authentication and Revocation on Long-Lived Connections

Standard HTTP requests live for 10 milliseconds: you authenticate the Bearer token once at the start, run the handler, and send the response. An SSE or WebSocket connection can stay open for **hours**. That creates two dangerous security gaps:

### Gap 1: Browser `EventSource` Cannot Set `Authorization` Headers

The native browser `new EventSource(url)` API sends cookies automatically (if same-origin or `withCredentials: true`), but does **not** allow arbitrary request headers like `Authorization: Bearer <token>`.

Never work around this by putting long-lived Bearer tokens in URL query strings (`?token=secret`)—query strings end up in reverse proxy access logs, browser history, and `Referer` headers. Instead, choose one of three safe patterns:

1. **`HttpOnly; Secure; SameSite=Lax` session cookies** (works seamlessly with `EventSource` for same-site browsers).
2. **`fetch()` streaming reader** (`const res = await fetch(url, { headers: { Authorization: 'Bearer ...' } })` + `res.body.getReader()`), which supports standard `Authorization` headers in both browsers and Node.js clients (used by `@microsoft/fetch-event-source` and DocuFlow's integration tests).
3. **Short-lived single-use stream tickets**: Exchange your Bearer token via `POST /stream-tickets` for a 15-second, single-use opaque ticket scoped to one document, then pass that ticket when opening the stream.

### Gap 2: Zombie Sessions After Logout or Role Removal

Suppose Alice opens an SSE stream at 09:00. At 09:02, an admin removes Alice from workspace `acme` (or Alice clicks Logout, deleting her row from `sessions`). If your server only checked `WorkspaceAccessGuard` when the HTTP connection opened, Alice continues receiving confidential workspace events for the rest of the day!

To close this gap, long-lived streams must **re-verify authorization continuously** (or subscribe to a revocation channel):
- In a periodic status stream (such as DocuFlow's `StatusStreamController`), each poll tick joins `documents` against live `memberships` and unexpired `sessions` (`expires_at > now()`). The instant a session expires or membership is revoked, the query returns zero rows and the stream terminates cleanly.
- In a Pub/Sub-driven stream, maintain a server-side map of `sessionDigest -> Set<Response>` and close matching sockets immediately when a revocation event fires—plus enforce a hard maximum stream duration (e.g., 60 seconds or 15 minutes) so clients must reconnect and pass the auth guard again.

---

## Scaling Real-Time Connections Across Multiple Instances

A single Node.js instance easily holds tens of thousands of idle SSE connections because each open socket consumes only a few kilobytes of RAM and zero CPU while waiting. Problems appear the moment you run **two or more API instances** behind a load balancer.

Suppose Client A's SSE connection lands on **API Instance 1**, while the worker finishes processing `doc_101` on **Worker Process 2** (or a user triggers a mutation routed to **API Instance 2**). An in-memory `EventEmitter` inside Instance 2 cannot reach the TCP socket sitting inside Instance 1's memory!

```mermaid
sequenceDiagram
    participant C as "Client Browser"
    participant API1 as "API Instance 1"
    participant Redis as "Redis Pub/Sub"
    participant W as "Worker / API Instance 2"
    C->>API1: "GET /documents/doc_101/events"
    API1->>Redis: "SUBSCRIBE ws:acme:doc:doc_101"
    W->>Redis: "PUBLISH ws:acme:doc:doc_101 {status: INDEXED}"
    Redis-->>API1: "Message delivered to subscriber"
    API1-->>C: "data: {\"status\":\"INDEXED\"}"
```

### Redis Pub/Sub Fan-Out vs. Database Polling

- **Database-backed polling inside the SSE loop** (every 1s, bounded to 60 ticks): Extremely simple, needs zero extra infrastructure, automatically re-checks live DB auth/membership, and guarantees you never miss an event that happened 50ms before the client subscribed. Trade-off: scales to hundreds of concurrent watchers per DB instance, not 100,000 simultaneous live viewers.
- **Redis Pub/Sub fan-out**: Every API instance opens *one* dedicated subscriber connection to Redis and multiplexes thousands of local client sockets in memory. When any worker updates a document, it commits to PostgreSQL first and then `PUBLISH`es a lightweight JSON notice to channel `docuflow:ws:<workspaceId>:doc:<docId>`. Trade-off: Redis Pub/Sub is **fire-and-forget** (messages sent while a subscriber is disconnected are lost), so on initial connect and reconnect (`Last-Event-ID`), the API must always read current state from PostgreSQL first to close the race window.

---

## Executable Local Experiment: Raw SSE Server with `Last-Event-ID` Replay and Client Resumption

Let's build a runnable Node.js 24 SSE server and client without any frameworks. The server emits numbered document-lifecycle events (`QUEUED` -> `PROCESSING` -> `INDEXED`), sends heartbeat comments, enforces a clean disconnect when the client aborts, and replays missed events when the client reconnects with `Last-Event-ID`.

**Filename**: `sse-wire-lab.mjs`
**Dependencies**: Node.js 24 built-ins only (`node:http`)
**Run command**: `node sse-wire-lab.mjs`

**Build `realtime-sse-websockets-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 6 · sse-wire-lab.mjs.** Add this immediately after the preceding part in `realtime-sse-websockets-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-realtime-sse-websockets-0172
// sse-wire-lab.mjs
import http from 'node:http';

// Simulated event log (in production, backed by PostgreSQL or Redis Streams)
const eventLog = [
  { id: 1, event: 'status', data: { documentId: 'doc_42', status: 'PENDING_UPLOAD' } },
  { id: 2, event: 'status', data: { documentId: 'doc_42', status: 'QUEUED' } },
  { id: 3, event: 'status', data: { documentId: 'doc_42', status: 'PROCESSING' } },
  { id: 4, event: 'status', data: { documentId: 'doc_42', status: 'INDEXED', pageCount: 7 } },
];

const activeStreams = new Set();

function writeSseFrame(res, { id, event, data }) {
  res.write(`id: ${id}\n`);
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

const server = http.createServer((req, res) => {
  if (req.url !== '/events') {
    res.writeHead(404).end('Not Found');
    return;
  }

```

**Check this part.** import http from 'node:http'; Simulated event log (in production, backed by PostgreSQL or Redis Streams) Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-realtime-sse-websockets-0172-practice-1" type="testing-challenge" title="Verify the failure boundary in realtime-sse-websockets-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `realtime-sse-websockets-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 6 · Verify Bearer token at stream open.** Add this immediately after the preceding part in `realtime-sse-websockets-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-realtime-sse-websockets-0172
  // Verify Bearer token at stream open
  if (req.headers.authorization !== 'Bearer demo-session-token') {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }

  const lastEventId = Number(req.headers['last-event-id'] ?? 0);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 1000\n\n');

  activeStreams.add(res);

  // Queue events strictly after Last-Event-ID
  const pending = eventLog.filter((item) => item.id > lastEventId);
  let idx = 0;

```

**Check this part.** Verify Bearer token at stream open if (req.headers.authorization !== 'Bearer demo-session-token') { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 6 · const timer = setInterval(() => {.** Add this immediately after the preceding part in `realtime-sse-websockets-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-realtime-sse-websockets-0172
  const timer = setInterval(() => {
    if (idx < pending.length) {
      writeSseFrame(res, pending[idx++]);
    } else {
      // Send comment heartbeat when caught up, then close for demo completion
      res.write(': heartbeat\n\n');
      clearInterval(timer);
      activeStreams.delete(res);
      res.end();
    }
  }, 80);

  req.on('close', () => {
    clearInterval(timer);
    activeStreams.delete(res);
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const endpoint = `http://127.0.0.1:${port}/events`;

```

**Check this part.** const timer = setInterval(() => { if (idx < pending.length) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 6 · Minimal SSE line-buffer parser using Fetch ReadableStream.** Add this immediately after the preceding part in `realtime-sse-websockets-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-realtime-sse-websockets-0172
// Minimal SSE line-buffer parser using Fetch ReadableStream
async function consumeStream({ lastEventId, stopAfterCount }) {
  const headers = {
    Accept: 'text/event-stream',
    Authorization: 'Bearer demo-session-token',
  };
  if (lastEventId !== undefined) {
    headers['Last-Event-ID'] = String(lastEventId);
  }

  const controller = new AbortController();
  const res = await fetch(endpoint, { headers, signal: controller.signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const received = [];

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const rawBlock = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);

```

**Check this part.** Minimal SSE line-buffer parser using Fetch ReadableStream async function consumeStream({ lastEventId, stopAfterCount }) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-realtime-sse-websockets-0172-practice-2" type="testing-challenge" title="Verify the failure boundary in realtime-sse-websockets-lab.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `realtime-sse-websockets-lab.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 5 of 6 · if (!rawBlock.trim() || rawBlock.startsWith(':')) continue;.** Add this immediately after the preceding part in `realtime-sse-websockets-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-realtime-sse-websockets-0172
        if (!rawBlock.trim() || rawBlock.startsWith(':')) continue;

        const parsed = { id: null, event: 'message', data: '' };
        for (const line of rawBlock.split('\n')) {
          if (line.startsWith('id:')) parsed.id = Number(line.slice(3).trim());
          else if (line.startsWith('event:')) parsed.event = line.slice(6).trim();
          else if (line.startsWith('data:')) parsed.data += line.slice(5).trim();
        }
        if (parsed.data) {
          received.push(parsed);
          if (stopAfterCount && received.length >= stopAfterCount) {
            controller.abort();
            return received;
          }
        }
      }
    }
  } catch (err) {
    if (err.name !== 'AbortError') throw err;
  } finally {
    await reader.cancel().catch(() => {});
  }
  return received;
}

console.log('--- Phase 1: Client connects and drops after 2 events ---');
const firstBatch = await consumeStream({ stopAfterCount: 2 });
for (const ev of firstBatch) {
  console.log(`Received #${ev.id} [${ev.event}]: ${ev.data}`);
}

```

**Check this part.** if (!rawBlock.trim() || rawBlock.startsWith(':')) continue; const parsed = { id: null, event: 'message', data: '' }; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 6 · const resumeCursor = firstBatch.at(-1).id;.** Add this immediately after the preceding part in `realtime-sse-websockets-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-realtime-sse-websockets-0172
const resumeCursor = firstBatch.at(-1).id;
console.log(`\n--- Phase 2: Client reconnects with Last-Event-ID: ${resumeCursor} ---`);
const secondBatch = await consumeStream({ lastEventId: resumeCursor });
for (const ev of secondBatch) {
  console.log(`Received #${ev.id} [${ev.event}]: ${ev.data}`);
}

console.log(`\nActive leaked streams on server: ${activeStreams.size}`);
server.close();
```

**Check this part.** const resumeCursor = firstBatch.at(-1).id; console.log(`\n--- Phase 2: Client reconnects with Last-Event-ID: ${resumeCursor} ---`); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-realtime-sse-websockets-0172" file="realtime-sse-websockets-lab.mjs" title="Complete realtime-sse-websockets-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// sse-wire-lab.mjs
import http from 'node:http';

// Simulated event log (in production, backed by PostgreSQL or Redis Streams)
const eventLog = [
  { id: 1, event: 'status', data: { documentId: 'doc_42', status: 'PENDING_UPLOAD' } },
  { id: 2, event: 'status', data: { documentId: 'doc_42', status: 'QUEUED' } },
  { id: 3, event: 'status', data: { documentId: 'doc_42', status: 'PROCESSING' } },
  { id: 4, event: 'status', data: { documentId: 'doc_42', status: 'INDEXED', pageCount: 7 } },
];

const activeStreams = new Set();

function writeSseFrame(res, { id, event, data }) {
  res.write(`id: ${id}\n`);
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

const server = http.createServer((req, res) => {
  if (req.url !== '/events') {
    res.writeHead(404).end('Not Found');
    return;
  }

  // Verify Bearer token at stream open
  if (req.headers.authorization !== 'Bearer demo-session-token') {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }

  const lastEventId = Number(req.headers['last-event-id'] ?? 0);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 1000\n\n');

  activeStreams.add(res);

  // Queue events strictly after Last-Event-ID
  const pending = eventLog.filter((item) => item.id > lastEventId);
  let idx = 0;

  const timer = setInterval(() => {
    if (idx < pending.length) {
      writeSseFrame(res, pending[idx++]);
    } else {
      // Send comment heartbeat when caught up, then close for demo completion
      res.write(': heartbeat\n\n');
      clearInterval(timer);
      activeStreams.delete(res);
      res.end();
    }
  }, 80);

  req.on('close', () => {
    clearInterval(timer);
    activeStreams.delete(res);
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const endpoint = `http://127.0.0.1:${port}/events`;

// Minimal SSE line-buffer parser using Fetch ReadableStream
async function consumeStream({ lastEventId, stopAfterCount }) {
  const headers = {
    Accept: 'text/event-stream',
    Authorization: 'Bearer demo-session-token',
  };
  if (lastEventId !== undefined) {
    headers['Last-Event-ID'] = String(lastEventId);
  }

  const controller = new AbortController();
  const res = await fetch(endpoint, { headers, signal: controller.signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const received = [];

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const rawBlock = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);

        if (!rawBlock.trim() || rawBlock.startsWith(':')) continue;

        const parsed = { id: null, event: 'message', data: '' };
        for (const line of rawBlock.split('\n')) {
          if (line.startsWith('id:')) parsed.id = Number(line.slice(3).trim());
          else if (line.startsWith('event:')) parsed.event = line.slice(6).trim();
          else if (line.startsWith('data:')) parsed.data += line.slice(5).trim();
        }
        if (parsed.data) {
          received.push(parsed);
          if (stopAfterCount && received.length >= stopAfterCount) {
            controller.abort();
            return received;
          }
        }
      }
    }
  } catch (err) {
    if (err.name !== 'AbortError') throw err;
  } finally {
    await reader.cancel().catch(() => {});
  }
  return received;
}

console.log('--- Phase 1: Client connects and drops after 2 events ---');
const firstBatch = await consumeStream({ stopAfterCount: 2 });
for (const ev of firstBatch) {
  console.log(`Received #${ev.id} [${ev.event}]: ${ev.data}`);
}

const resumeCursor = firstBatch.at(-1).id;
console.log(`\n--- Phase 2: Client reconnects with Last-Event-ID: ${resumeCursor} ---`);
const secondBatch = await consumeStream({ lastEventId: resumeCursor });
for (const ev of secondBatch) {
  console.log(`Received #${ev.id} [${ev.event}]: ${ev.data}`);
}

console.log(`\nActive leaked streams on server: ${activeStreams.size}`);
server.close();
```
::::
**Expected output**:

```text
--- Phase 1: Client connects and drops after 2 events ---
Received #1 [status]: {"documentId":"doc_42","status":"PENDING_UPLOAD"}
Received #2 [status]: {"documentId":"doc_42","status":"QUEUED"}

--- Phase 2: Client reconnects with Last-Event-ID: 2 ---
Received #3 [status]: {"documentId":"doc_42","status":"PROCESSING"}
Received #4 [status]: {"documentId":"doc_42","status":"INDEXED","pageCount":7}

Active leaked streams on server: 0
```

Look at two crucial production details demonstrated here:
1. Notice how `buffer += decoder.decode(value, { stream: true })` handles **arbitrary TCP chunk boundaries**. A single SSE frame can arrive split across two TCP packets, or three SSE frames can arrive in one packet. You must always buffer until `\n\n` rather than assuming one `reader.read()` equals one event.
2. Notice `Active leaked streams on server: 0`. Listening to `req.on('close', ...)` frees the `setInterval` timer and removes the socket reference immediately when the client disconnects.

---

## Common Mistakes and Production Failure Scenarios

1. **Forgetting `req.on('close')` cleanup**: Every abandoned SSE connection leaks an active interval timer, database polling loop, or Redis subscription. Within hours of normal browser tab closes, the server runs out of memory and saturates its PostgreSQL connection pool.
2. **HTTP server `requestTimeout` killing valid SSE streams**: In [DocuFlow Milestone 8A: Graceful Shutdown, Timeouts, and Fail-Fast Configuration](/lesson/docuflow-shutdown-config-resilience), you configured HTTP timeouts to stop slowloris attacks. Make sure your SSE stream duration (e.g., 60s max with client reconnect) fits cleanly within `server.requestTimeout`, or explicitly configure per-socket timeouts for streaming routes while keeping a finite upper bound.
3. **Reverse proxy response buffering**: Leaving gzip compression or Nginx `proxy_buffering on` enabled on an SSE route causes events to sit invisibly in a 4 KB buffer until the connection closes—making live updates appear completely broken in production even though they worked on `localhost`.
4. **Hitting the HTTP/1.1 6-connection browser limit**: Browsers allow at most 6 concurrent HTTP/1.1 TCP connections per origin. If a user opens 6 tabs each holding an SSE stream over HTTP/1.1, a 7th tab—or even a normal `POST` click in the same tab—hangs indefinitely waiting for a free socket. Serving your API over **HTTP/2** (multiplexing 100+ streams over one TLS connection) eliminates this ceiling completely.
5. **Unbounded slow-client backpressure**: If a server pushes 500 events/second to a mobile client on a stalled 3G connection without checking `res.write()`'s boolean return value, Node.js buffers megabytes of unsent frames in heap memory per client until V8 crashes with `ERR_OUT_OF_MEMORY`. Drop non-critical frames or disconnect slow consumers whose write buffer exceeds a threshold.

---

## Exercises and Knowledge Checks

1. **Live Revocation Simulation**: Modify `sse-wire-lab.mjs` so that after event `#2` is sent, the server marks `'demo-session-token'` as revoked in a `Set` of active tokens. On each interval tick, re-check token validity and immediately end the response with an `event: revoked` frame (or close the socket) if the token is no longer active.
2. **Backpressure Awareness**: Research what `res.write(chunk)` returns when the kernel TCP send buffer is full. Sketch how you would pause or disconnect an SSE client whose `res.writableLength` exceeds `65536` bytes.
3. **Transport Selection**: For each requirement below, choose short polling, SSE, or WebSockets and justify your answer in two sentences:
   - Streaming LLM token output from an AI assistant to a web UI.
   - Real-time collaborative cursor positions for 20 users editing a whiteboard at 30 updates/second.
   - Showing a "billing invoice ready" indicator that updates once a month.

---

## References and Further Reading

- [MDN: Using Server-Sent Events](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events)
- [WHATWG HTML Living Standard — Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html)
- [RFC 6455: The WebSocket Protocol](https://datatracker.ietf.org/doc/html/rfc6455)
- [NestJS Server-Sent Events Documentation](https://docs.nestjs.com/techniques/server-sent-events)
