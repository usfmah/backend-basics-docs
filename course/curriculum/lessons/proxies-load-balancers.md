## Prerequisites and Learning Objectives

This lesson builds directly on [HTTP, HTTPS, TLS, and the End-to-End Request Lifecycle](/lesson/http-https-tls) and [Network Protocol Layering, TCP, and UDP](/lesson/protocol-layers-tcp-udp). You should already understand TCP connections, HTTP/1.1 and HTTP/2 framing, and how TLS secures traffic on port `443`.

By the end of this lesson, you will be able to:

- Distinguish a **forward proxy**, **reverse proxy**, **load balancer**, and **API gateway** by *whose* side of the network they represent and what responsibilities they own.
- Explain the technical difference between **L4 (Transport-layer)** and **L7 (Application-layer)** load balancing, including TLS passthrough vs. TLS termination.
- Compare standard load-balancing algorithms (round-robin, weighted, least connections, consistent hashing, and power of two random choices) and explain why **sticky sessions** create scaling hazards.
- Explain how **forwarding headers** (`X-Forwarded-For`, `X-Forwarded-Proto`, `X-Forwarded-Host`) work, and why blindly trusting them from untrusted clients causes IP spoofing vulnerabilities.
- Build and run a working L7 reverse proxy and load balancer in Node.js that distributes requests across two local backend servers, rewrites forwarding headers safely, and fails over automatically when one backend crashes.

---

## The Engineering Problem: Why You Never Expose One Raw App Process Directly to the Internet

::::visualization{id="trace-reverse-proxy" kind="http" title="Reverse proxy routing and HTTP response path"}
::::

Imagine you build your backend server in Node.js listening on port `3000` and attach it directly to the public internet. Four immediate production problems appear:

1. **Single point of failure & zero-downtime deploys**: The moment you restart that process to deploy a bug fix—or if it crashes—100% of your users see `ECONNREFUSED`.
2. **Single-process capacity ceiling**: One Node.js process runs JavaScript on one CPU core. To use an 8-core machine or 4 separate machines, you must run multiple backend instances simultaneously—yet DNS only gives clients an IP address, and clients expect a single stable hostname (`https://api.docuflow.example`).
3. **Privileged ports, TLS, and protocol versions**: Listening on ports `80`/`443` requires elevated OS privileges, renewing X.509 certificates, terminating TLS 1.3, speaking HTTP/2 and HTTP/3 to browsers, compressing responses with gzip/Brotli, and buffering slow mobile clients so they do not tie up your application workers.
4. **Routing multiple services behind one domain**: You may want `/api/*` routed to your Node.js API, `/static/*` served from a fast file server or CDN, and `/auth/*` routed to an identity service—all under one clean domain name.

Production backends solve all four problems by placing an **edge traffic layer**—a **reverse proxy**, **load balancer**, or **API gateway**—in front of their backend application instances.

---

## Forward Proxy vs. Reverse Proxy vs. Load Balancer vs. API Gateway

These four terms describe overlapping infrastructure roles that sit in the middle of network traffic:

- **Forward Proxy** (acts on behalf of **clients**): Sits near the user (for example, a corporate office network). Clients send outbound requests to the forward proxy, which fetches external websites on their behalf—hiding client IPs from external servers, enforcing corporate allowlists, or caching downloads.
- **Reverse Proxy** (acts on behalf of **servers**): Sits in front of one or more backend servers (for example, Nginx, Caddy, Envoy, or HAProxy). Clients believe they are talking directly to the origin server (`api.docuflow.example:443`), unaware of the private backend processes (`10.0.1.11:3000`, `10.0.1.12:3000`) hidden behind it.
- **Load Balancer**: A reverse proxy (or specialized network appliance) whose primary job is distributing incoming traffic across a pool of healthy backend instances (**upstreams**) and routing around dead ones.
- **API Gateway**: An application-aware L7 reverse proxy specialized for APIs—adding centralized authentication checks, per-tenant rate limiting, request/response transformation, API key validation, and structured telemetry before requests reach internal services.

