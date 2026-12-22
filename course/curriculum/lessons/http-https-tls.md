## Prerequisites and Learning Objectives

This lesson builds directly on [Network Protocol Layering, TCP, and UDP](/lesson/protocol-layers-tcp-udp) and [IP Addresses, Ports, Sockets, and DNS Resolution](/lesson/networking-ip-sockets-dns). You should already understand how DNS resolves hostnames to IP addresses and how TCP establishes a reliable bidirectional byte stream between two sockets.

By the end of this lesson, you will be able to:

- Dissect a raw **HTTP/1.1** request and response message byte-by-byte, including CRLF (`\r\n`) delimiters, start lines, headers, `Content-Length`, and `Transfer-Encoding: chunked` framing.
- Explain how **HTTP/1.1**, **HTTP/2**, and **HTTP/3** evolved to solve connection overhead, header bloat, and Head-of-Line blocking.
- Explain the three security guarantees of **TLS (Transport Layer Security)**—confidentiality, integrity, and authenticity—and how asymmetric key exchange (`ECDHE`), X.509 certificates, and symmetric encryption (`AES-GCM` / `ChaCha20-Poly1305`) work together.
- Trace the **TLS 1.3 1-RTT handshake** (including SNI and ALPN) and follow a complete HTTPS request from URL entry to rendered response.
- Send hand-crafted raw HTTP/1.1 bytes over a bare TCP socket in Node.js to observe persistent keep-alive connections and framing directly on the wire.

---

## The Engineering Problem: Speaking Structured Requests Safely Over a Public Byte Stream

In the previous lesson, we proved that TCP gives you a reliable **raw byte stream**—nothing more. Two major problems remain before a browser or mobile client can talk safely to a backend API:

1. **Application framing and semantics**: Both sides need a universal language to express *what* operation is requested, *which* resource is targeted, *what* format the payload uses, *where* the message ends inside the TCP stream, and whether the operation succeeded or failed. That protocol is **HTTP (Hypertext Transfer Protocol)**.
2. **Wire security**: Plain HTTP sends every header, password, session cookie, and PDF byte as readable plaintext across Wi-Fi access points, ISP routers, and cloud transit links. Any intermediary on the path can read your traffic (passive eavesdropping), alter responses (Man-in-the-Middle tampering), or impersonate `api.docuflow.example`. That problem is solved by **TLS**, and **HTTPS** is simply HTTP running inside a TLS-encrypted tunnel.

---

## Dissecting Raw HTTP/1.1 on the Wire

Unlike binary protocols, **HTTP/1.1** is plain ASCII text structured with strict carriage-return + line-feed (`\r\n`, called CRLF) delimiters. There is no magic inside an HTTP library—every browser, `curl`, and Node.js server is literally writing and parsing text formatted like this:

### Anatomy of an HTTP/1.1 Request

```http
POST /api/v1/items?source=cli HTTP/1.1
Host: api.docuflow.example
Content-Type: application/json
Content-Length: 31
Authorization: Bearer tok_9f8a7b
Connection: keep-alive

{"name":"Q4 Plan","quantity":3}
```

Every HTTP/1.1 request consists of four parts:
1. **Request line**: `<METHOD> <request-target> <HTTP-version>\r\n` (`POST`, `/api/v1/items?source=cli`, `HTTP/1.1`).
2. **Header fields**: Zero or more `Name: value\r\n` lines. Header names are case-insensitive (`Content-Type` and `content-type` are identical). In HTTP/1.1, the **`Host`** header is **mandatory** because one IP address often hosts dozens of different domain names (virtual hosting).
3. **Empty line (`\r\n`)**: Marks the exact boundary (`\r\n\r\n`) between the headers and the message body.
4. **Optional message body**: Raw bytes (JSON, HTML, binary PDF, etc.).

### Anatomy of an HTTP/1.1 Response

```http
HTTP/1.1 201 Created
Content-Type: application/json; charset=utf-8
Content-Length: 56
Location: /api/v1/items/42
Date: Sun, 21 Dec 2026 14:55:00 GMT

{"id":"42","name":"Q4 Plan","quantity":3,"created":true}
```

It follows the exact same structure: a **status line** (`HTTP/1.1 201 Created`), **headers**, a blank line (`\r\n`), and an optional **body**.

### Solving TCP Message Framing in HTTP/1.1

