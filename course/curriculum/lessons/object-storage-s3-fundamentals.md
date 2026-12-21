## Prerequisites and Learning Objectives

This lesson builds on [Memory, Persistence, and How File Systems Work](/lesson/memory-persistence-filesystems), [Reverse Proxies, API Gateways, and Load Balancers](/lesson/proxies-load-balancers), [Streams, Backpressure, and Multipart Form Uploads](/lesson/streams-backpressure-multipart), and [RBAC, Multi-Tenancy Models, and Tenant Isolation Boundaries](/lesson/rbac-multitenancy-isolation). Now that you know how to validate and stream raw bytes safely, we address the central architectural question: **where do uploaded files live durably in a production backend?**

By the end of this lesson, you will be able to:

- Explain why storing user uploads on a server's local filesystem fails under container restarts, immutable deployments, and horizontal scaling.
- Contrast **hierarchical POSIX filesystems** (directories, inodes, in-place byte mutations) with **flat key-value object storage** (buckets, opaque keys, immutable objects, metadata).
- Explain why storing multi-megabyte binary files inside PostgreSQL `bytea` columns degrades database caching, WAL volume, and backup speed.
- Describe the **S3-compatible API ecosystem** (AWS S3, Cloudflare R2, MinIO, Google Cloud Storage S3 interoperability, and local Moto emulation) and the difference between virtual-hosted-style and path-style addressing.
- Trace how **AWS Signature Version 4 (SigV4)** authenticates every HTTP request to object storage without ever sending the secret access key over the wire.
- Design **private-by-default buckets** with tenant-prefixed object keys and explain how public bucket misconfigurations cause catastrophic multi-tenant data breaches.

---

## The Engineering Problem: Why Local Container Disks Break Production

When you first add file uploads to a backend, writing to `./uploads/<id>.pdf` on the server's local disk feels effortless. In production, local disk storage fails in four immediate ways:

```mermaid
flowchart TD
    LB["Load Balancer (Round Robin)"] --> API1["API Container 1 (Local Disk: has doc-123.pdf)"]
    LB --> API2["API Container 2 (Local Disk: empty!)"]
    U["User Upload POST -> API 1"] --> LB
    D["User Download GET -> API 2 -> 404 File Not Found!"] --> LB
```

1. **Horizontal scaling breaks immediately**: A load balancer routes `POST /upload` to Container 1 (which writes `doc-123.pdf` to its local `/var/app/uploads`). Two seconds later, the user's `GET /download` lands on Container 2, whose local disk has no idea `doc-123.pdf` exists—returning a spurious `404 Not Found`.
2. **Ephemeral container filesystems destroy data on deploy**: Modern platforms (Docker, Kubernetes, ECS, Fly.io, Cloud Run) treat application containers as disposable. Every code deployment, auto-scaling shrink, or crash restart discards the container's writable overlay filesystem—wiping out every uploaded document.
3. **Single-machine durability limits**: A single server's attached SSD can fail catastrophically, fill up to 100% (crashing both the API and OS logging), or require complex manual backup snapshots.
4. **Why not store files inside PostgreSQL `bytea` columns?**: Putting 10 MB PDFs into PostgreSQL solves multi-instance sharing, but creates severe operational pain: every upload bloats PostgreSQL's Write-Ahead Log (WAL) and replication lag, evicts hot relational rows and B-tree index pages from `shared_buffers` and the OS page cache, turns `pg_dump` backups from seconds into hours, and forces you to pay expensive database IOPS for static binary blobs.

The right architecture separates **structured metadata** (PostgreSQL: document titles, workspace ownership, quotas, permissions, processing status, SHA-256 digests) from **immutable binary blobs** (**Object Storage**: the raw PDF and text bytes).

---

## Object Storage vs. POSIX Filesystems

A POSIX filesystem (ext4, XFS, APFS) was designed for a single operating system to open files, seek to byte offset `4096`, overwrite 12 bytes in place, and organize files in nested directory trees backed by inodes.

**Object storage** deliberately discards POSIX features (in-place random byte edits, file locks, hard links, true directories) in exchange for massive horizontal scalability, replication across multiple physical datacenters (availability zones), and simple HTTP-based access:

| Dimension | POSIX Filesystem | Object Storage (S3 Model) |
| :--- | :--- | :--- |
| Namespace | Hierarchical tree of directories and inodes | **Flat key-value space** inside a **Bucket** |
| Access Protocol | OS syscalls (`open`, `read`, `write`, `rename`) | Stateless **HTTP/HTTPS** (`PUT`, `GET`, `HEAD`, `DELETE`) |
| Mutability | Supports partial in-place byte overwrites | **Immutable objects**: to change 1 byte, upload a full new object (or new key) |
| Metadata | Fixed inode fields (size, mtime, mode, uid) | Arbitrary HTTP headers (`Content-Type`, `ETag`, custom `x-amz-meta-*`) |
| Durability | Single disk / RAID / attached volume | Replicated / erasure-coded across multiple zones (e.g., 99.999999999% "11 nines") |
| Directory Listing | `readdir()` on directory inode | Prefix scan (`ListObjectsV2` with `Prefix` + `Delimiter`) |

### Buckets, Keys, and the Illusion of "Folders"

An object store has only two naming levels:

- **Bucket**: A top-level namespace and security/billing boundary (for example, `docuflow-prod-documents` or locally `docuflow-local`). Bucket policies, encryption-at-rest settings, lifecycle expiration rules, and access logs are attached to the bucket.
- **Object Key**: A UTF-8 string (up to 1,024 bytes in S3) that uniquely identifies an object within a bucket, such as:

```text
workspaces/acme/documents/9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d/upload-7f3a91c0
```

Those `/` characters are **just ordinary characters in a flat string key**, not actual directories! There is no directory inode to `mkdir` before uploading, and deleting the last key with prefix `workspaces/acme/` does not leave behind an "empty folder." Object storage UIs merely render `/` as visual folders using `Prefix` and `Delimiter='/'` queries.

### Why Immutability Simplifies Concurrency

In a POSIX filesystem, if Process A reads `doc.pdf` while Process B overwrites it in place, Process A can observe a torn hybrid of old and new bytes. In S3-compatible object storage, every `PUT` is **atomic and strongly consistent** (read-after-write consistency):

- Readers see either the complete old object or the complete new object—never half-written bytes.
- Better yet, if you give every upload a **unique immutable key** (including a fresh `uploadId` UUID or content SHA-256 suffix), concurrent uploads never even overwrite each other! PostgreSQL remains the single transactional authority deciding *which* `object_key` is currently attached to a document row.

---

## The S3-Compatible API Ecosystem

Although Amazon launched Simple Storage Service (S3) in 2006, its HTTP wire protocol became the universal industry standard for object storage. Writing your backend against the standard S3 SDK (`@aws-sdk/client-s3`) keeps your code portable across providers by changing only configuration environment variables:

- **Production cloud providers**: AWS S3, Cloudflare R2 (zero egress fees), Backblaze B2, DigitalOcean Spaces, Wasabi, and Google Cloud Storage (via S3 interoperability mode).
- **Self-hosted / on-premise**: MinIO, Ceph RADOS Gateway, Garage, RustFS.
- **Local development and CI testing**: **Moto** (`motoserver/moto`), a lightweight, fast, in-memory/local S3-compatible server that speaks authentic S3 HTTP XML/JSON APIs and SigV4 presigned URLs without requiring cloud credentials or internet access.

### Virtual-Hosted-Style vs. Path-Style URLs

When an S3 client targets bucket `docuflow-local` and key `workspaces/acme/doc.pdf`, two URL layouts exist:

1. **Virtual-hosted-style** (AWS S3 production default):
   `https://docuflow-local.s3.us-east-1.amazonaws.com/workspaces/acme/doc.pdf`
   Works with cloud wildcard DNS (`*.s3.amazonaws.com`).
2. **Path-style** (required for local emulators like Moto or MinIO on `127.0.0.1`):
   `http://127.0.0.1:59000/docuflow-local/workspaces/acme/doc.pdf`
   Because `docuflow-local.127.0.0.1` is not a valid DNS hostname, local emulators require `forcePathStyle: true` in the `S3Client` configuration! Forgetting `forcePathStyle: true` when setting a custom `endpoint` is one of the most common local-dev S3 bugs—it causes `ENOTFOUND docuflow-local.127.0.0.1`.

