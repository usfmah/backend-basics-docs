## What We Are Building in This Lesson & Why

**Where We Left Off:** In [Lesson 48 — Practical](/lesson/48-practical), you spun up MinIO in Docker and built direct-to-object-storage uploads using pre-signed POST policies. That works beautifully for normal files up to 50 MB—but what happens when a legal team uploads a **250 MB scanned contract** on flaky Wi-Fi?

In [Lesson 49 — Concepts](/lesson/49-concepts), Sriniously explained why single-request uploads fall apart for large files: if the connection drops at 95%, the user starts over from 0%, and single-POST uploads hit a hard 5 GB ceiling.

Today, we will upgrade DocuFlow's Lesson 48 MinIO/S3 pipeline to handle **100 MB+ enterprise PDFs** cleanly and safely:

1. **Resumable Multipart Uploads:** Break big files into chunks (`>= 16 MB` in production, `>= 5 MB` in local testing), upload them in parallel, and **resume right where you left off** after a browser refresh or Wi-Fi drop using S3's `ListParts`.
2. **Automatic Orphan Cleanup:** Configure a **7-day S3/MinIO lifecycle rule** so abandoned uploads don't pile up forever, plus an hourly BullMQ reaper job that releases reserved PostgreSQL quota for stale `PENDING_UPLOAD` rows.
3. **HTTP Range `206` Partial Previews & Magic-Byte Sniffing:** Stream just the exact byte range a client requests (`Range: bytes=0-1023`) instead of downloading a 200 MB file, and peek at `bytes=0-4` to verify a claimed PDF truly starts with `%PDF-`!

---

## Plain-English Primer: Multipart Uploads, Orphan Cleanup & HTTP Range `206`

If you have never built an S3 multipart upload or an HTTP Range endpoint before, here is how each piece works in plain English:

1. **Pre-Signed `PUT` per Chunk (`@aws-sdk/s3-request-presigner`):** In Lesson 48, we signed one `POST` policy for the whole file. For multipart uploads, the browser slices a huge file into chunks using `file.slice(start, end)` (zero RAM bloat!), uploads each chunk with an HTTP **`PUT`** to its own signed `UploadPartCommand` URL, and collects the `ETag` header returned for each chunk. (Remember `ExposeHeaders: ['ETag']` from Lesson 48? That's why we added it!) When all chunks finish, the browser sends `{ partNumber, etag }[]` to `/multipart/complete`, and MinIO/S3 stitches them together server-side.
2. **Dynamic Part Sizing (`<= 10,000` parts):** S3 allows at most **10,000 parts** per file, and every part except the very last one must be at least **5 MB**. Using `Math.max(16 MB, Math.ceil(fileSize / 10_000))` keeps parts fast while automatically scaling up for huge files.
3. **Orphan Cleanup (Lifecycle + Reaper):** If a user uploads 4 chunks of a 200 MB file and closes their laptop, those invisible chunks still cost storage money in S3—and still eat up their workspace quota in PostgreSQL! A 7-day S3 lifecycle rule automatically sweeps abandoned chunks in storage, while our hourly BullMQ reaper aborts stale uploads older than 24 hours and refunds `workspace.usedBytes`.
4. **HTTP Range `206 Partial Content`:** Think of a 500-page PDF like a printed book. Instead of mailing the entire 500-page book just to read page 1, the client asks for `Range: bytes=0-1023`. Your server replies **`206 Partial Content`** with `Content-Range: bytes 0-1023/<total>` and streams only those 1,024 bytes. If the client asks for bytes past the end of the file, your server replies **`416 Range Not Satisfiable`**.

> [!TIP]
> **Read the Official Docs (5–10 minutes):**
> - [AWS S3 Docs — Uploading Objects Using Multipart Upload](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html)
> - [AWS SDK v3 — `@aws-sdk/s3-request-presigner`](https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-aws-sdk-s3-request-presigner/)
> - [AWS S3 Docs — Aborting Incomplete Multipart Uploads (Lifecycle Policy)](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpu-abort-incomplete-mpu-lifecycle-config.html)
> - [MDN Web Docs — HTTP Range Requests (`206` & `416`)](https://developer.mozilla.org/en-US/docs/Web/HTTP/Range_requests)

---

## Requirements & Expected Behavior

| Feature | Endpoint / Job | Expected Behavior |
|---|---|---|
| **Start Multipart** | `POST .../documents/multipart/init` | Reserves quota, computes dynamic `partSize` (default 16 MB floor; configurable `MIN_PART_SIZE_BYTES=5242880` for local tests), saves `multipartUploadId`, and signs up to **100** part URLs. |
| **Resume / Next Batch** | `GET .../documents/:id/multipart/parts` | Calls `ListPartsCommand` to see already-uploaded chunks and returns fresh signed URLs only for the next batch (max 100) of missing parts. |
| **Complete + Sniff** | `POST .../documents/:id/multipart/complete` | Calls `CompleteMultipartUploadCommand`, checks `HEAD Object`, peeks `Range: bytes=0-4` to verify `%PDF-` for PDFs, transitions to `QUEUED`, and enqueues BullMQ ingestion. |
| **Orphan Cleanup** | S3 Lifecycle + BullMQ `orphans.reap` | 7-day S3 abort rule + hourly BullMQ job that aborts `PENDING_UPLOAD` rows older than 24h and refunds `workspace.usedBytes` inside a transaction. |
| **Partial Preview** | `GET .../documents/:id/preview` | Supports `Range: bytes=start-end` returning `206 Partial Content` + `Content-Range` + `Accept-Ranges: bytes`, or `416 Range Not Satisfiable` if out of bounds. |

---

## Step-by-Step Implementation Guidance

### Step 1 — Install `@aws-sdk/s3-request-presigner` & Add `multipartUploadId`

Install the presigner package:

```bash
npm install @aws-sdk/s3-request-presigner
```

Add `@Column({ type: 'varchar', nullable: true }) multipartUploadId: string | null;` to `DocumentEntity`, then generate and run a TypeORM migration.

### Step 2 — Worked Example (Line-by-Line): Add Multipart, Lifecycle & Range Methods to `S3StorageService`

Let's extend your Lesson 48 `src/storage/s3-storage.service.ts` together so you can see how every S3 command works:

```typescript
// src/storage/s3-storage.service.ts (additions)
import {
  CreateMultipartUploadCommand,
  UploadPartCommand,
  ListPartsCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  PutBucketLifecycleConfigurationCommand,
  GetObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'node:stream';

export function computePartSize(
  fileSizeBytes: number,
  floorBytes = 16 * 1024 * 1024,
): number {
  const MAX_PARTS = 10_000;
  return Math.max(floorBytes, Math.ceil(fileSizeBytes / MAX_PARTS));
}

// Add these methods inside S3StorageService:
async createMultipartUpload(key: string, contentType: string): Promise<string> {
  const res = await this.client.send(
    new CreateMultipartUploadCommand({
      Bucket: this.bucket,
      Key: key,
      ContentType: contentType,
    }),
  );
  if (!res.UploadId) throw new Error('S3 did not return an UploadId');
  return res.UploadId;
}

async signUploadPartUrl(
  key: string,
  uploadId: string,
  partNumber: number,
  expiresIn = 900,
): Promise<string> {
  const cmd = new UploadPartCommand({
    Bucket: this.bucket,
    Key: key,
    UploadId: uploadId,
    PartNumber: partNumber,
  });
  return getSignedUrl(this.client, cmd, { expiresIn });
}

async listUploadedParts(key: string, uploadId: string) {
  const res = await this.client.send(
    new ListPartsCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }),
  );
  return (res.Parts ?? []).map((p) => ({
    partNumber: p.PartNumber!,
    etag: p.ETag!,
    size: p.Size ?? 0,
  }));
}

async completeMultipartUpload(
  key: string,
  uploadId: string,
  parts: Array<{ partNumber: number; etag: string }>,
): Promise<void> {
  // S3 requires parts to be sorted strictly in ascending PartNumber order!
  const sorted = [...parts]
    .sort((a, b) => a.partNumber - b.partNumber)
    .map((p) => ({ PartNumber: p.partNumber, ETag: p.etag }));

  await this.client.send(
    new CompleteMultipartUploadCommand({
      Bucket: this.bucket,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: sorted },
    }),
  );
}

async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
  await this.client.send(
    new AbortMultipartUploadCommand({
      Bucket: this.bucket,
      Key: key,
      UploadId: uploadId,
    }),
  );
}

async ensureAbortLifecycleRule(): Promise<void> {
  await this.client.send(
    new PutBucketLifecycleConfigurationCommand({
      Bucket: this.bucket,
      LifecycleConfiguration: {
        Rules: [
          {
            ID: 'abort-incomplete-multipart-7d',
            Status: 'Enabled',
            Filter: { Prefix: '' },
            AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 },
          },
        ],
      },
    }),
  );
}

async getObjectRange(key: string, rangeHeader?: string) {
  const res = await this.client.send(
    new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      Range: rangeHeader,
    }),
  );
  return {
    stream: res.Body as Readable,
    contentLength: res.ContentLength,
    contentRange: res.ContentRange,
    contentType: res.ContentType ?? 'application/octet-stream',
  };
}
```

**Line-by-line highlights to notice:**
- **`computePartSize`:** Never divides a file into more than 10,000 parts, and never shrinks below `floorBytes` (16 MB by default, or 5 MB locally when testing with a 12 MB file).
- **`[...parts].sort((a, b) => a.partNumber - b.partNumber)`:** Because browsers upload chunks in parallel, Part 3 might finish before Part 2. S3 rejects `CompleteMultipartUploadCommand` if the list isn't sorted ascending, so we always sort it safely on the backend!
- **`getObjectRange`:** Passes the raw HTTP `Range` header straight to S3/MinIO and returns a Node `Readable` stream so your NestJS server pipes bytes directly to the client without loading the file into RAM.

### Step 3 — Build the HTTP Range `206` / `416` Preview Endpoint

Add `GET :id/preview` to `DocumentsController`:

```typescript
// src/documents/documents.controller.ts (excerpt)
@Get(':id/preview')
async preview(
  @Param('workspaceId') workspaceId: string,
  @Param('id') documentId: string,
  @Headers('range') rangeHeader: string | undefined,
  @Res() res: Response,
) {
  const doc = await this.documentsService.findVerifiedDocument(workspaceId, documentId);

  try {
    const obj = await this.s3Storage.getObjectRange(doc.storageKey, rangeHeader);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', obj.contentType);
    if (obj.contentLength !== undefined) {
      res.setHeader('Content-Length', String(obj.contentLength));
    }

    if (rangeHeader && obj.contentRange) {
      res.status(206);
      res.setHeader('Content-Range', obj.contentRange);
    } else {
      res.status(200);
    }

    obj.stream.pipe(res);
  } catch (err: any) {
    if (err?.$metadata?.httpStatusCode === 416 || err?.name === 'InvalidRange') {
      res.status(416);
      res.setHeader('Content-Range', `bytes */${doc.sizeBytes ?? 0}`);
      res.end();
      return;
    }
    throw err;
  }
}
```

### Step 4 — Now Your Turn: Build the 3 Multipart Endpoints & Hourly Orphan Reaper

Using the `S3StorageService` methods from Step 2, wire up the remaining pieces yourself:

1. **`POST /api/v1/workspaces/:workspaceId/documents/multipart/init`:**
   - Reserve quota in PostgreSQL (`PENDING_UPLOAD`) using Lesson 46's `pessimistic_write` transaction.
   - Call `createMultipartUpload(storageKey, dto.mimeType)`, save `multipartUploadId`, compute `partSize` and `totalParts = Math.ceil(dto.sizeBytes / partSize)`, and sign only the first `Math.min(totalParts, 100)` part URLs.
2. **`GET /api/v1/workspaces/:workspaceId/documents/:id/multipart/parts`:**
   - Call `listUploadedParts(doc.storageKey, doc.multipartUploadId)` to find which part numbers already succeeded.
   - Compute the missing part numbers in `1..totalParts` and sign up to 100 missing part URLs so the client resumes without re-uploading finished chunks.
3. **`POST /api/v1/workspaces/:workspaceId/documents/:id/multipart/complete`:**
   - Call `completeMultipartUpload`, run `headObject` to verify final `sizeBytes`, and if `doc.mimeType === 'application/pdf'`, fetch `bytes=0-4` with `getObjectRange` to confirm the file begins with `%PDF-` (if not, delete the spoofed object and throw `400 Bad Request`).
   - Clear `multipartUploadId`, update status to `QUEUED`, and enqueue the BullMQ ingestion job.
4. **Hourly Orphan Reaper (`orphans.reap`, cron `0 * * * *`):**
   - Query `documents` where `status = 'PENDING_UPLOAD'` and `createdAt < NOW() - INTERVAL '24 hours'`.
   - For each stale row: abort its multipart upload in MinIO (if `multipartUploadId` exists), then lock the workspace row (`pessimistic_write`), subtract the reserved `sizeBytes` (clamped at `>= 0`), and mark the document `FAILED`.

---

## Exercises & Independent Challenges

### Exercise 1 — Simulate a Mid-Upload Crash & Resume via `ListParts`
1. Create a 12 MB test PDF (`printf '%s\n' '%PDF-1.7' > big.pdf && dd if=/dev/zero bs=1M count=12 >> big.pdf`).
2. Call `/multipart/init` with `MIN_PART_SIZE_BYTES=5242880` (5 MB floor -> 3 parts: 5 MB, 5 MB, 2 MB).
3. Upload **only Part 1 and Part 2** to MinIO, then pretend the browser crashed.
4. Call `GET /:id/multipart/parts` -> confirm it lists Parts 1 & 2 as done and returns a fresh pre-signed URL **only for Part 3**.
5. Upload Part 3 and call `/multipart/complete` -> confirm status becomes `QUEUED`!

### Exercise 2 — Catch a Spoofed PDF Using Magic-Byte Sniffing
Upload a plain text file containing `"not a real pdf"` while claiming `mimeType: "application/pdf"`. Confirm your `/multipart/complete` handler peeks at `bytes=0-4`, sees it does **not** match `%PDF-` (`25 50 44 46 2D`), deletes the bad object, and returns `400 Bad Request`.

---

## Testing & Verification Instructions

```bash
# 1. Request only the first 100 bytes (expect 206 Partial Content)
curl -i -H "Authorization: Bearer <jwt>" \
  -H "Range: bytes=0-99" \
  http://localhost:3001/api/v1/workspaces/<ws>/documents/<docId>/preview
# Expected: HTTP/1.1 206 Partial Content
#           Accept-Ranges: bytes
#           Content-Range: bytes 0-99/<totalBytes>
#           Content-Length: 100

# 2. Inspect the PDF magic bytes with xxd
curl -s -H "Authorization: Bearer <jwt>" \
  -H "Range: bytes=0-7" \
  http://localhost:3001/api/v1/workspaces/<ws>/documents/<docId>/preview | xxd
# Expected: 2550 4446 2d... (%PDF-...)

# 3. Request an out-of-bounds range (expect 416 Range Not Satisfiable)
curl -i -H "Authorization: Bearer <jwt>" \
  -H "Range: bytes=999999999-" \
  http://localhost:3001/api/v1/workspaces/<ws>/documents/<docId>/preview
```

---

## Acceptance Criteria

- [ ] `computePartSize` respects S3's 10,000-part limit with a configurable floor (default 16 MB; 5 MB allowed for local testing).
- [ ] `POST .../multipart/init`, `GET .../multipart/parts` (`ListParts` resumability, capped at 100 signed URLs), and `POST .../multipart/complete` (`CompleteMultipartUpload` + `HEAD Object`) work end-to-end against MinIO.
- [ ] A 7-day `AbortIncompleteMultipartUpload` lifecycle rule is enabled on the bucket, and an hourly BullMQ reaper aborts >24h stale uploads and refunds `workspace.usedBytes`.
- [ ] `GET .../preview` streams partial bytes with `206 Partial Content`, `Content-Range`, and `Accept-Ranges: bytes`, and returns `416 Range Not Satisfiable` for out-of-bounds ranges.
- [ ] Magic-byte sniffing (`Range: bytes=0-4`) rejects spoofed non-PDF files on upload completion.
- [ ] I read [AWS S3 Multipart Upload Overview](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html) and [MDN HTTP Range Requests](https://developer.mozilla.org/en-US/docs/Web/HTTP/Range_requests) and committed my work.
