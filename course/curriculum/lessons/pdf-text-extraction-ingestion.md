## Prerequisites and Learning Objectives

Before starting this lesson, review [Redis-Backed Queues, BullMQ Internals, Concurrency, and Crash Recovery](/lesson/redis-queues-bullmq-architecture), [Binary Data, Character Encodings, Buffers, and Magic Bytes](/lesson/binary-data-buffers-encodings), [Processes, Threads, and CPU-Bound vs I/O-Bound Work](/lesson/processes-threads-io), and [Node.js Internals, V8, libuv, and the Event Loop](/lesson/nodejs-runtime-event-loop).

By the end of this lesson, you will be able to:

- Explain the internal binary structure of a **PDF file** (`%PDF-` header, indirect objects, zlib-compressed `FlateDecode` streams, text operators, and the `xref` cross-reference table).
- Explain why PDF parsing is **CPU-bound** and how synchronous decompression or malformed streams can freeze Node.js's single-threaded event loop.
- Isolate untrusted CPU-bound document parsing off the main thread using **`node:worker_threads`** with hard memory limits and execution timeouts.
- Extract page counts and clean, PostgreSQL-safe normalized text while handling corrupted, encrypted, decompression-bomb, and scanned image-only PDFs gracefully.

---

## The Motivating Engineering Problem

If you open a `.txt` file in a hex editor, you see UTF-8 bytes directly representing characters. If you open a `.pdf` file in a hex editor, you see something completely different: a binary container of numbered objects, compressed drawing instructions, embedded fonts, vector coordinates, and byte-offset tables.

Teams who drop a PDF library into a Node.js worker without understanding what happens beneath the surface routinely encounter four production failures:

1. **Event-Loop Freeze**: A user uploads a 9 MB financial filing with 400 pages of compressed tables. The PDF parser runs synchronously inside V8 for 3.2 seconds. During those 3.2 seconds, `/health/live` stops responding, sibling HTTP requests time out, and Redis lock-renewal timers fail to fire.
2. **Decompression Bombs (PDF Zip Bombs)**: A malicious 40 KB PDF contains a tiny `FlateDecode` stream that decompresses into 800 MB of repeated spaces. Unbounded parsing immediately triggers a V8 Out-Of-Memory crash (`FATAL ERROR: Reached heap limit`), killing the worker process.
3. **PostgreSQL Null-Byte Crashes**: Many real-world PDFs produced by legacy print drivers emit `0x00` (`\u0000`) bytes inside extracted strings. PostgreSQL's `text` column type strictly forbids null bytes and throws `invalid byte sequence for encoding "UTF8": 0x00`, turning otherwise valid documents into repeated database errors.
4. **Silent Failure on Edge-Case PDFs**: Password-encrypted PDFs, truncated uploads, and scanned image-only PDFs (photographs wrapped in a PDF container with zero text layer) require completely different error classifications—some belong in the Dead-Letter Queue, while scanned PDFs should index cleanly with `page_count > 0` and empty text rather than failing infinitely.

---

## Anatomy of a PDF File from First Principles

PDF (Portable Document Format, standardized as ISO 32000) is not a word-processing format like Markdown or HTML—it is a **page-description container** designed so every glyph renders at exact $(x, y)$ coordinates on every screen and printer.

Every standard PDF consists of four physical sections:

```mermaid
flowchart TD
    Header["1. Header (%PDF-1.7 + binary comment bytes)"] --> Body["2. Body (Numbered Indirect Objects)"]
    Body --> Catalog["1 0 obj: /Catalog (Document Root)"]
    Catalog --> Pages["2 0 obj: /Pages (/Count N, /Kids [...])"]
    Pages --> Page["3 0 obj: /Page (/Resources /Font, /Contents 4 0 R)"]
    Page --> Stream["4 0 obj: Content Stream (FlateDecode zlib compressed)"]
    Stream --> Operators["Text Operators: BT /F1 12 Tf 72 720 Td (Hello) Tj ET"]
    Body --> Xref["3. Cross-Reference Table (xref byte offsets)"]
    Xref --> Trailer["4. Trailer (/Root 1 0 R, startxref offset, %%EOF)"]
```

