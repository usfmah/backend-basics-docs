## Prerequisites and Learning Objectives

This lesson builds on [IP Addresses, Ports, Sockets, and DNS Resolution](/lesson/networking-ip-sockets-dns) and [Memory, Persistence, and How File Systems Work](/lesson/memory-persistence-filesystems). You should already understand IP addresses, ports, 5-tuples, and the Berkeley socket API (`bind`, `listen`, `accept`, `connect`).

By the end of this lesson, you will be able to:

- Explain the **4-layer TCP/IP protocol stack** (Link, Internet, Transport, Application) and trace **encapsulation** and **decapsulation** as data crosses the network.
- Trace the **TCP three-way handshake** (`SYN`, `SYN-ACK`, `ACK`) and **four-way teardown** (`FIN`, `ACK`, `TIME_WAIT`), and explain why `SYN` latency matters on high-RTT links.
- Distinguish **flow control** (protecting a slow receiver via `rwnd`) from **congestion control** (protecting shared network routers via `cwnd` and slow start).
- Explain why TCP is a **byte stream** rather than a message-oriented protocol, why **head-of-line (HoL) blocking** occurs, and how **Nagle's algorithm** interacts with delayed ACKs.
- Contrast **TCP** and **UDP** engineering trade-offs, and run a local Node.js lab proving TCP stream coalescing, length-prefixed framing, and UDP datagram boundaries.

---

## The Engineering Problem: The Physical Network Is Unreliable

Beneath your application code, the global internet is a best-effort packet-switched network. Routers along the path between a user's laptop and your backend server make **zero guarantees**:
- Packets can be **dropped** silently when a router's queue overflows.
- Packets can arrive **out of order** because two packets took different physical fiber paths.
- Packets can be **duplicated** or **corrupted** by electrical noise on a wireless link.
- A fast server can blast data at 10 Gbps at a phone on a 5 Mbps cellular connection, overwhelming the phone's receive buffer.

Writing reliability, ordering, flow control, and congestion avoidance from scratch inside every backend application would be catastrophic. Instead, networking separates responsibilities into clean **protocol layers**, and the **Transport Layer**—specifically **TCP** and **UDP**—provides two sharply different abstractions over IP's unreliable packets.

---

## The 4-Layer TCP/IP Stack and Encapsulation

The internet architecture is organized into four layers. Each layer communicates logically with its peer layer on the remote machine while wrapping (encapsulating) the layer above it with its own header:

```mermaid
flowchart TD
    subgraph Sender["Sender Host (Encapsulation Downward)"]
        A1["4. Application Layer (HTTP / PostgreSQL / Redis Bytes)"]
        T1["3. Transport Layer (+ TCP or UDP Header: Ports, Seq/Ack)"]
        I1["2. Internet Layer (+ IP Header: Src IP, Dst IP, TTL)"]
        L1["1. Link Layer (+ Ethernet / Wi-Fi Frame Header & Trailer)"]
        A1 --> T1 --> I1 --> L1
    end

    L1 -->|"Physical Signals Over Wire / Fiber / Radio"| L2

    subgraph Receiver["Receiver Host (Decapsulation Upward)"]
        L2["1. Link Layer (Verify Frame Checksum, Strip Frame)"]
        I2["2. Internet Layer (Verify Dst IP, Strip IP Header)"]
        T2["3. Transport Layer (Reorder / Demux by Port, Strip TCP/UDP)"]
        A2["4. Application Layer (Deliver Bytes to Socket fd)"]
        L2 --> I2 --> T2 --> A2
    end
```