```mermaid
flowchart LR
    C1["Browser / Mobile Client (HTTPS :443)"] --> EDGE["Reverse Proxy / L7 Load Balancer (TLS Termination, Health Checks, Routing)"]
    C2["CLI / Webhook Client (HTTPS :443)"] --> EDGE

    subgraph Private["Private Internal Network (Not Directly Reachable From Internet)"]
        APP1["Backend Instance 1 (10.0.1.11:3000)"]
        APP2["Backend Instance 2 (10.0.1.12:3000)"]
        APP3["Backend Instance 3 (10.0.1.13:3000 - Unhealthy)"]
    end

    EDGE -->|"HTTP Keep-Alive Pool"| APP1
    EDGE -->|"HTTP Keep-Alive Pool"| APP2
    EDGE -.->|"Removed by Health Check"| APP3
```

---

## Layer 4 (L4) vs. Layer 7 (L7) Proxying

Load balancers operate primarily at two layers of the protocol stack we studied in [Network Protocol Layering, TCP, and UDP](/lesson/protocol-layers-tcp-udp):

### Layer 4 (Transport Layer: TCP / UDP)
An L4 load balancer inspects only **IP addresses and TCP/UDP ports**. It never decrypts TLS and never parses HTTP headers or URL paths.
- When a client initiates a TCP connection to `198.51.100.42:443`, the L4 balancer picks a backend instance and forwards all packets of that TCP 5-tuple to that backend (via NAT or Direct Server Return).
- **Pros**: Extremely fast (millions of packets per second, minimal CPU/RAM overhead), works for *any* TCP/UDP protocol (PostgreSQL, Redis, custom binary protocols, or **TLS passthrough** where end-to-end encryption terminates on the backend itself).
- **Cons**: Blind to HTTP! Cannot route `/api` vs `/static`, cannot inspect cookies or headers, and cannot rebalance individual HTTP/2 requests inside a single long-lived TCP connection (if one client opens a persistent HTTP/2 connection and sends 10,000 requests/sec, all 10,000 stay pinned to one backend!).

### Layer 7 (Application Layer: HTTP / HTTPS / gRPC)
An L7 reverse proxy/load balancer terminates the client's TCP and TLS connections, parses the full HTTP request, makes intelligent routing decisions, and forwards the request over a separate **upstream connection pool** to the chosen backend.
- **TLS Termination**: The L7 proxy handles TLS 1.3 handshakes and X.509 certificate renewals once at the edge (using fast native C/Rust/Go crypto). Behind the proxy, internal traffic runs either over plain HTTP on a trusted private loopback/VPC or re-encrypted internal mTLS.
- **Content-Based Routing**: Routes `Host: docs.example.com` to one pool and `Host: api.example.com` + path `/v1/search` to another.
- **Slow-Client Buffering**: If a user on a poor 3G phone takes 15 seconds to trickle a 500 KB JSON request, Nginx/Envoy buffers the slow upload cheaply at the edge and only hands the complete request to your backend app for 10 milliseconds.
- **Upstream Keep-Alive Pooling**: Even if 10,000 internet browsers connect over TLS and HTTP/2, the L7 proxy multiplexes their requests over a small pool of warm, persistent TCP connections to your backend servers—eliminating handshake overhead on your application tier!

---

## Load-Balancing Algorithms and Health Checks

How does a load balancer choose which upstream server receives the next request?

| Algorithm | How It Works | Best For / Trade-Off |
| :--- | :--- | :--- |
| **Round-Robin** | Cycles sequentially: `1 -> 2 -> 3 -> 1 -> 2 -> 3` | Homogeneous stateless servers with uniform request cost; ignores slow requests piling up on one node |
| **Weighted Round-Robin** | Assigns weights proportional to machine capacity (e.g., 8-core node gets weight 2, 4-core gets weight 1) | Mixed hardware sizes or gradual **canary deployments** (sending 5% of traffic to a new release) |
| **Least Connections** | Routes to the backend with the fewest currently active in-flight requests | Workloads with variable request durations (mix of fast `2 ms` reads and slow `500 ms` exports) |
| **Power of Two Random Choices (P2C)** | Picks 2 healthy backends at random and sends the request to whichever has fewer active connections | High-scale distributed load balancers (used by Envoy/NGINX); avoids herd effects with $O(1)$ work |
| **IP Hash / Consistent Hashing** | Hashes client IP or resource key to pick the same backend deterministically | Maximizing local cache hit rates (e.g., sharded cache nodes); uneven if many users share one corporate NAT IP |