---

## How S3 Request Signing (AWS SigV4) Works

Every HTTP request to a private S3 bucket—whether `PutObject`, `GetObject`, `HeadObject`, or `DeleteObject`—must prove to S3 that the caller possesses a valid `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, and that nobody tampered with the method, path, headers, or body in transit.

Sending the raw `AWS_SECRET_ACCESS_KEY` in an `Authorization` header (like HTTP Basic Auth) would be risky if logged or replayed. Instead, S3 uses **AWS Signature Version 4 (SigV4)**—an HMAC-SHA256 cryptographic signature computed over a canonicalized summary of the HTTP request:

```mermaid
flowchart LR
    REQ["HTTP Request (Method, URI, Query, Signed Headers, Payload SHA-256)"] --> CAN["1. Canonical Request String"]
    CAN --> STS["2. StringToSign (Algorithm + Timestamp + Scope + SHA256(Canonical))"]
    KEY["AWS_SECRET_ACCESS_KEY + Date + Region + 's3'"] --> DER["3. Derived Signing Key (4 Nested HMAC-SHA256 Calls)"]
    STS --> SIG["4. Signature = HMAC-SHA256(SigningKey, StringToSign)"]
    DER --> SIG
    SIG --> HDR["5. Attach Authorization Header (or Query Params for Presigned URLs)"]
```

Let's trace the five deterministic steps:

1. **Canonical Request**: Normalize the HTTP verb (`GET`), URI-encoded path, alphabetically sorted query parameters, lowercased sorted signed headers (`host;x-amz-content-sha256;x-amz-date`), and the hex SHA-256 hash of the request body (or `UNSIGNED-PAYLOAD` for streaming/presigned requests).
2. **String to Sign**: Combine the algorithm (`AWS4-HMAC-SHA256`), ISO-8601 UTC timestamp (`20261221T150000Z`), credential scope (`20261221/us-east-1/s3/aws4_request`), and the SHA-256 hash of step 1.
3. **Key Derivation**: Derive a date- and service-scoped signing key using four chained HMAC-SHA256 calls:
   - `kDate = HMAC("AWS4" + secretKey, "20261221")`
   - `kRegion = HMAC(kDate, "us-east-1")`
   - `kService = HMAC(kRegion, "s3")`
   - `kSigning = HMAC(kService, "aws4_request")`
4. **Signature**: Compute `signature = hex(HMAC(kSigning, stringToSign))`.
5. **Verification on S3**: S3 looks up the secret key for the provided `AccessKeyId`, recomputes the exact same HMAC over the received HTTP request, and compares signatures in constant time. If the timestamp is skewed by more than 15 minutes (preventing replay attacks) or a single header/query parameter/byte was altered, S3 rejects the request with `403 SignatureDoesNotMatch`.

Understanding SigV4 demystifies **presigned URLs** in the next lesson: a presigned URL is simply the exact same SigV4 signature placed in URL query parameters (`X-Amz-Algorithm`, `X-Amz-Credential`, `X-Amz-Date`, `X-Amz-Expires`, `X-Amz-SignedHeaders`, `X-Amz-Signature`) instead of the `Authorization` header!

---

## Private-by-Default Buckets and Multi-Tenant Isolation

Misconfigured public S3 buckets are among the most frequent causes of large-scale data breaches. A recurring anti-pattern is making a bucket publicly readable (`s3:GetObject` to `*`) and assuming that UUID object keys are "unguessable."

That assumption fails in practice:
- URLs leak into browser histories, `Referer` headers, proxy logs, screenshots, and shared Slack messages.
- Once a user is removed from a workspace (or their session is revoked), a permanent public URL **continues to work forever**—completely bypassing your [Workspace RBAC and Tenant Isolation](/lesson/rbac-multitenancy-isolation) rules.
- If a bucket also mistakenly permits `s3:ListBucket`, anyone can enumerate every tenant's keys in one HTTP call.

### The Production Security Posture for Multi-Tenant Object Storage

1. **Block All Public Access at the bucket level**: Zero anonymous `GetObject`, `PutObject`, or `ListBucket` permissions. Only your backend service's IAM role/credentials can access the bucket directly.
2. **Server-Side Encryption (SSE-S3 / SSE-KMS)**: Encrypt objects at rest automatically so raw storage media theft reveals nothing.
3. **Tenant-prefixed, server-generated keys**: Never let clients pick object keys (which could allow overwriting another tenant's key or injecting path traversal characters like `../`). Always construct keys server-side as:
   `workspaces/<workspaceId>/documents/<documentId>/<uploadId>`
4. **Mediate every read and write through your API's authorization layer**: Only after verifying the user's live session and workspace membership in PostgreSQL does your backend mint a short-lived (e.g., 60-second) presigned URL scoped to that single object key.

---

## Executable Local Experiment: Computing an Authentic AWS SigV4 Signature from Scratch

Before relying on `@aws-sdk/client-s3` as a black box, let's compute a complete, spec-compliant **AWS SigV4** signing key and `Authorization` header using **Node.js 24 built-ins only** (`node:crypto`), and verify it against the official AWS SigV4 mechanics.

Save as `sigv4-lab.mjs`:

**Build `sigv4-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 4 · sigv4-lab.mjs.** Add this immediately after the preceding part in `sigv4-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-object-storage-s3-fundamentals-0152
// sigv4-lab.mjs
// Dependencies: Node.js 24 built-ins only
import { createHash, createHmac } from 'node:crypto';

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return createHmac('sha256', key).update(data).digest();
}

function signS3Request({
  method,
  host,
  path,
  query = '',
  region,
  accessKeyId,
  secretAccessKey,
  amzDate, // e.g. '20261221T150000Z'
  payload = '',
}) {
  const dateStamp = amzDate.slice(0, 8); // YYYYMMDD
  const payloadHash = sha256Hex(payload);

```

