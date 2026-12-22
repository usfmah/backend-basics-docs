## Where DocuFlow Stands and What We Are Building

::::visualization{id="trace-object-upload" kind="storage" title="Direct upload, verification, and asynchronous processing"}
::::

At the end of [DocuFlow Milestone 4: Workspace RBAC, Tenant Isolation, and Security Tests](/lesson/docuflow-rbac-tenant-isolation), your `docuflow/` NestJS 12 + TypeScript (`nodenext`) application has:

- PostgreSQL 17 running in Docker Compose (`127.0.0.1:56432`, database `docuflow`), migrated via `001_workspaces_and_documents.sql` and `002_identity_and_sessions.sql`.
- `scrypt` password hashing, opaque revocable Bearer sessions (`/api/v1/sessions`), and `WorkspaceAccessGuard` enforcing live workspace membership and `reader`/`writer`/`admin` roles on `/api/v1/workspaces/:workspaceId/documents`.
- Document rows currently created in `PENDING_UPLOAD` status with metadata only (`title`, `mime_type`), but no actual file bytes stored anywhere yet.

In **Milestone 5 (Part 1)**, we wire real private S3-compatible object storage into DocuFlow and build the first half of the production direct-upload workflow:

1. Add the **Moto S3 emulator** (`motoserver/moto:5.1.15`) to `compose.yaml` on `127.0.0.1:59000`.
2. Add forward SQL migration **`migrations/003_document_storage.sql`** extending `documents` with `object_key`, `byte_size`, `content_sha256`, and `uploaded_at`, enforcing format/size constraints, and creating `upload_intents` to track pending direct uploads safely.
3. Install `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` and build **`StorageModule`**, **`S3StorageService`**, and **`file-validator.ts`** (supporting real **PDF** files validated via `%PDF-` magic bytes + `%%EOF`, and **UTF-8 plain text** files validated via strict `TextDecoder('utf-8', { fatal: true })` and NUL-byte rejection).
4. Implement **`POST /api/v1/workspaces/:workspaceId/documents/:documentId/upload-url`**, which verifies RBAC (`writer`/`admin`), checks document state and workspace quota headroom, generates a tenant-scoped immutable key (`workspaces/<workspaceId>/documents/<documentId>/<uploadId>`), records an expiring `upload_intents` row, and returns a signed **presigned `PUT` URL** with locked `Content-Type` and `Content-Length`.
5. Prove the complete direct-to-S3 upload flow and PDF/UTF-8 validators with Vitest + Supertest integration tests against live Moto S3.

---

## Conceptual Prerequisites and Architecture

This milestone applies every concept from Module 6:

- [Binary Data, Character Encodings, Buffers, and Magic Bytes](/lesson/binary-data-buffers-encodings)
- [Streams, Backpressure, and Multipart Form Uploads](/lesson/streams-backpressure-multipart)
- [Local Disk Limitations, Object Storage, and S3-Compatible APIs](/lesson/object-storage-s3-fundamentals)
- [Presigned URLs, Direct-to-Storage Uploads, and S3 Multipart Uploads](/lesson/presigned-urls-multipart-s3)
- [File Validation, SHA-256 Integrity, Concurrent Quotas, and Orphan Cleanup](/lesson/integrity-quotas-cleanup)

```mermaid
flowchart LR
    Client["Client (Browser / Test)"] -->|"1. POST .../documents/:id/upload-url"| Ctrl["DocumentsController (WorkspaceAccessGuard: writer/admin)"]
    Ctrl --> Svc["DocumentStorageService"]
    Svc --> PG["PostgreSQL (Check doc + quota headroom, INSERT upload_intents)"]
    Svc --> S3Svc["S3StorageService (Local SigV4 Presign, TTL 300s)"]
    S3Svc -.->|"2. Returns presigned PUT URL"| Client
    Client -->|"3. Direct PUT raw PDF/text bytes"| Moto["Private S3 Bucket (Moto 127.0.0.1:59000 / AWS S3)"]
```

### Target Directory Structure

```text
docuflow/
├── compose.yaml                                 (updated: adds s3 Moto service)
├── migrations/
│   ├── 001_workspaces_and_documents.sql         (existing)
│   ├── 002_identity_and_sessions.sql            (existing)
│   └── 003_document_storage.sql                 (new: storage columns + upload_intents)
├── src/
│   ├── app.module.ts                            (updated: imports StorageModule)
│   ├── common/
│   │   ├── errors/domain-errors.ts              (updated: storage & validation errors)
│   │   └── filters/http-exception.filter.ts     (updated: maps new domain errors)
│   ├── storage/
│   │   ├── file-validator.ts                    (new: PDF magic-byte & strict UTF-8 validator)
│   │   ├── s3-storage.service.ts                (new: AWS SDK v3 S3 client + presigner)
│   │   └── storage.module.ts                    (new: NestJS StorageModule)
│   └── documents/
│       ├── dto/create-upload-url.dto.ts         (new: validated upload intent payload)
│       ├── document-storage.service.ts          (new: upload-url orchestration)
│       ├── documents.controller.ts              (updated: adds POST .../upload-url)
│       └── documents.module.ts                  (updated: imports StorageModule)
└── test/
    └── storage-presigned-uploads.e2e.test.ts    (new: Moto S3 + validator tests)
```

---

## Step 1: Add Moto S3 Emulator to `compose.yaml` and Install AWS SDK v3

Update your `compose.yaml` to run **Moto** alongside PostgreSQL 17, bound strictly to loopback `127.0.0.1:59000`:

```yaml
# compose.yaml
services:
  db:
    image: postgres:17-alpine
    environment:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: localonly
      POSTGRES_DB: docuflow
    ports:
      - "127.0.0.1:56432:5432"
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres -d docuflow"]
      interval: 2s
      retries: 20

  s3:
    image: motoserver/moto:5.1.15
    ports:
      - "127.0.0.1:59000:5000"

volumes:
  pgdata:
```

Start the local services and install the official AWS SDK v3 S3 packages:

```bash
docker compose up -d
npm install @aws-sdk/client-s3 @aws-sdk/s3-request-presigner
```

Export the local environment variables in your terminal (or load them from `.env.local` / `local.sh`):

```bash
export DATABASE_URL="postgres://postgres:localonly@127.0.0.1:56432/docuflow"
export S3_ENDPOINT="http://127.0.0.1:59000"
export S3_BUCKET="docuflow-local"
export AWS_REGION="us-east-1"
export AWS_ACCESS_KEY_ID="local"
export AWS_SECRET_ACCESS_KEY="local"
```

---

## Step 2: Create Migration `migrations/003_document_storage.sql`

This migration adds storage metadata columns and strict database-level invariants to `documents`, enforces workspace quota bounds on `workspaces`, and introduces `upload_intents` so every presigned `PUT` URL is tracked, bound to a specific workspace and document, and cleanable if abandoned.

Create `migrations/003_document_storage.sql`:

**Build `migrations/003_document_storage.sql` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 2 · migrations/003_document_storage.sql.** Add this immediately after the preceding part in `migrations/003_document_storage.sql`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```sql part=guided-docuflow-s3-presigned-uploads-0125
-- migrations/003_document_storage.sql

-- 1. Enforce supported MIME types and storage metadata on documents
ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS object_key text UNIQUE,
  ADD COLUMN IF NOT EXISTS byte_size bigint,
  ADD COLUMN IF NOT EXISTS content_sha256 text,
  ADD COLUMN IF NOT EXISTS uploaded_at timestamptz;

ALTER TABLE documents
  DROP CONSTRAINT IF EXISTS chk_documents_mime_type,
  ADD CONSTRAINT chk_documents_mime_type
    CHECK (mime_type IN ('application/pdf', 'text/plain'));

ALTER TABLE documents
  DROP CONSTRAINT IF EXISTS chk_documents_byte_size,
  ADD CONSTRAINT chk_documents_byte_size
    CHECK (byte_size IS NULL OR byte_size BETWEEN 1 AND 10485760);

ALTER TABLE documents
  DROP CONSTRAINT IF EXISTS chk_documents_sha256,
  ADD CONSTRAINT chk_documents_sha256
    CHECK (content_sha256 IS NULL OR content_sha256 ~ '^[0-9a-f]{64}$');

-- 2. Database-level safety net ensuring workspace used_bytes never goes negative or exceeds quota
ALTER TABLE workspaces
  DROP CONSTRAINT IF EXISTS chk_workspaces_quota_bounds,
  ADD CONSTRAINT chk_workspaces_quota_bounds
    CHECK (used_bytes >= 0 AND used_bytes <= quota_bytes);

```