1. **Link Layer (Layer 2 — Ethernet, Wi-Fi)**: Moves frames across a single physical hop (for example, your laptop to your Wi-Fi router) using MAC addresses. Most Ethernet links enforce a **Maximum Transmission Unit (MTU)** of **1,500 bytes** per frame.
2. **Internet Layer (Layer 3 — IPv4 / IPv6)**: Routes packets across multiple hops from source IP to destination IP. IP is intentionally **stateless and unreliable**: if a router queue is full, it simply drops the packet.
3. **Transport Layer (Layer 4 — TCP / UDP)**: Provides end-to-end communication between *processes* using port numbers. **TCP** adds connection state, reliability, ordering, flow control, and congestion control. **UDP** adds almost nothing beyond ports and a checksum.
4. **Application Layer (Layer 7 — HTTP, TLS, DNS, PostgreSQL wire protocol)**: Defines the actual semantics of messages exchanged by your programs.

*(You may occasionally hear engineers reference the older 7-layer OSI model—specifically saying "L4 load balancer" for TCP/UDP and "L7 load balancer" for HTTP. Those layer numbers come from OSI, while practical internet engineering uses the 4-layer TCP/IP stack.)*

---

## TCP Internals: Turning Unreliable Packets Into a Reliable Byte Stream

::::visualization{id="trace-tcp-retransmission" kind="network" title="TCP handshake, loss, retransmission, and reassembly"}
::::

**TCP (Transmission Control Protocol)** gives your backend code a remarkably clean illusion: an ordered, lossless, bidirectional **stream of bytes** between two sockets. Under the hood, the OS kernel works hard to uphold that illusion.

### 1. The Three-Way Handshake and Connection Teardown

Before a single byte of HTTP can travel over TCP, both endpoints must synchronize their initial sequence numbers and agree on parameters (such as Maximum Segment Size, or MSS, typically `1460` bytes on a 1500-byte MTU link after subtracting 20-byte IP and 20-byte TCP headers).

```mermaid
sequenceDiagram
    participant C as Client Kernel
    participant S as Server Kernel

    Note over C,S: Three-Way Handshake (1 RTT before app data)
    C->>S: SYN (seq = 1000)
    S->>C: SYN-ACK (seq = 5000, ack = 1001)
    C->>S: ACK (seq = 1001, ack = 5001)
    Note over C,S: Connection ESTABLISHED (Bidirectional Byte Stream)
    C->>S: PSH/ACK (App Data: 200 bytes, seq=1001..1200)
    S->>C: ACK (ack = 1201)
    Note over C,S: Graceful Four-Way Teardown
    C->>S: FIN (Client done sending)
    S->>C: ACK
    S->>C: FIN (Server done sending)
    C->>S: ACK (Client enters TIME_WAIT)
```

Notice two direct performance and operational consequences:
- **1 RTT handshake cost**: If the client is in Sydney and your server is in Frankfurt (Round-Trip Time = 250 ms), opening a fresh TCP connection costs 250 ms *before* TLS or HTTP even starts. That is why backends reuse TCP connections via **HTTP Keep-Alive** and **database connection pools**.
- **`TIME_WAIT` and `RST`**: Whoever sends the first `FIN` (active close) enters `TIME_WAIT` for roughly 60 seconds (`2 * MSL`) so delayed duplicate packets from the old connection cannot corrupt a brand-new connection reusing the same 5-tuple. If a process crashes or explicitly aborts a connection, the kernel sends a **`RST` (Reset)** packet instead of `FIN`, immediately tearing down the socket (which shows up in your app as `ECONNRESET`).

### 2. Sequence Numbers, ACKs, and Retransmission

Every byte sent over TCP has a 32-bit **sequence number**. When the receiver receives bytes `1001..1460` in order, it sends back an **ACK** (`ack = 1461`) meaning "I have safely received every byte up to 1460; send me byte 1461 next."

If a segment is lost in transit:
- Either the sender receives **3 duplicate ACKs** (triggering **Fast Retransmit** without waiting), or
- The sender's **Retransmission Timeout (RTO)** timer expires, and the sender retransmits the missing segment.

### 3. Flow Control vs. Congestion Control

Backend engineers frequently confuse these two distinct TCP rate-limiting mechanisms:

- **Flow Control (Protecting the Receiver)**: Every TCP header carries a **Receive Window (`rwnd`)** advertising how many free bytes remain in the receiver's kernel socket buffer. If your Node.js server stops reading from a socket because it is busy writing to disk, the kernel's receive buffer fills up, `rwnd` shrinks to `0`, and TCP automatically pauses the sender. This is kernel-level **backpressure**.
- **Congestion Control (Protecting the Network)**: Even if the receiver has megabytes of free buffer space, an intermediate router on the internet might be saturated. The sender maintains an internal **Congestion Window (`cwnd`)** limiting how many unacknowledged bytes can be in flight at once.
  - A new TCP connection begins in **Slow Start** with a small initial `cwnd` (typically 10 segments, ~14 KB) and doubles `cwnd` each RTT until packet loss or latency growth signals congestion.
  - Under classic loss-based algorithms (like **AIMD / CUBIC**), packet loss cuts `cwnd` sharply and grows it linearly afterward. Modern algorithms like **BBR** estimate bottleneck bandwidth and minimum RTT directly to avoid filling router queues (**bufferbloat**).
  - *Practical takeaway*: A brand-new TCP connection cannot immediately transfer a 1 MB response at full speed; it takes several round-trips to ramp up `cwnd`. Reusing warm pooled connections avoids paying Slow Start on every API call!

### 4. Head-of-Line (HoL) Blocking and Nagle's Algorithm

Because TCP guarantees **strict in-order byte delivery**, it introduces **Head-of-Line (HoL) blocking**: if Packet 2 is lost while Packets 3, 4, and 5 arrive safely, the receiver's kernel *must buffer* Packets 3, 4, and 5 and withhold them from your application until Packet 2 is retransmitted and arrives. Even if Packet 3 belongs to an independent multiplexed stream (as in HTTP/2), TCP stalls everything behind the single missing packet.

Another subtle TCP interaction is **Nagle's Algorithm + Delayed ACK**:
- **Nagle's algorithm** tries to save bandwidth by holding back tiny outgoing `write()` calls (like 20-byte headers) until previous unacknowledged data is ACKed or a full MSS segment accumulates.
- **Delayed ACK** on the receiver waits ~40 ms before sending a standalone ACK, hoping to piggyback it on a response packet.
- If a sender makes two small consecutive `write()` calls (for instance, headers then body) with Nagle enabled against a Delayed ACK receiver, *every request can mysteriously stall by 40 ms*! For interactive low-latency APIs, Node.js and modern servers disable Nagle via the **`TCP_NODELAY`** socket option (`socket.setNoDelay(true)`).

---

## TCP Is a Byte Stream, Not a Message Protocol

This is the single biggest bug programmers make when writing raw TCP code for the first time.

Suppose a client runs:

```js
// Conceptual illustration: three separate write() calls on a TCP socket
socket.write('{"event":"login"}');
socket.write('{"event":"upload"}');
socket.write('{"event":"logout"}');
```

You might expect the server's `socket.on('data', chunk => ...)` handler to fire **three times**, once per JSON object. **TCP makes zero such promise!** Depending on kernel buffers, MTU sizes, and timing, the server may receive:
- All three JSON objects glued together in **1 single chunk** (`{"event":"login"}{"event":"upload"}{"event":"logout"}`), causing `JSON.parse()` to crash; OR
- **5 arbitrary chunks**, slicing right through the middle of `"upl"` and `"oad"`.

