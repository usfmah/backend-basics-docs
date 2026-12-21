## Prerequisites and Learning Objectives

This lesson builds on [Binary Data, Character Encodings, Buffers, and Magic Bytes](/lesson/binary-data-buffers-encodings), [Processes, Threads, and CPU-Bound vs I/O-Bound Work](/lesson/processes-threads-io), and [Node.js Internals, V8, libuv, and the Event Loop](/lesson/nodejs-runtime-event-loop). Having mastered how raw bytes behave in memory, we now examine how to move megabytes or gigabytes of bytes through a backend server without exhausting RAM.

By the end of this lesson, you will be able to:

- Explain why buffering whole file uploads in memory (`fs.readFile` / `Buffer.concat`) causes Out-Of-Memory (OOM) crashes under concurrent load.
- Use Node.js `Readable`, `Writable`, and `Transform` streams to process unbounded or large byte flows in constant memory ($O(1)$ RAM).
- Trace **backpressure** mechanics via `highWaterMark`, `.write()` boolean return values, `.pause()`, and the `'drain'` event.
- Compose multi-stage byte pipelines safely using `stream/promises` `pipeline()`, ensuring automatic cleanup of file descriptors and sockets on error or client abort.
- Dissect the exact wire format of `multipart/form-data` HTTP requests (boundary delimiters, part headers, CRLF framing) and explain why streaming multipart parsers beat whole-body buffering.

---

## The Engineering Problem: The 50-Concurrent-Uploads OOM Crash

Imagine your NestJS API runs inside a container with a **512 MB** memory limit and accepts up to **50 MB** document uploads. A developer writes a straightforward upload handler:

```ts
// DANGEROUS: buffers entire upload in RAM before writing to storage
const chunks: Buffer[] = [];
for await (const chunk of req) {
  chunks.push(chunk);
}
const fullFile = Buffer.concat(chunks); // Allocates another 50 MB copy!
await storage.put(key, fullFile);
```

During local testing with a single `curl` command, the endpoint succeeds in 200 milliseconds. Peak memory rises from 60 MB to 160 MB (50 MB in `chunks` plus 50 MB in `Buffer.concat`). Everything looks healthy.

Then you launch to production. Ten enterprise users click "Upload" at the same second:

- 10 concurrent uploads × (50 MB in `chunks` + 50 MB in `Buffer.concat`) = **1,000 MB of buffer allocations**.
- At 512 MB RSS, the Linux kernel's **OOM Killer** sends `SIGKILL` to your Node.js process immediately.
- Every in-flight HTTP request across *all* tenants drops mid-flight with `ECONNRESET`.
- Even worse, an attacker can deliberately open 15 slow uploads at 10 KB/sec each, holding 500 MB of memory hostage for minutes (a **Slowloris-style memory exhaustion attack**).

You cannot solve this by simply buying larger RAM instances—a server should handle 100 concurrent 100 MB uploads in **constant memory** (a few megabytes total), regardless of file size. That is the exact problem **streams** and **backpressure** exist to solve.

---

## Streams and Constant-Memory Processing

Instead of waiting for all $N$ bytes to arrive before starting work, a **stream** processes data incrementally in small fixed-size chunks (typically **16 KB to 64 KB**). As soon as chunk 1 arrives from the client's TCP socket, the server hashes it, validates its magic bytes, and forwards it to disk or object storage—allowing chunk 1's buffer to be freed before chunk 2 even arrives.

Node.js provides four core stream abstractions in `node:stream`:

1. **`Readable`**: A source of bytes or objects (an incoming HTTP `IncomingMessage`, `fs.createReadStream()`, an S3 `GetObject` body).
2. **`Writable`**: A destination that consumes bytes (an HTTP `ServerResponse`, `fs.createWriteStream()`, a cryptographic `crypto.createHash('sha256')`).
3. **`Duplex`**: Both readable and writable independently (a TCP `net.Socket`).
4. **`Transform`**: A `Duplex` stream whose output is computed from its input (gzip compression `zlib.createGzip()`, encryption, size-limiting counters, or on-the-fly magic-byte inspectors).

---

## Backpressure: What Happens When the Producer Is Faster Than the Consumer?

Streaming alone is not enough if a fast producer overwhelms a slow consumer.