**Check this part.** migrations/003_document_storage.sql 1. Enforce supported MIME types and storage metadata on documents Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-s3-presigned-uploads-0125-practice-1" type="testing-challenge" title="Verify the failure boundary in 003_document_storage.sql"}
**Your task.** Trace one success and one failure through the unit you just added to `migrations/003_document_storage.sql`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 2 · 3. Track issued presigned PUT intents so complete-upload verifies ownership.** Add this immediately after the preceding part in `migrations/003_document_storage.sql`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```sql part=guided-docuflow-s3-presigned-uploads-0125
-- 3. Track issued presigned PUT intents so complete-upload verifies ownership
--    and orphan cleanup can safely delete abandoned S3 uploads.
CREATE TABLE IF NOT EXISTS upload_intents (
  id uuid PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  object_key text NOT NULL UNIQUE,
  expected_mime_type text NOT NULL CHECK (expected_mime_type IN ('application/pdf', 'text/plain')),
  expected_byte_size bigint NOT NULL CHECK (expected_byte_size BETWEEN 1 AND 10485760),
  expires_at timestamptz NOT NULL,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Fast lookup for orphan sweep: only uncompleted intents ordered by expiry
CREATE INDEX IF NOT EXISTS idx_upload_intents_expired
  ON upload_intents (expires_at)
  WHERE completed_at IS NULL;
```

**Check this part.** 3. Track issued presigned PUT intents so complete-upload verifies ownership and orphan cleanup can safely delete abandoned S3 uploads. Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-s3-presigned-uploads-0125" file="migrations/003_document_storage.sql" title="Complete 003_document_storage.sql reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```sql
-- migrations/003_document_storage.sql

-- 1. Enforce supported MIME types and storage metadata on documents
ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS object_key text UNIQUE,
  ADD COLUMN IF NOT EXISTS byte_size bigint,
  ADD COLUMN IF NOT EXISTS content_sha256 text,
  ADD COLUMN IF NOT EXISTS uploaded_at timestamptz;

ALTER TABLE documents
  DROP CONSTRAINT IF EXISTS chk_documents_mime_type,
  ADD CONSTRAINT chk_documents_mime_type
    CHECK (mime_type IN ('application/pdf', 'text/plain'));

ALTER TABLE documents
  DROP CONSTRAINT IF EXISTS chk_documents_byte_size,
  ADD CONSTRAINT chk_documents_byte_size
    CHECK (byte_size IS NULL OR byte_size BETWEEN 1 AND 10485760);

ALTER TABLE documents
  DROP CONSTRAINT IF EXISTS chk_documents_sha256,
  ADD CONSTRAINT chk_documents_sha256
    CHECK (content_sha256 IS NULL OR content_sha256 ~ '^[0-9a-f]{64}$');

-- 2. Database-level safety net ensuring workspace used_bytes never goes negative or exceeds quota
ALTER TABLE workspaces
  DROP CONSTRAINT IF EXISTS chk_workspaces_quota_bounds,
  ADD CONSTRAINT chk_workspaces_quota_bounds
    CHECK (used_bytes >= 0 AND used_bytes <= quota_bytes);

-- 3. Track issued presigned PUT intents so complete-upload verifies ownership
--    and orphan cleanup can safely delete abandoned S3 uploads.
CREATE TABLE IF NOT EXISTS upload_intents (
  id uuid PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  object_key text NOT NULL UNIQUE,
  expected_mime_type text NOT NULL CHECK (expected_mime_type IN ('application/pdf', 'text/plain')),
  expected_byte_size bigint NOT NULL CHECK (expected_byte_size BETWEEN 1 AND 10485760),
  expires_at timestamptz NOT NULL,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Fast lookup for orphan sweep: only uncompleted intents ordered by expiry
CREATE INDEX IF NOT EXISTS idx_upload_intents_expired
  ON upload_intents (expires_at)
  WHERE completed_at IS NULL;
```
::::
*(Note: If your `001_workspaces_and_documents.sql` declared `documents.id` as `text` rather than `uuid`, match `upload_intents.document_id` to `text` so the foreign key types match identically.)*

Run your migration script:

```bash
node scripts/migrate.mjs
```

---

## Step 3: Add Storage Domain Errors

Update `src/common/errors/domain-errors.ts` to add transport-agnostic exceptions for storage workflows (we will use all five across Part 1 and Part 2):

```ts
// Append to src/common/errors/domain-errors.ts

export class InvalidDocumentStateError extends DomainError {
  constructor(message: string) {
    super('INVALID_DOCUMENT_STATE', message);
  }
}

export class UploadIntentNotFoundError extends DomainError {
  constructor(uploadId: string) {
    super('UPLOAD_INTENT_NOT_FOUND', `Upload intent "${uploadId}" was not found or has expired`);
  }
}

export class InvalidFileContentError extends DomainError {
  constructor(message: string) {
    super('INVALID_FILE_CONTENT', message);
  }
}

export class WorkspaceQuotaExceededError extends DomainError {
  constructor(workspaceId: string, quotaBytes: number, usedBytes: number, requestedBytes: number) {
    super(
      'WORKSPACE_QUOTA_EXCEEDED',
      `Workspace "${workspaceId}" quota exceeded (${usedBytes} + ${requestedBytes} > ${quotaBytes} bytes)`,
    );
  }
}

export class DocumentContentMissingError extends DomainError {
  constructor(documentId: string) {
    super('DOCUMENT_CONTENT_MISSING', `Document "${documentId}" has no uploaded content`);
  }
}
```

Add their HTTP status mappings to `DOMAIN_ERROR_MAP` in `src/common/filters/http-exception.filter.ts`:

```ts
  INVALID_DOCUMENT_STATE: { status: 409, title: 'Invalid Document State', slug: 'invalid-document-state' },
  UPLOAD_INTENT_NOT_FOUND: { status: 404, title: 'Upload Intent Not Found', slug: 'upload-intent-not-found' },
  INVALID_FILE_CONTENT: { status: 422, title: 'Invalid File Content', slug: 'invalid-file-content' },
  WORKSPACE_QUOTA_EXCEEDED: { status: 409, title: 'Workspace Quota Exceeded', slug: 'workspace-quota-exceeded' },
  DOCUMENT_CONTENT_MISSING: { status: 404, title: 'Document Content Missing', slug: 'document-content-missing' },
```

---

## Step 4: Build the PDF and UTF-8 Byte Validator (`src/storage/file-validator.ts`)

Create `src/storage/file-validator.ts`. This pure, zero-dependency module validates both supported DocuFlow formats from raw bytes and returns the exact byte length and SHA-256 hex digest:

**Build `src/storage/file-validator.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 3 · src/storage/file-validator.ts.** Add this immediately after the preceding part in `src/storage/file-validator.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-s3-presigned-uploads-0243
// src/storage/file-validator.ts
import { createHash } from 'node:crypto';
import { InvalidFileContentError } from '../common/errors/domain-errors.js';

export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024; // 10 MiB (10,485,760 bytes)
export const ALLOWED_MIME_TYPES = ['application/pdf', 'text/plain'] as const;
export type SupportedMimeType = (typeof ALLOWED_MIME_TYPES)[number];

const PDF_MAGIC = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]); // "%PDF-"
const PDF_EOF_MARKER = Buffer.from('%%EOF', 'ascii');
const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

export interface ValidatedFileResult {
  byteSize: number;
  contentSha256: string;
}

/**
 * Validates raw uploaded bytes against the declared MIME type using magic bytes
 * (for PDFs) or strict UTF-8 + NUL rejection (for plain text), then computes SHA-256.
 */
