## What We Are Building in This Lesson & Why

**Where We Left Off:** Back in [Lesson 10](/lesson/10-practical) and [Lesson 24](/lesson/24-practical), DocuFlow only saved document *metadata* (title, MIME type, size) in PostgreSQL—there were no real PDF files stored anywhere yet! And in [Lesson 46 — Practical](/lesson/46-practical), you made workspace quota reservation and status transitions concurrency-safe.

Today is an exciting milestone: **DocuFlow is finally going to store real binary PDFs and files!**

In [Lesson 47 — Concepts](/lesson/47-concepts), Sriniously explained why uploading files *through* your NestJS server onto local disk is a trap (servers run out of RAM, containers wipe their disk on restart, and multiple instances can't see each other's files). Instead, real backends let the browser upload **directly to Object Storage** using a short-lived **Pre-Signed POST Policy**, then verify the file with **`HEAD Object`**.

To do this locally with **zero cloud account or credit card**, we will spin up **MinIO** in Docker for the very first time. MinIO speaks the exact same S3 HTTP protocol as AWS S3 and Cloudflare R2—meaning your `@aws-sdk/client-s3` code will work unchanged in production!

Here is what we are building today:
1. **Run MinIO in Docker Compose** and create a private `docuflow-documents` bucket with CORS enabled.
2. **Phase 1 (`POST /api/v1/workspaces/:workspaceId/documents/upload-init`):** Reserve workspace quota, save a `PENDING_UPLOAD` row with a safe key (`<workspaceId>/<documentId>`), and return a signed upload pass (`{ url, fields }`).
3. **Phase 2 (`POST /api/v1/workspaces/:workspaceId/documents/:id/complete`):** Ask MinIO (`HEAD Object`) to confirm the file actually arrived and check its real size and `ETag`, then move the document to `QUEUED` and enqueue the BullMQ ingestion job.

---

## Plain-English Primer: Object Storage, MinIO & Pre-Signed POSTs

If you have never used AWS S3 or MinIO before, here are the 4 ideas you need in plain English:

1. **Bucket & Object Key:** Think of a **Bucket** (`docuflow-documents`) like a giant locked warehouse, and an **Object Key** (`<workspaceId>/<documentId>`) like a barcode label on a box. We *never* use the user's raw filename (like `../../secret.pdf`) as the key—we store the friendly filename in PostgreSQL's `originalFilename` column instead.
2. **MinIO + `forcePathStyle: true`:** MinIO is a free, self-hosted S3 server you run in Docker on `http://localhost:9000`. In `@aws-sdk/client-s3`, setting `forcePathStyle: true` tells the SDK to send requests to `http://localhost:9000/docuflow-documents/<key>` instead of trying to look up a subdomain like `docuflow-documents.localhost` (which doesn't exist locally!).
3. **Pre-Signed POST Policy (`@aws-sdk/s3-presigned-post`):** Think of this like a **VIP backstage pass** signed by your backend's secret key. It does **not** make a network call to MinIO—it just signs a small JSON rulebook saying: *"Whoever holds this pass may upload ONE file to exact key `ws/doc`, with type `application/pdf`, between `1 byte` and `50 MB`, for the next 5 minutes."* If a user tries to upload a 200 MB file, MinIO itself slams the door with `400 EntityTooLarge` before a single byte touches NestJS!
4. **Two-Phase Upload + `HEAD Object`:** Never trust the browser when it says *"Hey, I finished uploading!"* In Phase 2 (`/complete`), your NestJS server sends a lightweight `HeadObjectCommand` to MinIO (headers only, zero file download) to verify the file exists and read its **true** `ContentLength` and `ETag`.

> [!TIP]
> **Read the Official Docs (5–10 minutes):**
> - [AWS S3 Docs — Uploading Objects Using Presigned POST](https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-HTTPPOSTConstructPolicy.html)
> - [AWS SDK v3 — `@aws-sdk/s3-presigned-post`](https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-aws-sdk-s3-presigned-post/)
> - [AWS SDK v3 — `HeadObjectCommand`](https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/client/s3/command/HeadObjectCommand/)
> - [MinIO Docs — Docker Quickstart](https://min.io/docs/minio/container/index.html)

---

## Requirements & Expected Behavior

1. **Local MinIO Setup:** Runs in Docker Compose (S3 API on `:9000`, Web UI on `:9001`), with a private `docuflow-documents` bucket and CORS allowing `GET`, `PUT`, `POST`, `HEAD` and exposing the `ETag` header.
2. **Safe Object Keys:** Always `<workspaceId>/<documentId>` (UUIDs), with the user's filename saved in PostgreSQL `originalFilename`.
3. **Pre-Signed POST Policy (`/upload-init`):**
   - Enforces `content-length-range` from `1` byte up to `52_428_800` bytes (50 MB max; bigger files will use multipart in Lesson 50).
   - Enforces exact `key` and `Content-Type`, and expires in **300 seconds** (5 minutes).
4. **Two-Phase Verification (`/:id/complete`):**
   - Returns `400 Bad Request` (`"Uploaded object not found in storage"`) if called before the file is actually uploaded to MinIO.
   - When the file exists, saves the authoritative `sizeBytes` and `etag` from `HeadObjectCommand`, updates status `PENDING_UPLOAD -> QUEUED`, and enqueues the BullMQ ingestion job.

---

## Step-by-Step Implementation Guidance

### Step 1 — Add MinIO to `docker-compose.yml` & Install AWS SDK Packages

Add MinIO to your `docker-compose.yml`:

```yaml
services:
  minio:
    image: minio/minio:latest
    command: server /data --console-address ":9001"
    ports:
      - "9000:9000"
      - "9001:9001"
    environment:
      MINIO_ROOT_USER: docuflow_minio
      MINIO_ROOT_PASSWORD: docuflow_minio_secret
    volumes:
      - minio_data:/data
```

Start MinIO and install the AWS S3 SDK packages:

```bash
docker compose up -d minio
npm install @aws-sdk/client-s3 @aws-sdk/s3-presigned-post
```

Open `http://localhost:9001` in your browser, sign in with `docuflow_minio` / `docuflow_minio_secret`, and create a **private** bucket named `docuflow-documents`.

### Step 2 — Worked Example (Line-by-Line): Build `S3StorageService`

Create `src/storage/s3-storage.service.ts`. Let's walk through the entire service so you understand every single option:

```typescript
// src/storage/s3-storage.service.ts
import { Injectable } from '@nestjs/common';
import {
  S3Client,
  HeadObjectCommand,
  PutBucketCorsCommand,
} from '@aws-sdk/client-s3';
import { createPresignedPost, PresignedPost } from '@aws-sdk/s3-presigned-post';

@Injectable()
export class S3StorageService {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor() {
    this.bucket = process.env.S3_BUCKET ?? 'docuflow-documents';
    this.client = new S3Client({
      region: process.env.S3_REGION ?? 'us-east-1',
      endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:9000',
      forcePathStyle: true, // Required for local MinIO
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY ?? 'docuflow_minio',
        secretAccessKey: process.env.S3_SECRET_KEY ?? 'docuflow_minio_secret',
      },
    });
  }

  async createUploadPolicy(params: {
    key: string;
    contentType: string;
    maxSizeBytes: number;
    expiresInSeconds?: number;
  }): Promise<PresignedPost> {
    return createPresignedPost(this.client, {
      Bucket: this.bucket,
      Key: params.key,
      Expires: params.expiresInSeconds ?? 300,
      Fields: {
        'Content-Type': params.contentType,
      },
      Conditions: [
        ['eq', '$key', params.key],
        ['eq', '$Content-Type', params.contentType],
        ['content-length-range', 1, params.maxSizeBytes],
      ],
    });
  }

  async headObject(key: string): Promise<{
    sizeBytes: number;
    contentType: string | undefined;
    etag: string | undefined;
  } | null> {
    try {
      const res = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return {
        sizeBytes: res.ContentLength ?? 0,
        contentType: res.ContentType,
        etag: res.ETag?.replaceAll('"', ''),
      };
    } catch (err: any) {
      if (err?.$metadata?.httpStatusCode === 404 || err?.name === 'NotFound') {
        return null;
      }
      throw err;
    }
  }

  async configureBucketCors(allowedOrigin: string): Promise<void> {
    await this.client.send(
      new PutBucketCorsCommand({
        Bucket: this.bucket,
        CORSConfiguration: {
          CORSRules: [
            {
              AllowedOrigins: [allowedOrigin],
              AllowedMethods: ['GET', 'PUT', 'POST', 'HEAD'],
              AllowedHeaders: ['*'],
              ExposeHeaders: ['ETag'], // Needed for multipart uploads in Lesson 50!
              MaxAgeSeconds: 3600,
            },
          ],
        },
      }),
    );
  }
}
```

**Line-by-line highlights to notice:**
- **`Conditions: [...]`:** These three rules are cryptographically locked into the signature. If someone edits the form fields to upload a different file type, wrong key, or oversized file, MinIO rejects the upload automatically.
- **`headObject` returns `null` on `404`:** Instead of crashing with a raw AWS SDK exception when a file hasn't been uploaded yet, we catch `404` / `NotFound` and return `null` so our service can throw a clean `400 Bad Request`.
- **`ExposeHeaders: ['ETag']`:** Browsers hide response headers by default on cross-origin requests. Exposing `ETag` now sets you up smoothly for Lesson 50's multipart uploads!

### Step 3 — See the Full Two-Phase Upload Flow

Before writing the controller and service methods, trace how all 5 pieces talk to each other:

```mermaid
sequenceDiagram
    participant C as Client
    participant API as DocuFlow API (NestJS)
    participant PG as PostgreSQL
    participant S3 as MinIO / S3
    participant Q as BullMQ

    C->>API: 1. POST /documents/upload-init (title, mimeType, sizeBytes)
    API->>PG: Lock workspace quota + INSERT PENDING_UPLOAD (storageKey = ws/docId)
    API-->>C: 201 { document, upload: { url, fields } }
    C->>S3: 2. POST url (FormData: all fields... + file LAST)
    S3-->>C: 204 No Content (ETag header)
    C->>API: 3. POST /documents/:id/complete
    API->>S3: HEAD Object (storageKey)
    S3-->>API: 200 (ContentLength, ContentType, ETag)
    API->>PG: UPDATE status = QUEUED, sizeBytes, etag
    API->>Q: Enqueue document.ingest job
    API-->>C: 200 { id, status: "QUEUED", etag }
```

> [!WARNING]
> **Classic S3 Gotcha:** When posting `multipart/form-data` to S3/MinIO, the `file` field **MUST** be appended **last**—after every key in `upload.fields`. S3 ignores any fields that come after `file`!

### Step 4 — Now Your Turn: Build the Two-Phase Endpoints

1. **Add Columns via Migration:** Add `storageKey`, `originalFilename`, and `etag` (nullable strings) to `DocumentEntity` and run a migration.
2. **Implement `initDirectUpload(workspaceId, dto)` (`POST /api/v1/workspaces/:workspaceId/documents/upload-init`):**
   - Reuse your Lesson 46 transactional quota check (`pessimistic_write`) to create a `PENDING_UPLOAD` document.
   - Set `storageKey = "${workspaceId}/${document.id}"` and save `originalFilename`.
   - Call `this.s3Storage.createUploadPolicy({ key: storageKey, contentType: dto.mimeType, maxSizeBytes: 52_428_800 })`.
   - Return `201 Created` with `{ document, upload }`.
3. **Implement `completeDirectUpload(workspaceId, documentId)` (`POST /api/v1/workspaces/:workspaceId/documents/:id/complete`):**
   - Verify the document belongs to `workspaceId` and is `PENDING_UPLOAD`.
   - Call `const meta = await this.s3Storage.headObject(doc.storageKey)`. If `!meta`, throw `new BadRequestException('Uploaded object not found in storage')`.
   - Update `sizeBytes = meta.sizeBytes`, `etag = meta.etag`, transition `status` to `QUEUED` (using your Lesson 46 optimistic version check), and enqueue the BullMQ ingestion job.

---

## Exercises & Independent Challenges

### Exercise 1 — Watch MinIO Reject an Oversized File Directly
Temporarily pass `maxSizeBytes: 1024` (1 KB) in `createUploadPolicy`, then try uploading a 5 KB file directly to MinIO using the returned `url` and `fields`. Confirm MinIO returns `400` (`EntityTooLarge`) and your NestJS logs show **zero** upload traffic!

### Exercise 2 — Make `/complete` Safely Idempotent on Network Retries
Imagine the user's Wi-Fi drops 1 millisecond after your server commits `QUEUED`, so their frontend retries `POST /documents/:id/complete`. Update `completeDirectUpload` so that if the document is **already** `QUEUED` or `INDEXED` (and `etag` is set), it returns `200 OK` with the document—without enqueuing a duplicate BullMQ job!

---

## Testing & Verification Instructions

```bash
# 1. Phase 1: Request a pre-signed POST policy from DocuFlow
INIT=$(curl -s -X POST http://localhost:3001/api/v1/workspaces/<ws>/documents/upload-init \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <jwt>" \
  -d '{"title":"Q3 Contract","originalFilename":"contract.pdf","mimeType":"application/pdf","sizeBytes":12000}')
echo "$INIT" | jq .

# 2. Calling /complete BEFORE uploading must fail with 400 Bad Request
DOC_ID=$(echo "$INIT" | jq -r '.document.id')
curl -i -X POST http://localhost:3001/api/v1/workspaces/<ws>/documents/$DOC_ID/complete \
  -H "Authorization: Bearer <jwt>"

# 3. Upload directly to MinIO using the returned url + fields (append -F "file=@sample.pdf" LAST!)
# Tip: You can also write a 15-line Node script using fetch + FormData to post fields + file.

# 4. Phase 2: Complete and verify HEAD Object transitions status -> QUEUED
curl -i -X POST http://localhost:3001/api/v1/workspaces/<ws>/documents/$DOC_ID/complete \
  -H "Authorization: Bearer <jwt>"
# Expected: 200 OK with status: "QUEUED" and authoritative etag
```

---

## Acceptance Criteria

- [ ] MinIO runs locally in Docker Compose (`:9000` API, `:9001` Console) with a private `docuflow-documents` bucket and CORS exposing `ETag`.
- [ ] `POST /api/v1/workspaces/:workspaceId/documents/upload-init` reserves quota, creates a `PENDING_UPLOAD` row with `<workspaceId>/<documentId>`, and returns a signed POST policy enforcing `key`, `Content-Type`, and `content-length-range`.
- [ ] Direct uploads go straight to MinIO without bytes hitting NestJS, and oversized files are rejected directly by MinIO (`400 EntityTooLarge`).
- [ ] `POST /api/v1/workspaces/:workspaceId/documents/:id/complete` verifies the object with `HeadObjectCommand`, stores authoritative `sizeBytes` and `etag`, marks status `QUEUED`, and enqueues the BullMQ job.
- [ ] Calling `/complete` before uploading returns `400 Bad Request`, and retrying `/complete` after completion is idempotent.
- [ ] I read [AWS S3 Presigned POST](https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-HTTPPOSTConstructPolicy.html) and [MinIO Docker Quickstart](https://min.io/docs/minio/container/index.html) and committed my work.