Suppose your server reads a 2 GB file from a fast NVMe SSD at **1,500 MB/s** (`Readable`) and sends it over a client's mobile connection at **5 MB/s** (`Writable`). If the `Readable` keeps pushing 64 KB chunks at 1,500 MB/s without waiting for the socket to send them:

- The `Writable` stream queues every unsent chunk in its internal RAM buffer (`writableBuffer`).
- Within 1 second, ~1.5 GB of queued chunks sit in RAM—and the process dies with OOM even though you "used streams"!

**Backpressure** is the flow-control feedback loop that slows a fast producer down to match the exact speed of the slowest downstream consumer.

```mermaid
sequenceDiagram
    participant R as "Readable (Fast Source)"
    participant T as "Transform (Hash + Size Guard)"
    participant W as "Writable (Slow Sink, highWaterMark=16KB)"

    R->>T: "chunk 1 (16 KB)"
    T->>W: "write(chunk 1) -> returns true (buffer < highWaterMark)"
    R->>T: "chunk 2 (16 KB)"
    T->>W: "write(chunk 2) -> returns false (buffer >= highWaterMark)"
    Note over R,W: "Backpressure signal! Pipeline pauses Readable immediately"
    W-->>W: "Flushes bytes to slow disk / TCP socket"
    W-->>T: "Emits 'drain' event when buffer empties"
    T-->>R: "Resumes Readable for chunk 3"
```

### Inside `highWaterMark`, `.write()`, and `'drain'`

Every Node.js stream maintains an internal buffer with a configurable threshold called **`highWaterMark`** (default: **16 KB** for general streams, **64 KB** for `fs.createReadStream()`):

1. When you call `const ok = writable.write(chunk)`, the stream appends `chunk` to its internal buffer and returns a boolean:
   - `true`: The internal buffer size is still **below** `highWaterMark`. Keep sending.
   - `false`: The internal buffer has reached or exceeded `highWaterMark`. **Stop writing!** Note that `chunk` was *not* dropped—it is buffered—but continuing to ignore `false` will grow memory without bound.
2. When the producer sees `false`, it pauses reading (`readable.pause()`) and waits for the `writable` to flush queued bytes to the OS kernel.
3. Once the internal buffer drains below `highWaterMark`, `writable` emits the **`'drain'`** event, signaling the producer to call `readable.resume()`.

Crucially, backpressure propagates all the way down to the TCP layer! When Node.js pauses reading from an incoming HTTP request socket, the OS kernel's TCP receive buffer fills up, causing TCP to advertise a **zero receive window (`Win=0`)** to the client. The client's OS automatically pauses transmitting packets until your backend catches up. Memory stays flat end-to-end.

---

## Why `pipeline()` Beats `.pipe()`

Older Node.js tutorials connect streams using `source.pipe(transform).pipe(dest)`. Never use raw `.pipe()` in production backend services for two critical reasons:

1. **Errors do not propagate**: If `dest` emits an `'error'` (for example, `ENOSPC: no space left on device` or client disconnect), `.pipe()` detaches `dest` but **does not destroy `source` or `transform`**. If `source` was an open file descriptor, it leaks until the process hits `EMFILE`!
2. **No Promise integration**: `.pipe()` returns the destination stream, forcing manual wiring of `'error'`, `'close'`, and `'finish'` listeners across every stage.

Always use **`pipeline()` from `'node:stream/promises'`**:

```ts
import { pipeline } from 'node:stream/promises';

await pipeline(
  readableSource,
  byteLimitTransform,
  magicByteTransform,
  writableDestination,
  { signal: abortController.signal }, // Optional timeout / client-disconnect cancellation
);
```

`pipeline()` automatically:
- Wires backpressure across every stage.
- Destroys *every* stream in the chain if *any* single stage throws, emits `'error'`, closes prematurely, or receives an `AbortSignal`.
- Resolves its Promise only when the final `Writable` has completely flushed (`'finish'`) and closed, or rejects with the root cause error.

---

## Anatomy of `multipart/form-data` on the Wire

When a browser `<form enctype="multipart/form-data">` or `curl -F "file=@report.pdf"` uploads a file alongside JSON/text form fields in a single HTTP request, HTTP cannot simply concatenate two bodies—the server wouldn't know where field 1 ends and the PDF begins.