Remember from [Network Protocol Layering, TCP, and UDP](/lesson/protocol-layers-tcp-udp) that TCP is an endless byte stream! If a browser reuses one TCP connection to send two HTTP requests back-to-back (`Connection: keep-alive`), how does the receiver know *where Response 1's body stops and Response 2's status line begins*?

HTTP/1.1 provides two framing mechanisms:
1. **`Content-Length: N`**: The sender declares the exact byte count (`N` bytes, *not* JavaScript string characters—multi-byte UTF-8 emojis count as 4 bytes!). The receiver reads exactly `N` bytes after `\r\n\r\n` and immediately knows the message is complete.
2. **`Transfer-Encoding: chunked`**: Used when the server starts streaming a response before knowing its total byte length (for example, dynamically streaming a large report or database export). Each chunk is prefixed by its size in hexadecimal followed by `\r\n`, the chunk bytes, and `\r\n`. A zero-length chunk (`0\r\n\r\n`) signals the end of the body:

```http
HTTP/1.1 200 OK
Transfer-Encoding: chunked

6
Hello 
6
world!
0

```

*(Security note: Never allow both `Content-Length` and `Transfer-Encoding` on the same message—disagreements between a reverse proxy and a backend over which header wins enable **HTTP Request Smuggling** attacks.)*

---

## Evolution of HTTP: HTTP/1.1 vs. HTTP/2 vs. HTTP/3

As web pages grew from 3 files to 100+ API calls, scripts, and images, HTTP/1.1's text-based sequential design hit severe performance limits:

| Feature | HTTP/1.1 (1997 / RFC 9112) | HTTP/2 (2015 / RFC 9113) | HTTP/3 (2022 / RFC 9114) |
| :--- | :--- | :--- | :--- |
| **Transport** | TCP | TCP | **QUIC over UDP** |
| **Wire format** | Plain text (CRLF delimited) | Binary frames | Binary frames |
| **Concurrency on 1 connection** | 1 in-flight request/response at a time (strictly sequential) | **Multiplexed streams** (many parallel requests on 1 TCP connection) | **Independent multiplexed streams** |
| **Header efficiency** | Repeated plain-text headers every request (`Cookie`, `User-Agent`) | **HPACK** stateful header compression | **QPACK** header compression |
| **Head-of-Line blocking** | **Application-level** (and TCP-level): slow response blocks connection; browsers hack around this by opening 6 TCP connections per host | Solved at HTTP layer, **still suffers TCP-level HoL blocking** when 1 TCP packet drops | **Solved at both HTTP and transport layers**: packet loss stalls only the affected stream |

Notice that across all three versions, **HTTP semantics stay identical**—methods (`GET`, `POST`, `PATCH`, `DELETE`), URLs, status codes (`200`, `201`, `400`, `404`), and headers mean the exact same thing whether carried over HTTP/1.1, HTTP/2, or HTTP/3.

---

## HTTPS and TLS 1.3 From First Principles

::::visualization{id="trace-http-https-lifecycle" kind="http" title="HTTPS request and response lifecycle"}
::::

**TLS (Transport Layer Security)** sits between TCP and HTTP (or is integrated directly inside QUIC for HTTP/3). It provides three cryptographic guarantees:

1. **Confidentiality (Encryption)**: Eavesdroppers on Wi-Fi or intermediate routers see only pseudorandom ciphertext.
2. **Integrity (Authentication Tags)**: If an attacker flips even a single bit in transit, AEAD ciphers (`AES-256-GCM` or `ChaCha20-Poly1305`) detect the tampering mathematically and drop the connection.
3. **Authenticity (Server Identity)**: The client cryptographically verifies that it is truly talking to `api.docuflow.example`—not an imposter intercepting DNS or Wi-Fi traffic.

### Why TLS Uses Both Asymmetric and Symmetric Cryptography

- **Symmetric cryptography** (`AES-GCM`, `ChaCha20-Poly1305`) uses one shared secret key for both encryption and decryption. It is blazingly fast (gigabytes per second using CPU AES hardware instructions), **but** how do a browser and server that have never met agree on a shared secret over a public network watched by eavesdroppers?
- **Asymmetric (public-key) cryptography** (`ECDHE` for key exchange; `RSA` or `ECDSA`/`Ed25519` for digital signatures) solves the bootstrap problem. Using **Elliptic-Curve Diffie-Hellman Ephemeral (`ECDHE`)**, client and server exchange public key shares in the open and independently derive the exact same shared session secret—while an eavesdropper watching both shares cannot compute it! Better still, because the key shares are *ephemeral* (discarded when the connection closes), TLS 1.3 guarantees **Forward Secrecy**: even if an attacker steals the server's private certificate key years later, they *cannot* decrypt recorded past traffic.

