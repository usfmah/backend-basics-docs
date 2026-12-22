## Prerequisites and Learning Objectives

This lesson builds on [Memory, Persistence, and How File Systems Work](/lesson/memory-persistence-filesystems) and [Processes, Threads, and CPU-Bound vs I/O-Bound Work](/lesson/processes-threads-io). You should already understand OS processes and file descriptors.

By the end of this lesson, you will be able to:

- Explain how **IP addresses** (IPv4 and IPv6), **network interfaces** (`127.0.0.1` vs. `0.0.0.0`), and **ports** (well-known vs. ephemeral) route network traffic to a specific running process.
- Identify every active connection by its **5-tuple** `(protocol, source IP, source port, destination IP, destination port)`.
- Trace the complete **Berkeley socket lifecycle** (`socket`, `bind`, `listen`, `accept`, `connect`, `read`/`write`, `close`) inside the OS kernel.
- Walk step-by-step through **DNS resolution**—from stub resolver and recursive resolver through root, TLD, and authoritative nameservers—and explain DNS record types and TTL caching.
- Diagnose the five most common backend networking errors (`EADDRINUSE`, `ECONNREFUSED`, `ENOTFOUND`, `ETIMEDOUT`, `EACCES`) from first principles, and run a local Node.js socket and DNS lab to observe them live.

---

## The Engineering Problem: Finding One Process Among Billions of Machines

When a browser navigates to `https://api.docuflow.example/health`, your backend process is sitting quietly on a Linux server inside a data center thousands of miles away—possibly running alongside PostgreSQL, Redis, an SSH daemon, and a metrics agent on the *same* machine.

How do bytes leaving the user's laptop locate:
1. The **right machine** on the global internet?
2. The **right network interface** on that machine?
3. The **exact backend process** listening on that machine—and not PostgreSQL or SSH?

Three layered abstractions solve this addressing problem: **DNS** (names to IP addresses), **IP addresses** (identifying network interfaces on hosts), and **ports + sockets** (demultiplexing traffic to specific OS processes).

---

## IP Addresses, Network Interfaces, and CIDR Notation

An **IP (Internet Protocol) address** identifies a network interface on a machine (a host can have several interfaces—Wi-Fi, Ethernet, Docker virtual bridges, and a software-only loopback interface).

### IPv4 vs. IPv6
- **IPv4**: A 32-bit integer written as four dot-separated decimals (`0`–`255`), such as `192.168.1.42` (~4.3 billion total addresses).
- **IPv6**: A 128-bit integer written as eight colon-separated hexadecimal groups, such as `2001:0db8:85a3::8a2e:0370:7334` ($3.4 \times 10^{38}$ addresses), created to overcome IPv4 exhaustion. Its loopback address is `::1`.

### Special Addresses Every Backend Engineer Must Know

| Address | Meaning | Backend Security & Usage Rule |
| :--- | :--- | :--- |
| `127.0.0.1` / `::1` | **Loopback (`lo`)** — traffic never leaves the machine's kernel | Bind local databases (`127.0.0.1:56432`) and local dev servers here so no external device on your Wi-Fi can connect |
| `0.0.0.0` / `::` | **Wildcard ("all interfaces")** — binds every IPv4/IPv6 interface on the host | Required inside Docker containers so port forwarding from the host can reach the app; dangerous for unprotected dev databases |
| `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` | **Private RFC 1918 ranges** — routable only inside private networks/VPCs | Used for internal backend-to-database communication behind a firewall |

### CIDR Notation
You will frequently see IP ranges written with a slash suffix like `10.0.1.0/24`. This is **CIDR (Classless Inter-Domain Routing)** notation. The number after the slash tells you how many leading bits form the fixed **network prefix**:
- `10.0.1.0/24` fixes the first 24 bits (`10.0.1.*`), leaving $32 - 24 = 8$ bits ($2^8 = 256$ addresses, from `10.0.1.0` to `10.0.1.255`).
- `192.168.1.50/32` fixes all 32 bits—meaning one single exact IP address (commonly used in firewall allowlists).

---

## Ports and the 5-Tuple

An IP address gets packets to the right machine, but a single server may run dozens of networked programs simultaneously. A **port** is a 16-bit unsigned integer (`0` to `65535`) used by transport protocols (TCP and UDP) to route incoming traffic to the right application socket on that host:

- **Well-known ports (`0`–`1023`)**: Standardized services (`22` SSH, `53` DNS, `80` HTTP, `443` HTTPS). On Linux, binding below `1024` requires elevated privileges (`CAP_NET_BIND_SERVICE` or root); otherwise the kernel rejects the bind with `EACCES`.
- **Registered ports (`1024`–`49151`)**: Common application and database defaults (`3000` Node apps, `5432` PostgreSQL, `6379` Redis).
- **Ephemeral (dynamic) ports (`49152`–`65535`, or `32768`–`60999` on Linux)**: Automatically assigned by the OS to the *client* side of an outgoing connection.

### The Connection 5-Tuple

A common beginner misconception is that "only one client can connect to port 3000 at a time." In reality, a single server listening on `127.0.0.1:3000` can serve tens of thousands of simultaneous clients because the OS identifies each active connection uniquely by a **5-tuple**:

```text
(Protocol, Source IP, Source Port, Destination IP, Destination Port)
```

For example:
- Client A: `(TCP, 203.0.113.10, 54102, 198.51.100.5, 443)`
- Client B (same laptop, second browser tab!): `(TCP, 203.0.113.10, 54103, 198.51.100.5, 443)`
- Client C (different user): `(TCP, 198.51.100.88, 54102, 198.51.100.5, 443)`

Because each 5-tuple differs in at least one field, the kernel demultiplexes incoming packets cleanly to the exact socket for each client.

---

## Sockets: The Operating System Bridge Between Code and Network

A **socket** is a kernel-managed communication endpoint exposed to your process as a **file descriptor**. Just as you `read()` and `write()` bytes to a file descriptor backed by a disk file, your backend calls `read()` and `write()` on a socket file descriptor to receive and send network bytes.

Here is the classic **Berkeley socket lifecycle** for a TCP client and server:

```mermaid
sequenceDiagram
    participant S as Server Process
    participant K as OS Kernel
    participant C as Client Process

    S->>K: socket() -> creates listening fd
    S->>K: bind(127.0.0.1, 3000) -> claims IP and port
    S->>K: listen(backlog=511) -> marks socket passive
    C->>K: socket() + connect(127.0.0.1, 3000)
    Note over K: OS assigns ephemeral port to client and runs TCP handshake
    S->>K: accept() -> returns NEW connected fd for this client
    C->>S: write() / read() byte exchange over connected socket
    C->>S: close() -> tears down connection
```

Look closely at the two distinct kinds of sockets on the server side:
1. **The listening socket**: Bound to `(127.0.0.1, 3000)` via `bind()` and `listen()`. It never carries application data; its sole job is to receive incoming connection requests into the kernel's **accept queue** (sized by the `backlog` parameter).
2. **Connected client sockets**: Every time the server calls `accept()`, the kernel hands back a *brand-new file descriptor* representing that specific client's 5-tuple. If 5,000 clients are connected to port 3000, the server has **1 listening socket** and **5,000 connected sockets** (consuming 5,001 file descriptors!).

---

## DNS Resolution: Translating Hostnames Into IP Addresses

Humans and configuration files use hostnames (`api.docuflow.example`), while routers only forward packets using IP addresses. The **Domain Name System (DNS)** is a globally distributed, hierarchical key-value database that translates domain names into IP addresses and other records.

::::visualization{id="trace-network-socket-lifecycle" kind="network" title="Socket endpoints and a TCP connection"}
::::

When your application calls `fetch("https://api.docuflow.example/health")`, the resolution chain runs before a single HTTP byte is constructed:

The trace below distinguishes a cold connection from a warm request. Resolver caching and keep-alive mean a later request often skips the DNS and handshake work.

::::visualization{id="trace-network-dns-connection" kind="http" title="DNS, connection setup, and HTTP exchange"}
::::