**Check this part.** Dependencies: Node.js 24 built-ins only import { createHash, createHmac } from 'node:crypto'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-object-storage-s3-fundamentals-0152-practice-1" type="testing-challenge" title="Verify the failure boundary in sigv4-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `sigv4-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 4 · Step 1: Canonical headers (must be lowercase and sorted alphabetically).** Add this immediately after the preceding part in `sigv4-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-object-storage-s3-fundamentals-0152
  // Step 1: Canonical headers (must be lowercase and sorted alphabetically)
  const canonicalHeaders =
    `host:${host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';

  const canonicalRequest = [
    method.toUpperCase(),
    path,
    query,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  // Step 2: String to Sign
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  // Step 3: Derive scoped signing key
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');

```

**Check this part.** Step 1: Canonical headers (must be lowercase and sorted alphabetically) `x-amz-content-sha256:${payloadHash}\n` + Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 4 · Step 4: Final HMAC-SHA256 signature.** Add this immediately after the preceding part in `sigv4-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-object-storage-s3-fundamentals-0152
  // Step 4: Final HMAC-SHA256 signature
  const signature = createHmac('sha256', kSigning)
    .update(stringToSign)
    .digest('hex');

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return { canonicalRequest, stringToSign, signature, authorization, payloadHash };
}

const signed = signS3Request({
  method: 'PUT',
  host: '127.0.0.1:59000',
  path: '/docuflow-local/workspaces/acme/documents/doc-1/upload-1',
  region: 'us-east-1',
  accessKeyId: 'local',
  secretAccessKey: 'local',
  amzDate: '20261221T150000Z',
  payload: '%PDF-1.7\n%%EOF\n',
});

console.log('--- Canonical Request ---\n' + signed.canonicalRequest);
console.log('\n--- String to Sign ---\n' + signed.stringToSign);
console.log('\n--- Authorization Header ---\n' + signed.authorization);

```

**Check this part.** Step 4: Final HMAC-SHA256 signature const signature = createHmac('sha256', kSigning) Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 4 · Prove tamper detection: altering a single byte of the payload changes the signature.** Add this immediately after the preceding part in `sigv4-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-object-storage-s3-fundamentals-0152
// Prove tamper detection: altering a single byte of the payload changes the signature
const tampered = signS3Request({
  method: 'PUT',
  host: '127.0.0.1:59000',
  path: '/docuflow-local/workspaces/acme/documents/doc-1/upload-1',
  region: 'us-east-1',
  accessKeyId: 'local',
  secretAccessKey: 'local',
  amzDate: '20261221T150000Z',
  payload: '%PDF-1.7\n%%EOF!', // 1 byte changed
});

console.log('\n--- Tamper Proof ---');
console.log({
  originalSignature: signed.signature,
  tamperedSignature: tampered.signature,
  signaturesMatch: signed.signature === tampered.signature,
});
```