### X.509 Certificates and the Chain of Trust

Key exchange alone stops passive eavesdropping, but not an active Man-in-the-Middle who performs ECDHE with you while pretending to be `api.docuflow.example`. To prove identity, the server presents an **X.509 digital certificate** containing:
- The domain name(s) it is valid for (Subject Alternative Name, e.g., `api.docuflow.example`),
- The server's public key,
- Validity dates (`Not Before` / `Not After`), and
- A cryptographic signature from a trusted **Certificate Authority (CA)** (such as Let's Encrypt or DigiCert).

Your OS and browser ship with a pre-installed list of trusted **Root CA certificates**. During the handshake, the server proves two things: (1) its certificate chains up via valid signatures to a trusted Root CA and matches the hostname you requested, and (2) the server holds the matching private key by signing a hash of the handshake transcript (`CertificateVerify`).

### Tracing the TLS 1.3 Handshake and End-to-End Request Lifecycle

In older TLS 1.2, key exchange took 2 full round-trips (2 RTT) after TCP. **TLS 1.3** streamlined this to **1 RTT** by sending the client's ECDHE key share optimistically inside `ClientHello` alongside two vital extensions:
- **SNI (Server Name Indication)**: Tells the server *which* hostname (`api.docuflow.example`) the client wants so a load balancer hosting 50 domains picks the right certificate.
- **ALPN (Application-Layer Protocol Negotiation)**: Negotiates whether to speak `h2` (HTTP/2) or `http/1.1` without an extra round-trip.

Here is the complete end-to-end lifecycle of a fresh `HTTPS GET` request:

```mermaid
sequenceDiagram
    participant Client as Client (Browser / curl)
    participant DNS as DNS Resolver
    participant Server as HTTPS Server (Port 443)

    Note over Client,DNS: Phase 1: DNS Resolution
    Client->>DNS: Query A/AAAA for api.docuflow.example
    DNS-->>Client: 198.51.100.42

    Note over Client,Server: Phase 2: TCP 3-Way Handshake (1 RTT)
    Client->>Server: TCP SYN
    Server-->>Client: TCP SYN-ACK
    Client->>Server: TCP ACK

    Note over Client,Server: Phase 3: TLS 1.3 Handshake (1 RTT)
    Client->>Server: ClientHello (SNI, ALPN: h2/http1.1, ECDHE Key Share)
    Server-->>Client: ServerHello (Key Share) + Encrypted [Certificate, CertVerify, Finished]
    Note over Client: Verify cert chain + signature, derive shared AES-GCM keys
    Client->>Server: Finished + First Encrypted HTTP Request (GET /health)

    Note over Client,Server: Phase 4: Encrypted HTTP Response
    Server-->>Client: Encrypted HTTP Response (200 OK + JSON Body)
```

Count the total network round-trips before the first response arrives on a brand-new HTTPS connection:
- **DNS lookup**: 0 RTT (if cached) or 1+ RTT
- **TCP handshake**: 1 RTT
- **TLS 1.3 handshake**: 1 RTT
- **HTTP request/response**: 1 RTT

On a 50 ms RTT connection, the *first* request takes ~150 ms (excluding DNS); every subsequent request reusing that warm keep-alive connection takes only **50 ms**!

---

## Executable Local Experiment: Speaking Raw HTTP/1.1 Over a Bare TCP Socket

**Optional early experiment.** No prior Node.js knowledge is assumed in this lesson, but the lab does use Node sockets and buffers. Focus on the HTTP wire trace and TLS concepts first. If needed, return to the experiment after [JavaScript and TypeScript Transition Guide for Programmers](/lesson/js-ts-for-programmers) and [Node.js Runtime, Event Loop, and Concurrency Model](/lesson/nodejs-runtime-event-loop); this code is not needed to progress.

Nothing demystifies HTTP faster than bypassing HTTP client libraries completely and typing raw HTTP/1.1 wire bytes directly into a TCP socket!

In this **Node.js 24 built-ins only** experiment:
1. We start a real `node:http` server on `127.0.0.1` with two routes:
   - `GET /fixed` (returns a response framed with `Content-Length`), and
   - `GET /stream` (returns a response framed with `Transfer-Encoding: chunked`).
2. Instead of calling `fetch()`, we connect with a **raw TCP socket (`node:net`)** and write **two sequential HTTP/1.1 requests over the exact same TCP connection** (`Connection: keep-alive` on Request 1, `Connection: close` on Request 2).
3. We print the exact raw bytes returned on the wire—including `\r\n` markers, status lines, headers, and hexadecimal chunk framing—and confirm the server's connection counter stayed at `1` across both requests.

Save this file as `raw-http-wire-lab.mjs`:

**Assembly guide for `raw-http-wire-lab.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Give a raw TCP client a predictable first response. Compute the JSON size before writing headers.**

```js part=build-http-https-tls-raw-http-wire-lab-mjs
// Filename: raw-http-wire-lab.mjs
// Dependencies: Node.js 24 built-ins only
import http from 'node:http';
import net from 'node:net';

let tcpConnections = 0;

const server = http.createServer((req, res) => {
  if (req.url === '/fixed') {
    const payload = JSON.stringify({ mode: 'fixed-length', ok: true });
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
    });
    res.end(payload);
    return;
  }
```

The length tells the client where the body ends even when the socket stays open. Check that only the payload contributes bytes. Returning prevents a second response from being attempted.

::::exercise{id="build-http-https-tls-raw-http-wire-lab-mjs-2" type="your-turn" title="Frame a stream without buffering it"}

Continue `raw-http-wire-lab.mjs` at the current insertion point. Add /stream inside the same handler. Send 200 text/plain, write chunk-one and chunk-two each with a newline, and finish. Give unknown URLs an empty 404 and close the handler.

:::hint
Omit Content-Length for the stream. Use res.write for each piece.
:::

:::hint
Call end after the writes. Return before the fallback. The empty fallback can declare zero length.
:::

:::solution
```js part=build-http-https-tls-raw-http-wire-lab-mjs
  if (req.url === '/stream') {
    // Omitting content-length triggers HTTP/1.1 Transfer-Encoding: chunked automatically
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('chunk-one\n');
    res.write('chunk-two\n');
    res.end();
    return;
  }

  res.writeHead(404, { 'content-length': 0 });
  res.end();
});
```

For this HTTP/1.1 GET, Node can apply chunked transfer coding. Each line has ten bytes, so look for hexadecimal a and the terminating zero chunk. Chunk boundaries need not coincide with network packets.
:::
::::

**3 · Count accepted sockets independently of HTTP messages.**

```js part=build-http-https-tls-raw-http-wire-lab-mjs
server.on('connection', () => {
  tcpConnections += 1;
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
```

A single connection callback can precede many request callbacks. Inspect the counter after the transcript. Binding locally keeps this unencrypted experiment off external interfaces.

**4 · Build two request headers by hand on one socket. Ask the peer to close after the second.**

```js part=build-http-https-tls-raw-http-wire-lab-mjs
// Connect with a RAW TCP socket — no HTTP client library!
const rawWireBytes = await new Promise((resolve, reject) => {
  const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
    // Request 1: keep TCP connection open after response
    const req1 =
      'GET /fixed HTTP/1.1\r\n' +
      `Host: 127.0.0.1:${port}\r\n` +
      'Connection: keep-alive\r\n' +
      '\r\n';

    // Request 2: sent on the SAME TCP socket, asking server to close afterward
    const req2 =
      'GET /stream HTTP/1.1\r\n' +
      `Host: 127.0.0.1:${port}\r\n` +
      'Connection: close\r\n' +
      '\r\n';

    socket.write(req1);
    // Brief delay so response 1 finishes cleanly before sending request 2
    setTimeout(() => socket.write(req2), 25);
  });
```

Each blank line completes a header section. Missing the final CRLF could leave the parser waiting. The short delay makes inspection convenient but cannot prove completion of the first response.

::::exercise{id="build-http-https-tls-raw-http-wire-lab-mjs-5" type="predict-output" title="Recover the wire transcript"}

Continue `raw-http-wire-lab.mjs` at the current insertion point. Collect bytes until end, reject on error, and close the listener. Predict how many status lines and accepted connections will appear. Print both the count and transcript with CRLF made visible.

:::hint
Accumulate Buffers inside the promise executor before closing its scope.
:::

:::hint
Replace each carriage-return and newline pair with a marker and a real newline after decoding.
:::

:::solution
```js part=build-http-https-tls-raw-http-wire-lab-mjs
  const chunks = [];
  socket.on('data', (chunk) => chunks.push(chunk));
  socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  socket.on('error', reject);
});