To send discrete messages over TCP, the **Application Layer** must implement **framing**—a deterministic rule for knowing where one message ends and the next begins:
1. **Delimiter-based framing**: End each message with a marker such as `\n` (NDJSON / Redis RESP) or `\r\n\r\n` (HTTP headers).
2. **Length-prefixed framing**: Prepend each message with a fixed-size integer header (for example, a 4-byte unsigned big-endian integer) stating the exact byte length of the payload that follows (used by PostgreSQL's wire protocol, gRPC/HTTP/2 frames, and Kafka).

---

## UDP: Unreliable, Fast, Message-Oriented Datagrams

The next trace makes one limitation visible: UDP itself does not retry a lost datagram. If an application needs delivery guarantees, it must define them above UDP.

::::visualization{id="trace-udp-loss" kind="network" title="A UDP datagram can disappear without transport retry"}
::::

**UDP (User Datagram Protocol)** strips transport down to the bare minimum: an **8-byte header** containing only Source Port, Destination Port, Length, and Checksum (compared to TCP's 20–60 byte header).

| Property | TCP | UDP |
| :--- | :--- | :--- |
| **Connection setup** | 3-way handshake (1 RTT) | Connectionless (0 RTT; send immediately) |
| **Data abstraction** | Continuous byte stream (requires app framing) | Discrete datagrams (message boundaries preserved) |
| **Reliability & ordering** | Guaranteed in-order delivery via retries | Best-effort: packets may drop, reorder, or duplicate |
| **Flow & congestion control** | Built into OS kernel | None (must be built in user space if needed) |
| **Head-of-line blocking** | Yes (strict stream order) | No (each datagram is independent) |
| **Typical backend uses** | HTTP/1.1, HTTP/2, PostgreSQL, Redis, SSH | DNS queries, live video/voice (WebRTC), metrics (StatsD), **QUIC / HTTP/3** |

Notice that last item: **QUIC** (the transport under **HTTP/3**) runs on top of **UDP**! Why? Because OS kernels move slowly and TCP's Head-of-Line blocking is baked into its protocol design. By running over UDP, QUIC implements its own modern congestion control, built-in TLS 1.3 encryption, and **independent multiplexed streams** in user space—so losing a packet on Stream A never blocks Stream B.

---

## Executable Local Experiment: Proving TCP Stream Coalescing, Length-Prefixed Framing, and UDP Datagrams

**Optional early experiment.** The conceptual packet-loss and datagram traces are the required learning path here. The executable lab uses Node.js transport APIs before those receive a focused introduction; if Node.js is new to you, defer implementation until after [JavaScript and TypeScript Transition Guide for Programmers](/lesson/js-ts-for-programmers) and [Node.js Runtime, Event Loop, and Concurrency Model](/lesson/nodejs-runtime-event-loop).

Let's prove both transport models live on your machine using **Node.js 24 built-ins only** (`node:net` and `node:dgram`).

This script runs three self-contained local demonstrations:
1. **Part 1 — Raw TCP Coalescing**: Sends 3 separate JSON strings via 3 `client.write()` calls without framing and shows how the server receives them coalesced into fewer `data` chunks (breaking naive `JSON.parse()`).
2. **Part 2 — TCP Length-Prefixed Framing**: Wraps each message with a 4-byte `UInt32BE` length header and uses a streaming frame decoder on the server—recovering all 3 messages reliably even when coalesced or split into tiny 7-byte fragments!
3. **Part 3 — UDP Datagrams**: Sends 3 separate UDP packets via `node:dgram` and shows that the receiver gets exactly 3 distinct datagram events preserving message boundaries with zero handshake.

Save this file as `tcp-framing-and-udp-lab.mjs`:

**Assembly guide for `tcp-framing-and-udp-lab.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Share identical messages between a stream socket and a datagram socket.**

```js part=build-protocol-layers-tcp-udp-tcp-framing-and-udp-lab-mjs
// Filename: tcp-framing-and-udp-lab.mjs
// Dependencies: Node.js 24 built-ins only
import net from 'node:net';
import dgram from 'node:dgram';

const MESSAGES = [
  JSON.stringify({ id: 1, action: 'doc.create' }),
  JSON.stringify({ id: 2, action: 'doc.upload' }),
  JSON.stringify({ id: 3, action: 'doc.index' }),
];
```

The array records application intent. Count its elements and compare that count separately with write calls, receive events and decoded records.

**2 · Send adjacent JSON strings without a delimiter as the control experiment.**

```js part=build-protocol-layers-tcp-udp-tcp-framing-and-udp-lab-mjs
// ============================================================================
// PART 1: Unframed TCP — observing byte-stream coalescing
// ============================================================================
console.log('[Part 1: Raw TCP Without Framing]');
await new Promise((resolve) => {
  const chunksReceived = [];
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => chunksReceived.push(chunk.toString('utf8')));
    socket.on('end', () => {
      console.log(`  Client called write() : ${MESSAGES.length} times`);
      console.log(`  Server got data events: ${chunksReceived.length}`);
      chunksReceived.forEach((c, idx) => console.log(`    chunk[${idx}]: ${c}`));
      server.close(resolve);
    });
  });

  server.listen(0, '127.0.0.1', () => {
    const client = net.createConnection({ host: '127.0.0.1', port: server.address().port }, () => {
      for (const msg of MESSAGES) {
        client.write(msg);
      }
      client.end();
    });
  });
});
```

TCP preserves byte order. The number of callbacks depends on buffering. Even if you see three chunks once, repeat the run before treating a callback as a boundary.

::::exercise{id="build-protocol-layers-tcp-udp-tcp-framing-and-udp-lab-mjs-3" type="your-turn" title="Encode a portable length prefix"}

Continue `tcp-framing-and-udp-lab.mjs` at the current insertion point. Introduce part two and implement encodeFrame(text). Return a single Buffer holding an unsigned four-byte big-endian byte count followed by the UTF-8 payload.

:::hint
Encode text before measuring its length.
:::

:::hint
Use Buffer.alloc(4), writeUInt32BE at offset zero, then Buffer.concat.
:::

:::solution
```js part=build-protocol-layers-tcp-udp-tcp-framing-and-udp-lab-mjs
// ============================================================================
// PART 2: TCP With 4-Byte Length-Prefixed Framing (handles coalescing & splitting)
// ============================================================================
console.log('\n[Part 2: TCP With 4-Byte Length-Prefixed Framing]');

function encodeFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}
```

The reader and writer must agree on byte order and exclude the header from the count. Check encodeFrame('é').toString('hex') against 00000002c3a9. A JavaScript character count would truncate this record.
:::
::::

**4 · Keep an incomplete suffix for each connection and consume every full frame.**

```js part=build-protocol-layers-tcp-udp-tcp-framing-and-udp-lab-mjs
await new Promise((resolve) => {
  const decodedMessages = [];
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      // Loop because one chunk may contain multiple complete frames!
      while (buffer.length >= 4) {
        const frameLen = buffer.readUInt32BE(0);
        if (buffer.length < 4 + frameLen) break; // Wait for remaining bytes
        const payload = buffer.subarray(4, 4 + frameLen).toString('utf8');
        decodedMessages.push(JSON.parse(payload));
        buffer = buffer.subarray(4 + frameLen);
      }
    });
```

Trace a header split after two bytes. The loop waits for four before reading a length and leaves partial payloads intact. Real peers need a length limit, malformed JSON handling and a check for trailing bytes at EOF.

**5 · Stress the decoder with writes that cross record boundaries.**

```js part=build-protocol-layers-tcp-udp-tcp-framing-and-udp-lab-mjs
    socket.on('end', () => {
      console.log(`  Decoded ${decodedMessages.length} exact JSON messages despite adversarial 7-byte slicing:`);
      for (const obj of decodedMessages) {
        console.log(`    id=${obj.id}, action=${obj.action}`);
      }
      server.close(resolve);
    });
  });

  server.listen(0, '127.0.0.1', () => {
    const client = net.createConnection({ host: '127.0.0.1', port: server.address().port }, () => {
      // Combine all 3 framed messages, then intentionally slice into arbitrary 7-byte network chunks!
      const wireBytes = Buffer.concat(MESSAGES.map(encodeFrame));
      for (let offset = 0; offset < wireBytes.length; offset += 7) {
        client.write(wireBytes.subarray(offset, offset + 7));
      }
      client.end();
    });
  });
});
```

Seven-byte writes change the sender’s segmentation, with no guarantee of matching receive events. Check that all IDs decode in order and that the server closes after the client ends.

**6 · Collect UDP datagrams individually and release both sockets after the expected count.**

```js part=build-protocol-layers-tcp-udp-tcp-framing-and-udp-lab-mjs
// ============================================================================
// PART 3: UDP — message boundaries preserved without handshake
// ============================================================================
console.log('\n[Part 3: UDP Datagram Boundaries (node:dgram)]');
await new Promise((resolve) => {
  const receiver = dgram.createSocket('udp4');
  const sender = dgram.createSocket('udp4');
  const received = [];

  receiver.on('message', (msg, rinfo) => {
    received.push({ text: msg.toString('utf8'), bytes: msg.length, fromPort: rinfo.port });
    if (received.length === MESSAGES.length) {
      console.log(`  Received ${received.length} distinct datagrams:`);
      received.forEach((d, idx) => {
        console.log(`    datagram[${idx}] (${d.bytes}B from :${d.fromPort}): ${d.text}`);
      });
      sender.close();
      receiver.close(resolve);
    }
  });
```

Each message event describes a single datagram. Packet loss can leave this small loopback example waiting forever. Stop it with Ctrl+C if necessary. A robust receiver needs a deadline.

::::exercise{id="build-protocol-layers-tcp-udp-tcp-framing-and-udp-lab-mjs-7" type="your-turn" title="Preserve message boundaries at the sender"}

Continue `tcp-framing-and-udp-lab.mjs` at the current insertion point. Bind receiver to an ephemeral IPv4 loopback port. Send every entry of MESSAGES as its own UTF-8 datagram using sender. Finish the enclosing promise setup.

:::hint
The address becomes available inside the bind callback.
:::

:::hint
Use sender.send(buffer, port, host) once per message. The receiver already owns completion.
:::

:::solution
```js part=build-protocol-layers-tcp-udp-tcp-framing-and-udp-lab-mjs
  receiver.bind(0, '127.0.0.1', () => {
    const { port } = receiver.address();
    for (const msg of MESSAGES) {
      sender.send(Buffer.from(msg, 'utf8'), port, '127.0.0.1');
    }
  });
});
```

Compare the printed lengths with Buffer.byteLength for each string. Joining before sending would produce a single datagram and leave the count short. No ordering or delivery guarantee follows from a successful local run.
:::
::::

::::complete-implementation{id="build-protocol-layers-tcp-udp-tcp-framing-and-udp-lab-mjs" file="tcp-framing-and-udp-lab.mjs" title="tcp-framing-and-udp-lab.mjs" assembled="true"}
```js
// Filename: tcp-framing-and-udp-lab.mjs
// Dependencies: Node.js 24 built-ins only
import net from 'node:net';
import dgram from 'node:dgram';