**RFC 7578 (`multipart/form-data`)** solves this by picking a random ASCII **boundary** string that does not occur in the headers, declaring it in the HTTP `Content-Type` header, and delimiting each part with `--<boundary>` (and ending the entire body with `--<boundary>--`):

```http
POST /api/v1/workspaces/acme/upload HTTP/1.1
Host: 127.0.0.1:3000
Content-Type: multipart/form-data; boundary=----DocuFlowBoundary7MA4YWxk
Content-Length: 412

------DocuFlowBoundary7MA4YWxk\r\n
Content-Disposition: form-data; name="title"\r\n
\r\n
Q4 Architecture Review\r\n
------DocuFlowBoundary7MA4YWxk\r\n
Content-Disposition: form-data; name="file"; filename="review.pdf"\r\n
Content-Type: application/pdf\r\n
\r\n
%PDF-1.7\n...<raw binary bytes, zero Base64 expansion>...\r\n
------DocuFlowBoundary7MA4YWxk--\r\n
```

Look closely at the wire details:

1. **Zero Base64 overhead**: Unlike JSON, the bytes inside the `file` part are transmitted as **raw binary bytes**. A 10 MB PDF takes ~10 MB + ~200 bytes of framing headers.
2. **CRLF (`\r\n`) framing**: Every boundary line and part header is terminated by `\r\n`, with a blank line (`\r\n\r\n`) separating each part's headers from its payload.
3. **Why boundary scanning must be stateful**: Just like UTF-8 multi-byte characters, a boundary delimiter (`\r\n------DocuFlowBoundary7MA4YWxk`) can arrive **split across two TCP chunks** (`\r\n----` at the end of chunk 1 and `--DocuFlowBoundary7MA4YWxk` at the start of chunk 2). A real streaming multipart parser (such as `busboy`, which powers NestJS/Express `multer` under the hood) uses a Boyer-Moore-Horspool sliding window over incoming `Buffer` chunks, holding only the last `boundary.length` bytes at each chunk boundary and emitting each file part as its own backpressured `Readable` stream!

### Multipart Streaming Pitfall: Buffering vs. Streaming Middleware

Even when using multipart middleware like `multer`, choosing `memoryStorage()` reintroduces the exact OOM vulnerability we started with (it buffers every uploaded file into `file.buffer` in RAM). If your API proxies multipart uploads, you must enforce strict `limits: { fileSize, files, fields, fieldSize }` and stream directly to a temporary disk file or object storage—or better yet, skip proxying large bytes through your API server altogether using **presigned direct-to-S3 URLs**, which we design in [Presigned URLs, Direct-to-Storage Uploads, and S3 Multipart Uploads](/lesson/presigned-urls-multipart-s3).

---

## Executable Local Experiment: Streaming SHA-256 Hash, Size Guard, and Backpressure

Let's build and run a pure Node.js 24 experiment (`stream-pipeline-lab.mjs`) that:
1. Generates a **20 MB** synthetic PDF stream in memory on the fly (never holding 20 MB at once—only 64 KB chunks).
2. Pipes it through a custom `Transform` stream (`InspectAndBoundStream`) that simultaneously enforces a strict maximum byte size, checks the `%PDF-` magic bytes on the very first bytes without buffering the whole file, and computes a streaming SHA-256 digest.
3. Writes to a deliberately slow `Writable` sink (`highWaterMark: 16 * 1024`) to trigger real backpressure and observe how `rss` / `heapUsed` stays tiny and flat.
4. Proves that exceeding the byte limit immediately aborts the pipeline mid-stream before reading the remaining bytes.

Save as `stream-pipeline-lab.mjs`:

**Build `stream-pipeline-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 6 · stream-pipeline-lab.mjs.** Add this immediately after the preceding part in `stream-pipeline-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-streams-backpressure-multipart-0170
// stream-pipeline-lab.mjs
// Dependencies: Node.js 24 built-ins only
import { createHash } from 'node:crypto';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');

/**
 * Custom Transform stream that validates magic bytes, enforces a hard byte cap,
 * and computes a streaming SHA-256 digest in O(1) memory.
 */
class PdfGuardAndHashStream extends Transform {
  constructor(maxBytes) {
    super({ highWaterMark: 64 * 1024 });
    this.maxBytes = maxBytes;
    this.totalBytes = 0;
    this.headerBytes = Buffer.alloc(0);
    this.headerChecked = false;
    this.hash = createHash('sha256');
  }