```mermaid
sequenceDiagram
    participant App as Application / Stub Resolver
    participant Rec as Recursive Resolver (ISP / 1.1.1.1 / 8.8.8.8)
    participant Root as Root Nameserver (.)
    participant TLD as TLD Nameserver (.example)
    participant Auth as Authoritative Nameserver (docuflow.example)

    App->>App: 1. Check /etc/hosts and OS DNS cache
    App->>Rec: 2. Query A/AAAA for api.docuflow.example
    Rec->>Root: 3. Where is .example?
    Root-->>Rec: Ask TLD nameservers for .example
    Rec->>TLD: 4. Where is docuflow.example?
    TLD-->>Rec: Ask Authoritative NS for docuflow.example
    Rec->>Auth: 5. What is A record for api.docuflow.example?
    Auth-->>Rec: 198.51.100.42 (TTL: 300s)
    Rec-->>App: 198.51.100.42 (cached for 300s)
```

### Core DNS Record Types

| Record Type | Purpose | Example Value |
| :--- | :--- | :--- |
| `A` | Maps a hostname to an IPv4 address | `api.docuflow.example -> 198.51.100.42` |
| `AAAA` | Maps a hostname to an IPv6 address | `api.docuflow.example -> 2001:db8::42` |
| `CNAME` | Alias pointing one hostname to another canonical hostname | `www.docuflow.example -> cdn.provider.net` |
| `TXT` | Arbitrary text (domain ownership verification, SPF/DKIM email auth) | `"v=spf1 include:_spf.mail.example ~all"` |
| `NS` | Identifies the authoritative nameservers for a domain zone | `ns1.dnsprovider.net` |
| `SRV` | Service discovery mapping a service name to host *and* port | `_postgres._tcp.internal -> db1.internal:5432` |

### TTL Caching and Negative Caching

Every DNS answer includes a **TTL (Time To Live)** in seconds (for example, `300` seconds). Recursive resolvers and local OS caches store the answer until the TTL expires, avoiding repeated root/TLD lookups.

Two real-world DNS behaviors surprise backend teams during deployments:
1. **Slow migrations**: If your old server's `A` record has a TTL of `86400` (24 hours) and you change it to a new IP, resolvers worldwide will keep sending traffic to the old IP for up to 24 hours. Engineers lower the TTL to `60` seconds *at least 24 hours before* a planned cutover.
2. **Negative caching**: Even a "domain does not exist" response (`NXDOMAIN`) is cached for a duration defined by the domain's SOA record. If you test a brand-new subdomain before creating its DNS record, you might temporarily cache the failure!

---

## Diagnosing the Five Classic Connection Errors

When a backend cannot talk to a database, Redis, or an upstream API, the OS returns a specific POSIX error code. Memorize what each one proves:

| Error Code | Exact Kernel Meaning | Most Common Root Cause |
| :--- | :--- | :--- |
| **`EADDRINUSE`** | Another socket is already bound to that `(IP, port)` | A previous instance of your server is still running on port 3000 |
| **`ECONNREFUSED`** | Packet reached the target machine, and its OS actively replied "nobody is listening on that port" | Database/server process is stopped, crashed, or bound to the wrong port/interface |
| **`ENOTFOUND`** | DNS resolution failed (no `A`/`AAAA` record found) | Typo in hostname, missing Docker Compose service name, or broken DNS config |
| **`ETIMEDOUT`** | Packets were sent, but zero response arrived before the timeout | Firewall silently dropping packets, wrong private IP/routing table, or overloaded server |
| **`EACCES`** | Permission denied by the OS kernel | Non-root process tried to `bind()` a privileged port `< 1024` (like `80` or `443`) |

Notice the razor-sharp diagnostic difference between **`ECONNREFUSED`** and **`ETIMEDOUT`**: `ECONNREFUSED` happens *instantly* (milliseconds) because the target host's kernel actively rejected the connection with a TCP `RST`. `ETIMEDOUT` hangs for seconds because a firewall or dead network path dropped your packets into a black hole!

---

## Executable Local Experiment: Inspecting 5-Tuples, Socket Errors, and DNS Resolution

**Optional early experiment.** This lab uses Node.js socket and resolver APIs before the dedicated Node lessons. If you have not used Node.js, prioritize the socket lifecycle and DNS traces above, then return after [JavaScript and TypeScript Transition Guide for Programmers](/lesson/js-ts-for-programmers) and [Node.js Runtime, Event Loop, and Concurrency Model](/lesson/nodejs-runtime-event-loop). You can continue without running it.