const MESSAGES = [
  JSON.stringify({ id: 1, action: 'doc.create' }),
  JSON.stringify({ id: 2, action: 'doc.upload' }),
  JSON.stringify({ id: 3, action: 'doc.index' }),
];
// ============================================================================
// PART 1: Unframed TCP — observing byte-stream coalescing
// ============================================================================
console.log('[Part 1: Raw TCP Without Framing]');
await new Promise((resolve) => {
  const chunksReceived = [];
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => chunksReceived.push(chunk.toString('utf8')));
    socket.on('end', () => {
      console.log(`  Client called write() : ${MESSAGES.length} times`);
      console.log(`  Server got data events: ${chunksReceived.length}`);
      chunksReceived.forEach((c, idx) => console.log(`    chunk[${idx}]: ${c}`));
      server.close(resolve);
    });
  });

  server.listen(0, '127.0.0.1', () => {
    const client = net.createConnection({ host: '127.0.0.1', port: server.address().port }, () => {
      for (const msg of MESSAGES) {
        client.write(msg);
      }
      client.end();
    });
  });
});
// ============================================================================
// PART 2: TCP With 4-Byte Length-Prefixed Framing (handles coalescing & splitting)
// ============================================================================
console.log('\n[Part 2: TCP With 4-Byte Length-Prefixed Framing]');

function encodeFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}
await new Promise((resolve) => {
  const decodedMessages = [];
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      // Loop because one chunk may contain multiple complete frames!
      while (buffer.length >= 4) {
        const frameLen = buffer.readUInt32BE(0);
        if (buffer.length < 4 + frameLen) break; // Wait for remaining bytes
        const payload = buffer.subarray(4, 4 + frameLen).toString('utf8');
        decodedMessages.push(JSON.parse(payload));
        buffer = buffer.subarray(4 + frameLen);
      }
    });
    socket.on('end', () => {
      console.log(`  Decoded ${decodedMessages.length} exact JSON messages despite adversarial 7-byte slicing:`);
      for (const obj of decodedMessages) {
        console.log(`    id=${obj.id}, action=${obj.action}`);
      }
      server.close(resolve);
    });
  });

  server.listen(0, '127.0.0.1', () => {
    const client = net.createConnection({ host: '127.0.0.1', port: server.address().port }, () => {
      // Combine all 3 framed messages, then intentionally slice into arbitrary 7-byte network chunks!
      const wireBytes = Buffer.concat(MESSAGES.map(encodeFrame));
      for (let offset = 0; offset < wireBytes.length; offset += 7) {
        client.write(wireBytes.subarray(offset, offset + 7));
      }
      client.end();
    });
  });
});
// ============================================================================
// PART 3: UDP — message boundaries preserved without handshake
// ============================================================================
console.log('\n[Part 3: UDP Datagram Boundaries (node:dgram)]');
await new Promise((resolve) => {
  const receiver = dgram.createSocket('udp4');
  const sender = dgram.createSocket('udp4');
  const received = [];

  receiver.on('message', (msg, rinfo) => {
    received.push({ text: msg.toString('utf8'), bytes: msg.length, fromPort: rinfo.port });
    if (received.length === MESSAGES.length) {
      console.log(`  Received ${received.length} distinct datagrams:`);
      received.forEach((d, idx) => {
        console.log(`    datagram[${idx}] (${d.bytes}B from :${d.fromPort}): ${d.text}`);
      });
      sender.close();
      receiver.close(resolve);
    }
  });
  receiver.bind(0, '127.0.0.1', () => {
    const { port } = receiver.address();
    for (const msg of MESSAGES) {
      sender.send(Buffer.from(msg, 'utf8'), port, '127.0.0.1');
    }
  });
});
```
::::

Run the experiment:

```bash
node tcp-framing-and-udp-lab.mjs
```

Expected output:

```text
[Part 1: Raw TCP Without Framing]
  Client called write() : 3 times
  Server got data events: 1
    chunk[0]: {"id":1,"action":"doc.create"}{"id":2,"action":"doc.upload"}{"id":3,"action":"doc.index"}

[Part 2: TCP With 4-Byte Length-Prefixed Framing]
  Decoded 3 exact JSON messages despite adversarial 7-byte slicing:
    id=1, action=doc.create
    id=2, action=doc.upload
    id=3, action=doc.index

[Part 3: UDP Datagram Boundaries (node:dgram)]
  Received 3 distinct datagrams:
    datagram[0] (30B from :51420): {"id":1,"action":"doc.create"}
    datagram[1] (30B from :51420): {"id":2,"action":"doc.upload"}
    datagram[2] (29B from :51420): {"id":3,"action":"doc.index"}