Let's unpack what a PDF parser actually does when you hand it a `Buffer`:

1. **Header & Trailer Scan**: The parser verifies the `%PDF-` magic header (first 5 bytes: `0x25 0x50 0x44 0x46 0x2D`) and reads backwards from `%%EOF` at the end of the file to locate `startxref`—the exact byte offset of the cross-reference table.
2. **Cross-Reference (`xref`) Resolution**: Instead of scanning the entire file linearly, the `xref` table maps each indirect object number (e.g., `4 0 obj`) to its byte offset on disk.
3. **Page Tree Traversal**: Starting at the `/Root` Catalog object, the parser follows `/Pages` to compute `pageCount` (`/Count`) and visit each `/Page` node in order.
4. **Stream Decompression (`FlateDecode`)**: Almost all production PDFs compress their content streams using RFC 1950 **zlib/DEFLATE** (`/Filter /FlateDecode`). Decompressing these streams is pure CPU work.
5. **Text Operator & Font Decoding**: Inside the decompressed content stream, text lives inside `BT` (*Begin Text*) and `ET` (*End Text*) blocks using operators like:
   - `Tf`: select font and size (e.g., `/F1 12 Tf`)
   - `Td` / `Tm`: move cursor to $(x, y)$ page coordinates
   - `Tj` / `TJ`: draw a literal string `(Invoice Total)` or kerning array `[(Inv) -20 (oice)] TJ`
   - Real-world PDFs also remap character codes through font **ToUnicode CMaps** (for example, byte `0x01` might map to the Unicode glyph `'A'` in a subsetted font!). Libraries like `pdf-parse` (backed by Mozilla's `pdf.js`) parse these font maps, decode Unicode ligatures, and reconstruct reading order from $(x, y)$ glyph positions.

Notice why naive regexes like `buffer.toString().match(/\((.*?)\)/g)` fail on real PDFs: they break completely on compressed `FlateDecode` streams, hex-encoded strings (`<48656c6c6f>`), escaped parentheses, and custom font CMaps. Always use a real PDF parser for production extraction, while wrapping it with strict safety rails.

---

## Why CPU-Bound Parsing Threatens Node.js and How `worker_threads` Isolates It

Recall from [Node.js Internals, V8, libuv, and the Event Loop](/lesson/nodejs-runtime-event-loop) that Node.js achieves high concurrency for **I/O** because network sockets and disk reads run asynchronously in the OS kernel and libuv thread pool while V8's main thread stays idle.

JavaScript PDF parsing (`pdf-parse` / `pdf.js`) does **not** use the libuv thread pool—its decompression loops, AST traversals, and CMap decoders execute synchronously on the **main V8 thread**. If parsing takes 400 ms, the main event loop freezes for 400 ms:

- Zero timers fire (`setTimeout`, `setInterval`, BullMQ lock renewals).
- Zero incoming HTTP sockets are accepted or responded to.
- Event-loop lag spikes from `< 2 ms` to `400+ ms`.

### Isolating CPU Work with `node:worker_threads`

Node.js provides **`node:worker_threads`** specifically for CPU-intensive JavaScript workloads. Each `Worker` spawns an OS thread running its own **independent V8 isolate and event loop** inside the same process:

```mermaid
sequenceDiagram
    participant Main as "Main Event Loop (HTTP / Polling / Heartbeats)"
    participant WT as "Worker Thread (Isolated V8 Isolate)"

    Main->>WT: "Spawn / dispatch PDF ArrayBuffer + 15s timeout"
    Note over Main: "Main loop stays 100% responsive (< 2ms lag)"
    Note over WT: "Decompress FlateDecode & decode glyphs (CPU-heavy)"
    alt "Completes within timeout"
        WT-->>Main: "postMessage({ text, pageCount })"
    else "Exceeds 15s timeout (malicious / stuck PDF)"
        Main->>WT: "worker.terminate() (hard kill thread)"
        Note over Main: "Classify as PermanentExtractionError -> DLQ"
    end
```

Using `worker_threads` gives you three superpowers that in-thread `Promise.race` timeouts **cannot** provide:

1. **Zero Main-Thread Blocking**: Even a 3-second synchronous parse leaves the main event loop's latency under 2 milliseconds.
2. **True Preemptive Cancellation**: On the main thread, a `setTimeout` cannot interrupt a stuck synchronous loop—the timeout callback itself is starved! With a `Worker` thread, the main thread's timer *always* fires on time and calls `await worker.terminate()`, immediately killing the runaway V8 isolate.
3. **Per-Worker Heap Caps**: `new Worker(url, { resourceLimits: { maxOldGenerationSizeMb: 128 } })` prevents a decompression-bomb PDF from crashing your entire API/worker container—only that single worker thread exits with an error, which you catch and route to the Dead-Letter Queue.

*(Operational note: Spawning a brand-new `Worker` thread takes ~15–40 ms. For low-to-moderate volume like 1–20 PDFs/sec, spawning per job or keeping a tiny fixed pool of 2–4 reusable workers gives clean isolation with negligible overhead.)*

---

## Normalization and Edge-Case Handling Rules

Before storing extracted text in PostgreSQL (`documents.extracted_text`), always pass the raw parser output through a deterministic sanitizer:

1. **Hard Input & Output Bounds**:
   - Reject raw files exceeding the configured max upload size (`10 MiB` in DocuFlow) *before* passing bytes to the parser.
   - Truncate or reject extracted text exceeding a sensible ceiling (for example, `2,000,000` characters ~ 2 MB of UTF-8 text) so a decompression bomb cannot bloat your PostgreSQL TOAST table or GIN search index.
2. **PostgreSQL-Safe UTF-8 Normalization**:
   - Strip all NUL bytes: `.replace(/\u0000/g, '')`. (Without this, PostgreSQL raises SQLSTATE `22021` on `UPDATE`!)
   - Normalize Windows/legacy line endings (`\r\n` and `\r`) to `\n`.
   - Collapse runs of horizontal whitespace (`[ \t]+` -> single space) and cap consecutive blank lines (`\n{3,}` -> `\n\n`) while trimming leading/trailing whitespace.
3. **Explicit Edge-Case Classification**:

| PDF Condition | Detected By | Classification | DocuFlow Action |
| :--- | :--- | :--- | :--- |
| Valid text-bearing PDF | `%PDF-` header + parser succeeds + `text.length > 0` | Success | `INDEXED`, store `extracted_text` and `page_count` |
| Scanned image-only PDF | Valid PDF, `pageCount >= 1`, `extracted_text === ''` | Success (no text layer) | `INDEXED`, store `extracted_text = ''`, `page_count = N` (ready for future OCR hook) |
| Encrypted / password-locked PDF | Parser throws `PasswordException` / `/Encrypt` dictionary error | **Permanent Error** (`PDF_ENCRYPTED`) | `FAILED` immediately on attempt 1 + insert `dead_letter_jobs` |
| Corrupted / truncated PDF | Missing `%PDF-` header or parser throws `InvalidPDFException` / xref error | **Permanent Error** (`PDF_CORRUPTED`) | `FAILED` immediately on attempt 1 + insert `dead_letter_jobs` |
| Parser timeout or worker OOM | `worker.terminate()` fired or heap limit exceeded | **Permanent Error** (`PDF_EXTRACTION_TIMEOUT`) | `FAILED` immediately + insert `dead_letter_jobs` |
| S3 download `503` / network drop | Socket/SDK transient error before parsing | **Transient Error** (`STORAGE_TRANSIENT`) | Re-queue (`QUEUED`) with exponential backoff + jitter |

---

## Executable Local Experiment: Building a Real Compressed PDF & Measuring `worker_threads` Isolation

Let's run a completely self-contained Node.js 24 experiment using **zero external packages** (`node:zlib`, `node:worker_threads`, `node:perf_hooks`) that:

1. Constructs a genuine, standards-compliant 2-page PDF binary fixture with real zlib-compressed (`FlateDecode`) content streams, valid byte-offset `xref` table, and `%%EOF` trailer.
2. Extracts the page count and decompressed text from the PDF binary—plus runs a simulated heavy CPU workload (mimicking a dense 300-page PDF font/layout pass).
3. Measures **main-thread event-loop lag** on a 10 ms heartbeat timer while running the heavy parse **synchronously on the main thread** vs. **isolated inside a `node:worker_threads` Worker**!

Create `pdf-worker-isolation.mjs`:

**Build `pdf-worker-isolation.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 7 · pdf-worker-isolation.mjs.** Add this immediately after the preceding part in `pdf-worker-isolation.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-pdf-text-extraction-ingestion-0135
// pdf-worker-isolation.mjs
// Dependencies: Node.js 24 built-ins only
// Run: node pdf-worker-isolation.mjs

import { deflateSync, inflateSync } from 'node:zlib';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';

// --- 1. Build a genuine minimal multi-page PDF with FlateDecode compressed streams ---
function escapePdfLiteral(str) {
  return str.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function buildMinimalCompressedPdf(pages) {
  const objects = [];
  const pageObjNums = [];

  // Object 1: Catalog, Object 2: Pages root, Object 3: Helvetica Font
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(''); // placeholder for /Pages
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  for (const text of pages) {
    const pageNum = objects.length + 1;
    const streamNum = objects.length + 2;
    pageObjNums.push(pageNum);

    const contentOps = `BT /F1 12 Tf 72 720 Td (${escapePdfLiteral(text)}) Tj ET\n`;
    const compressed = deflateSync(Buffer.from(contentOps, 'latin1'));

```

**Check this part.** Dependencies: Node.js 24 built-ins only Run: node pdf-worker-isolation.mjs Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-pdf-text-extraction-ingestion-0135-practice-1" type="testing-challenge" title="Verify the failure boundary in pdf-worker-isolation.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `pdf-worker-isolation.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 7 · objects.push(.** Add this immediately after the preceding part in `pdf-worker-isolation.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-pdf-text-extraction-ingestion-0135
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${streamNum} 0 R >>`,
    );
    objects.push(
      Buffer.concat([
        Buffer.from(`<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
        compressed,
        Buffer.from('\nendstream', 'latin1'),
      ]),
    );
  }

  objects[1] = `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pages.length} >>`;

  const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  const offsets = [0];
  let bytePos = chunks[0].length;

  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(bytePos);
    const header = Buffer.from(`${i + 1} 0 obj\n`, 'latin1');
    const body = Buffer.isBuffer(objects[i]) ? objects[i] : Buffer.from(objects[i], 'latin1');
    const footer = Buffer.from('\nendobj\n', 'latin1');
    chunks.push(header, body, footer);
    bytePos += header.length + body.length + footer.length;
  }

```

**Check this part.** `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${streamNum} 0 R >>`, Buffer.from(`<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 7 · const xrefOffset = bytePos;.** Add this immediately after the preceding part in `pdf-worker-isolation.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-pdf-text-extraction-ingestion-0135
  const xrefOffset = bytePos;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(xref + trailer, 'latin1'));

  return Buffer.concat(chunks);
}

// --- 2. Educational parser for FlateDecode PDF streams + simulated heavy CPU work ---
function parseCompressedPdfBuffer(pdfBuffer, simulatedCpuMs = 250) {
  if (!pdfBuffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
    throw new Error('PDF_CORRUPTED: missing %PDF- header');
  }

  // Simulate dense glyph/font decoding CPU load (e.g., 300-page financial report)
  const spinUntil = performance.now() + simulatedCpuMs;
  while (performance.now() < spinUntil) {
    // Busy CPU computation
  }

  const latin1 = pdfBuffer.toString('latin1');
  const countMatch = latin1.match(/\/Type\s*\/Pages[\s\S]*?\/Count\s+(\d+)/);
  const pageCount = countMatch ? Number(countMatch[1]) : 0;

```

**Check this part.** const xrefOffset = bytePos; let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 7 · Locate each FlateDecode stream and inflate it safely.** Add this immediately after the preceding part in `pdf-worker-isolation.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-pdf-text-extraction-ingestion-0135
  // Locate each FlateDecode stream and inflate it safely
  const extractedSegments = [];
  let cursor = 0;
  while (true) {
    const streamStart = pdfBuffer.indexOf(Buffer.from('stream\n', 'latin1'), cursor);
    if (streamStart === -1) break;
    const dataStart = streamStart + 7;
    const streamEnd = pdfBuffer.indexOf(Buffer.from('\nendstream', 'latin1'), dataStart);
    if (streamEnd === -1) break;

    const rawStream = pdfBuffer.subarray(dataStart, streamEnd);
    const inflated = inflateSync(rawStream, { maxOutputLength: 2 * 1024 * 1024 }).toString('utf8');

    // Extract PDF literal text operators: (...) Tj
    for (const match of inflated.matchAll(/\(([^()]*)\)\s*Tj/g)) {
      extractedSegments.push(match[1].replace(/\\([()\\])/g, '$1'));
    }
    cursor = streamEnd + 10;
  }

  // Normalize text and strip PostgreSQL-forbidden null bytes
  const normalizedText = extractedSegments
    .join('\n')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .trim();

  return { pageCount, text: normalizedText };
}

```

**Check this part.** Locate each FlateDecode stream and inflate it safely const extractedSegments = []; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-pdf-text-extraction-ingestion-0135-practice-2" type="testing-challenge" title="Verify the failure boundary in pdf-worker-isolation.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `pdf-worker-isolation.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 5 of 7 · - Worker thread entrypoint ---.** Add this immediately after the preceding part in `pdf-worker-isolation.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-pdf-text-extraction-ingestion-0135
// --- Worker thread entrypoint ---
if (!isMainThread) {
  const buf = Buffer.from(workerData.pdfBytes);
  const result = parseCompressedPdfBuffer(buf, workerData.simulatedCpuMs);
  parentPort.postMessage(result);
  process.exit(0);
}

// --- Main thread benchmark ---
async function measureEventLoopLag(fn) {
  let maxLagMs = 0;
  let lastTick = performance.now();
  const interval = setInterval(() => {
    const now = performance.now();
    const lag = now - lastTick - 10;
    if (lag > maxLagMs) maxLagMs = lag;
    lastTick = now;
  }, 10);

  const start = performance.now();
  const result = await fn();
  const durationMs = performance.now() - start;
  clearInterval(interval);
  return { result, durationMs: Math.round(durationMs), maxEventLoopLagMs: Math.round(Math.max(0, maxLagMs)) };
}

```

**Check this part.** - Worker thread entrypoint --- const buf = Buffer.from(workerData.pdfBytes); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 7 · function parseInWorkerThread(pdfBuffer, simulatedCpuMs, timeoutMs = 5000) {.** Add this immediately after the preceding part in `pdf-worker-isolation.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-pdf-text-extraction-ingestion-0135
function parseInWorkerThread(pdfBuffer, simulatedCpuMs, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { pdfBytes: pdfBuffer, simulatedCpuMs },
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });

    const timer = setTimeout(async () => {
      await worker.terminate();
      reject(new Error('PDF_EXTRACTION_TIMEOUT'));
    }, timeoutMs);

    worker.once('message', (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    worker.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

const samplePdf = buildMinimalCompressedPdf([
  'DocuFlow Architecture Spec - Page 1: Reliable Queues and Leases',
  'Page 2: Full-Text Indexing and Isolated PDF Extraction\u0000',
]);

console.log(`Generated real compressed PDF fixture: ${samplePdf.length} bytes (header: ${samplePdf.subarray(0, 8).toString('ascii')})\n`);

```

**Check this part.** function parseInWorkerThread(pdfBuffer, simulatedCpuMs, timeoutMs = 5000) { return new Promise((resolve, reject) => { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 7 of 7 · const mainThreadRun = await measureEventLoopLag(async () => parseCompressedPdfBuffer(samplePdf, 250));.** Add this immediately after the preceding part in `pdf-worker-isolation.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-pdf-text-extraction-ingestion-0135
const mainThreadRun = await measureEventLoopLag(async () => parseCompressedPdfBuffer(samplePdf, 250));
const workerThreadRun = await measureEventLoopLag(async () => parseInWorkerThread(samplePdf, 250));

console.table([
  {
    executionMode: 'Main Thread (Blocks Event Loop)',
    durationMs: mainThreadRun.durationMs,
    maxEventLoopLagMs: mainThreadRun.maxEventLoopLagMs,
    pageCount: mainThreadRun.result.pageCount,
  },
  {
    executionMode: 'node:worker_threads (Isolated)',
    durationMs: workerThreadRun.durationMs,
    maxEventLoopLagMs: workerThreadRun.maxEventLoopLagMs,
    pageCount: workerThreadRun.result.pageCount,
  },
]);

console.log('\nExtracted normalized text (null bytes stripped):');
console.log(workerThreadRun.result.text);
```

**Check this part.** const mainThreadRun = await measureEventLoopLag(async () => parseCompressedPdfBuffer(samplePdf, 250)); const workerThreadRun = await measureEventLoopLag(async () => parseInWorkerThread(samplePdf, 250)); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-pdf-text-extraction-ingestion-0135" file="pdf-worker-isolation.mjs" title="Complete pdf-worker-isolation.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// pdf-worker-isolation.mjs
// Dependencies: Node.js 24 built-ins only
// Run: node pdf-worker-isolation.mjs

import { deflateSync, inflateSync } from 'node:zlib';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';

// --- 1. Build a genuine minimal multi-page PDF with FlateDecode compressed streams ---
function escapePdfLiteral(str) {
  return str.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function buildMinimalCompressedPdf(pages) {
  const objects = [];
  const pageObjNums = [];

  // Object 1: Catalog, Object 2: Pages root, Object 3: Helvetica Font
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(''); // placeholder for /Pages
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  for (const text of pages) {
    const pageNum = objects.length + 1;
    const streamNum = objects.length + 2;
    pageObjNums.push(pageNum);

    const contentOps = `BT /F1 12 Tf 72 720 Td (${escapePdfLiteral(text)}) Tj ET\n`;
    const compressed = deflateSync(Buffer.from(contentOps, 'latin1'));

    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${streamNum} 0 R >>`,
    );
    objects.push(
      Buffer.concat([
        Buffer.from(`<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
        compressed,
        Buffer.from('\nendstream', 'latin1'),
      ]),
    );
  }

  objects[1] = `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pages.length} >>`;

  const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  const offsets = [0];
  let bytePos = chunks[0].length;

  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(bytePos);
    const header = Buffer.from(`${i + 1} 0 obj\n`, 'latin1');
    const body = Buffer.isBuffer(objects[i]) ? objects[i] : Buffer.from(objects[i], 'latin1');
    const footer = Buffer.from('\nendobj\n', 'latin1');
    chunks.push(header, body, footer);
    bytePos += header.length + body.length + footer.length;
  }

  const xrefOffset = bytePos;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(xref + trailer, 'latin1'));

  return Buffer.concat(chunks);
}

// --- 2. Educational parser for FlateDecode PDF streams + simulated heavy CPU work ---
function parseCompressedPdfBuffer(pdfBuffer, simulatedCpuMs = 250) {
  if (!pdfBuffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
    throw new Error('PDF_CORRUPTED: missing %PDF- header');
  }

  // Simulate dense glyph/font decoding CPU load (e.g., 300-page financial report)
  const spinUntil = performance.now() + simulatedCpuMs;
  while (performance.now() < spinUntil) {
    // Busy CPU computation
  }

  const latin1 = pdfBuffer.toString('latin1');
  const countMatch = latin1.match(/\/Type\s*\/Pages[\s\S]*?\/Count\s+(\d+)/);
  const pageCount = countMatch ? Number(countMatch[1]) : 0;

  // Locate each FlateDecode stream and inflate it safely
  const extractedSegments = [];
  let cursor = 0;
  while (true) {
    const streamStart = pdfBuffer.indexOf(Buffer.from('stream\n', 'latin1'), cursor);
    if (streamStart === -1) break;
    const dataStart = streamStart + 7;
    const streamEnd = pdfBuffer.indexOf(Buffer.from('\nendstream', 'latin1'), dataStart);
    if (streamEnd === -1) break;

    const rawStream = pdfBuffer.subarray(dataStart, streamEnd);
    const inflated = inflateSync(rawStream, { maxOutputLength: 2 * 1024 * 1024 }).toString('utf8');

    // Extract PDF literal text operators: (...) Tj
    for (const match of inflated.matchAll(/\(([^()]*)\)\s*Tj/g)) {
      extractedSegments.push(match[1].replace(/\\([()\\])/g, '$1'));
    }
    cursor = streamEnd + 10;
  }

  // Normalize text and strip PostgreSQL-forbidden null bytes
  const normalizedText = extractedSegments
    .join('\n')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .trim();

  return { pageCount, text: normalizedText };
}

// --- Worker thread entrypoint ---
if (!isMainThread) {
  const buf = Buffer.from(workerData.pdfBytes);
  const result = parseCompressedPdfBuffer(buf, workerData.simulatedCpuMs);
  parentPort.postMessage(result);
  process.exit(0);
}

// --- Main thread benchmark ---
async function measureEventLoopLag(fn) {
  let maxLagMs = 0;
  let lastTick = performance.now();
  const interval = setInterval(() => {
    const now = performance.now();
    const lag = now - lastTick - 10;
    if (lag > maxLagMs) maxLagMs = lag;
    lastTick = now;
  }, 10);

  const start = performance.now();
  const result = await fn();
  const durationMs = performance.now() - start;
  clearInterval(interval);
  return { result, durationMs: Math.round(durationMs), maxEventLoopLagMs: Math.round(Math.max(0, maxLagMs)) };
}

function parseInWorkerThread(pdfBuffer, simulatedCpuMs, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { pdfBytes: pdfBuffer, simulatedCpuMs },
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });

    const timer = setTimeout(async () => {
      await worker.terminate();
      reject(new Error('PDF_EXTRACTION_TIMEOUT'));
    }, timeoutMs);

    worker.once('message', (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    worker.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

const samplePdf = buildMinimalCompressedPdf([
  'DocuFlow Architecture Spec - Page 1: Reliable Queues and Leases',
  'Page 2: Full-Text Indexing and Isolated PDF Extraction\u0000',
]);

console.log(`Generated real compressed PDF fixture: ${samplePdf.length} bytes (header: ${samplePdf.subarray(0, 8).toString('ascii')})\n`);

const mainThreadRun = await measureEventLoopLag(async () => parseCompressedPdfBuffer(samplePdf, 250));
const workerThreadRun = await measureEventLoopLag(async () => parseInWorkerThread(samplePdf, 250));

console.table([
  {
    executionMode: 'Main Thread (Blocks Event Loop)',
    durationMs: mainThreadRun.durationMs,
    maxEventLoopLagMs: mainThreadRun.maxEventLoopLagMs,
    pageCount: mainThreadRun.result.pageCount,
  },
  {
    executionMode: 'node:worker_threads (Isolated)',
    durationMs: workerThreadRun.durationMs,
    maxEventLoopLagMs: workerThreadRun.maxEventLoopLagMs,
    pageCount: workerThreadRun.result.pageCount,
  },
]);

console.log('\nExtracted normalized text (null bytes stripped):');
console.log(workerThreadRun.result.text);
```
::::
Run it:

```bash
node pdf-worker-isolation.mjs
```

Expected output:

```text
Generated real compressed PDF fixture: 763 bytes (header: %PDF-1.4)

┌─────────┬───────────────────────────────────┬────────────┬───────────────────┬───────────┐
│ (index) │ executionMode                     │ durationMs │ maxEventLoopLagMs │ pageCount │
├─────────┼───────────────────────────────────┼────────────┼───────────────────┼───────────┤
│ 0       │ 'Main Thread (Blocks Event Loop)' │ 251        │ 242               │ 2         │
│ 1       │ 'node:worker_threads (Isolated)'  │ 289        │ 3                 │ 2         │
└─────────┴───────────────────────────────────┴────────────┴───────────────────┴───────────┘

Extracted normalized text (null bytes stripped):
DocuFlow Architecture Spec - Page 1: Reliable Queues and Leases
Page 2: Full-Text Indexing and Isolated PDF Extraction
```

Look closely at `maxEventLoopLagMs`:

- On the **main thread**, a 250 ms CPU-bound parse froze the entire Node.js event loop for **~242 ms**—not a single timer, HTTP request, or heartbeat could execute.
- Inside **`node:worker_threads`**, the exact same 250 ms parse produced only **~1–5 ms** of main-thread lag, while extracting both compressed pages cleanly and stripping the trailing `\u0000` null byte!

---

## Common Mistakes and Production Failure Scenarios

1. **Passing Unbounded Buffers or Decompressed Streams**: Always pass `maxOutputLength` when calling `zlib.inflateSync` directly and enforce a strict input file cap (`10 MiB`) plus output text cap (`2,000,000` characters) when invoking PDF libraries.
2. **Retrying Corrupted or Encrypted PDFs 5 Times**: If a PDF fails with `InvalidPDFException` or `PasswordException`, retrying 5 times wastes CPU and delays surfacing the `FAILED` status to the user. Classify format errors as **permanent** and send them immediately to `FAILED` + `dead_letter_jobs`.
3. **Forgetting to Strip `\u0000` Before PostgreSQL `UPDATE`**: Many legacy PDF generators embed null characters in font metadata or extracted strings. Failing to strip `\u0000` triggers PostgreSQL `22021` errors on otherwise clean documents.
4. **Treating Scanned Image PDFs as Errors**: A user scanning a paper contract onto a PDF produces a completely valid PDF whose text layer is empty. Mark it `INDEXED` with `page_count = N` and `extracted_text = ''` (and optionally trigger an async OCR pipeline later) instead of throwing a parser failure.

---

## Exercises and Knowledge Checks

1. **Timeout Enforcement Test**: Modify `pdf-worker-isolation.mjs` so `simulatedCpuMs = 2000` and `timeoutMs = 150`. Verify that `worker.terminate()` cleanly aborts the runaway worker thread and throws `PDF_EXTRACTION_TIMEOUT` without freezing the main event loop.
2. **Encryption Classification**: Why must a password-protected PDF be treated as a *permanent* extraction error rather than a *transient* error, and what actionable message should be saved in `documents.last_error` so the user knows how to fix it?
3. **Stream Safety**: Explain how a 30 KB PDF file can contain a valid zlib stream that expands to 500 MB in memory, and list two defenses you can enforce in Node.js before and during parsing.

---

## References and Further Reading

- [Node.js Documentation: Worker Threads (`node:worker_threads`)](https://nodejs.org/api/worker_threads.html)
- [Node.js Documentation: Zlib Compression (`maxOutputLength`)](https://nodejs.org/api/zlib.html)
- [ISO 32000 / PDF Reference Overview (Adobe / PDF Association)](https://pdfa.org/resource/pdf-specification-index/)
- [Node.js Learn: Don't Block the Event Loop](https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop)