export function validateUploadedBytes(
  bytes: Uint8Array,
  expectedMimeType: SupportedMimeType,
): ValidatedFileResult {
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

```

**Check this part.** src/storage/file-validator.ts import { createHash } from 'node:crypto'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-s3-presigned-uploads-0243-practice-1" type="testing-challenge" title="Verify the failure boundary in file-validator.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `src/storage/file-validator.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 3 · if (buf.length < 1 || buf.length > MAX_DOCUMENT_BYTES) {.** Add this immediately after the preceding part in `src/storage/file-validator.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-s3-presigned-uploads-0243
  if (buf.length < 1 || buf.length > MAX_DOCUMENT_BYTES) {
    throw new InvalidFileContentError(
      `File size ${buf.length} bytes must be between 1 and ${MAX_DOCUMENT_BYTES} bytes`,
    );
  }

  if (expectedMimeType === 'application/pdf') {
    validatePdfBytes(buf);
  } else if (expectedMimeType === 'text/plain') {
    validateUtf8TextBytes(buf);
  } else {
    throw new InvalidFileContentError(`Unsupported MIME type: ${String(expectedMimeType)}`);
  }

  const contentSha256 = createHash('sha256').update(buf).digest('hex');
  return { byteSize: buf.length, contentSha256 };
}

function validatePdfBytes(buf: Buffer): void {
  // 1. Check exact 5-byte magic header: %PDF- (25 50 44 46 2D)
  if (buf.length < 8 || !buf.subarray(0, 5).equals(PDF_MAGIC)) {
    throw new InvalidFileContentError('File does not start with valid %PDF- magic bytes');
  }

  // 2. Verify PDF major.minor version header (e.g., 1.0 - 1.7 or 2.0)
  const versionSlice = buf.subarray(5, 8).toString('ascii');
  if (!/^[12]\.[0-9]$/.test(versionSlice)) {
    throw new InvalidFileContentError(`Invalid PDF version header: "${versionSlice}"`);
  }

```

**Check this part.** if (buf.length < 1 || buf.length > MAX_DOCUMENT_BYTES) { throw new InvalidFileContentError( Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 3 · 3. Per ISO 32000, a valid PDF must contain %%EOF within its trailing 1,024 bytes.** Add this immediately after the preceding part in `src/storage/file-validator.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-s3-presigned-uploads-0243
  // 3. Per ISO 32000, a valid PDF must contain %%EOF within its trailing 1,024 bytes
  const tailStart = Math.max(0, buf.length - 1024);
  if (buf.indexOf(PDF_EOF_MARKER, tailStart) === -1) {
    throw new InvalidFileContentError('PDF file is truncated or missing %%EOF trailer');
  }
}

function validateUtf8TextBytes(buf: Buffer): void {
  // Reject NUL bytes (0x00), which PostgreSQL text columns forbid
  if (buf.includes(0x00)) {
    throw new InvalidFileContentError('Plain text file must not contain NUL (0x00) bytes');
  }

  let decoded: string;
  try {
    decoded = strictUtf8Decoder.decode(buf);
  } catch {
    throw new InvalidFileContentError('Plain text file contains invalid UTF-8 byte sequences');
  }

  if (decoded.trim().length === 0) {
    throw new InvalidFileContentError('Plain text file must not be empty or whitespace-only');
  }
}
```

**Check this part.** 3. Per ISO 32000, a valid PDF must contain %%EOF within its trailing 1,024 bytes const tailStart = Math.max(0, buf.length - 1024); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-s3-presigned-uploads-0243" file="src/storage/file-validator.ts" title="Complete file-validator.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// src/storage/file-validator.ts
import { createHash } from 'node:crypto';
import { InvalidFileContentError } from '../common/errors/domain-errors.js';

export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024; // 10 MiB (10,485,760 bytes)
export const ALLOWED_MIME_TYPES = ['application/pdf', 'text/plain'] as const;
export type SupportedMimeType = (typeof ALLOWED_MIME_TYPES)[number];

const PDF_MAGIC = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]); // "%PDF-"
const PDF_EOF_MARKER = Buffer.from('%%EOF', 'ascii');
const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

export interface ValidatedFileResult {
  byteSize: number;
  contentSha256: string;
}

/**
 * Validates raw uploaded bytes against the declared MIME type using magic bytes
 * (for PDFs) or strict UTF-8 + NUL rejection (for plain text), then computes SHA-256.
 */
export function validateUploadedBytes(
  bytes: Uint8Array,
  expectedMimeType: SupportedMimeType,
): ValidatedFileResult {
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (buf.length < 1 || buf.length > MAX_DOCUMENT_BYTES) {
    throw new InvalidFileContentError(
      `File size ${buf.length} bytes must be between 1 and ${MAX_DOCUMENT_BYTES} bytes`,
    );
  }

  if (expectedMimeType === 'application/pdf') {
    validatePdfBytes(buf);
  } else if (expectedMimeType === 'text/plain') {
    validateUtf8TextBytes(buf);
  } else {
    throw new InvalidFileContentError(`Unsupported MIME type: ${String(expectedMimeType)}`);
  }

  const contentSha256 = createHash('sha256').update(buf).digest('hex');
  return { byteSize: buf.length, contentSha256 };
}

function validatePdfBytes(buf: Buffer): void {
  // 1. Check exact 5-byte magic header: %PDF- (25 50 44 46 2D)
  if (buf.length < 8 || !buf.subarray(0, 5).equals(PDF_MAGIC)) {
    throw new InvalidFileContentError('File does not start with valid %PDF- magic bytes');
  }

  // 2. Verify PDF major.minor version header (e.g., 1.0 - 1.7 or 2.0)
  const versionSlice = buf.subarray(5, 8).toString('ascii');
  if (!/^[12]\.[0-9]$/.test(versionSlice)) {
    throw new InvalidFileContentError(`Invalid PDF version header: "${versionSlice}"`);
  }

  // 3. Per ISO 32000, a valid PDF must contain %%EOF within its trailing 1,024 bytes
  const tailStart = Math.max(0, buf.length - 1024);
  if (buf.indexOf(PDF_EOF_MARKER, tailStart) === -1) {
    throw new InvalidFileContentError('PDF file is truncated or missing %%EOF trailer');
  }
}

function validateUtf8TextBytes(buf: Buffer): void {
  // Reject NUL bytes (0x00), which PostgreSQL text columns forbid
  if (buf.includes(0x00)) {
    throw new InvalidFileContentError('Plain text file must not contain NUL (0x00) bytes');
  }

  let decoded: string;
  try {
    decoded = strictUtf8Decoder.decode(buf);
  } catch {
    throw new InvalidFileContentError('Plain text file contains invalid UTF-8 byte sequences');
  }

  if (decoded.trim().length === 0) {
    throw new InvalidFileContentError('Plain text file must not be empty or whitespace-only');
  }
}
```
::::
Notice two careful engineering choices here:
- `Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)` wraps a `Uint8Array` into a `Buffer` with **zero copy** when needed.
- Checking `%%EOF` within the trailing 1,024 bytes catches half-uploaded or truncated PDFs that happen to start with `%PDF-1.7`.

---

## Step 5: Implement `S3StorageService` and `StorageModule`

Create `src/storage/s3-storage.service.ts`. Look carefully at how it configures `S3Client` with explicit timeouts, path-style support for Moto, local-only bucket creation, tenant-scoped keys, bounded streaming reads, and short-lived presigned URLs:

**Build `src/storage/s3-storage.service.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 7 · src/storage/s3-storage.service.ts.** Add this immediately after the preceding part in `src/storage/s3-storage.service.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-s3-presigned-uploads-0339
// src/storage/s3-storage.service.ts
import { Injectable } from '@nestjs/common';
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'node:stream';
import { InvalidFileContentError } from '../common/errors/domain-errors.js';
import { MAX_DOCUMENT_BYTES, type SupportedMimeType } from './file-validator.js';

export interface StoredObjectSummary {
  key: string;
  lastModified: Date | undefined;
  size: number;
}

@Injectable()
export class S3StorageService {
  private readonly bucket: string;
  private readonly endpoint: string | undefined;
  private readonly client: S3Client;

```

**Check this part.** src/storage/s3-storage.service.ts import { Injectable } from '@nestjs/common'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-s3-presigned-uploads-0339-practice-1" type="testing-challenge" title="Verify the failure boundary in s3-storage.service.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `src/storage/s3-storage.service.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 7 · constructor() {.** Add this immediately after the preceding part in `src/storage/s3-storage.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-s3-presigned-uploads-0339
  constructor() {
    const bucket = process.env.S3_BUCKET;
    if (!bucket) {
      throw new Error('Missing required environment variable: S3_BUCKET');
    }
    this.bucket = bucket;
    this.endpoint = process.env.S3_ENDPOINT || undefined;

    this.client = new S3Client({
      region: process.env.AWS_REGION || 'us-east-1',
      endpoint: this.endpoint,
      // Moto / MinIO on 127.0.0.1 require path-style URLs; AWS S3 uses virtual-hosted-style
      forcePathStyle: Boolean(this.endpoint),
      maxAttempts: 2,
      requestHandler: {
        requestTimeout: 5_000,
        connectionTimeout: 2_000,
      },
      // Avoid automatic SDK checksum headers on presigned PUT URLs so browsers/fetch
      // don't need to precompute CRC32 headers before uploading
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

```

**Check this part.** const bucket = process.env.S3_BUCKET; throw new Error('Missing required environment variable: S3_BUCKET'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 7 · * Builds a strictly tenant-scoped, immutable S3 object key.** Add this immediately after the preceding part in `src/storage/s3-storage.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-s3-presigned-uploads-0339
  /**
   * Builds a strictly tenant-scoped, immutable S3 object key.
   * Client filenames are NEVER interpolated into object keys.
   */
  buildObjectKey(workspaceId: string, documentId: string, uploadId: string): string {
    return `workspaces/${workspaceId}/documents/${documentId}/${uploadId}`;
  }

  /**
   * Idempotently ensures the local Moto bucket exists during local dev & tests.
   * Refuses to run unless S3_ENDPOINT targets loopback so production never calls CreateBucket.
   */
  async ensureLocalBucket(): Promise<void> {
    if (
      !this.endpoint ||
      (!this.endpoint.startsWith('http://127.0.0.1:') &&
        !this.endpoint.startsWith('http://localhost:'))
    ) {
      throw new Error('ensureLocalBucket() may only be called against a local S3_ENDPOINT');
    }
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    }
  }

```

**Check this part.** * Builds a strictly tenant-scoped, immutable S3 object key. * Client filenames are NEVER interpolated into object keys. Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 7 · * Mints a time-limited presigned PUT URL locked to exact key, Content-Type, and Content-Length.** Add this immediately after the preceding part in `src/storage/s3-storage.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-s3-presigned-uploads-0339
  /**
   * Mints a time-limited presigned PUT URL locked to exact key, Content-Type, and Content-Length.
   */
  async createPresignedUploadUrl(params: {
    objectKey: string;
    mimeType: SupportedMimeType;
    byteSize: number;
    expiresInSeconds?: number;
  }): Promise<{ uploadUrl: string; requiredHeaders: Record<string, string>; expiresAt: string }> {
    const expiresIn = params.expiresInSeconds ?? 300;
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: params.objectKey,
      ContentType: params.mimeType,
      ContentLength: params.byteSize,
    });

    const uploadUrl = await getSignedUrl(this.client, command, { expiresIn });
    const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();

    return {
      uploadUrl,
      requiredHeaders: {
        'content-type': params.mimeType,
        'content-length': String(params.byteSize),
      },
      expiresAt,
    };
  }

```

**Check this part.** * Mints a time-limited presigned PUT URL locked to exact key, Content-Type, and Content-Length. async createPresignedUploadUrl(params: { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-s3-presigned-uploads-0339-practice-2" type="testing-challenge" title="Verify the failure boundary in s3-storage.service.ts"}
**Your task.** Review the resource and failure paths assembled so far in `src/storage/s3-storage.service.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 5 of 7 · * Streams an object from S3 while enforcing a strict maximum byte ceiling in RAM.** Add this immediately after the preceding part in `src/storage/s3-storage.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-s3-presigned-uploads-0339
  /**
   * Streams an object from S3 while enforcing a strict maximum byte ceiling in RAM.
   * Aborts the stream immediately if actual bytes exceed maxBytes.
   */
  async readObjectBounded(objectKey: string, maxBytes = MAX_DOCUMENT_BYTES): Promise<Buffer> {
    const response = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: objectKey }),
    );
    if (!response.Body) {
      throw new InvalidFileContentError('Stored object body is empty');
    }

    const stream = response.Body as Readable;
    const chunks: Buffer[] = [];
    let total = 0;

    for await (const rawChunk of stream) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      total += chunk.length;
      if (total > maxBytes) {
        stream.destroy();
        throw new InvalidFileContentError(
          `Uploaded object exceeds maximum allowed size of ${maxBytes} bytes`,
        );
      }
      chunks.push(chunk);
    }

    return Buffer.concat(chunks, total);
  }

```

**Check this part.** * Streams an object from S3 while enforcing a strict maximum byte ceiling in RAM. * Aborts the stream immediately if actual bytes exceed maxBytes. Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 7 · * Mints a short-lived (60s) presigned GET URL forcing Content-Disposition: attachment.** Add this immediately after the preceding part in `src/storage/s3-storage.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-s3-presigned-uploads-0339
  /**
   * Mints a short-lived (60s) presigned GET URL forcing Content-Disposition: attachment.
   */
  async createPresignedDownloadUrl(params: {
    objectKey: string;
    downloadFilename: string;
    expiresInSeconds?: number;
  }): Promise<{ url: string; expiresInSeconds: number }> {
    const expiresInSeconds = params.expiresInSeconds ?? 60;
    const safeFilename = sanitizeDownloadFilename(params.downloadFilename);

    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: params.objectKey,
      ResponseContentDisposition: `attachment; filename="${safeFilename}"`,
    });

    const url = await getSignedUrl(this.client, command, { expiresIn: expiresInSeconds });
    return { url, expiresInSeconds };
  }

  /**
   * Deletes an object from S3. S3 DeleteObject is idempotent (succeeds even if key is absent).
   */
  async deleteObject(objectKey: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: objectKey }),
    );
  }

```

**Check this part.** * Mints a short-lived (60s) presigned GET URL forcing Content-Disposition: attachment. async createPresignedDownloadUrl(params: { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 7 of 7 · * Lists objects under a prefix for orphan reconciliation sweeps.** Add this immediately after the preceding part in `src/storage/s3-storage.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-s3-presigned-uploads-0339
  /**
   * Lists objects under a prefix for orphan reconciliation sweeps.
   */
  async listObjectsByPrefix(prefix: string, maxKeys = 500): Promise<StoredObjectSummary[]> {
    const result = await this.client.send(
      new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: prefix,
        MaxKeys: maxKeys,
      }),
    );
    return (result.Contents ?? [])
      .filter((item): item is typeof item & { Key: string } => typeof item.Key === 'string')
      .map((item) => ({
        key: item.Key,
        lastModified: item.LastModified,
        size: item.Size ?? 0,
      }));
  }
}

export function sanitizeDownloadFilename(rawTitle: string): string {
  const cleaned = rawTitle
    .replace(/[\r\n"\\\/<>:|?*]+/g, '_')
    .replace(/[^\x20-\x7E]/g, '_')
    .trim()
    .slice(0, 120);
  return cleaned.length > 0 ? cleaned : 'document';
}
```

**Check this part.** * Lists objects under a prefix for orphan reconciliation sweeps. async listObjectsByPrefix(prefix: string, maxKeys = 500): Promise<StoredObjectSummary[]> { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-s3-presigned-uploads-0339" file="src/storage/s3-storage.service.ts" title="Complete s3-storage.service.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// src/storage/s3-storage.service.ts
import { Injectable } from '@nestjs/common';
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'node:stream';
import { InvalidFileContentError } from '../common/errors/domain-errors.js';
import { MAX_DOCUMENT_BYTES, type SupportedMimeType } from './file-validator.js';

export interface StoredObjectSummary {
  key: string;
  lastModified: Date | undefined;
  size: number;
}

@Injectable()
export class S3StorageService {
  private readonly bucket: string;
  private readonly endpoint: string | undefined;
  private readonly client: S3Client;

  constructor() {
    const bucket = process.env.S3_BUCKET;
    if (!bucket) {
      throw new Error('Missing required environment variable: S3_BUCKET');
    }
    this.bucket = bucket;
    this.endpoint = process.env.S3_ENDPOINT || undefined;

    this.client = new S3Client({
      region: process.env.AWS_REGION || 'us-east-1',
      endpoint: this.endpoint,
      // Moto / MinIO on 127.0.0.1 require path-style URLs; AWS S3 uses virtual-hosted-style
      forcePathStyle: Boolean(this.endpoint),
      maxAttempts: 2,
      requestHandler: {
        requestTimeout: 5_000,
        connectionTimeout: 2_000,
      },
      // Avoid automatic SDK checksum headers on presigned PUT URLs so browsers/fetch
      // don't need to precompute CRC32 headers before uploading
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  /**
   * Builds a strictly tenant-scoped, immutable S3 object key.
   * Client filenames are NEVER interpolated into object keys.
   */
  buildObjectKey(workspaceId: string, documentId: string, uploadId: string): string {
    return `workspaces/${workspaceId}/documents/${documentId}/${uploadId}`;
  }

  /**
   * Idempotently ensures the local Moto bucket exists during local dev & tests.
   * Refuses to run unless S3_ENDPOINT targets loopback so production never calls CreateBucket.
   */
  async ensureLocalBucket(): Promise<void> {
    if (
      !this.endpoint ||
      (!this.endpoint.startsWith('http://127.0.0.1:') &&
        !this.endpoint.startsWith('http://localhost:'))
    ) {
      throw new Error('ensureLocalBucket() may only be called against a local S3_ENDPOINT');
    }
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    }
  }

  /**
   * Mints a time-limited presigned PUT URL locked to exact key, Content-Type, and Content-Length.
   */
  async createPresignedUploadUrl(params: {
    objectKey: string;
    mimeType: SupportedMimeType;
    byteSize: number;
    expiresInSeconds?: number;
  }): Promise<{ uploadUrl: string; requiredHeaders: Record<string, string>; expiresAt: string }> {
    const expiresIn = params.expiresInSeconds ?? 300;
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: params.objectKey,
      ContentType: params.mimeType,
      ContentLength: params.byteSize,
    });

    const uploadUrl = await getSignedUrl(this.client, command, { expiresIn });
    const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();

    return {
      uploadUrl,
      requiredHeaders: {
        'content-type': params.mimeType,
        'content-length': String(params.byteSize),
      },
      expiresAt,
    };
  }

  /**
   * Streams an object from S3 while enforcing a strict maximum byte ceiling in RAM.
   * Aborts the stream immediately if actual bytes exceed maxBytes.
   */
  async readObjectBounded(objectKey: string, maxBytes = MAX_DOCUMENT_BYTES): Promise<Buffer> {
    const response = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: objectKey }),
    );
    if (!response.Body) {
      throw new InvalidFileContentError('Stored object body is empty');
    }

    const stream = response.Body as Readable;
    const chunks: Buffer[] = [];
    let total = 0;

    for await (const rawChunk of stream) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      total += chunk.length;
      if (total > maxBytes) {
        stream.destroy();
        throw new InvalidFileContentError(
          `Uploaded object exceeds maximum allowed size of ${maxBytes} bytes`,
        );
      }
      chunks.push(chunk);
    }

    return Buffer.concat(chunks, total);
  }

  /**
   * Mints a short-lived (60s) presigned GET URL forcing Content-Disposition: attachment.
   */
  async createPresignedDownloadUrl(params: {
    objectKey: string;
    downloadFilename: string;
    expiresInSeconds?: number;
  }): Promise<{ url: string; expiresInSeconds: number }> {
    const expiresInSeconds = params.expiresInSeconds ?? 60;
    const safeFilename = sanitizeDownloadFilename(params.downloadFilename);

    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: params.objectKey,
      ResponseContentDisposition: `attachment; filename="${safeFilename}"`,
    });

    const url = await getSignedUrl(this.client, command, { expiresIn: expiresInSeconds });
    return { url, expiresInSeconds };
  }

  /**
   * Deletes an object from S3. S3 DeleteObject is idempotent (succeeds even if key is absent).
   */
  async deleteObject(objectKey: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: objectKey }),
    );
  }

  /**
   * Lists objects under a prefix for orphan reconciliation sweeps.
   */
  async listObjectsByPrefix(prefix: string, maxKeys = 500): Promise<StoredObjectSummary[]> {
    const result = await this.client.send(
      new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: prefix,
        MaxKeys: maxKeys,
      }),
    );
    return (result.Contents ?? [])
      .filter((item): item is typeof item & { Key: string } => typeof item.Key === 'string')
      .map((item) => ({
        key: item.Key,
        lastModified: item.LastModified,
        size: item.Size ?? 0,
      }));
  }
}

