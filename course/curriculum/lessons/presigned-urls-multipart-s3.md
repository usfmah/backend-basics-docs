## Prerequisites and Learning Objectives

This lesson builds on [Streams, Backpressure, and Multipart Form Uploads](/lesson/streams-backpressure-multipart), [Local Disk Limitations, Object Storage, and S3-Compatible APIs](/lesson/object-storage-s3-fundamentals), and [CORS, CSRF, XSS, SQL Injection, and OWASP Defenses](/lesson/web-security-cors-csrf-xss-injection). Now that we have private S3 buckets and understand SigV4 signatures, we examine the most important scalability pattern for file-heavy backends: **removing your API server from the bulk byte-transfer path**.

By the end of this lesson, you will be able to:

- Compare **proxy-through-API uploads** against **direct-to-S3 presigned `PUT` uploads** across bandwidth cost, memory usage, latency, and security trade-offs.
- Design the **two-phase direct upload choreography** (`POST /upload-url` -> client `PUT` to S3 -> `POST /complete-upload`) so PostgreSQL never points to nonexistent or unverified objects.
- Explain how **presigned `GET` URLs** delegate time-bounded, single-object read authorization to S3 while enforcing short TTLs (60 seconds), `ResponseContentDisposition: attachment`, and `Cache-Control: no-store` to prevent stored XSS and link leakage.
- Trace the four-step **S3 Multipart Upload protocol** (`CreateMultipartUpload`, `UploadPart`, `CompleteMultipartUpload`, `AbortMultipartUpload`) for large files (100 MB to 5 TB), parallel chunk uploads, and network-drop resumability.

---

## The Engineering Problem: The Double-Bandwidth Bottleneck

Suppose 200 concurrent users upload 25 MB PDF manuals and download 25 MB reports. If your NestJS API proxies every byte:

```text
Client --(25 MB)--> Reverse Proxy --(25 MB)--> NestJS API --(25 MB)--> S3
```

Look at what your API tier pays on every upload and download:
1. **2× network bandwidth**: Every byte enters your API server's network interface and immediately leaves it again.
2. **Long-lived occupied connections**: A user on a 2 Mbps mobile uplink holds an API HTTP connection open for **100 seconds** per 25 MB upload—tying up reverse-proxy timeouts, worker memory, and graceful-shutdown drain windows.
3. **Scaling API compute just to move bytes**: Your CPU- and database-oriented API servers now have to autoscale simply because users are downloading big PDFs, even though S3 itself is engineered to serve terabits per second directly.

If your API server handles only the **tiny control plane** (authentication, workspace RBAC, quota checks, metadata, and issuing cryptographic tickets) while clients transfer raw bytes **directly to and from S3** (the **data plane**), a modest 2-vCPU API fleet can effortlessly support thousands of concurrent uploads and downloads.

---

## How Presigned URLs Work

A **presigned URL** is a regular HTTPS S3 URL whose query string carries an AWS SigV4 signature computed by your backend server using your server's private IAM credentials:

```text
https://docuflow-prod.s3.us-east-1.amazonaws.com/workspaces/acme/documents/doc-1/u-91
  ?X-Amz-Algorithm=AWS4-HMAC-SHA256
  &X-Amz-Credential=AKIA.../20261221/us-east-1/s3/aws4_request
  &X-Amz-Date=20261221T150000Z
  &X-Amz-Expires=60
  &X-Amz-SignedHeaders=content-type%3Bhost
  &X-Amz-Signature=9f2c8b41...
```

Notice four essential security properties of this URL:

1. **Zero network round-trip to generate**: Signing is purely local HMAC-SHA256 math inside your NestJS service—it takes under 0.1 milliseconds and does not call S3.
2. **Scoped to a single HTTP method and exact object key**: A URL signed for `PUT .../doc-1/u-91` cannot `GET` that object, cannot `DELETE` it, and cannot `PUT` to `.../doc-2/u-91`—changing even one character invalidates `X-Amz-Signature`.
3. **Time-bounded**: Once `X-Amz-Date + X-Amz-Expires` passes, S3 rejects the URL with `403 AccessDenied (Request has expired)`.
4. **Header constraints are cryptographically locked**: Any header included in `X-Amz-SignedHeaders` (such as `content-type` or `content-length`) **must** be sent verbatim by the client, or S3 rejects the upload with `403 SignatureDoesNotMatch`.