**Check this part.** Prove tamper detection: altering a single byte of the payload changes the signature const tampered = signS3Request({ Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-object-storage-s3-fundamentals-0152" file="sigv4-lab.mjs" title="Complete sigv4-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// sigv4-lab.mjs
// Dependencies: Node.js 24 built-ins only
import { createHash, createHmac } from 'node:crypto';

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return createHmac('sha256', key).update(data).digest();
}

function signS3Request({
  method,
  host,
  path,
  query = '',
  region,
  accessKeyId,
  secretAccessKey,
  amzDate, // e.g. '20261221T150000Z'
  payload = '',
}) {
  const dateStamp = amzDate.slice(0, 8); // YYYYMMDD
  const payloadHash = sha256Hex(payload);

  // Step 1: Canonical headers (must be lowercase and sorted alphabetically)
  const canonicalHeaders =
    `host:${host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';

  const canonicalRequest = [
    method.toUpperCase(),
    path,
    query,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  // Step 2: String to Sign
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  // Step 3: Derive scoped signing key
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');

  // Step 4: Final HMAC-SHA256 signature
  const signature = createHmac('sha256', kSigning)
    .update(stringToSign)
    .digest('hex');

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return { canonicalRequest, stringToSign, signature, authorization, payloadHash };
}

const signed = signS3Request({
  method: 'PUT',
  host: '127.0.0.1:59000',
  path: '/docuflow-local/workspaces/acme/documents/doc-1/upload-1',
  region: 'us-east-1',
  accessKeyId: 'local',
  secretAccessKey: 'local',
  amzDate: '20261221T150000Z',
  payload: '%PDF-1.7\n%%EOF\n',
});

console.log('--- Canonical Request ---\n' + signed.canonicalRequest);
console.log('\n--- String to Sign ---\n' + signed.stringToSign);
console.log('\n--- Authorization Header ---\n' + signed.authorization);

// Prove tamper detection: altering a single byte of the payload changes the signature
const tampered = signS3Request({
  method: 'PUT',
  host: '127.0.0.1:59000',
  path: '/docuflow-local/workspaces/acme/documents/doc-1/upload-1',
  region: 'us-east-1',
  accessKeyId: 'local',
  secretAccessKey: 'local',
  amzDate: '20261221T150000Z',
  payload: '%PDF-1.7\n%%EOF!', // 1 byte changed
});

console.log('\n--- Tamper Proof ---');
console.log({
  originalSignature: signed.signature,
  tamperedSignature: tampered.signature,
  signaturesMatch: signed.signature === tampered.signature,
});
```
::::
Run it:

```bash
node sigv4-lab.mjs
```

Expected output:

```text
--- Canonical Request ---
PUT
/docuflow-local/workspaces/acme/documents/doc-1/upload-1

host:127.0.0.1:59000
x-amz-content-sha256:6b2003a...
x-amz-date:20261221T150000Z

host;x-amz-content-sha256;x-amz-date
6b2003a...

--- String to Sign ---
AWS4-HMAC-SHA256
20261221T150000Z
20261221/us-east-1/s3/aws4_request
...

--- Authorization Header ---
AWS4-HMAC-SHA256 Credential=local/20261221/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=...

--- Tamper Proof ---
{
  originalSignature: '...',
  tamperedSignature: '...',
  signaturesMatch: false
}
```

Notice how changing a single trailing byte (`\n` to `!`) alters `x-amz-content-sha256`, which alters the canonical request hash, which completely changes the final HMAC signature. The secret key never left your server.

---

## Common Mistakes and Production Failure Scenarios

1. **Forgetting `forcePathStyle: true` with local S3 emulators**: Against Moto or MinIO on `http://127.0.0.1:59000`, omitting `forcePathStyle: true` makes the SDK send requests to `http://docuflow-local.127.0.0.1:59000`, which fails DNS resolution immediately. Enable `forcePathStyle: Boolean(endpoint)` automatically whenever a custom `S3_ENDPOINT` is set.
2. **No HTTP timeouts on `S3Client`**: Without explicit `connectionTimeout` (e.g., 2,000 ms) and `requestTimeout` (e.g., 5,000 ms) and bounded `maxAttempts` (e.g., 2), a stalled S3 network connection can pin Node.js requests indefinitely until your upstream proxy returns `504 Gateway Timeout`.
3. **Using client filenames in S3 keys**: Storing `workspaces/acme/${file.originalname}` lets two documents named `report.pdf` overwrite each other, exposes sensitive filenames in S3 access logs, and creates URL-encoding edge cases with spaces, emojis, or `../` segments.
4. **Auto-creating buckets in production application startup**: Calling `CreateBucket` inside a production API server requires overly broad IAM permissions (`s3:CreateBucket`). Only run `ensureLocalBucket()` when targeting a local development endpoint; in production, provision the bucket with strict private policies via Infrastructure as Code (Terraform/CDK).
5. **Clock skew causing `RequestTimeTooSkewed`**: SigV4 rejects requests whose `x-amz-date` differs from S3's clock by more than 15 minutes. Always keep NTP time synchronization active on hosts and containers.

---

## Exercises and Knowledge Checks

1. **Key Design Critique**: A teammate proposes storing DocuFlow files at S3 key `<documentId>.pdf`. List two operational or security disadvantages compared to `workspaces/<workspaceId>/documents/<documentId>/<uploadId>`.
2. **SigV4 Tamper Experiment**: In `sigv4-lab.mjs`, keep the payload identical, but change the `path` from `workspaces/acme/...` to `workspaces/other/...`. Confirm that the signature changes completely, demonstrating why a signed request for one tenant's object cannot be redirected to another tenant's object.
3. **Architecture Comparison**: Your team is debating storing 500 KB PDF invoices in PostgreSQL `bytea` vs. private S3 + PostgreSQL metadata. List three concrete operational impacts on PostgreSQL backups, buffer cache efficiency, and replication WAL volume if you choose `bytea` at 5 million invoices (2.5 TB).
4. **URL Style Translation**: Given bucket `docuflow-prod`, region `eu-west-1`, and key `workspaces/w1/documents/d1/u1`, write both its **virtual-hosted-style** URL and its **path-style** URL.

---

::::exercise{id="ex-m06-s3-canonicalization" type="your-turn" title="Use the signing lab to change one canonical request header while keeping its value in the ordinary request. Explain which byte sequence is signed and write an assertion showing why canonicalization must be deterministic."}
**Your task.** Compare the canonical header text before deriving the signature. Header names are lowercased and sorted.

**Constraints.** Use only concepts introduced in this lesson. Keep the example isolated and state the assumption behind your answer.

**Acceptance criteria.** Your response includes a reproducible check, the expected result, and one limitation of the chosen approach.

:::hint{title="Start with the invariant"}
Write down which state or behavior must remain true when the request is repeated or a dependency fails.
:::

:::hint{title="Choose one observable check"}
Turn the invariant into an assertion, query result, route status, or measured plan that another learner can reproduce.
:::

:::solution
For a character such as `€`, UTF-8 uses three bytes. `Buffer.byteLength('€', 'utf8')` returns `3`, while `'€'.length` returns `1` because JavaScript string length counts UTF-16 code units. Use byte length for upload limits and `Content-Length` checks. Verify the invariant with `node -e "console.log(Buffer.byteLength('€', 'utf8'))"`. Byte length still does not tell you whether the content is safe or valid for a particular file format.

**Trade-off.** The reference answer assumes the scale and failure model stated in the prompt. Different workloads can justify another design if the same invariant is verified.

**Verification.** Complete the task in the lesson’s existing lab or test file, run its stated command, and compare the observed result with the acceptance criteria.
:::
::::

## References and Further Reading

- [AWS S3 User Guide](https://docs.aws.amazon.com/s3/)
- [AWS Signature Version 4 Signing Process](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv4.html)
- [Moto: Mock AWS Services Server Documentation](https://docs.getmoto.org/en/latest/docs/server_mode.html)
- [Cloudflare R2 S3 API Compatibility](https://developers.cloudflare.com/r2/api/s3/api/)