export function sanitizeDownloadFilename(rawTitle: string): string {
  const cleaned = rawTitle
    .replace(/[\r\n"\\\/<>:|?*]+/g, '_')
    .replace(/[^\x20-\x7E]/g, '_')
    .trim()
    .slice(0, 120);
  return cleaned.length > 0 ? cleaned : 'document';
}
```
::::
Look closely at `requestChecksumCalculation: 'WHEN_REQUIRED'` in the `S3Client` constructor! Recent versions of `@aws-sdk/client-s3` v3 enable automatic CRC32 checksum query parameters on `PutObjectCommand` by default, which can cause standard `fetch(presignedUrl, { method: 'PUT', body })` calls (and some S3-compatible emulators) to fail with checksum mismatches unless the client also computes CRC32 in JavaScript. Setting `requestChecksumCalculation: 'WHEN_REQUIRED'` keeps presigned `PUT` URLs clean and compatible with every browser, `fetch`, and `curl` client—while we compute and verify strong **SHA-256** integrity server-side on completion.

Now create `src/storage/storage.module.ts`:

```ts
// src/storage/storage.module.ts
import { Global, Module } from '@nestjs/common';
import { S3StorageService } from './s3-storage.service.js';

@Global()
@Module({
  providers: [S3StorageService],
  exports: [S3StorageService],
})
export class StorageModule {}
```

Import `StorageModule` in `src/app.module.ts` alongside your `DatabaseModule`, `AuthModule`, and `DocumentsModule`.

---

## Step 6: Implement the `POST .../upload-url` Endpoint

First, create the validated DTO `src/documents/dto/create-upload-url.dto.ts`:

```ts
// src/documents/dto/create-upload-url.dto.ts
import { IsIn, IsInt, Max, Min } from 'class-validator';
import {
  ALLOWED_MIME_TYPES,
  MAX_DOCUMENT_BYTES,
  type SupportedMimeType,
} from '../../storage/file-validator.js';

export class CreateUploadUrlDto {
  @IsIn(ALLOWED_MIME_TYPES)
  mimeType!: SupportedMimeType;

  @IsInt()
  @Min(1)
  @Max(MAX_DOCUMENT_BYTES)
  byteSize!: number;
}
```

Now create `src/documents/document-storage.service.ts` to orchestrate presigned upload URL issuance (we will add `completeUpload`, `getDownloadUrl`, and atomic delete quota release in [Part 2](/lesson/docuflow-quotas-downloads-cleanup)):

**Build `src/storage/storage.module.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 4 · src/documents/document-storage.service.ts.** Add this immediately after the preceding part in `src/storage/storage.module.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-s3-presigned-uploads-0589
// src/documents/document-storage.service.ts
import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../database/database.service.js';
import {
  DocumentNotFoundError,
  InvalidDocumentStateError,
  WorkspaceQuotaExceededError,
} from '../common/errors/domain-errors.js';
import { S3StorageService } from '../storage/s3-storage.service.js';
import type { CreateUploadUrlDto } from './dto/create-upload-url.dto.js';

export interface UploadUrlResponse {
  uploadId: string;
  documentId: string;
  objectKey: string;
  uploadUrl: string;
  method: 'PUT';
  requiredHeaders: Record<string, string>;
  expiresAt: string;
}

@Injectable()
export class DocumentStorageService {
  constructor(
    private readonly db: DatabaseService,
    private readonly s3: S3StorageService,
  ) {}

```

**Check this part.** src/documents/document-storage.service.ts import { Injectable } from '@nestjs/common'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-s3-presigned-uploads-0589-practice-1" type="testing-challenge" title="Verify the failure boundary in storage.module.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `src/storage/storage.module.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 4 · async createUploadUrl(.** Add this immediately after the preceding part in `src/storage/storage.module.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-s3-presigned-uploads-0589
  async createUploadUrl(
    workspaceId: string,
    documentId: string,
    dto: CreateUploadUrlDto,
  ): Promise<UploadUrlResponse> {
    // 1. Load document + workspace quota scoped explicitly by workspace_id
    const res = await this.db.query<{
      id: string;
      status: string;
      mime_type: string;
      quota_bytes: string;
      used_bytes: string;
    }>(
      `SELECT d.id, d.status, d.mime_type, w.quota_bytes, w.used_bytes
       FROM documents d
       JOIN workspaces w ON w.id = d.workspace_id
       WHERE d.workspace_id = $1 AND d.id = $2`,
      [workspaceId, documentId],
    );

    const row = res.rows[0];
    if (!row) {
      throw new DocumentNotFoundError(workspaceId, documentId);
    }

    if (row.status !== 'PENDING_UPLOAD') {
      throw new InvalidDocumentStateError(
        `Document "${documentId}" is in status "${row.status}" and cannot accept a new upload`,
      );
    }

```

**Check this part.** ): Promise<UploadUrlResponse> { 1. Load document + workspace quota scoped explicitly by workspace_id Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 4 · if (row.mime_type !== dto.mimeType) {.** Add this immediately after the preceding part in `src/storage/storage.module.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-s3-presigned-uploads-0589
    if (row.mime_type !== dto.mimeType) {
      throw new InvalidDocumentStateError(
        `Document expects MIME type "${row.mime_type}", got "${dto.mimeType}"`,
      );
    }

    // 2. Fast pre-check on workspace quota headroom (authoritative atomic check runs in complete-upload)
    const quotaBytes = Number(row.quota_bytes);
    const usedBytes = Number(row.used_bytes);
    if (usedBytes + dto.byteSize > quotaBytes) {
      throw new WorkspaceQuotaExceededError(workspaceId, quotaBytes, usedBytes, dto.byteSize);
    }

    // 3. Generate immutable server-controlled key and persist upload_intents row
    const uploadId = randomUUID();
    const objectKey = this.s3.buildObjectKey(workspaceId, documentId, uploadId);
    const expiresInSeconds = 300;
    const expiresAtDate = new Date(Date.now() + expiresInSeconds * 1000);

    await this.db.query(
      `INSERT INTO upload_intents
         (id, workspace_id, document_id, object_key, expected_mime_type, expected_byte_size, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [uploadId, workspaceId, documentId, objectKey, dto.mimeType, dto.byteSize, expiresAtDate],
    );

```

**Check this part.** if (row.mime_type !== dto.mimeType) { throw new InvalidDocumentStateError( Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 4 · 4. Sign presigned PUT URL locally (zero S3 network calls).** Add this immediately after the preceding part in `src/storage/storage.module.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-s3-presigned-uploads-0589
    // 4. Sign presigned PUT URL locally (zero S3 network calls)
    const presigned = await this.s3.createPresignedUploadUrl({
      objectKey,
      mimeType: dto.mimeType,
      byteSize: dto.byteSize,
      expiresInSeconds,
    });

    return {
      uploadId,
      documentId,
      objectKey,
      uploadUrl: presigned.uploadUrl,
      method: 'PUT',
      requiredHeaders: presigned.requiredHeaders,
      expiresAt: presigned.expiresAt,
    };
  }
}
```

**Check this part.** 4. Sign presigned PUT URL locally (zero S3 network calls) const presigned = await this.s3.createPresignedUploadUrl({ Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-s3-presigned-uploads-0589" file="src/storage/storage.module.ts" title="Complete storage.module.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// src/documents/document-storage.service.ts
import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../database/database.service.js';
import {
  DocumentNotFoundError,
  InvalidDocumentStateError,
  WorkspaceQuotaExceededError,
} from '../common/errors/domain-errors.js';
import { S3StorageService } from '../storage/s3-storage.service.js';
import type { CreateUploadUrlDto } from './dto/create-upload-url.dto.js';

export interface UploadUrlResponse {
  uploadId: string;
  documentId: string;
  objectKey: string;
  uploadUrl: string;
  method: 'PUT';
  requiredHeaders: Record<string, string>;
  expiresAt: string;
}

@Injectable()
export class DocumentStorageService {
  constructor(
    private readonly db: DatabaseService,
    private readonly s3: S3StorageService,
  ) {}

  async createUploadUrl(
    workspaceId: string,
    documentId: string,
    dto: CreateUploadUrlDto,
  ): Promise<UploadUrlResponse> {
    // 1. Load document + workspace quota scoped explicitly by workspace_id
    const res = await this.db.query<{
      id: string;
      status: string;
      mime_type: string;
      quota_bytes: string;
      used_bytes: string;
    }>(
      `SELECT d.id, d.status, d.mime_type, w.quota_bytes, w.used_bytes
       FROM documents d
       JOIN workspaces w ON w.id = d.workspace_id
       WHERE d.workspace_id = $1 AND d.id = $2`,
      [workspaceId, documentId],
    );

    const row = res.rows[0];
    if (!row) {
      throw new DocumentNotFoundError(workspaceId, documentId);
    }

    if (row.status !== 'PENDING_UPLOAD') {
      throw new InvalidDocumentStateError(
        `Document "${documentId}" is in status "${row.status}" and cannot accept a new upload`,
      );
    }

    if (row.mime_type !== dto.mimeType) {
      throw new InvalidDocumentStateError(
        `Document expects MIME type "${row.mime_type}", got "${dto.mimeType}"`,
      );
    }

    // 2. Fast pre-check on workspace quota headroom (authoritative atomic check runs in complete-upload)
    const quotaBytes = Number(row.quota_bytes);
    const usedBytes = Number(row.used_bytes);
    if (usedBytes + dto.byteSize > quotaBytes) {
      throw new WorkspaceQuotaExceededError(workspaceId, quotaBytes, usedBytes, dto.byteSize);
    }

    // 3. Generate immutable server-controlled key and persist upload_intents row
    const uploadId = randomUUID();
    const objectKey = this.s3.buildObjectKey(workspaceId, documentId, uploadId);
    const expiresInSeconds = 300;
    const expiresAtDate = new Date(Date.now() + expiresInSeconds * 1000);

    await this.db.query(
      `INSERT INTO upload_intents
         (id, workspace_id, document_id, object_key, expected_mime_type, expected_byte_size, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [uploadId, workspaceId, documentId, objectKey, dto.mimeType, dto.byteSize, expiresAtDate],
    );

    // 4. Sign presigned PUT URL locally (zero S3 network calls)
    const presigned = await this.s3.createPresignedUploadUrl({
      objectKey,
      mimeType: dto.mimeType,
      byteSize: dto.byteSize,
      expiresInSeconds,
    });

    return {
      uploadId,
      documentId,
      objectKey,
      uploadUrl: presigned.uploadUrl,
      method: 'PUT',
      requiredHeaders: presigned.requiredHeaders,
      expiresAt: presigned.expiresAt,
    };
  }
}
```
::::
Register `DocumentStorageService` in `DocumentsModule` providers, and add the route handler to `src/documents/documents.controller.ts` (protected by your existing `WorkspaceAccessGuard`, which allows `POST` only for `writer` and `admin` roles):

```ts
// Inside src/documents/documents.controller.ts
  @Post(':documentId/upload-url')
  @HttpCode(HttpStatus.CREATED)
  createUploadUrl(
    @Param('workspaceId') workspaceId: string,
    @Param('documentId') documentId: string,
    @Body() dto: CreateUploadUrlDto,
  ) {
    return this.documentStorage.createUploadUrl(workspaceId, documentId, dto);
  }
```

---

## Step 7: Automated Integration Tests (`test/storage-presigned-uploads.e2e.test.ts`)

Create `test/storage-presigned-uploads.e2e.test.ts` to verify both unit behavior of `validateUploadedBytes` and end-to-end presigned direct uploads against the live Moto S3 container:

**Build `test/storage-presigned-uploads.e2e.test.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 5 · test/storage-presigned-uploads.e2e.test.ts.** Add this immediately after the preceding part in `test/storage-presigned-uploads.e2e.test.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-s3-presigned-uploads-0718
// test/storage-presigned-uploads.e2e.test.ts
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { S3StorageService } from '../src/storage/s3-storage.service.js';
import { validateUploadedBytes } from '../src/storage/file-validator.js';

const MINIMAL_VALID_PDF = Buffer.from(
  '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n',
  'latin1',
);

describe('Milestone 5 Part 1: Presigned Uploads & PDF/UTF-8 Validation', () => {
  let app: INestApplication;
  let s3: S3StorageService;
  let writerToken: string;
  let readerToken: string;
  const workspaceId = 'acme-storage-p1';

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    s3 = app.get(S3StorageService);
    await s3.ensureLocalBucket();

```

**Check this part.** test/storage-presigned-uploads.e2e.test.ts import { afterAll, beforeAll, describe, expect, it } from 'vitest'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-s3-presigned-uploads-0718-practice-1" type="testing-challenge" title="Verify the failure boundary in storage-presigned-uploads.e2e.test.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `test/storage-presigned-uploads.e2e.test.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 5 · Provision workspace + writer + reader using your Milestone 4 test helper.** Add this immediately after the preceding part in `test/storage-presigned-uploads.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-s3-presigned-uploads-0718
    // Provision workspace + writer + reader using your Milestone 4 test helper
    // (Assumes seedWorkspaceAndUsers helper from Milestone 4 tests)
    ({ writerToken, readerToken } = await seedWorkspaceAndUsers(app, workspaceId, {
      quotaBytes: 5 * 1024 * 1024,
    }));
  });

  afterAll(async () => {
    await app.close();
  });

  it('validates real PDF magic bytes and rejects spoofed or truncated PDFs', () => {
    const ok = validateUploadedBytes(MINIMAL_VALID_PDF, 'application/pdf');
    expect(ok.byteSize).toBe(MINIMAL_VALID_PDF.length);
    expect(ok.contentSha256).toMatch(/^[0-9a-f]{64}$/);

    // Spoofed HTML pretending to be application/pdf
    expect(() =>
      validateUploadedBytes(Buffer.from('<html><script>alert(1)</script></html>'), 'application/pdf'),
    ).toThrow(/%PDF-/);

    // Truncated PDF missing %%EOF
    expect(() =>
      validateUploadedBytes(Buffer.from('%PDF-1.7\n1 0 obj\n', 'latin1'), 'application/pdf'),
    ).toThrow(/%%EOF/);
  });

```

**Check this part.** Provision workspace + writer + reader using your Milestone 4 test helper (Assumes seedWorkspaceAndUsers helper from Milestone 4 tests) Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 5 · it('validates strict UTF-8 text and rejects invalid bytes and NUL bytes', () => {.** Add this immediately after the preceding part in `test/storage-presigned-uploads.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-s3-presigned-uploads-0718
  it('validates strict UTF-8 text and rejects invalid bytes and NUL bytes', () => {
    const validText = Buffer.from('Contract total: €1,250 — 契約書', 'utf8');
    const ok = validateUploadedBytes(validText, 'text/plain');
    expect(ok.byteSize).toBe(validText.length);

    expect(() =>
      validateUploadedBytes(Buffer.from([0x48, 0x69, 0xff, 0xfe]), 'text/plain'),
    ).toThrow(/invalid UTF-8/i);

    expect(() =>
      validateUploadedBytes(Buffer.from([0x48, 0x69, 0x00, 0x21]), 'text/plain'),
    ).toThrow(/NUL/);
  });

  it('issues a presigned PUT URL for a PDF and accepts direct upload to Moto S3', async () => {
    const created = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/documents`)
      .set('Authorization', `Bearer ${writerToken}`)
      .send({ title: 'Architecture Spec', mimeType: 'application/pdf' })
      .expect(201);

    const docId = created.body.id;

    // Readers cannot mint upload URLs (403 Forbidden)
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/documents/${docId}/upload-url`)
      .set('Authorization', `Bearer ${readerToken}`)
      .send({ mimeType: 'application/pdf', byteSize: MINIMAL_VALID_PDF.length })
      .expect(403);

```

**Check this part.** it('validates strict UTF-8 text and rejects invalid bytes and NUL bytes', () => { const validText = Buffer.from('Contract total: €1,250 — 契約書', 'utf8'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-s3-presigned-uploads-0718-practice-2" type="testing-challenge" title="Verify the failure boundary in storage-presigned-uploads.e2e.test.ts"}
**Your task.** Review the resource and failure paths assembled so far in `test/storage-presigned-uploads.e2e.test.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 4 of 5 · Writer mints a presigned PUT URL.** Add this immediately after the preceding part in `test/storage-presigned-uploads.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-s3-presigned-uploads-0718
    // Writer mints a presigned PUT URL
    const intent = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/documents/${docId}/upload-url`)
      .set('Authorization', `Bearer ${writerToken}`)
      .send({ mimeType: 'application/pdf', byteSize: MINIMAL_VALID_PDF.length })
      .expect(201);

    expect(intent.body.objectKey).toBe(
      `workspaces/${workspaceId}/documents/${docId}/${intent.body.uploadId}`,
    );
    expect(intent.body.method).toBe('PUT');

    // Client uploads raw PDF bytes directly to Moto S3 using the presigned URL
    const s3Response = await fetch(intent.body.uploadUrl, {
      method: 'PUT',
      headers: intent.body.requiredHeaders,
      body: MINIMAL_VALID_PDF,
    });
    expect(s3Response.status).toBe(200);

    // Confirm S3StorageService can stream the exact bytes back
    const stored = await s3.readObjectBounded(intent.body.objectKey);
    expect(stored.equals(MINIMAL_VALID_PDF)).toBe(true);
  });

```

**Check this part.** Writer mints a presigned PUT URL const intent = await request(app.getHttpServer()) Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 5 · it('rejects unsupported MIME types and oversized byteSize requests', async () => {.** Add this immediately after the preceding part in `test/storage-presigned-uploads.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-s3-presigned-uploads-0718
  it('rejects unsupported MIME types and oversized byteSize requests', async () => {
    const created = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/documents`)
      .set('Authorization', `Bearer ${writerToken}`)
      .send({ title: 'Notes', mimeType: 'text/plain' })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/documents/${created.body.id}/upload-url`)
      .set('Authorization', `Bearer ${writerToken}`)
      .send({ mimeType: 'text/html', byteSize: 128 })
      .expect(400);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/documents/${created.body.id}/upload-url`)
      .set('Authorization', `Bearer ${writerToken}`)
      .send({ mimeType: 'text/plain', byteSize: 20 * 1024 * 1024 })
      .expect(400);
  });
});
```

**Check this part.** it('rejects unsupported MIME types and oversized byteSize requests', async () => { const created = await request(app.getHttpServer()) Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-s3-presigned-uploads-0718" file="test/storage-presigned-uploads.e2e.test.ts" title="Complete storage-presigned-uploads.e2e.test.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// test/storage-presigned-uploads.e2e.test.ts
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { S3StorageService } from '../src/storage/s3-storage.service.js';
import { validateUploadedBytes } from '../src/storage/file-validator.js';

const MINIMAL_VALID_PDF = Buffer.from(
  '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n',
  'latin1',
);

describe('Milestone 5 Part 1: Presigned Uploads & PDF/UTF-8 Validation', () => {
  let app: INestApplication;
  let s3: S3StorageService;
  let writerToken: string;
  let readerToken: string;
  const workspaceId = 'acme-storage-p1';

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    s3 = app.get(S3StorageService);
    await s3.ensureLocalBucket();

    // Provision workspace + writer + reader using your Milestone 4 test helper
    // (Assumes seedWorkspaceAndUsers helper from Milestone 4 tests)
    ({ writerToken, readerToken } = await seedWorkspaceAndUsers(app, workspaceId, {
      quotaBytes: 5 * 1024 * 1024,
    }));
  });

  afterAll(async () => {
    await app.close();
  });

  it('validates real PDF magic bytes and rejects spoofed or truncated PDFs', () => {
    const ok = validateUploadedBytes(MINIMAL_VALID_PDF, 'application/pdf');
    expect(ok.byteSize).toBe(MINIMAL_VALID_PDF.length);
    expect(ok.contentSha256).toMatch(/^[0-9a-f]{64}$/);

    // Spoofed HTML pretending to be application/pdf
    expect(() =>
      validateUploadedBytes(Buffer.from('<html><script>alert(1)</script></html>'), 'application/pdf'),
    ).toThrow(/%PDF-/);

    // Truncated PDF missing %%EOF
    expect(() =>
      validateUploadedBytes(Buffer.from('%PDF-1.7\n1 0 obj\n', 'latin1'), 'application/pdf'),
    ).toThrow(/%%EOF/);
  });

  it('validates strict UTF-8 text and rejects invalid bytes and NUL bytes', () => {
    const validText = Buffer.from('Contract total: €1,250 — 契約書', 'utf8');
    const ok = validateUploadedBytes(validText, 'text/plain');
    expect(ok.byteSize).toBe(validText.length);

    expect(() =>
      validateUploadedBytes(Buffer.from([0x48, 0x69, 0xff, 0xfe]), 'text/plain'),
    ).toThrow(/invalid UTF-8/i);

    expect(() =>
      validateUploadedBytes(Buffer.from([0x48, 0x69, 0x00, 0x21]), 'text/plain'),
    ).toThrow(/NUL/);
  });

  it('issues a presigned PUT URL for a PDF and accepts direct upload to Moto S3', async () => {
    const created = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/documents`)
      .set('Authorization', `Bearer ${writerToken}`)
      .send({ title: 'Architecture Spec', mimeType: 'application/pdf' })
      .expect(201);

    const docId = created.body.id;

    // Readers cannot mint upload URLs (403 Forbidden)
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/documents/${docId}/upload-url`)
      .set('Authorization', `Bearer ${readerToken}`)
      .send({ mimeType: 'application/pdf', byteSize: MINIMAL_VALID_PDF.length })
      .expect(403);

    // Writer mints a presigned PUT URL
    const intent = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/documents/${docId}/upload-url`)
      .set('Authorization', `Bearer ${writerToken}`)
      .send({ mimeType: 'application/pdf', byteSize: MINIMAL_VALID_PDF.length })
      .expect(201);

    expect(intent.body.objectKey).toBe(
      `workspaces/${workspaceId}/documents/${docId}/${intent.body.uploadId}`,
    );
    expect(intent.body.method).toBe('PUT');

    // Client uploads raw PDF bytes directly to Moto S3 using the presigned URL
    const s3Response = await fetch(intent.body.uploadUrl, {
      method: 'PUT',
      headers: intent.body.requiredHeaders,
      body: MINIMAL_VALID_PDF,
    });
    expect(s3Response.status).toBe(200);

    // Confirm S3StorageService can stream the exact bytes back
    const stored = await s3.readObjectBounded(intent.body.objectKey);
    expect(stored.equals(MINIMAL_VALID_PDF)).toBe(true);
  });

  it('rejects unsupported MIME types and oversized byteSize requests', async () => {
    const created = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/documents`)
      .set('Authorization', `Bearer ${writerToken}`)
      .send({ title: 'Notes', mimeType: 'text/plain' })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/documents/${created.body.id}/upload-url`)
      .set('Authorization', `Bearer ${writerToken}`)
      .send({ mimeType: 'text/html', byteSize: 128 })
      .expect(400);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/documents/${created.body.id}/upload-url`)
      .set('Authorization', `Bearer ${writerToken}`)
      .send({ mimeType: 'text/plain', byteSize: 20 * 1024 * 1024 })
      .expect(400);
  });
});
```
::::
Run the build and test suite:

```bash
npm run build && npx vitest run test/storage-presigned-uploads.e2e.test.ts
```

Expected output:

```text
 ✓ test/storage-presigned-uploads.e2e.test.ts (4 tests)
 Test Files  1 passed (1)
      Tests  4 passed (4)
```

---

## Troubleshooting and Debugging Guide

- **`ENOTFOUND docuflow-local.127.0.0.1`**: `forcePathStyle` was `false` while `S3_ENDPOINT` was set. Confirm `forcePathStyle: Boolean(this.endpoint)` in `S3StorageService`.
- **`NoSuchBucket` from Moto**: Moto starts empty every time the container restarts (`docker compose down` clears Moto's in-memory state). Call `s3.ensureLocalBucket()` in your test `beforeAll` and local startup script.
- **`403 SignatureDoesNotMatch` on `fetch(uploadUrl, { method: 'PUT' })`**: Ensure `fetch` sends the exact `requiredHeaders` returned by `/upload-url` (`content-type` and `content-length`) without altering the URL or sending a different body byte length.
- **Migration error `foreign key constraint cannot be implemented` on `upload_intents.document_id`**: Confirm `upload_intents.document_id` has the exact same column type (`uuid` or `text`) as `documents.id` in `001_workspaces_and_documents.sql`.

---

## Independent Challenges and Acceptance Criteria

### Independent Challenges

1. **Test Direct Plain-Text Presigned Upload**: Add an integration test in `storage-presigned-uploads.e2e.test.ts` that creates a `text/plain` document, uploads multi-byte UTF-8 text (`"Invoice €420 — 日本語"`), and verifies `s3.readObjectBounded()` returns the exact byte-for-byte buffer.
2. **Quota Pre-Check Rejection Test**: Seed a workspace with `quota_bytes = 500` and verify `POST .../upload-url` with `byteSize: 600` returns `409 Conflict` with Problem Details code `WORKSPACE_QUOTA_EXCEEDED` and creates zero rows in `upload_intents`.

### Acceptance Criteria Checklist

- [ ] `compose.yaml` runs `motoserver/moto:5.1.15` on `127.0.0.1:59000` alongside PostgreSQL 17.
- [ ] `migrations/003_document_storage.sql` applies cleanly and enforces `mime_type`, `byte_size`, `content_sha256`, and `workspaces` quota bounds.
- [ ] `S3StorageService` signs tenant-scoped keys (`workspaces/<workspaceId>/documents/<documentId>/<uploadId>`) with `forcePathStyle` for local endpoints and refuses `ensureLocalBucket()` against non-loopback endpoints.
- [ ] `validateUploadedBytes` validates real `%PDF-` + `%%EOF` PDFs and strict NUL-free UTF-8 text files.
- [ ] `POST /api/v1/workspaces/:workspaceId/documents/:documentId/upload-url` enforces `writer`/`admin` RBAC, persists `upload_intents`, and returns working presigned `PUT` URLs verified against Moto S3.

---

## References and Further Reading

- [AWS SDK for JavaScript v3: @aws-sdk/client-s3](https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/client/s3/)
- [AWS SDK for JavaScript v3: @aws-sdk/s3-request-presigner](https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-aws-sdk-s3-request-presigner/)
- [Moto Server Mode Documentation](https://docs.getmoto.org/en/latest/docs/server_mode.html)
- [PDF 1.7 / ISO 32000-1 File Structure Reference](https://opensource.adobe.com/dc-acrobat-sdk-docs/pdfstandards/PDF32000_2008.pdf)
