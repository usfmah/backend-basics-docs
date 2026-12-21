## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed [Asynchronous I/O, Promises, and Error Propagation](/lesson/async-io-promises-errors) and [Memory, Persistence, and How File Systems Work](/lesson/memory-persistence-filesystems).

By the end of this lesson, you will be able to:

- Contrast CommonJS (CJS) and ECMAScript Modules (ESM), including loading semantics, top-level `await`, and static graph resolution.
- Configure Node.js 24 and TypeScript with `"type": "module"` and `module: "nodenext"`, and explain why TypeScript source files write `.js` extensions in relative imports.
- Explain how `package.json`, Semantic Versioning (`^` vs `~`), `package-lock.json`, and `npm ci` guarantee reproducible builds across developer laptops and CI servers.
- Explain why JavaScript strings cannot represent raw binary files safely and how `Buffer` stores bytes outside the V8 string heap.
- Use Node.js Streams and `stream/promises` `pipeline()` to process large files in constant memory without exhausting process RAM.

## Why Packaging, Module Systems, and Binary I/O Matter Early

In a single-file script, none of this hurts you. The moment you build a real service like DocuFlow—spanning dozens of TypeScript files, third-party packages like NestJS and PostgreSQL drivers, and multi-megabyte PDF uploads—three infrastructure failures appear immediately if you treat them as black boxes:

1. **Module resolution mismatches:** A project compiles cleanly with `tsc`, then crashes on `node dist/main.js` with `ERR_MODULE_NOT_FOUND` because Node's ESM loader demands explicit file extensions while an outdated tutorial omitted them.
2. **"Works on my machine" dependency drift:** A teammate runs `npm install` two weeks after you, pulls a slightly newer minor version of a transitive dependency, and breaks production CI.
3. **Out-of-memory (OOM) crashes on file handling:** Reading a 500 MB file with `fs.readFile()` loads the entire file into RAM at once. Ten concurrent users uploading 100 MB documents push a 512 MB container over its memory limit and trigger the Linux OOM killer.

This lesson builds the complete foundation for ESM modules, deterministic package management, `Buffer`, and Streams so DocuFlow starts on solid ground (and prepares for deeper binary/backpressure work in Module 6).

## CommonJS vs. ECMAScript Modules (ESM)

When Node.js launched in 2009, JavaScript had no official module specification. Node adopted **CommonJS** (`require()` and `module.exports`). Six years later, ES2015 standardized **ECMAScript Modules (ESM)** (`import` and `export`) across both browsers and server runtimes.

| Dimension | CommonJS (CJS) | ECMAScript Modules (ESM) |
| :--- | :--- | :--- |
| Syntax | `const x = require('./x')`, `module.exports = ...` | `import { x } from './x.js'`, `export const x = ...` |
| Resolution timing | **Dynamic** at runtime (can `require()` inside an `if` block) | **Static** parse-time graph construction before execution |
| Strict mode | Opt-in (`'use strict'`) | Always enabled automatically |
| Top-level `await` | Not supported | Supported natively |
| Relative file extensions | Optional (Node guesses `.js`, `/index.js`) | **Mandatory** (`./health.js`, never `./health`) |
| `this` at module top level | `module.exports` | `undefined` |
| File markers | `.cjs`, or `.js` without `"type": "module"` | `.mjs`, or `.js` when nearest `package.json` has `"type": "module"` |

### Always Use the `node:` Prefix for Built-In Modules

Whether in CJS or ESM, always import Node.js standard library modules with the explicit `node:` scheme:

```ts
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
```

The `node:` prefix guarantees Node loads its built-in module directly—preventing typosquatting attacks (a malicious npm package named `fs-promises`) and making built-in vs third-party imports immediately obvious to readers.

## Why TypeScript `nodenext` Uses `.js` Extensions in `.ts` Files

This is the single most confusing rule for newcomers to modern TypeScript on Node.js, and once you see the compiler pipeline it becomes completely logical:

```mermaid
flowchart LR
    SRC["src/app.module.ts\n(import { HealthModule } from './health/health.module.js')"] --> TSC["tsc (module: nodenext)"]
    TSC -->|"Type-checks against\nsrc/health/health.module.ts"| CHECK["Compile-Time Type Resolution"]
    TSC -->|"Emits specifier UNCHANGED"| DIST["dist/app.module.js\n(import { HealthModule } from './health/health.module.js')"]
    DIST --> NODE["Node.js 24 ESM Loader"]
    NODE -->|"Loads exact file"| TARGET["dist/health/health.module.js"]
```

TypeScript's design philosophy is **never rewrite module specifiers during emit**. When `"module": "nodenext"` and `"moduleResolution": "nodenext"` are set in `tsconfig.json`:

1. You write `import { HealthModule } from './health/health.module.js';` inside `src/app.module.ts`—even though the file on disk right now is `health.module.ts`!
2. During type checking, TypeScript sees `.js` in a `nodenext` project and automatically looks up `src/health/health.module.ts` (or `.d.ts`) to verify every exported type.
3. During emit, `tsc` writes `dist/app.module.js` and `dist/health/health.module.js`, keeping the exact `./health/health.module.js` specifier intact.
4. When Node.js 24 runs `node dist/main.js` under `"type": "module"`, the ESM loader finds `./health/health.module.js` immediately with zero bundler, zero path-rewriting plugins, and zero runtime loader hacks.

You will use this exact `"type": "module"` + `"module": "nodenext"` convention throughout every milestone of DocuFlow.

## Package Management: `package.json`, SemVer, Lockfiles, and `npm ci`

Every Node.js project is defined by its `package.json` manifest:

- **`"type": "module"`**: Instructs Node.js to treat all `.js` files in the project as native ES modules.
- **`dependencies`**: Packages required at runtime in production (e.g., `@nestjs/core`, `pg`, `redis`).
- **`devDependencies`**: Packages needed only during development, compilation, linting, and testing (e.g., `typescript`, `vitest`, `supertest`, `@types/node`). Production Docker images prune `devDependencies` (`npm prune --omit=dev`) to shrink image size and attack surface.
- **`scripts`**: Standardized CLI entry points (`npm run build`, `npm test`, `npm start`) that automatically prepend `./node_modules/.bin` to `PATH`.

### Semantic Versioning (SemVer) and Why Lockfiles Exist

npm packages follow `MAJOR.MINOR.PATCH` (e.g., `12.0.1`):
- **PATCH** (`12.0.1` -> `12.0.2`): Backward-compatible bug fixes.
- **MINOR** (`12.0.1` -> `12.1.0`): Backward-compatible new features.
- **MAJOR** (`12.0.1` -> `13.0.0`): Breaking API changes.

In `package.json`, version ranges use prefixes:
- `^12.0.1` (caret, default): allows any `>=12.0.1 <13.0.0` (minor and patch updates).
- `~12.0.1` (tilde): allows only `>=12.0.1 <12.1.0` (patch updates).
- `12.0.1` (exact): pins one exact version—but **still** does not pin the versions of that package's own transitive dependencies!

That is why **`package-lock.json`** is mandatory in version control. It records the exact resolved version, download URL, and SHA-512 cryptographic integrity hash for **every** direct and transitive package in the dependency tree.

| Command | Behavior | When to Use |
| :--- | :--- | :--- |
| `npm install` | Resolves `package.json`, may update `package-lock.json`, installs into `node_modules/` | Local development when adding or upgrading packages |
| `npm ci` ("clean install") | Deletes `node_modules/`, installs **exact** tree from `package-lock.json`, fails immediately if `package.json` and `package-lock.json` disagree | CI pipelines, Docker builds, and clean teammate checkouts |

## Buffers and Streams: The Constant-Memory Binary Mental Model

Strings in JavaScript are sequences of UTF-16 code units. They are unsuitable for raw binary data (PDF files, PNG images, SHA-256 digests, TCP packet frames) because arbitrary bytes are not valid UTF-8/UTF-16 characters and decoding them corrupts bytes into replacement characters (`U+FFFD`).