server.close();

// Render invisible CRLF delimiters explicitly so you can inspect the exact wire format
const visualized = rawWireBytes.replaceAll('\r\n', '<CRLF>\n');
console.log(`Total TCP connections accepted by server: ${tcpConnections} (for 2 HTTP requests!)\n`);
console.log('--- RAW HTTP/1.1 WIRE TRANSCRIPT ---');
console.log(visualized);
```

Expect two 200 lines on one socket. One response ends by length, the other by its zero chunk. An early close can still yield a partial transcript, so inspect both endings before claiming success.
:::
::::

::::complete-implementation{id="build-http-https-tls-raw-http-wire-lab-mjs" file="raw-http-wire-lab.mjs" title="raw-http-wire-lab.mjs" assembled="true"}
```js
// Filename: raw-http-wire-lab.mjs
// Dependencies: Node.js 24 built-ins only
import http from 'node:http';
import net from 'node:net';

let tcpConnections = 0;

const server = http.createServer((req, res) => {
  if (req.url === '/fixed') {
    const payload = JSON.stringify({ mode: 'fixed-length', ok: true });
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
    });
    res.end(payload);
    return;
  }
  if (req.url === '/stream') {
    // Omitting content-length triggers HTTP/1.1 Transfer-Encoding: chunked automatically
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('chunk-one\n');
    res.write('chunk-two\n');
    res.end();
    return;
  }

  res.writeHead(404, { 'content-length': 0 });
  res.end();
});
server.on('connection', () => {
  tcpConnections += 1;
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
// Connect with a RAW TCP socket — no HTTP client library!
const rawWireBytes = await new Promise((resolve, reject) => {
  const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
    // Request 1: keep TCP connection open after response
    const req1 =
      'GET /fixed HTTP/1.1\r\n' +
      `Host: 127.0.0.1:${port}\r\n` +
      'Connection: keep-alive\r\n' +
      '\r\n';

    // Request 2: sent on the SAME TCP socket, asking server to close afterward
    const req2 =
      'GET /stream HTTP/1.1\r\n' +
      `Host: 127.0.0.1:${port}\r\n` +
      'Connection: close\r\n' +
      '\r\n';

    socket.write(req1);
    // Brief delay so response 1 finishes cleanly before sending request 2
    setTimeout(() => socket.write(req2), 25);
  });
  const chunks = [];
  socket.on('data', (chunk) => chunks.push(chunk));
  socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  socket.on('error', reject);
});