Let's run a deterministic local lab using **Node.js 24 built-ins only** (`node:net` and `node:dns/promises`). Because it runs completely on `127.0.0.1`, it works offline and verifies:
1. Binding a raw TCP server to `127.0.0.1` on an ephemeral port (`0`).
2. Connecting two simultaneous clients and printing both complete **5-tuples** (showing distinct client ephemeral ports sharing one server port).
3. Deliberately triggering and catching **`EADDRINUSE`** (binding a second server to the occupied port).
4. Deliberately triggering and catching **`ECONNREFUSED`** (connecting to a closed port).
5. Resolving `localhost` through the OS stub resolver via `dns.lookup()`.

Save this file as `socket-and-dns-lab.mjs`:

**Assembly guide for `socket-and-dns-lab.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Ask the operating system for all localhost addresses before choosing a listener.**

```js part=build-networking-ip-sockets-dns-socket-and-dns-lab-mjs
// Filename: socket-and-dns-lab.mjs
// Dependencies: Node.js 24 built-ins only
import net from 'node:net';
import dns from 'node:dns/promises';

// 1. OS Stub Resolver DNS lookup for localhost
const resolved = await dns.lookup('localhost', { all: true });
console.log('[1. OS Stub Resolver: dns.lookup("localhost")]');
for (const entry of resolved) {
  console.log(`  IPv${entry.family}: ${entry.address}`);
}
console.log();
```

The result may contain IPv6 and IPv4 entries depending on host configuration. A hosts-file entry can satisfy this call with no DNS traffic. Check which family matches the explicit bind below.

**2 · Accept connections on one kernel-assigned loopback port and record both endpoints.**

```js part=build-networking-ip-sockets-dns-socket-and-dns-lab-mjs
// 2. Start a raw TCP server bound strictly to loopback (127.0.0.1)
let connectionCounter = 0;
const server = net.createServer((socket) => {
  const id = ++connectionCounter;
  console.log(
    `  [Server accept #${id}] 5-tuple: (TCP, ` +
    `src=${socket.remoteAddress}:${socket.remotePort} -> ` +
    `dst=${socket.localAddress}:${socket.localPort})`
  );
  socket.write(`Hello client #${id}\n`);
  socket.end();
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { address, port } = server.address();
console.log(`[2. TCP Server Listening on ${address}:${port}]`);
```

Incrementing on accept counts connections. The local port is shared while each peer has a source port. Only read the bound address after the listening callback, otherwise it may be null.

::::exercise{id="build-networking-ip-sockets-dns-socket-and-dns-lab-mjs-3" type="your-turn" title="Read a complete greeting"}

Continue `socket-and-dns-lab.mjs` at the current insertion point. Implement connectOnce(targetPort) as a promise using net.createConnection to 127.0.0.1. Return a trimmed ASCII greeting on end and reject connection errors.

:::hint
Accumulate data events. A successful connection says nothing about how much greeting has arrived.
:::

:::hint
Listen for data, end and error separately. The sender closes its writing side after the greeting.
:::

:::solution
```js part=build-networking-ip-sockets-dns-socket-and-dns-lab-mjs
// Connect two clients concurrently to observe two distinct 5-tuples on one server port
function connectOnce(targetPort) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection({ host: '127.0.0.1', port: targetPort });
    let reply = '';
    client.on('data', (chunk) => {
      reply += chunk.toString('utf8');
    });
    client.on('end', () => resolve(reply.trim()));
    client.on('error', reject);
  });
}
```

Resolving at end survives fragmented ASCII. For arbitrary Unicode use setEncoding('utf8') or decode joined bytes. Run with two clients below and expect two distinct greeting numbers.
:::
::::

**4 · Compare two accepted connections with a second listener attempting the same bind.**

```js part=build-networking-ip-sockets-dns-socket-and-dns-lab-mjs
const [r1, r2] = await Promise.all([connectOnce(port), connectOnce(port)]);
console.log(`  Client replies: "${r1}" | "${r2}"\n`);