### `Buffer`: Fixed-Size Raw Byte Memory

Node.js provides `Buffer` (a subclass of standard `Uint8Array`) to represent raw sequences of bytes (each element is an unsigned 8-bit integer from `0` to `255`, often displayed in hexadecimal like `25 50 44 46 2d` for `%PDF-`).

```js
const pdfMagic = Buffer.from('%PDF-1.7\n', 'utf8');
console.log(pdfMagic.length);             // 9 bytes
console.log(pdfMagic.subarray(0, 5).toString('hex')); // "255044462d"
```

Always specify encoding explicitly (`'utf8'`, `'hex'`, `'base64'`) when converting between `Buffer` and `string`, and never use the deprecated `new Buffer()` constructor—use `Buffer.from(...)` or `Buffer.alloc(size)` (which zero-fills memory so uninitialized RAM bytes cannot leak secrets).

### Streams and Backpressure

Suppose DocuFlow needs to compute the SHA-256 hash of a 50 MB uploaded PDF and copy it to disk or S3:

- **Buffered approach (`fs.readFile`):** Allocates a 50 MB `Buffer` in RAM before hashing byte 1. Under 40 concurrent uploads, RAM spikes to 2 GB and crashes the container.
- **Streaming approach (`fs.createReadStream` + `pipeline`):** Reads small chunks (typically 64 KB at a time), feeds each chunk through a Transform/Hash stream, writes it to the destination, and releases the chunk for garbage collection. Memory stays flat at a few hundred kilobytes regardless of whether the file is 5 MB or 5 GB.

```mermaid
flowchart LR
    SRC["Readable Stream (Disk / HTTP Body)\n64 KB chunks"] -->|"Chunk flow"| XFORM["Transform Stream (Hash / Gzip / Parser)"]
    XFORM -->|"Chunk flow"| SINK["Writable Stream (Disk / S3 / HTTP Response)"]
    SINK -.->|"Backpressure: pause() when write buffer full, resume() on drain"| SRC
```

**Backpressure** is the feedback signal from a slow destination (e.g., disk or slow network client) telling a fast producer to pause reading until the output buffer drains. Always wire streams together with `pipeline` from `node:stream/promises` rather than manual `.pipe()` calls: `pipeline()` automatically propagates backpressure, forwards errors from any stage, and destroys all streams cleanly so file descriptors never leak. (We will explore custom Transform streams, binary magic bytes, and S3 streaming uploads in full depth in Module 6.)

## Executable Experiment: Comparing Buffered vs. Streaming Processing & Buffer Inspection

Let's write a self-contained Node.js 24 script that generates a 10 MB temporary file, inspects its leading bytes via `Buffer`, and computes its SHA-256 digest while compressing it using `stream/promises` `pipeline()`—comparing peak heap/external memory against reading the whole file at once.

- **Filename:** `buffers-streams-lab.mjs`
- **Dependencies:** Node.js 24 built-ins only (`node:fs`, `node:fs/promises`, `node:crypto`, `node:zlib`, `node:stream/promises`, `node:os`, `node:path`)
- **Command:** `node buffers-streams-lab.mjs`