---

## Two-Phase Direct-to-S3 Upload Choreography

Because the client uploads directly to S3, your backend does **not** automatically know when the upload finished—or whether the client uploaded a valid PDF instead of an empty file or a renamed HTML script!

Never mark a document `QUEUED` or `READY` at the moment you issue a presigned `PUT` URL. Instead, use a **two-phase choreography** (Intent -> Direct Transfer -> Completion):

```mermaid
sequenceDiagram
    participant C as Client (Browser / CLI)
    participant API as DocuFlow API (NestJS)
    participant PG as PostgreSQL
    participant S3 as Private S3 Bucket

    C->>API: 1. POST .../documents/:id/upload-url (mimeType, byteSize)
    API->>API: Verify session + writer role + allowed mimeType + size <= 10 MB
    API->>PG: Check doc is PENDING_UPLOAD, verify quota headroom, insert upload_intent
    API->>API: Sign presigned PUT URL locally (TTL 300s, locked Content-Type & Content-Length)
    API-->>C: 201 Created { uploadId, uploadUrl, requiredHeaders, expiresAt }

    C->>S3: 2. PUT uploadUrl (Raw PDF/Text Bytes + requiredHeaders)
    S3-->>C: 200 OK (ETag)

    C->>API: 3. POST .../documents/:id/complete-upload { uploadId }
    API->>S3: 4. GetObject (Verify bytes exist, magic bytes / UTF-8, exact size, SHA-256)
    S3-->>API: Raw bytes stream
    API->>PG: 5. BEGIN -> FOR UPDATE workspace quota -> UPDATE doc to QUEUED -> COMMIT
    API-->>C: 200 OK { id, status: 'QUEUED', byteSize, contentSha256 }
```

Look closely at what happens in every failure mode:

- **Client abandons after Step 1**: PostgreSQL still has the document in `PENDING_UPLOAD`, zero workspace quota was deducted, and `upload_intents.expires_at` expires after 5 minutes.
- **Client uploads to S3 in Step 2, then crashes before Step 3**: The object sits unreferenced in S3; our background **orphan cleanup sweep** (covered in [File Validation, SHA-256 Integrity, Concurrent Quotas, and Orphan Cleanup](/lesson/integrity-quotas-cleanup)) detects expired incomplete `upload_intents` and deletes the orphaned S3 object.
- **Client uploads a spoofed HTML file in Step 2 and calls Step 3**: Step 4 reads the bytes from S3, detects missing `%PDF-` magic bytes, deletes the invalid object from S3, and rejects Step 3 with `422 Unprocessable Entity`—the document never enters `QUEUED`!

### Locking `Content-Type` and `Content-Length` in Presigned `PUT` URLs

When generating a presigned `PUT` URL with `@aws-sdk/s3-request-presigner`, always pass `ContentType` and `ContentLength` into `PutObjectCommand`:

```ts
const command = new PutObjectCommand({
  Bucket: bucket,
  Key: objectKey,
  ContentType: expectedMimeType,
  ContentLength: expectedByteSize,
});

const uploadUrl = await getSignedUrl(s3Client, command, {
  expiresIn: 300, // 5 minutes
});
```

Why lock `ContentLength`? Without a signed `Content-Length`, a malicious user who told your API `byteSize: 1024` (passing your quota pre-check) could `PUT` a **5 GB** file straight to your S3 bucket using that presigned URL, running up your storage bill before Step 3 even runs! With `ContentLength` signed, S3 itself rejects any `PUT` whose body length differs from `expectedByteSize`.