// 3. Deliberately trigger EADDRINUSE by binding a second server to the same (IP, port)
console.log('[3. Triggering EADDRINUSE]');
const conflictingServer = net.createServer();
await new Promise((resolve) => {
  conflictingServer.once('error', (err) => {
    console.log(`  Caught expected error: code=${err.code} (${err.message})\n`);
    resolve();
  });
  conflictingServer.listen(port, '127.0.0.1');
});
```

Promise.all preserves argument order, even if the server accepts in a different order. Find the matching destination ports. EADDRINUSE occurs at bind time, before the competing server can handle any client.

::::exercise{id="build-networking-ip-sockets-dns-socket-and-dns-lab-mjs-5" type="predict-output" title="Observe a refused connection"}

Continue `socket-and-dns-lab.mjs` at the current insertion point. Wait for server.close to finish. Attempt connectOnce(port) again and log the error code without crashing. Predict which endpoint reports the failure.

:::hint
Turn the close callback into an awaited promise.
:::

:::hint
The client promise rejects, so catch around await and inspect code.
:::

:::solution
```js part=build-networking-ip-sockets-dns-socket-and-dns-lab-mjs
// 4. Close the server, then connect to the now-closed port to trigger ECONNREFUSED
await new Promise((resolve) => server.close(resolve));

console.log('[4. Triggering ECONNREFUSED on Closed Port]');
try {
  await connectOnce(port);
} catch (err) {
  console.log(`  Caught expected error: code=${err.code} (${err.message})`);
}
```

With no other process binding that port, expect ECONNREFUSED from the client. A different process could reuse a released port, so repeat with a newly assigned port if you unexpectedly get a reply.
:::
::::

::::complete-implementation{id="build-networking-ip-sockets-dns-socket-and-dns-lab-mjs" file="socket-and-dns-lab.mjs" title="socket-and-dns-lab.mjs" assembled="true"}
```js
// Filename: socket-and-dns-lab.mjs
// Dependencies: Node.js 24 built-ins only
import net from 'node:net';
import dns from 'node:dns/promises';

// 1. OS Stub Resolver DNS lookup for localhost
const resolved = await dns.lookup('localhost', { all: true });
console.log('[1. OS Stub Resolver: dns.lookup("localhost")]');
for (const entry of resolved) {
  console.log(`  IPv${entry.family}: ${entry.address}`);
}
console.log();
// 2. Start a raw TCP server bound strictly to loopback (127.0.0.1)
let connectionCounter = 0;
const server = net.createServer((socket) => {
  const id = ++connectionCounter;
  console.log(
    `  [Server accept #${id}] 5-tuple: (TCP, ` +
    `src=${socket.remoteAddress}:${socket.remotePort} -> ` +
    `dst=${socket.localAddress}:${socket.localPort})`
  );
  socket.write(`Hello client #${id}\n`);
  socket.end();
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { address, port } = server.address();
console.log(`[2. TCP Server Listening on ${address}:${port}]`);
// Connect two clients concurrently to observe two distinct 5-tuples on one server port
function connectOnce(targetPort) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection({ host: '127.0.0.1', port: targetPort });
    let reply = '';
    client.on('data', (chunk) => {
      reply += chunk.toString('utf8');
    });
    client.on('end', () => resolve(reply.trim()));
    client.on('error', reject);
  });
}
const [r1, r2] = await Promise.all([connectOnce(port), connectOnce(port)]);
console.log(`  Client replies: "${r1}" | "${r2}"\n`);

// 3. Deliberately trigger EADDRINUSE by binding a second server to the same (IP, port)
console.log('[3. Triggering EADDRINUSE]');
const conflictingServer = net.createServer();
await new Promise((resolve) => {
  conflictingServer.once('error', (err) => {
    console.log(`  Caught expected error: code=${err.code} (${err.message})\n`);
    resolve();
  });
  conflictingServer.listen(port, '127.0.0.1');
});
// 4. Close the server, then connect to the now-closed port to trigger ECONNREFUSED
await new Promise((resolve) => server.close(resolve));

console.log('[4. Triggering ECONNREFUSED on Closed Port]');
try {
  await connectOnce(port);
} catch (err) {
  console.log(`  Caught expected error: code=${err.code} (${err.message})`);
}
```
::::

Run the lab:

```bash
node socket-and-dns-lab.mjs
```

Expected output (port numbers will differ on your machine):

```text
[1. OS Stub Resolver: dns.lookup("localhost")]
  IPv4: 127.0.0.1