**Assembly guide for `buffers-streams-lab.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Keep the input and compressed output under a private temporary directory. Import promise-based operations for completion and streams for transport.**

```js part=build-modules-packages-streams-buffers-streams-lab-mjs
// buffers-streams-lab.mjs
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, open, readFile, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const workDir = await mkdtemp(join(tmpdir(), 'docuflow-stream-lab-'));
const srcPath = join(workDir, 'sample.pdf');
const gzPath = join(workDir, 'sample.pdf.gz');
```

The two paths must differ or opening the writer could truncate the source. Check the imports distinguish file descriptors from streaming handles. The outer try below owns directory cleanup.

**2 · Write a repeatable fixture without allocating the entire file at once.**

```js part=build-modules-packages-streams-buffers-streams-lab-mjs
try {
  // 1. Create a 10 MB synthetic file starting with real %PDF- magic bytes
  const fh = await open(srcPath, 'w');
  try {
    await fh.write(Buffer.from('%PDF-1.7\n', 'utf8'));
    const chunk = Buffer.alloc(64 * 1024, 0x41); // 64 KB of 'A'
    for (let i = 0; i < 160; i++) {
      await fh.write(chunk);
    }
  } finally {
    await fh.close();
  }
```

Each awaited write reuses 64 KiB. Expect 160 blocks plus the header under ordinary full writes. The prefix is synthetic, so a successful signature check cannot establish that the document is a valid PDF.

::::exercise{id="build-modules-packages-streams-buffers-streams-lab-mjs-3" type="your-turn" title="Read a five-byte signature"}

Continue `buffers-streams-lab.mjs` at the current insertion point. Allocate headerBuf and open srcPath for reading. Read the first five bytes at offset zero, close on both paths and print hex, ASCII and equality with %PDF-.

:::hint
Use reader.read(buffer, destinationOffset, length, filePosition).
:::

:::hint
Put close in finally and compare Buffer values with equals.
:::

:::solution
```js part=build-modules-packages-streams-buffers-streams-lab-mjs
  // 2. Inspect first 5 bytes using Buffer (magic-byte check without loading whole file)
  const headerBuf = Buffer.alloc(5);
  const reader = await open(srcPath, 'r');
  try {
    await reader.read(headerBuf, 0, 5, 0);
  } finally {
    await reader.close();
  }
  console.log('1. Leading 5 bytes (hex):', headerBuf.toString('hex'));
  console.log('2. Leading 5 bytes (ascii):', headerBuf.toString('ascii'));
  console.log('3. Matches %PDF- header:', headerBuf.equals(Buffer.from('%PDF-')));
```

Expect 255044462d and true. A shorter input can return fewer bytes, so a general reader should also inspect bytesRead. A prefix test is cheap enough to run before a full scan.
:::
::::

::::exercise{id="build-modules-packages-streams-buffers-streams-lab-mjs-4" type="your-turn" title="Insert a transparent counting stage"}

Continue `buffers-streams-lab.mjs` at the current insertion point. Create a SHA-256 streamHash, a chunksSeen counter and a Transform named tapHash. Update both once per input chunk and forward the original bytes unchanged.

:::hint
A transform receives chunk, encoding and a callback.
:::

:::hint
Pass null as the error and chunk as the result. Omitting the callback stalls the stream.
:::

:::solution
```js part=build-modules-packages-streams-buffers-streams-lab-mjs
  // 3. Stream-hash + gzip in a single pass via pipeline()
  const streamHash = createHash('sha256');
  let chunksSeen = 0;

  const tapHash = new Transform({
    transform(chunk, _encoding, callback) {
      chunksSeen += 1;
      streamHash.update(chunk);
      callback(null, chunk);
    },
  });
```

The hash observes source bytes before compression. Moving the tap downstream would measure a different object. Confirm with the independent digest below. An empty compressed result despite a matching digest suggests the tap swallowed its input.
:::
::::

**5 · Connect the stages and finalize the digest only after pipeline resolves.**

```js part=build-modules-packages-streams-buffers-streams-lab-mjs
  const beforeStreamRss = process.memoryUsage().rss;
  await pipeline(
    createReadStream(srcPath, { highWaterMark: 64 * 1024 }),
    tapHash,
    createGzip(),
    createWriteStream(gzPath),
  );
  const afterStreamRss = process.memoryUsage().rss;
  const streamDigest = streamHash.digest('hex');
```

The promise represents the whole chain. A failed destination rejects it and tears down the streams. Compare memory before and after with caution because two samples cannot measure peak allocation.

**6 · Check the streaming answer against a buffered read and remove the fixture.**

```js part=build-modules-packages-streams-buffers-streams-lab-mjs
  // 4. Verify digest matches buffered full-file read
  const fullBuffer = await readFile(srcPath);
  const bufferedDigest = createHash('sha256').update(fullBuffer).digest('hex');

  const srcStat = await stat(srcPath);
  const gzStat = await stat(gzPath);

  console.log('4. Source bytes:', srcStat.size, '| Gzipped bytes:', gzStat.size);
  console.log('5. Chunks processed (64 KB each):', chunksSeen);
  console.log('6. Stream vs Buffered SHA-256 match:', streamDigest === bufferedDigest);
  console.log('7. SHA-256 (first 16 hex chars):', streamDigest.slice(0, 16));
  console.log(
    '8. RSS delta during streaming (KB):',
    Math.round((afterStreamRss - beforeStreamRss) / 1024),
  );
} finally {
  await rm(workDir, { recursive: true, force: true });
}
```

A second full read is affordable only for this bounded test. Expect matching digests and a tiny gzip result from repeated A bytes. Random data would change the compression ratio even with the same chunk size.

::::complete-implementation{id="build-modules-packages-streams-buffers-streams-lab-mjs" file="buffers-streams-lab.mjs" title="buffers-streams-lab.mjs" assembled="true"}
```js
// buffers-streams-lab.mjs
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, open, readFile, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const workDir = await mkdtemp(join(tmpdir(), 'docuflow-stream-lab-'));
const srcPath = join(workDir, 'sample.pdf');
const gzPath = join(workDir, 'sample.pdf.gz');
try {
  // 1. Create a 10 MB synthetic file starting with real %PDF- magic bytes
  const fh = await open(srcPath, 'w');
  try {
    await fh.write(Buffer.from('%PDF-1.7\n', 'utf8'));
    const chunk = Buffer.alloc(64 * 1024, 0x41); // 64 KB of 'A'
    for (let i = 0; i < 160; i++) {
      await fh.write(chunk);
    }
  } finally {
    await fh.close();
  }
  // 2. Inspect first 5 bytes using Buffer (magic-byte check without loading whole file)
  const headerBuf = Buffer.alloc(5);
  const reader = await open(srcPath, 'r');
  try {
    await reader.read(headerBuf, 0, 5, 0);
  } finally {
    await reader.close();
  }
  console.log('1. Leading 5 bytes (hex):', headerBuf.toString('hex'));
  console.log('2. Leading 5 bytes (ascii):', headerBuf.toString('ascii'));
  console.log('3. Matches %PDF- header:', headerBuf.equals(Buffer.from('%PDF-')));
  // 3. Stream-hash + gzip in a single pass via pipeline()
  const streamHash = createHash('sha256');
  let chunksSeen = 0;

  const tapHash = new Transform({
    transform(chunk, _encoding, callback) {
      chunksSeen += 1;
      streamHash.update(chunk);
      callback(null, chunk);
    },
  });
  const beforeStreamRss = process.memoryUsage().rss;
  await pipeline(
    createReadStream(srcPath, { highWaterMark: 64 * 1024 }),
    tapHash,
    createGzip(),
    createWriteStream(gzPath),
  );
  const afterStreamRss = process.memoryUsage().rss;
  const streamDigest = streamHash.digest('hex');
  // 4. Verify digest matches buffered full-file read
  const fullBuffer = await readFile(srcPath);
  const bufferedDigest = createHash('sha256').update(fullBuffer).digest('hex');

  const srcStat = await stat(srcPath);
  const gzStat = await stat(gzPath);

  console.log('4. Source bytes:', srcStat.size, '| Gzipped bytes:', gzStat.size);
  console.log('5. Chunks processed (64 KB each):', chunksSeen);
  console.log('6. Stream vs Buffered SHA-256 match:', streamDigest === bufferedDigest);
  console.log('7. SHA-256 (first 16 hex chars):', streamDigest.slice(0, 16));
  console.log(
    '8. RSS delta during streaming (KB):',
    Math.round((afterStreamRss - beforeStreamRss) / 1024),
  );
} finally {
  await rm(workDir, { recursive: true, force: true });
}
```
::::

**Expected output (RSS delta varies slightly by OS allocator):**

```text
1. Leading 5 bytes (hex): 255044462d
2. Leading 5 bytes (ascii): %PDF-
3. Matches %PDF- header: true
4. Source bytes: 10485769 | Gzipped bytes: 10236
5. Chunks processed (64 KB each): 161
6. Stream vs Buffered SHA-256 match: true
7. SHA-256 (first 16 hex chars): cef3d7dec4a155af
8. RSS delta during streaming (KB): 7552
```

Notice how `pipeline()` streamed ~10.5 MB through 161 chunks of 64 KB, computed an exact SHA-256 digest, compressed the data to ~10 KB, and wrote it to disk in one composable pass—while keeping file cleanup guaranteed in `finally`.

## Common Mistakes and Production Failure Scenarios

1. **Omitting `.js` in relative TypeScript imports under `nodenext`.** Writing `import { AppModule } from './app.module'` causes `tsc` under `nodenext` to fail immediately (or causes `node dist/main.js` to crash with `ERR_MODULE_NOT_FOUND`). Always write the `.js` runtime extension.
2. **Using `__dirname` or `__filename` in ESM.** Those globals belong to CommonJS and throw `ReferenceError` in ESM. In Node.js 24 ESM, use `import.meta.dirname` and `import.meta.filename`.
3. **Committing `node_modules/` or ignoring `package-lock.json`.** Never commit `node_modules/` (it is platform-specific and huge), and **always** commit `package-lock.json` for applications so `npm ci` reproduces identical builds.
4. **Using `src.pipe(dest)` without error listeners.** `.pipe()` does **not** forward errors from `src` to `dest` and does not close `src` if `dest` errors, leaking open file descriptors until the process hits `EMFILE: too many open files`. Always use `pipeline()` from `node:stream/promises`.
5. **Concatenating chunks with `string += chunk` on multi-byte UTF-8 data.** A 3-byte or 4-byte UTF-8 character (like an emoji or accented letter) can split across two 64 KB `Buffer` chunks. Calling `chunk.toString('utf8')` independently on each chunk corrupts that split character. Collect chunks in `Buffer[]` and call `Buffer.concat(chunks).toString('utf8')` (for bounded small payloads) or use `TextDecoder` with `{ stream: true }`.

## Exercises and Knowledge Checks

1. **ESM vs. CJS diagnosis:** A developer creates `index.js` containing `import http from 'node:http';` in a new folder with no `package.json`, runs `node index.js`, and sees a syntax warning or module type error (or overhead of module detection). What two ways can they make Node.js unequivocally treat the file as ESM?
2. **`package-lock.json` verification:** Suppose `package.json` specifies `"pg": "^8.23.1"`, and `package-lock.json` records `8.23.1`. Tomorrow `pg` publishes `8.24.0`. What version does `npm ci` install? What happens if someone edits `package.json` to `"pg": "^9.0.0"` without updating `package-lock.json` and runs `npm ci`?
3. **Byte vs. character length:** In Node.js, evaluate `'café'.length` versus `Buffer.byteLength('café', 'utf8')`. Explain why HTTP `Content-Length` headers must always use `Buffer.byteLength`, never `string.length`.
4. **Stream error propagation:** Modify `buffers-streams-lab.mjs` to point `createReadStream` at a non-existent file. Confirm that `pipeline()` rejects cleanly inside the `try/finally` block and still removes the temporary directory without leaving an unhandled `'error'` event crash.

## References and Further Reading

- [Node.js ECMAScript Modules Documentation](https://nodejs.org/api/esm.html) — Official specification of `"type": "module"`, file extension rules, and `import.meta`.
- [TypeScript Modules — Theory and `nodenext`](https://www.typescriptlang.org/docs/handbook/modules/theory.html) — Authoritative explanation of how TypeScript resolves `.js` specifiers in `.ts` files.
- [Node.js Streams Documentation](https://nodejs.org/api/stream.html) — Complete API reference for `Readable`, `Writable`, `Transform`, backpressure, and `stream/promises` `pipeline()`.