  _transform(chunk, _encoding, callback) {
    this.totalBytes += chunk.length;

    // 1. Enforce strict byte cap BEFORE hashing or forwarding more bytes
    if (this.totalBytes > this.maxBytes) {
      callback(new Error(`PAYLOAD_TOO_LARGE: exceeded ${this.maxBytes} bytes`));
      return;
    }

```

**Check this part.** Dependencies: Node.js 24 built-ins only import { createHash } from 'node:crypto'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-streams-backpressure-multipart-0170-practice-1" type="testing-challenge" title="Verify the failure boundary in stream-pipeline-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `stream-pipeline-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 6 · 2. Accumulate only the first 5 bytes across arbitrary chunk boundaries.** Add this immediately after the preceding part in `stream-pipeline-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-streams-backpressure-multipart-0170
    // 2. Accumulate only the first 5 bytes across arbitrary chunk boundaries
    if (!this.headerChecked) {
      const needed = PDF_MAGIC.length - this.headerBytes.length;
      this.headerBytes = Buffer.concat([
        this.headerBytes,
        chunk.subarray(0, needed),
      ]);
      if (this.headerBytes.length === PDF_MAGIC.length) {
        if (!this.headerBytes.equals(PDF_MAGIC)) {
          callback(new Error('INVALID_MAGIC_BYTES: expected %PDF- header'));
          return;
        }
        this.headerChecked = true;
      }
    }

    // 3. Update SHA-256 incrementally and forward the chunk downstream
    this.hash.update(chunk);
    callback(null, chunk);
  }

  _flush(callback) {
    if (!this.headerChecked) {
      callback(new Error('INVALID_MAGIC_BYTES: file shorter than 5 bytes'));
      return;
    }
    this.digestHex = this.hash.digest('hex');
    callback();
  }
}

```

**Check this part.** 2. Accumulate only the first 5 bytes across arbitrary chunk boundaries if (!this.headerChecked) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 6 · * Generates a synthetic PDF byte stream of totalSize bytes in 64 KB chunks.** Add this immediately after the preceding part in `stream-pipeline-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-streams-backpressure-multipart-0170
/**
 * Generates a synthetic PDF byte stream of totalSize bytes in 64 KB chunks.
 */
function createSyntheticPdfSource(totalSize) {
  const header = Buffer.from('%PDF-1.7\n', 'ascii');
  const fillerChunk = Buffer.alloc(64 * 1024, 0x20); // 64 KB of spaces
  let emitted = 0;
  let chunksProduced = 0;

  const stream = new Readable({
    highWaterMark: 64 * 1024,
    read() {
      if (emitted >= totalSize) {
        this.push(null);
        return;
      }
      if (emitted === 0) {
        const first = header.subarray(0, Math.min(header.length, totalSize));
        emitted += first.length;
        chunksProduced += 1;
        this.push(first);
        return;
      }
      const remaining = totalSize - emitted;
      const next =
        remaining >= fillerChunk.length
          ? fillerChunk
          : fillerChunk.subarray(0, remaining);
      emitted += next.length;
      chunksProduced += 1;
      this.push(next);
```

**Check this part.** * Generates a synthetic PDF byte stream of totalSize bytes in 64 KB chunks. function createSyntheticPdfSource(totalSize) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 6 · return { stream, getChunksProduced: () => chunksProduced };.** Add this immediately after the preceding part in `stream-pipeline-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-streams-backpressure-multipart-0170
    },
  });

  return { stream, getChunksProduced: () => chunksProduced };
}

/**
 * Slow Writable sink with a 16 KB highWaterMark to demonstrate backpressure.
 */
function createSlowSink() {
  let receivedBytes = 0;
  let drainCycles = 0;

  const sink = new Writable({
    highWaterMark: 16 * 1024,
    write(chunk, _enc, callback) {
      receivedBytes += chunk.length;
      // Simulate brief async I/O latency every 2 MB so backpressure engages
      if (receivedBytes % (2 * 1024 * 1024) < chunk.length) {
        drainCycles += 1;
        setImmediate(callback);
      } else {
        callback();
      }
    },
  });

```

**Check this part.** return { stream, getChunksProduced: () => chunksProduced }; * Slow Writable sink with a 16 KB highWaterMark to demonstrate backpressure. Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-streams-backpressure-multipart-0170-practice-2" type="testing-challenge" title="Verify the failure boundary in stream-pipeline-lab.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `stream-pipeline-lab.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 5 of 6 · stats: () => ({ receivedBytes, drainCycles }),.** Add this immediately after the preceding part in `stream-pipeline-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-streams-backpressure-multipart-0170
  return {
    sink,
    stats: () => ({ receivedBytes, drainCycles }),
  };
}

// Run 1: Stream 20 MB with a 25 MB limit
console.log('--- Run 1: 20 MB Streaming PDF (Cap: 25 MB) ---');
const beforeMb = (process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2);
const source1 = createSyntheticPdfSource(20 * 1024 * 1024);
const guard1 = new PdfGuardAndHashStream(25 * 1024 * 1024);
const sink1 = createSlowSink();

await pipeline(source1.stream, guard1, sink1.sink);
const afterMb = (process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2);

console.log({
  totalBytes: guard1.totalBytes,
  sha256: guard1.digestHex,
  chunksProduced: source1.getChunksProduced(),
  heapBeforeMb: beforeMb,
  heapAfterMb: afterMb,
  sinkStats: sink1.stats(),
});

// Run 2: Stream 20 MB with a 1 MB limit — must abort immediately without reading all 20 MB
console.log('\n--- Run 2: 20 MB Stream Against 1 MB Cap (Early Abort) ---');
const source2 = createSyntheticPdfSource(20 * 1024 * 1024);
const guard2 = new PdfGuardAndHashStream(1 * 1024 * 1024);
const sink2 = createSlowSink();

```

**Check this part.** stats: () => ({ receivedBytes, drainCycles }), Run 1: Stream 20 MB with a 25 MB limit Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 6 · await pipeline(source2.stream, guard2, sink2.sink);.** Add this immediately after the preceding part in `stream-pipeline-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-streams-backpressure-multipart-0170
try {
  await pipeline(source2.stream, guard2, sink2.sink);
} catch (err) {
  console.log({
    abortedWith: err.message,
    chunksProducedBeforeAbort: source2.getChunksProduced(),
    maxPossibleChunksFor20MB: Math.ceil((20 * 1024 * 1024) / (64 * 1024)) + 1,
  });
}
```

**Check this part.** await pipeline(source2.stream, guard2, sink2.sink); abortedWith: err.message, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-streams-backpressure-multipart-0170" file="stream-pipeline-lab.mjs" title="Complete stream-pipeline-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// stream-pipeline-lab.mjs
// Dependencies: Node.js 24 built-ins only
import { createHash } from 'node:crypto';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');

/**
 * Custom Transform stream that validates magic bytes, enforces a hard byte cap,
 * and computes a streaming SHA-256 digest in O(1) memory.
 */
class PdfGuardAndHashStream extends Transform {
  constructor(maxBytes) {
    super({ highWaterMark: 64 * 1024 });
    this.maxBytes = maxBytes;
    this.totalBytes = 0;
    this.headerBytes = Buffer.alloc(0);
    this.headerChecked = false;
    this.hash = createHash('sha256');
  }

  _transform(chunk, _encoding, callback) {
    this.totalBytes += chunk.length;

    // 1. Enforce strict byte cap BEFORE hashing or forwarding more bytes
    if (this.totalBytes > this.maxBytes) {
      callback(new Error(`PAYLOAD_TOO_LARGE: exceeded ${this.maxBytes} bytes`));
      return;
    }

    // 2. Accumulate only the first 5 bytes across arbitrary chunk boundaries
    if (!this.headerChecked) {
      const needed = PDF_MAGIC.length - this.headerBytes.length;
      this.headerBytes = Buffer.concat([
        this.headerBytes,
        chunk.subarray(0, needed),
      ]);
      if (this.headerBytes.length === PDF_MAGIC.length) {
        if (!this.headerBytes.equals(PDF_MAGIC)) {
          callback(new Error('INVALID_MAGIC_BYTES: expected %PDF- header'));
          return;
        }
        this.headerChecked = true;
      }
    }

    // 3. Update SHA-256 incrementally and forward the chunk downstream
    this.hash.update(chunk);
    callback(null, chunk);
  }

  _flush(callback) {
    if (!this.headerChecked) {
      callback(new Error('INVALID_MAGIC_BYTES: file shorter than 5 bytes'));
      return;
    }
    this.digestHex = this.hash.digest('hex');
    callback();
  }
}

/**
 * Generates a synthetic PDF byte stream of totalSize bytes in 64 KB chunks.
 */
function createSyntheticPdfSource(totalSize) {
  const header = Buffer.from('%PDF-1.7\n', 'ascii');
  const fillerChunk = Buffer.alloc(64 * 1024, 0x20); // 64 KB of spaces
  let emitted = 0;
  let chunksProduced = 0;

  const stream = new Readable({
    highWaterMark: 64 * 1024,
    read() {
      if (emitted >= totalSize) {
        this.push(null);
        return;
      }
      if (emitted === 0) {
        const first = header.subarray(0, Math.min(header.length, totalSize));
        emitted += first.length;
        chunksProduced += 1;
        this.push(first);
        return;
      }
      const remaining = totalSize - emitted;
      const next =
        remaining >= fillerChunk.length
          ? fillerChunk
          : fillerChunk.subarray(0, remaining);
      emitted += next.length;
      chunksProduced += 1;
      this.push(next);
    },
  });

  return { stream, getChunksProduced: () => chunksProduced };
}

/**
 * Slow Writable sink with a 16 KB highWaterMark to demonstrate backpressure.
 */
function createSlowSink() {
  let receivedBytes = 0;
  let drainCycles = 0;

  const sink = new Writable({
    highWaterMark: 16 * 1024,
    write(chunk, _enc, callback) {
      receivedBytes += chunk.length;
      // Simulate brief async I/O latency every 2 MB so backpressure engages
      if (receivedBytes % (2 * 1024 * 1024) < chunk.length) {
        drainCycles += 1;
        setImmediate(callback);
      } else {
        callback();
      }
    },
  });

  return {
    sink,
    stats: () => ({ receivedBytes, drainCycles }),
  };
}

// Run 1: Stream 20 MB with a 25 MB limit
console.log('--- Run 1: 20 MB Streaming PDF (Cap: 25 MB) ---');
const beforeMb = (process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2);
const source1 = createSyntheticPdfSource(20 * 1024 * 1024);
const guard1 = new PdfGuardAndHashStream(25 * 1024 * 1024);
const sink1 = createSlowSink();

await pipeline(source1.stream, guard1, sink1.sink);
const afterMb = (process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2);

console.log({
  totalBytes: guard1.totalBytes,
  sha256: guard1.digestHex,
  chunksProduced: source1.getChunksProduced(),
  heapBeforeMb: beforeMb,
  heapAfterMb: afterMb,
  sinkStats: sink1.stats(),
});

// Run 2: Stream 20 MB with a 1 MB limit — must abort immediately without reading all 20 MB
console.log('\n--- Run 2: 20 MB Stream Against 1 MB Cap (Early Abort) ---');
const source2 = createSyntheticPdfSource(20 * 1024 * 1024);
const guard2 = new PdfGuardAndHashStream(1 * 1024 * 1024);
const sink2 = createSlowSink();

try {
  await pipeline(source2.stream, guard2, sink2.sink);
} catch (err) {
  console.log({
    abortedWith: err.message,
    chunksProducedBeforeAbort: source2.getChunksProduced(),
    maxPossibleChunksFor20MB: Math.ceil((20 * 1024 * 1024) / (64 * 1024)) + 1,
  });
}
```
::::
Run it:

```bash
node stream-pipeline-lab.mjs
```

Expected output (heap numbers will vary slightly by environment, but stay around ~5–12 MB instead of 20+ MB):

```text
--- Run 1: 20 MB Streaming PDF (Cap: 25 MB) ---
{
  totalBytes: 20971520,
  sha256: '48e3107f...',
  chunksProduced: 322,
  heapBeforeMb: '4.52',
  heapAfterMb: '5.18',
  sinkStats: { receivedBytes: 20971520, drainCycles: 10 }
}

--- Run 2: 20 MB Stream Against 1 MB Cap (Early Abort) ---
{
  abortedWith: 'PAYLOAD_TOO_LARGE: exceeded 1048576 bytes',
  chunksProducedBeforeAbort: 18,
  maxPossibleChunksFor20MB: 321
}
```

Look at Run 2: out of 321 possible chunks for a 20 MB upload, the producer stopped at chunk 18 (~1.06 MB) and `pipeline()` immediately destroyed both the source and the sink. Even if a malicious client sends a 50 GB stream claiming `Content-Length: 1000`, your server cuts it off as soon as byte 1,048,577 arrives.

---

## Engineering Trade-Offs: Streaming vs. Bounded Buffering

Not every payload needs a complex multi-stage custom stream:

| Payload Profile | Recommended Strategy | Why |
| :--- | :--- | :--- |
| Small JSON API bodies (<= 64 KB) | Bounded buffering (`express.json({ limit: '64kb' })`) | Parsing JSON requires seeing the complete document; small strict limits prevent OOM. |
| Bounded documents (<= 10 MB, e.g., DocuFlow verification) | Stream with hard byte cap (`<= 10 MB`) or verify in chunks | Hard cap protects RAM; streaming SHA-256 + magic check avoids allocating duplicate copies. |
| Large files (50 MB – 5 TB videos, datasets, backups) | Direct-to-S3 presigned URLs + S3 Multipart Upload | Bypasses API server RAM, CPU, and network bandwidth entirely. |

---

## Common Mistakes and Production Failure Scenarios

1. **Trusting `Content-Length` to enforce upload size limits**: Clients can omit `Content-Length` (using `Transfer-Encoding: chunked`) or lie about it. Always count actual bytes arriving on the stream inside a guard like `PdfGuardAndHashStream`.
2. **Ignoring `writable.write()` return values in manual loops**: Writing `for (const c of source) dest.write(c)` silently ignores backpressure and leaks memory until OOM. Always use `pipeline()` or `for await` with `once(dest, 'drain')`.
3. **Using `.pipe()` without error handling on every stream**: An unhandled `'error'` event on any Node.js `EventEmitter` (including streams) crashes the entire Node.js process with an uncaught exception. `pipeline()` centralizes error handling and guarantees stream destruction.
4. **Assuming magic bytes arrive in the very first chunk**: On a slow or adversarial connection, chunk 1 might be just 2 bytes (`%P`) and chunk 2 the next 3 bytes (`DF-`). Notice how `PdfGuardAndHashStream` accumulated `headerBytes` up to 5 bytes across arbitrary chunk boundaries before checking `equals(PDF_MAGIC)`.
5. **Forgetting to handle client disconnects (`req.on('aborted')` / `res.on('close')`)**: If a user closes their browser tab halfway through downloading a 500 MB file, a server that does not destroy the upstream S3 read stream keeps reading and paying egress bandwidth for a dead socket. Passing `res` into `pipeline(s3Body, res)` automatically destroys `s3Body` when `res` closes.

---

## Exercises and Knowledge Checks

1. **Chunk-Boundary Stress Test**: Modify `createSyntheticPdfSource` in `stream-pipeline-lab.mjs` so that the first 5 bytes (`%PDF-`) are pushed **one byte per chunk** (5 separate 1-byte chunks). Verify that `PdfGuardAndHashStream` still passes valid PDFs and rejects `%PEX-` on byte 5.
2. **Backpressure Failure Experiment**: Replace `pipeline()` with a manual loop that calls `sink.write(chunk)` without awaiting `'drain'`, and add a 1 ms `setTimeout` inside `sink._write`. Log `sink.writableLength` after 500 chunks to observe unbounded buffer growth firsthand.
3. **Multipart Wire Construction**: Write a small script that constructs a valid raw `multipart/form-data` payload with boundary `----LabBound` containing one text field (`title=Test`) and one binary file part (`file` with `%PDF-1.7\n%%EOF`), verifying exact `\r\n` placement and closing `--` suffix.
4. **Conceptual Check**: Why does pausing a Node.js `Readable` stream representing an HTTP request socket automatically slow down the remote client's browser without sending any HTTP-level message?

---

## References and Further Reading

- [Node.js Streams API Documentation](https://nodejs.org/api/stream.html)
- [Node.js Guide: Backpressuring in Streams](https://nodejs.org/en/learn/modules/backpressuring-in-streams)
- [RFC 7578: Returning Values from Forms: multipart/form-data](https://datatracker.ietf.org/doc/html/rfc7578)
- [MDN: Streams API Concepts](https://developer.mozilla.org/en-US/docs/Web/API/Streams_API)