[2. TCP Server Listening on 127.0.0.1:45821]
  [Server accept #1] 5-tuple: (TCP, src=127.0.0.1:53104 -> dst=127.0.0.1:45821)
  [Server accept #2] 5-tuple: (TCP, src=127.0.0.1:53112 -> dst=127.0.0.1:45821)
  Client replies: "Hello client #1" | "Hello client #2"

[3. Triggering EADDRINUSE]
  Caught expected error: code=EADDRINUSE (listen EADDRINUSE: address already in use 127.0.0.1:45821)

[4. Triggering ECONNREFUSED on Closed Port]
  Caught expected error: code=ECONNREFUSED (connect ECONNREFUSED 127.0.0.1:45821)
```

### Bonus Shell Diagnostics (Linux / macOS)

When debugging live servers in a terminal, two standard CLI utilities expose the exact kernel state you just observed:

```bash
# Linux: list all listening TCP sockets (-l listening, -t TCP, -n numeric ports, -p owning process)
ss -ltnp

# Query DNS A records and TTLs directly (requires dnsutils / bind-tools)
dig +noall +answer example.com A
```

---

## Common Mistakes and Production Failure Scenarios

1. **Binding a Containerized App to `127.0.0.1`**: Inside a Docker container, `127.0.0.1` is the container's own private loopback interface—completely unreachable from the host machine or load balancer! Containerized web servers must bind to `0.0.0.0` (while local host-bound databases in development should bind to `127.0.0.1` on the host so they aren't exposed to the LAN).
2. **`localhost` Resolving to IPv6 (`::1`) When the Server Listens Only on IPv4 (`127.0.0.1`)**: On many modern systems, `localhost` resolves to `::1` first. If your database binds strictly to `127.0.0.1`, connecting to `localhost` may fail with `ECONNREFUSED ::1:5432` until you either bind both or connect explicitly to `127.0.0.1`.
3. **Ignoring DNS TTLs in Long-Lived Connection Pools**: Cloud databases and load balancers rotate IP addresses behind a DNS hostname. If a backend caches an IP address forever in memory instead of respecting DNS TTLs and refreshing connections, it keeps sending traffic to a decommissioned IP until restarted.
4. **Ephemeral Port Exhaustion**: If a busy backend opens a brand-new outgoing TCP connection for every request to a downstream API instead of reusing connections, it can burn through all ~28,000 ephemeral ports within seconds, causing outgoing requests to fail with `EADDRNOTAVAIL`.

---

## Exercises and Knowledge Checks

1. **Error Diagnosis Drill**: Your staging backend tries to connect to PostgreSQL and hangs for 30 full seconds before throwing `ETIMEDOUT`. Your teammate says, "PostgreSQL must have crashed." Why is your teammate almost certainly wrong, and what should you check first?
2. **Trigger `ENOTFOUND`**: Extend `socket-and-dns-lab.mjs` with a fifth step that calls `dns.lookup('nonexistent.invalid')` inside a `try/catch` block. Print `err.code` and verify that it produces `ENOTFOUND`. (The `.invalid` TLD is reserved by RFC 2606 to never exist.)
3. **5-Tuple Capacity Calculation**: Suppose Server A at `10.0.0.10` opens outgoing TCP connections to Redis at `10.0.0.20:6379`. In the 5-tuple `(TCP, src_ip, src_port, dst_ip, dst_port)`, four of the five values are fixed. Which single field limits how many simultaneous connections Server A can open to that single Redis port?

---

## Summary and Next Steps

**DNS** maps hostnames to **IP addresses**, **IP addresses** route packets to specific host interfaces (`127.0.0.1` for local loopback, `0.0.0.0` for all interfaces), and **ports** plus the **5-tuple** allow the OS kernel to route packets to the exact connected **socket** inside your backend process.

Now that you know how sockets establish an addressable endpoint between two processes, let's dive into what actually travels across those sockets—and how **TCP** and **UDP** turn unreliable network packets into reliable byte streams or fast datagrams—in [Network Protocol Layering, TCP, and UDP](/lesson/protocol-layers-tcp-udp).

---

## References and Further Reading

- [Stanford CS144: Introduction to Computer Networking](https://cs144.github.io/)
- [Node.js Documentation: `node:net` and `node:dns`](https://nodejs.org/api/net.html)
- [RFC 1035: Domain Names — Implementation and Specification](https://datatracker.ietf.org/doc/html/rfc1035)