```

### Technical Analysis of the Output

- In **Part 1**, three `client.write()` calls coalesced into a single `data` event containing all three JSON objects mashed together. Any server assuming "one `data` event = one request" fails under real network load.
- In **Part 2**, even though we adversarially sliced the bytes into awkward 7-byte chunks (cutting right through both the 4-byte length prefix and the JSON keys), the `while (buffer.length >= 4)` framing state machine reconstructed all three messages cleanly.
- In **Part 3**, UDP needed no `connect()` or handshake and delivered each `sender.send()` call as an individual `message` event with its exact byte length preserved—though on the public internet, any of those datagrams could be dropped or reordered.

---

## Common Mistakes and Production Failure Scenarios

1. **Assuming `socket.on('data')` Delivers One Complete Message**: As Part 1 proved, TCP splits and coalesces writes freely. Always use an explicit application framing protocol (HTTP, length-prefixing, or delimiter parsing) and enforce a **maximum frame size** so a malicious client sending a header claiming a 4 GB payload cannot exhaust server RAM!
2. **Opening a New TCP Connection Per Request**: On a 100 ms RTT link, opening a fresh TCP connection for each database query or upstream API call wastes 100 ms on the 3-way handshake, triggers Slow Start, and leaves thousands of sockets stuck in `TIME_WAIT`. Always use persistent connections and connection pooling.
3. **Leaving Socket Timeouts Disabled**: If a remote peer's power cable is pulled mid-connection (a **half-open** TCP connection), no `FIN` or `RST` packet is ever sent! Without an application read timeout or TCP keepalives, your backend can sit waiting on that dead socket forever.
4. **Choosing UDP Without Understanding Its Hidden Cost**: Teams sometimes pick UDP thinking "it's faster than TCP," only to realize they actually need reliability, ordering, and congestion control—forcing them to buggy-reimplement half of TCP in application code. Unless you are using a proven protocol like QUIC/HTTP/3, DNS, or real-time media where stale packets are better dropped than retransmitted, stick to TCP.

---

## Exercises and Knowledge Checks

1. **Flow Control vs. Congestion Control**: Your backend uploads a 100 MB file to a storage node over a gigabit LAN. The storage node's disk is momentarily saturated, so its application process stops calling `read()` on the socket. Which TCP mechanism pauses the sender—`rwnd` (flow control) or `cwnd` (congestion control)—and why?
2. **Add a Maximum Frame Size Guard**: In Part 2 of `tcp-framing-and-udp-lab.mjs`, what happens if an attacker sends 4 bytes representing `frameLen = 2_000_000_000` (2 GB) and keeps streaming garbage? Add a `MAX_FRAME_BYTES = 1024` check inside the decoder that destroys the socket (`socket.destroy()`) if `frameLen > MAX_FRAME_BYTES`.
3. **RTT Calculation**: A client on a 60 ms RTT network opens a brand-new plain TCP connection and sends a small 300-byte request to a server that takes 5 ms to compute a 300-byte response. What is the minimum total elapsed time from the client sending `SYN` to receiving the response?

---

## Summary and Next Steps

The **TCP/IP stack** layers Link, Internet, Transport, and Application protocols via encapsulation. **TCP** provides a reliable, ordered byte stream via handshakes, ACKs, retransmissions, flow control (`rwnd`), and congestion control (`cwnd`), at the cost of handshake RTT, Slow Start, and Head-of-Line blocking. **UDP** trades reliability for 0-RTT message-oriented datagrams, powering DNS, real-time media, and modern QUIC.

With TCP's byte stream mastered, we are ready to dissect the application-layer protocol that powers almost every backend API—**HTTP**—along with the cryptography (**TLS**) that secures it on the wire in [HTTP, HTTPS, TLS, and the End-to-End Request Lifecycle](/lesson/http-https-tls).

---

## References and Further Reading

- [Stanford CS144: Computer Networking](https://cs144.github.io/)
- [RFC 9293: Transmission Control Protocol (TCP)](https://datatracker.ietf.org/doc/html/rfc9293)
- [RFC 9000: QUIC: A UDP-Based Multiplexed and Secure Transport](https://datatracker.ietf.org/doc/html/rfc9000)