### Why Sticky Sessions Are Usually an Anti-Pattern
Some load balancers offer **sticky sessions** (pinning a user's browser cookie to Backend Instance #2). Teams reach for sticky sessions when they accidentally stored login sessions in server RAM (a stateful server from [What Backend Engineering Is and Client-Server Architecture](/lesson/what-is-backend)). Stickiness degrades load distribution, breaks graceful deployments, and logs users out whenever Instance #2 restarts. Keep your application tier **stateless** (storing sessions in PostgreSQL or Redis) so *any* healthy instance can serve *any* request!

### Active vs. Passive Health Checks
A load balancer is only resilient if it stops sending traffic to dead or overloaded backends:
- **Active health checks**: Every few seconds (e.g., every 5s), the proxy proactively sends `GET /health/ready` to each backend. If an instance fails 2 consecutive checks or times out, it is ejected from the rotation until it passes again.
- **Passive health checks (outlier detection)**: While forwarding real user traffic, the proxy watches for connection failures (`ECONNREFUSED`) or bursts of `502`/`503` errors and temporarily quarantines the failing instance immediately—without waiting for the next 5-second active probe.

---

## Forwarding Headers and the Spoofing Security Trap

When a reverse proxy terminates the client's TCP connection and opens a *new* upstream TCP connection to your Node.js server, your backend's `req.socket.remoteAddress` suddenly reports **`127.0.0.1`** (or the proxy's private IP `10.0.0.5`)—NOT the real user's IP! Furthermore, because the proxy terminated HTTPS, your backend sees a plain `http://` connection.

To preserve the original client metadata, reverse proxies attach **forwarding headers**:
- **`X-Forwarded-For`**: Comma-separated chain of client and proxy IP addresses (e.g., `203.0.113.45`).
- **`X-Forwarded-Proto`**: Original protocol spoken by the client (`https` or `http`), essential so your backend knows whether to set `Secure` cookies or generate `https://` redirect links.
- **`X-Forwarded-Host`**: Original `Host` header requested by the client (`api.docuflow.example`).
- **`Forwarded`** (RFC 7239): Modern standardized single-header equivalent (`for=203.0.113.45;proto=https;host=api.docuflow.example`).

### The Critical `X-Forwarded-For` Spoofing Vulnerability

Suppose your backend implements IP-based rate limiting (max 10 login attempts per minute per IP) by reading the first IP in `X-Forwarded-For`. Now imagine an attacker sends this header directly from their laptop:

```http
POST /api/v1/sessions HTTP/1.1
Host: api.docuflow.example
X-Forwarded-For: 1.2.3.4
```

If your edge proxy merely *appends* the real client IP (`203.0.113.99`) onto the attacker's header, your backend receives:

```text
X-Forwarded-For: 1.2.3.4, 203.0.113.99
```

If your backend naively grabs the **leftmost** IP (`1.2.3.4`), the attacker can change `1.2.3.4` to a new random string on every single request and **completely bypass your rate limiter and audit logs!**

Two ironclad security rules prevent this:
1. **At the outermost edge proxy**: *Overwrite/strip* any incoming `X-Forwarded-For` and `X-Forwarded-Proto` headers from untrusted public clients, setting them strictly from the real TCP socket address and TLS state.
2. **Inside the backend**: Only trust forwarding headers when the immediate TCP peer (`req.socket.remoteAddress`) is an explicitly configured **trusted proxy** (such as `127.0.0.1` or your load balancer's private CIDR), and parse from the **rightmost untrusted hop** rather than blindly taking the leftmost value.

---

## Executable Local Experiment: Building a Real L7 Reverse Proxy With Failover

**Optional early experiment.** This is an executable Node.js network server, while the dedicated Node lessons come later. The required activity is to trace proxy routing, health selection, and failure behavior above. If Node.js is unfamiliar, return after [JavaScript and TypeScript Transition Guide for Programmers](/lesson/js-ts-for-programmers) and [Node.js Runtime, Event Loop, and Concurrency Model](/lesson/nodejs-runtime-event-loop).

Let's build a real, runnable **L7 Reverse Proxy and Load Balancer** using **Node.js 24 built-ins only** (`node:http`).

This single self-contained script:
1. Spins up **two real backend HTTP servers** (`backend-A` and `backend-B`) on local ephemeral ports.
2. Spins up an **L7 Reverse Proxy** in front of them that:
   - Routes requests using **Round-Robin** across healthy backends,
   - **Strips untrusted client-spoofed `X-Forwarded-For` headers** and injects the real TCP peer IP (`req.socket.remoteAddress`) + `X-Forwarded-Proto` + `X-Forwarded-Host`,
   - Performs **passive failover**: if the chosen backend refuses the connection (`ECONNREFUSED`), the proxy marks it unhealthy and transparently retries the next healthy backend!
3. Sends 4 requests with both backends alive (observing `A -> B -> A -> B` distribution and spoof-header stripping), then **kills `backend-A`**, and sends 2 more requests (observing automatic failover to `backend-B` with zero `502` errors for the caller!).

Save this file as `mini-reverse-proxy.mjs`:

**Assembly guide for `mini-reverse-proxy.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Make each backend identify itself and echo the forwarding information it actually receives.**

```js part=build-proxies-load-balancers-mini-reverse-proxy-mjs
// Filename: mini-reverse-proxy.mjs
// Dependencies: Node.js 24 built-ins only
import http from 'node:http';

// Helper: create a tiny backend instance that reports its own name & received forwarding headers
async function startBackend(name) {
  const server = http.createServer((req, res) => {
    const body = JSON.stringify({
      servedBy: name,
      path: req.url,
      seenSocketPeer: req.socket.remoteAddress,
      xForwardedFor: req.headers['x-forwarded-for'] ?? null,
      xForwardedHost: req.headers['x-forwarded-host'] ?? null,
    });
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { name, server, host: '127.0.0.1', port: server.address().port, healthy: true };
}
```

Use different ports but the same response format to isolate routing decisions. Inspect the address returned after listen. Failure to bind means there is no destination to advertise.

**2 · Start two independent listeners and share one selection cursor across requests.**

```js part=build-proxies-load-balancers-mini-reverse-proxy-mjs
const backendA = await startBackend('backend-A');
const backendB = await startBackend('backend-B');
const upstreams = [backendA, backendB];

let rrCursor = 0;
```

Each new request must see the previous cursor position. Resetting it inside the handler would keep sending traffic to the first healthy instance.

::::exercise{id="build-proxies-load-balancers-mini-reverse-proxy-mjs-3" type="your-turn" title="Skip an unavailable destination"}

Continue `mini-reverse-proxy.mjs` at the current insertion point. Implement pickHealthyUpstream(). Return the next healthy candidate in rotation, or null after one full pass. Avoid an unbounded loop if all entries fail.

:::hint
Use rrCursor modulo the array length as an index.
:::

:::hint
Advance even for a failed candidate. Bound the loop by upstreams.length.
:::

:::solution
```js part=build-proxies-load-balancers-mini-reverse-proxy-mjs
function pickHealthyUpstream() {
  for (let i = 0; i < upstreams.length; i++) {
    const candidate = upstreams[rrCursor % upstreams.length];
    rrCursor += 1;
    if (candidate.healthy) return candidate;
  }
  return null;
}
```

Trace healthy A and B for four calls, expecting A B A B. Mark A unhealthy and expect B twice. With both down expect null. This strategy gives equal turns even if response times differ.
:::
::::

**4 · Forward a bodyless GET to the selected destination and rebuild the peer address from the socket.**

```js part=build-proxies-load-balancers-mini-reverse-proxy-mjs
// Forward an HTTP request to a specific upstream; rejects on transport error
function forwardToUpstream(clientReq, upstream) {
  return new Promise((resolve, reject) => {
    // SECURITY: Copy headers, then OVERWRITE forwarding headers from trusted socket metadata
    const upstreamHeaders = { ...clientReq.headers };
    upstreamHeaders['x-forwarded-for'] = clientReq.socket.remoteAddress;
    upstreamHeaders['x-forwarded-proto'] = 'http';
    upstreamHeaders['x-forwarded-host'] = clientReq.headers.host ?? '';
    upstreamHeaders.host = `${upstream.host}:${upstream.port}`;

    const proxyReq = http.request(
      {
        host: upstream.host,
        port: upstream.port,
        method: clientReq.method,
        path: clientReq.url,
        headers: upstreamHeaders,
      },
      (proxyRes) => resolve(proxyRes)
    );

    proxyReq.on('error', reject);
    // For GET requests with no body, end immediately
    proxyReq.end();
  });
}
```

Replacing a supplied forwarding address prevents a direct caller claiming another IP. Host still originates with the client and cannot establish identity. This teaching proxy assumes trusted local destinations and omits production header filtering and upstream deadlines.

**5 · Bound failover attempts and hand the first received response stream to the client.**

```js part=build-proxies-load-balancers-mini-reverse-proxy-mjs
// The L7 Reverse Proxy / Load Balancer
const proxy = http.createServer(async (clientReq, clientRes) => {
  for (let attempt = 0; attempt < upstreams.length; attempt++) {
    const target = pickHealthyUpstream();
    if (!target) break;

    try {
      const upstreamRes = await forwardToUpstream(clientReq, target);
      clientRes.writeHead(upstreamRes.statusCode ?? 502, {
        ...upstreamRes.headers,
        'x-proxy-upstream': target.name,
      });
      upstreamRes.pipe(clientRes);
      return;
    } catch (err) {
      // Passive health check: mark unreachable upstream unhealthy and retry next healthy node
      console.log(`  [Proxy] Upstream ${target.name} failed (${err.code}); marking unhealthy and failing over`);
      target.healthy = false;
    }
  }
```

Before headers arrive a connection error can select a different backend. After headers, a broken stream cannot safely be replaced by a second response. Retrying a write could duplicate effects. Restrict the experiment to harmless reads.

**6 · End an exhausted request with a gateway error and start the proxy.**

```js part=build-proxies-load-balancers-mini-reverse-proxy-mjs
  const errBody = JSON.stringify({ error: '502 Bad Gateway: No healthy upstreams available' });
  clientRes.writeHead(502, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(errBody),
  });
  clientRes.end(errBody);
});

await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const proxyPort = proxy.address().port;
const proxyUrl = `http://127.0.0.1:${proxyPort}`;
console.log(`L7 Reverse Proxy listening on ${proxyUrl}`);
console.log(`Upstreams: backend-A (:${backendA.port}), backend-B (:${backendB.port})\n`);
```

A 502 distinguishes failure to obtain a response from an application 404. Stop both backends temporarily to observe the fallback, then restore them for the normal demonstration.

**7 · Log the backend and observed headers from each reply.**

```js part=build-proxies-load-balancers-mini-reverse-proxy-mjs
async function sendRequest(id, spoofedHeader = false) {
  const headers = spoofedHeader ? { 'x-forwarded-for': '6.6.6.6' } : {};
  const res = await fetch(`${proxyUrl}/items/${id}`, { headers });
  const data = await res.json();
  console.log(
    `  Req #${id} -> HTTP ${res.status} | servedBy=${data.servedBy} | ` +
    `x-forwarded-for=${data.xForwardedFor} | x-forwarded-host=${data.xForwardedHost}`
  );
}
```

A forged address tests whether the proxy overwrites incoming metadata. Check the value reported by the destination rather than inspecting only the client’s outgoing request.

::::exercise{id="build-proxies-load-balancers-mini-reverse-proxy-mjs-8" type="testing-challenge" title="Exercise failover at a known cursor position"}

Continue `mini-reverse-proxy.mjs` at the current insertion point. Call sendRequest for IDs 1 through 4 in order, spoofing only the first. Stop A before IDs 5 and 6. Guarantee cleanup of remaining listeners.

:::hint
Await each request so the cursor sequence is reproducible.
:::

:::hint
Wrap backendA.server.close in a promise and wait for its callback. Close B and the proxy in finally.
:::

:::solution
```js part=build-proxies-load-balancers-mini-reverse-proxy-mjs
try {
  console.log('[Phase 1: Both Upstreams Healthy (Round-Robin + Spoof Protection)]');
  await sendRequest(1, true); // Client tries to spoof X-Forwarded-For: 6.6.6.6!
  await sendRequest(2);
  await sendRequest(3);
  await sendRequest(4);

  console.log('\n[Phase 2: Stopping backend-A to Simulate Instance Crash]');
  await new Promise((resolve) => backendA.server.close(resolve));
  await sendRequest(5);
  await sendRequest(6);
} finally {
  proxy.close();
  backendB.server.close();
}
```

Check that request 1 reports a loopback address, then that requests 5 and 6 both succeed on B. A stays excluded indefinitely in this toy design. Recovery would require a probe or another policy for readmission.
:::
::::

::::complete-implementation{id="build-proxies-load-balancers-mini-reverse-proxy-mjs" file="mini-reverse-proxy.mjs" title="mini-reverse-proxy.mjs" assembled="true"}
```js
// Filename: mini-reverse-proxy.mjs
// Dependencies: Node.js 24 built-ins only
import http from 'node:http';

// Helper: create a tiny backend instance that reports its own name & received forwarding headers
async function startBackend(name) {
  const server = http.createServer((req, res) => {
    const body = JSON.stringify({
      servedBy: name,
      path: req.url,
      seenSocketPeer: req.socket.remoteAddress,
      xForwardedFor: req.headers['x-forwarded-for'] ?? null,
      xForwardedHost: req.headers['x-forwarded-host'] ?? null,
    });
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { name, server, host: '127.0.0.1', port: server.address().port, healthy: true };
}
const backendA = await startBackend('backend-A');
const backendB = await startBackend('backend-B');
const upstreams = [backendA, backendB];

let rrCursor = 0;
function pickHealthyUpstream() {
  for (let i = 0; i < upstreams.length; i++) {
    const candidate = upstreams[rrCursor % upstreams.length];
    rrCursor += 1;
    if (candidate.healthy) return candidate;
  }
  return null;
}
// Forward an HTTP request to a specific upstream; rejects on transport error
function forwardToUpstream(clientReq, upstream) {
  return new Promise((resolve, reject) => {
    // SECURITY: Copy headers, then OVERWRITE forwarding headers from trusted socket metadata
    const upstreamHeaders = { ...clientReq.headers };
    upstreamHeaders['x-forwarded-for'] = clientReq.socket.remoteAddress;
    upstreamHeaders['x-forwarded-proto'] = 'http';
    upstreamHeaders['x-forwarded-host'] = clientReq.headers.host ?? '';
    upstreamHeaders.host = `${upstream.host}:${upstream.port}`;

    const proxyReq = http.request(
      {
        host: upstream.host,
        port: upstream.port,
        method: clientReq.method,
        path: clientReq.url,
        headers: upstreamHeaders,
      },
      (proxyRes) => resolve(proxyRes)
    );

    proxyReq.on('error', reject);
    // For GET requests with no body, end immediately
    proxyReq.end();
  });
}
// The L7 Reverse Proxy / Load Balancer
const proxy = http.createServer(async (clientReq, clientRes) => {
  for (let attempt = 0; attempt < upstreams.length; attempt++) {
    const target = pickHealthyUpstream();
    if (!target) break;

    try {
      const upstreamRes = await forwardToUpstream(clientReq, target);
      clientRes.writeHead(upstreamRes.statusCode ?? 502, {
        ...upstreamRes.headers,
        'x-proxy-upstream': target.name,
      });
      upstreamRes.pipe(clientRes);
      return;
    } catch (err) {
      // Passive health check: mark unreachable upstream unhealthy and retry next healthy node
      console.log(`  [Proxy] Upstream ${target.name} failed (${err.code}); marking unhealthy and failing over`);
      target.healthy = false;
    }
  }
  const errBody = JSON.stringify({ error: '502 Bad Gateway: No healthy upstreams available' });
  clientRes.writeHead(502, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(errBody),
  });
  clientRes.end(errBody);
});

await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const proxyPort = proxy.address().port;
const proxyUrl = `http://127.0.0.1:${proxyPort}`;
console.log(`L7 Reverse Proxy listening on ${proxyUrl}`);
console.log(`Upstreams: backend-A (:${backendA.port}), backend-B (:${backendB.port})\n`);
async function sendRequest(id, spoofedHeader = false) {
  const headers = spoofedHeader ? { 'x-forwarded-for': '6.6.6.6' } : {};
  const res = await fetch(`${proxyUrl}/items/${id}`, { headers });
  const data = await res.json();
  console.log(
    `  Req #${id} -> HTTP ${res.status} | servedBy=${data.servedBy} | ` +
    `x-forwarded-for=${data.xForwardedFor} | x-forwarded-host=${data.xForwardedHost}`
  );
}
try {
  console.log('[Phase 1: Both Upstreams Healthy (Round-Robin + Spoof Protection)]');
  await sendRequest(1, true); // Client tries to spoof X-Forwarded-For: 6.6.6.6!
  await sendRequest(2);
  await sendRequest(3);
  await sendRequest(4);

  console.log('\n[Phase 2: Stopping backend-A to Simulate Instance Crash]');
  await new Promise((resolve) => backendA.server.close(resolve));
  await sendRequest(5);
  await sendRequest(6);
} finally {
  proxy.close();
  backendB.server.close();
}
```
::::

Run the lab:

```bash
node mini-reverse-proxy.mjs
```

Expected output (port numbers will vary):

```text
L7 Reverse Proxy listening on http://127.0.0.1:42915
Upstreams: backend-A (:39201), backend-B (:40512)

[Phase 1: Both Upstreams Healthy (Round-Robin + Spoof Protection)]
  Req #1 -> HTTP 200 | servedBy=backend-A | x-forwarded-for=127.0.0.1 | x-forwarded-host=127.0.0.1:42915
  Req #2 -> HTTP 200 | servedBy=backend-B | x-forwarded-for=127.0.0.1 | x-forwarded-host=127.0.0.1:42915
  Req #3 -> HTTP 200 | servedBy=backend-A | x-forwarded-for=127.0.0.1 | x-forwarded-host=127.0.0.1:42915
  Req #4 -> HTTP 200 | servedBy=backend-B | x-forwarded-for=127.0.0.1 | x-forwarded-host=127.0.0.1:42915

[Phase 2: Stopping backend-A to Simulate Instance Crash]
  [Proxy] Upstream backend-A failed (ECONNREFUSED); marking unhealthy and failing over
  Req #5 -> HTTP 200 | servedBy=backend-B | x-forwarded-for=127.0.0.1 | x-forwarded-host=127.0.0.1:42915
  Req #6 -> HTTP 200 | servedBy=backend-B | x-forwarded-for=127.0.0.1 | x-forwarded-host=127.0.0.1:42915
```

### Technical Analysis of What Happened

- **Spoofed header neutralized**: On Request #1, the client sent `X-Forwarded-For: 6.6.6.6`. Because our edge proxy overwrote `x-forwarded-for` directly from `clientReq.socket.remoteAddress`, `backend-A` saw the genuine peer IP (`127.0.0.1`) instead of the forged value.
- **Transparent passive failover**: When `backend-A` went down before Request #5, the proxy attempted `backend-A`, caught `ECONNREFUSED`, ejected `backend-A` from the pool, and immediately retried on `backend-B`. The client still received `HTTP 200`! *(Note an important subtlety: retrying automatically is safe for read-only `GET` requests or idempotent requests, whereas retrying a non-idempotent `POST /payments` after bytes were already sent can charge a user twice—a topic we formalize in [HTTP Methods, Status Codes, and Wire Semantics](/lesson/http-methods-status-codes) and [Idempotency Keys, Conditional Requests, ETags, and API Contracts](/lesson/idempotency-etags-contracts).)*

---

## Common Mistakes and Production Failure Scenarios

1. **Keep-Alive Timeout Mismatch (Mysterious `502 Bad Gateway` Errors)**: Suppose your Node.js server has a `keepAliveTimeout` of 5 seconds, while your cloud load balancer keeps idle upstream connections open for 60 seconds. At second 5.001, Node.js closes the idle socket at the exact millisecond the load balancer sends a new request down it—resulting in intermittent `502 Bad Gateway` errors! **Rule**: Always configure your backend application's `keepAliveTimeout` slightly *higher* than the reverse proxy's upstream idle timeout (e.g., proxy 60s, Node.js 65s).
2. **Retrying Non-Idempotent `POST` Requests Blindly**: If a proxy times out waiting for a slow `POST /orders` response (after the backend already committed the order to PostgreSQL!) and automatically retries the `POST` on Backend B, the user gets billed twice. Proxies should only auto-retry on *connection-establishment* failures (`ECONNREFUSED`) or strictly idempotent methods (`GET`, `HEAD`, `PUT`, `DELETE`).
3. **Leaving Backend Ports Open to the Public Internet**: Putting Nginx or a cloud load balancer in front of your app provides zero IP-spoofing protection if port `3000` on your backend server is *also* publicly reachable via a misconfigured firewall! Always restrict backend app ports so only the proxy/load balancer can reach them.
4. **Shallow Health Checks Masking Broken Dependencies**: If `/health/ready` always returns `200 OK` even when Backend A lost its connection to PostgreSQL, the load balancer happily keeps sending 50% of traffic into a black hole of `500 Internal Server Error` responses.

---

## Exercises and Knowledge Checks

1. **L4 vs. L7 Selection**: You need to load-balance traffic to two different systems: (a) a pool of PostgreSQL read replicas speaking the binary PostgreSQL wire protocol, and (b) a fleet of web API servers where `/api/v1/search` must route to dedicated search nodes while `/api/v1/documents` routes to standard API nodes. Which balancer type (L4 or L7) fits each case, and why?
2. **Add an Active Recovery Probe**: In `mini-reverse-proxy.mjs`, once `backend-A` is marked `healthy = false`, it stays out of rotation forever even if it restarts. Add a `502` test when *both* backends are stopped, or add a lightweight `checkHealth(upstream)` function that probes `GET /health` and restores `upstream.healthy = true` when a restarted backend comes back online.
3. **Keep-Alive Race Condition**: Explain in two sentences why setting Node.js's `server.keepAliveTimeout` to `5000` ms behind an ALB/Nginx with a `60000` ms upstream idle timeout causes sporadic `502 Bad Gateway` responses under moderate load.

---

## Summary and Next Steps

**Reverse proxies** and **load balancers** shield backend processes from the public internet, terminate TLS at the edge, distribute load across multiple stateless instances using algorithms like Round-Robin or Least Connections, enforce health checks, and preserve client metadata via safely rewritten forwarding headers.

You now have the complete first-principles foundation of Module 1—from processes, RAM, and filesystems through IP, DNS, TCP, HTTP/TLS, and proxies. In the final lesson of Module 1, you will put all of it into practice by building a production-minded HTTP server from scratch with zero frameworks in [Building a Minimal HTTP Server Without a Framework](/lesson/minimal-http-server).

---

## References and Further Reading

- [System Design Primer: Load Balancers & Reverse Proxies](https://github.com/donnemartin/system-design-primer)
- [The Architecture of Open Source Applications: nginx](https://aosabook.org/en/v2/nginx.html)
- [RFC 7239: Forwarded HTTP Extension](https://datatracker.ietf.org/doc/html/rfc7239)