*(Note on Browser CORS: When a browser frontend issues a cross-origin `PUT` to S3, the S3 bucket's CORS configuration must allow the frontend origin, the `PUT` method, and the `Content-Type` header. Server-to-server clients and `curl` do not enforce CORS.)*

---

## Secure Presigned `GET` Downloads

Downloads follow the exact same control-plane vs. data-plane split, with even tighter security controls:

1. **Authorize first**: `GET /api/v1/workspaces/:workspaceId/documents/:id/download` runs `WorkspaceAccessGuard` (verifying active session + at least `reader` role in `:workspaceId`) and queries `SELECT object_key, title, mime_type FROM documents WHERE workspace_id = $1 AND id = $2 AND object_key IS NOT NULL`.
2. **Very short TTL (`expiresIn: 60`)**: The client fetches the URL immediately upon clicking "Download." A 60-second expiry window limits the blast radius if a user copies and pastes the download URL into chat or if the URL appears in a browser history log. (Note: once an HTTP download starts within those 60 seconds, S3 keeps streaming the response even if the transfer takes several minutes!)
3. **Force `ResponseContentDisposition: 'attachment'`**: This instructs S3 to add `Content-Disposition: attachment; filename="..."` to its HTTP response headers. Even if an attacker somehow smuggled HTML or JavaScript inside a file, the browser **downloads the file to disk instead of rendering/executing it inline**, neutralizing stored XSS on the storage domain.
4. **Sanitize the download filename**: Strip quotes, newlines (`\r`, `\n`), backslashes, and control characters from the document title before interpolating it into `attachment; filename="..."` to prevent HTTP header injection.
5. **Prevent caching of the API response**: Return `Cache-Control: no-store` on the `/download` API response so neither shared proxies nor browser caches retain signed URLs after a user logs out.

---

## S3 Multipart Uploads for Very Large Files (100 MB – 5 TB)

Single-request `PUT` to S3 has two practical limits: S3 caps single `PUT` objects at **5 GB**, and more importantly, uploading a 500 MB video over unreliable Wi-Fi with a single `PUT` means a network hiccup at 98% forces the client to restart from byte 0!

**S3 Multipart Upload** solves both problems by splitting a large file into numbered parts (**5 MB minimum per part**, except the final part; up to **10,000 parts**, enabling objects up to **5 TB**):

```mermaid
sequenceDiagram
    participant C as "Client"
    participant API as "Backend API"
    participant S3 as "S3 Object Storage"

    C->>API: "1. POST /multipart/init"
    API->>S3: "CreateMultipartUpload(Bucket, Key)"
    S3-->>API: "UploadId"
    API-->>C: "{ uploadId, partSize: 8MB }"

    loop "Parallel or Resumable Parts (PartNumber 1..N)"
        C->>API: "2. POST /multipart/part-url { uploadId, partNumber }"
        API-->>C: "Presigned UploadPart URL (TTL 300s)"
        C->>S3: "PUT part bytes -> returns ETag"
        S3-->>C: "200 OK (ETag_i)"
    end

    C->>API: "3. POST /multipart/complete { uploadId, parts: [{PartNumber, ETag}...] }"
    API->>S3: "CompleteMultipartUpload(UploadId, MultipartUpload.Parts)"
    S3-->>API: "200 OK (Assembled Atomic Object)"
    API-->>C: "200 OK (Document Ready)"
```

Key operational properties of S3 Multipart Uploads:
- **Parallelism**: Clients can upload parts 1–4 simultaneously over 4 connections, saturating high-bandwidth links.
- **Resumability**: If part 37 drops, the client retries *only* part 37—parts 1–36 are already safely stored on S3.
- **Server-side atomic assembly**: `CompleteMultipartUpload` stitches the parts together inside S3's storage fabric in milliseconds; the final object does not appear to any `GetObject` reader until completion succeeds.
- **Critical billing trap — incomplete multipart parts**: If a user uploads 40 parts (400 MB) and closes their laptop without calling `CompleteMultipartUpload` or `AbortMultipartUpload`, those 400 MB stay stored and billed **forever**—and they do *not* even show up in `ListObjectsV2`! Always configure an S3 **Bucket Lifecycle Rule** (`AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 }`) so S3 automatically garbage-collects abandoned parts after 24 hours.

---

## Proxy Upload vs. Direct Presigned Upload: Engineering Trade-Offs

When should you proxy uploads through your API versus using presigned URLs?

| Criterion | Proxy Through API | Direct Presigned `PUT` |
| :--- | :--- | :--- |
| API Bandwidth & Memory | 2× network I/O; must stream carefully | Zero bulk bytes through API |
| Client Complexity | Single HTTP request (`POST`/`PUT`) | 3-step choreography (`init` -> `PUT` -> `complete`) |
| Validation Timing | Can reject bad magic bytes mid-stream before storing | Validates during `complete-upload` (or via async quarantine) |
| Browser CORS Setup | None (same origin as API) | Requires S3 bucket CORS policy |
| Best Fit | Small files (< 1 MB), simple webhooks, strict inline inspection | Production document/media uploads (>= 1 MB), high concurrency |

In DocuFlow Milestone 5, we build the production **two-phase presigned `PUT` flow** (`POST .../upload-url` + `POST .../complete-upload`) for files up to 10 MB, and verify every uploaded file's bytes on completion before committing it into the workspace quota and processing queue.

---

## Executable Local Experiment: Presigned URL Signing & Expiry Verification

Let's write a zero-dependency Node.js 24 experiment (`presign-mechanics-lab.mjs`) that builds an authentic query-string SigV4 presigned URL (the exact mechanism `@aws-sdk/s3-request-presigner` uses under the hood) and runs a tiny local mock S3 HTTP server to prove:
1. A valid presigned `PUT` succeeds (`200 OK`).
2. Tampering with the object key or `Content-Type` fails (`403 SignatureDoesNotMatch`).
3. Waiting past `X-Amz-Expires` fails (`403 AccessDenied: Request has expired`).

Save as `presign-mechanics-lab.mjs`:

**Build `presign-mechanics-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 6 · presign-mechanics-lab.mjs.** Add this immediately after the preceding part in `presign-mechanics-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-presigned-urls-multipart-s3-0187
// presign-mechanics-lab.mjs
// Dependencies: Node.js 24 built-ins only
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const SECRET = 'demo-s3-secret';
const ACCESS_KEY = 'demo-key';
const REGION = 'us-east-1';

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const hmac = (k, s) => createHmac('sha256', k).update(s).digest();

function formatAmzDate(date) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function buildPresignedUrl({ baseUrl, method, path, contentType, expiresInSec, now = new Date() }) {
  const url = new URL(path, baseUrl);
  const amzDate = formatAmzDate(now);
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${REGION}/s3/aws4_request`;

  const params = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${ACCESS_KEY}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresInSec),
    'X-Amz-SignedHeaders': 'content-type;host',
  });
  params.sort();

```

**Check this part.** presign-mechanics-lab.mjs Dependencies: Node.js 24 built-ins only Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-presigned-urls-multipart-s3-0187-practice-1" type="testing-challenge" title="Verify the failure boundary in presign-mechanics-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `presign-mechanics-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 6 · const canonicalRequest = [.** Add this immediately after the preceding part in `presign-mechanics-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-presigned-urls-multipart-s3-0187
  const canonicalRequest = [
    method.toUpperCase(),
    url.pathname,
    params.toString(),
    `content-type:${contentType}\nhost:${url.host}\n`,
    'content-type;host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256(canonicalRequest),
  ].join('\n');

  const kSigning = hmac(
    hmac(hmac(hmac(`AWS4${SECRET}`, dateStamp), REGION), 's3'),
    'aws4_request',
  );
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  params.set('X-Amz-Signature', signature);

  url.search = params.toString();
  return url.toString();
}

```

**Check this part.** const canonicalRequest = [ `content-type:${contentType}\nhost:${url.host}\n`, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 6 · function verifyPresignedRequest(req) {.** Add this immediately after the preceding part in `presign-mechanics-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-presigned-urls-multipart-s3-0187
function verifyPresignedRequest(req) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const providedSig = url.searchParams.get('X-Amz-Signature');
  const amzDate = url.searchParams.get('X-Amz-Date');
  const expiresSec = Number(url.searchParams.get('X-Amz-Expires'));
  if (!providedSig || !amzDate || !Number.isFinite(expiresSec)) {
    return { ok: false, reason: 'Missing signature parameters' };
  }

  // Check expiry
  const iso = `${amzDate.slice(0, 4)}-${amzDate.slice(4, 6)}-${amzDate.slice(6, 8)}T${amzDate.slice(9, 11)}:${amzDate.slice(11, 13)}:${amzDate.slice(13, 15)}Z`;
  const signedAtMs = Date.parse(iso);
  if (Date.now() > signedAtMs + expiresSec * 1000) {
    return { ok: false, reason: 'Request has expired' };
  }

  // Recompute expected signature using actual method, path, and content-type
  const contentType = req.headers['content-type'] ?? '';
  const recomputed = new URL(
    buildPresignedUrl({
      baseUrl: `http://${req.headers.host}`,
      method: req.method,
      path: url.pathname,
      contentType,
      expiresInSec: expiresSec,
      now: new Date(signedAtMs),
    }),
  ).searchParams.get('X-Amz-Signature');

```

**Check this part.** function verifyPresignedRequest(req) { const url = new URL(req.url, `http://${req.headers.host}`); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 6 · const a = Buffer.from(providedSig, 'hex');.** Add this immediately after the preceding part in `presign-mechanics-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-presigned-urls-multipart-s3-0187
  const a = Buffer.from(providedSig, 'hex');
  const b = Buffer.from(recomputed, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'SignatureDoesNotMatch' };
  }
  return { ok: true };
}