server.close();

// Render invisible CRLF delimiters explicitly so you can inspect the exact wire format
const visualized = rawWireBytes.replaceAll('\r\n', '<CRLF>\n');
console.log(`Total TCP connections accepted by server: ${tcpConnections} (for 2 HTTP requests!)\n`);
console.log('--- RAW HTTP/1.1 WIRE TRANSCRIPT ---');
console.log(visualized);
```
::::

Run the experiment:

```bash
node raw-http-wire-lab.mjs
```

Expected output (timestamps will show your current UTC time):

```text
Total TCP connections accepted by server: 1 (for 2 HTTP requests!)

--- RAW HTTP/1.1 WIRE TRANSCRIPT ---
HTTP/1.1 200 OK<CRLF>
content-type: application/json<CRLF>
content-length: 33<CRLF>
Date: Sun, 21 Dec 2026 14:55:00 GMT<CRLF>
Connection: keep-alive<CRLF>
Keep-Alive: timeout=5<CRLF>
<CRLF>
{"mode":"fixed-length","ok":true}HTTP/1.1 200 OK<CRLF>
content-type: text/plain<CRLF>
Date: Sun, 21 Dec 2026 14:55:00 GMT<CRLF>
Connection: close<CRLF>
Transfer-Encoding: chunked<CRLF>
<CRLF>
a<CRLF>
chunk-one
<CRLF>
a<CRLF>
chunk-two
<CRLF>
0<CRLF>
<CRLF>
```

### Technical Analysis of the Wire Transcript

Look closely at every detail in that raw transcript—it connects the last two lessons directly:
1. **`Total TCP connections accepted: 1`**: Both HTTP requests traveled across a single TCP connection, avoiding a second 3-way handshake!
2. **Exact `Content-Length` framing**: Immediately after the 33rd byte of `{"mode":"fixed-length","ok":true}` (notice there is *no* trailing newline!), Response 2 starts directly with `HTTP/1.1 200 OK`. Because Response 1 declared `content-length: 33`, the receiver knows the exact byte boundary.
3. **Hexadecimal chunked framing**: In Response 2, `chunk-one\n` is 10 bytes long—and `10` in hexadecimal is `a`! So the wire shows `a<CRLF>chunk-one\n<CRLF>`, followed by `a<CRLF>chunk-two\n<CRLF>`, terminated by `0<CRLF><CRLF>`.

### Inspecting a Live TLS Handshake From Your Terminal

Whenever you have internet access and `curl` installed, you can watch DNS, TCP, TLS 1.3 cipher negotiation, certificate verification, and ALPN live with a single flag:

```bash
curl -v --http2 https://example.com -o /dev/null
```

Look for lines prefixed with `*` in the stderr output: `* Connected to ...`, `* ALPN: server accepted h2`, `* SSL connection using TLSv1.3 / TLS_AES_256_GCM_SHA384`, and `* Server certificate: subject: ... issuer: ...`.

---

## Common Mistakes and Production Failure Scenarios

1. **Computing `Content-Length` With `str.length` Instead of `Buffer.byteLength(str)`**: In JavaScript, `'🚀'.length` is `2` (UTF-16 code units), whereas its UTF-8 wire size is `4` bytes! Setting `Content-Length: body.length` truncates responses containing emojis or accented characters and corrupts keep-alive framing for the next request on that socket. Always use `Buffer.byteLength(body, 'utf8')`.
2. **Disabling TLS Certificate Verification in Code (`NODE_TLS_REJECT_UNAUTHORIZED=0`)**: Turning off certificate validation to work around a local self-signed cert and accidentally leaving it in production completely destroys TLS authenticity—allowing any Man-in-the-Middle attacker to intercept all traffic silently.
3. **Letting TLS Certificates Expire**: X.509 certificates have strict expiration dates (commonly 90 days for Let's Encrypt). An expired certificate causes browsers and API clients worldwide to hard-fail every request. Production systems automate certificate renewal (e.g., ACME in Caddy/Nginx or managed cloud certificates) and monitor expiry days remaining.
4. **Slowloris / Unbounded Header Timeouts**: If an attacker opens 5,000 TCP connections and sends 1 byte of an HTTP header every 10 seconds without ever sending `\r\n\r\n`, a server without `headersTimeout` and `requestTimeout` runs out of sockets and stops accepting legitimate traffic.

---

## Exercises and Knowledge Checks

1. **Byte-Length Bug Check**: Calculate `Buffer.byteLength('café ☕', 'utf8')` versus `'café ☕'.length` in Node.js (`node -e "const s='café ☕'; console.log(s.length, Buffer.byteLength(s, 'utf8'))"`). What happens if an HTTP/1.1 server sends `Content-Length: 6` for that string?
2. **Missing `Host` Header Experiment**: Edit `raw-http-wire-lab.mjs` to remove the `Host:` header line from `req1` and run it again. What HTTP status code does Node's `http` parser immediately return, and why?
3. **Handshake Security Reasoning**: Suppose an eavesdropper passively records every single TCP packet of a TLS 1.3 session between your laptop and `api.docuflow.example`. Two years later, the attacker compromises the server and steals the server's private certificate key. Can they decrypt the recorded traffic? Explain *which* cryptographic mechanism determines the answer.

---

## Summary and Next Steps

**HTTP/1.1** structures requests and responses over TCP using CRLF-delimited text headers and `Content-Length` or `chunked` framing; **HTTP/2** adds binary multiplexing and header compression over TCP; and **HTTP/3** eliminates transport Head-of-Line blocking by running over **QUIC/UDP**. **TLS 1.3** wraps HTTP in an encrypted, tamper-evident, certificate-authenticated channel in a single round-trip with forward secrecy.

In production, clients rarely connect directly to your Node.js application process on port 3000. Next, we examine the edge layer that sits in front of your backend in [Reverse Proxies, API Gateways, and Load Balancers](/lesson/proxies-load-balancers).

---

## References and Further Reading

- [MDN: Overview of HTTP](https://developer.mozilla.org/en-US/docs/Web/HTTP)
- [MDN: Transport Layer Security (TLS)](https://developer.mozilla.org/en-US/docs/Web/Security/Transport_Layer_Security)
- [RFC 9110: HTTP Semantics](https://datatracker.ietf.org/doc/html/rfc9110)
- [RFC 8446: The Transport Layer Security (TLS) Protocol Version 1.3](https://datatracker.ietf.org/doc/html/rfc8446)