const server = createServer((req, res) => {
  const result = verifyPresignedRequest(req);
  if (!result.ok) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: result.reason }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ stored: req.url.split('?')[0] }));
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

```

**Check this part.** const a = Buffer.from(providedSig, 'hex'); const b = Buffer.from(recomputed, 'hex'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-presigned-urls-multipart-s3-0187-practice-2" type="testing-challenge" title="Verify the failure boundary in presign-mechanics-lab.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `presign-mechanics-lab.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 5 of 6 · const validUrl = buildPresignedUrl({.** Add this immediately after the preceding part in `presign-mechanics-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-presigned-urls-multipart-s3-0187
try {
  const validUrl = buildPresignedUrl({
    baseUrl,
    method: 'PUT',
    path: '/docuflow-local/workspaces/acme/documents/doc-1/u-1',
    contentType: 'application/pdf',
    expiresInSec: 60,
  });

  // 1. Valid PUT
  const r1 = await fetch(validUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/pdf' },
    body: '%PDF-1.7\n%%EOF\n',
  });
  console.log('1. Valid presigned PUT:', r1.status, await r1.json());

  // 2. Tampered Content-Type (trying to sneak text/html)
  const r2 = await fetch(validUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/html' },
    body: '<script>alert(1)</script>',
  });
  console.log('2. Tampered Content-Type:', r2.status, await r2.json());

```

**Check this part.** const validUrl = buildPresignedUrl({ path: '/docuflow-local/workspaces/acme/documents/doc-1/u-1', Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 6 · 3. Tampered tenant path (trying to write into another workspace).** Add this immediately after the preceding part in `presign-mechanics-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-presigned-urls-multipart-s3-0187
  // 3. Tampered tenant path (trying to write into another workspace)
  const tamperedPathUrl = validUrl.replace('/acme/', '/other/');
  const r3 = await fetch(tamperedPathUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/pdf' },
    body: '%PDF-1.7\n%%EOF\n',
  });
  console.log('3. Tampered workspace key:', r3.status, await r3.json());

  // 4. Expired URL (signed 120s ago with 60s TTL)
  const expiredUrl = buildPresignedUrl({
    baseUrl,
    method: 'PUT',
    path: '/docuflow-local/workspaces/acme/documents/doc-1/u-2',
    contentType: 'application/pdf',
    expiresInSec: 60,
    now: new Date(Date.now() - 120_000),
  });
  const r4 = await fetch(expiredUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/pdf' },
    body: '%PDF-1.7\n%%EOF\n',
  });
  console.log('4. Expired presigned PUT:', r4.status, await r4.json());
} finally {
  server.close();
}
```

**Check this part.** 3. Tampered tenant path (trying to write into another workspace) const tamperedPathUrl = validUrl.replace('/acme/', '/other/'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-presigned-urls-multipart-s3-0187" file="presign-mechanics-lab.mjs" title="Complete presign-mechanics-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// presign-mechanics-lab.mjs
// Dependencies: Node.js 24 built-ins only
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const SECRET = 'demo-s3-secret';
const ACCESS_KEY = 'demo-key';
const REGION = 'us-east-1';

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const hmac = (k, s) => createHmac('sha256', k).update(s).digest();

function formatAmzDate(date) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function buildPresignedUrl({ baseUrl, method, path, contentType, expiresInSec, now = new Date() }) {
  const url = new URL(path, baseUrl);
  const amzDate = formatAmzDate(now);
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${REGION}/s3/aws4_request`;

  const params = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${ACCESS_KEY}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresInSec),
    'X-Amz-SignedHeaders': 'content-type;host',
  });
  params.sort();

  const canonicalRequest = [
    method.toUpperCase(),
    url.pathname,
    params.toString(),
    `content-type:${contentType}\nhost:${url.host}\n`,
    'content-type;host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256(canonicalRequest),
  ].join('\n');

  const kSigning = hmac(
    hmac(hmac(hmac(`AWS4${SECRET}`, dateStamp), REGION), 's3'),
    'aws4_request',
  );
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  params.set('X-Amz-Signature', signature);

  url.search = params.toString();
  return url.toString();
}

function verifyPresignedRequest(req) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const providedSig = url.searchParams.get('X-Amz-Signature');
  const amzDate = url.searchParams.get('X-Amz-Date');
  const expiresSec = Number(url.searchParams.get('X-Amz-Expires'));
  if (!providedSig || !amzDate || !Number.isFinite(expiresSec)) {
    return { ok: false, reason: 'Missing signature parameters' };
  }

  // Check expiry
  const iso = `${amzDate.slice(0, 4)}-${amzDate.slice(4, 6)}-${amzDate.slice(6, 8)}T${amzDate.slice(9, 11)}:${amzDate.slice(11, 13)}:${amzDate.slice(13, 15)}Z`;
  const signedAtMs = Date.parse(iso);
  if (Date.now() > signedAtMs + expiresSec * 1000) {
    return { ok: false, reason: 'Request has expired' };
  }

  // Recompute expected signature using actual method, path, and content-type
  const contentType = req.headers['content-type'] ?? '';
  const recomputed = new URL(
    buildPresignedUrl({
      baseUrl: `http://${req.headers.host}`,
      method: req.method,
      path: url.pathname,
      contentType,
      expiresInSec: expiresSec,
      now: new Date(signedAtMs),
    }),
  ).searchParams.get('X-Amz-Signature');

  const a = Buffer.from(providedSig, 'hex');
  const b = Buffer.from(recomputed, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'SignatureDoesNotMatch' };
  }
  return { ok: true };
}

const server = createServer((req, res) => {
  const result = verifyPresignedRequest(req);
  if (!result.ok) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: result.reason }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ stored: req.url.split('?')[0] }));
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

try {
  const validUrl = buildPresignedUrl({
    baseUrl,
    method: 'PUT',
    path: '/docuflow-local/workspaces/acme/documents/doc-1/u-1',
    contentType: 'application/pdf',
    expiresInSec: 60,
  });

  // 1. Valid PUT
  const r1 = await fetch(validUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/pdf' },
    body: '%PDF-1.7\n%%EOF\n',
  });
  console.log('1. Valid presigned PUT:', r1.status, await r1.json());

  // 2. Tampered Content-Type (trying to sneak text/html)
  const r2 = await fetch(validUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/html' },
    body: '<script>alert(1)</script>',
  });
  console.log('2. Tampered Content-Type:', r2.status, await r2.json());

  // 3. Tampered tenant path (trying to write into another workspace)
  const tamperedPathUrl = validUrl.replace('/acme/', '/other/');
  const r3 = await fetch(tamperedPathUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/pdf' },
    body: '%PDF-1.7\n%%EOF\n',
  });
  console.log('3. Tampered workspace key:', r3.status, await r3.json());

  // 4. Expired URL (signed 120s ago with 60s TTL)
  const expiredUrl = buildPresignedUrl({
    baseUrl,
    method: 'PUT',
    path: '/docuflow-local/workspaces/acme/documents/doc-1/u-2',
    contentType: 'application/pdf',
    expiresInSec: 60,
    now: new Date(Date.now() - 120_000),
  });
  const r4 = await fetch(expiredUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/pdf' },
    body: '%PDF-1.7\n%%EOF\n',
  });
  console.log('4. Expired presigned PUT:', r4.status, await r4.json());
} finally {
  server.close();
}
```
::::
Run it:

```bash
node presign-mechanics-lab.mjs
```

Expected output:

```text
1. Valid presigned PUT: 200 { stored: '/docuflow-local/workspaces/acme/documents/doc-1/u-1' }
2. Tampered Content-Type: 403 { error: 'SignatureDoesNotMatch' }
3. Tampered workspace key: 403 { error: 'SignatureDoesNotMatch' }
4. Expired presigned PUT: 403 { error: 'Request has expired' }
```

---

## Common Mistakes and Production Failure Scenarios

1. **Issuing 7-day presigned download URLs**: A long-lived presigned `GET` URL behaves like an unrevocable bearer token. Even if an admin revokes the user's workspace membership five minutes later, S3 keeps honoring the URL for 7 days. Keep download URL TTLs short (30–60 seconds) and mint a fresh URL on each authorized click.
2. **Omitting `ResponseContentDisposition: 'attachment'`**: Serving uploaded files inline lets browsers interpret HTML, SVG, or script-bearing files inside the storage origin, exposing other users to session theft or phishing.
3. **Not signing `Content-Length` on presigned `PUT` URLs**: Without `Content-Length` locked (or a `POST` policy with `content-length-range`), an attacker can upload gigabytes to an endpoint meant for 10 MB documents.
4. **Trusting client completion calls without inspecting S3**: If `POST /complete-upload` blindly sets `status = 'QUEUED'` without checking S3, a client can skip Step 2 entirely (leaving a broken pointer to a nonexistent object) or upload malformed data that crashes downstream background workers.
5. **Forgetting `AbortIncompleteMultipartUpload` lifecycle rules**: Abandoned mobile multipart uploads accumulate invisible storage charges month after month until someone audits S3 storage metrics.

---

## Exercises and Knowledge Checks

1. **Method Lock Proof**: In `presign-mechanics-lab.mjs`, take `validUrl` (signed for `PUT`) and send a `GET` request to it with `Content-Type: application/pdf`. Verify that the server returns `403 SignatureDoesNotMatch` and explain why.
2. **Filename Sanitization**: Write a helper `buildAttachmentHeader(title, mimeType)` that converts an untrusted document title like `Q4 "Report"\r\nX-Injected: true` into a safe `Content-Disposition: attachment; filename="Q4_Report.pdf"` header value.
3. **Multipart Sizing Calculation**: A user uploads a 250 MB file using 16 MB parts. How many parts are created, what is the size of the final part, and why would choosing 1 MB parts fail S3's multipart specification?
4. **TTL Trade-Off**: Why is a 60-second TTL safe for downloading a 2 GB file that takes 10 minutes to finish transferring over a slow connection?

---

## References and Further Reading

- [AWS S3 User Guide: Sharing Objects with Presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html)
- [AWS S3 User Guide: Uploading and Copying Objects Using Multipart Upload](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html)
- [MDN: Content-Disposition HTTP Header](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Disposition)
- [AWS SDK for JavaScript v3: @aws-sdk/s3-request-presigner](https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-aws-sdk-s3-request-presigner/)
