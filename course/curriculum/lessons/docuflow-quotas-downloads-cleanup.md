## Where DocuFlow Stands and What We Are Building

At the end of [DocuFlow Milestone 5: Private S3 Storage, Presigned Uploads, and PDF/Text Validation](/lesson/docuflow-s3-presigned-uploads), clients can request a presigned `PUT` URL from DocuFlow and upload raw PDF or UTF-8 plain-text bytes straight into our private Moto S3 bucket. However, three essential pieces remain before Milestone 5 is production-complete:

- Documents stay stuck in `PENDING_UPLOAD` forever because nothing verifies the uploaded S3 bytes or atomically charges workspace quota.
- Authorized workspace members have no way to securely download uploaded documents.
- Deleting documents does not release workspace quota or remove S3 objects, and abandoned presigned uploads linger in S3 indefinitely.

In **Milestone 5 (Part 2)**, we complete the full document storage lifecycle:

1. **`POST /api/v1/workspaces/:workspaceId/documents/:documentId/complete-upload`**: Streams the uploaded S3 object with a hard 10 MB ceiling, verifies exact size, `%PDF-` magic bytes or strict UTF-8, and SHA-256 digest; deletes invalid objects immediately (`422`); then acquires an exclusive `SELECT ... FOR UPDATE` lock on the `workspaces` row inside a PostgreSQL transaction to reserve `used_bytes <= quota_bytes` atomically and transition the document from `PENDING_UPLOAD` to `QUEUED` (ready for Module 7's background ingestion workers!).
2. **`GET /api/v1/workspaces/:workspaceId/documents/:documentId/download`**: Authorizes live workspace membership (`reader`/`writer`/`admin`), enforces strict tenant scoping, and returns a 60-second presigned `GET` URL with `ResponseContentDisposition: attachment` and HTTP `Cache-Control: no-store`.
3. **Two-phase `DELETE /api/v1/workspaces/:workspaceId/documents/:documentId`**: Atomically locks the workspace row, deletes the document, decrements `workspaces.used_bytes`, commits PostgreSQL, and then deletes the S3 object.
4. **`StorageCleanupService`**: Sweeps expired, uncompleted `upload_intents` and reconciles unreferenced S3 objects older than a safe grace period.
5. **Comprehensive security & concurrency tests**: Proving end-to-end PDF/text upload-and-download, idempotent completion, spoofed-file rejection, **concurrent TOCTOU quota race prevention**, cross-tenant download denial, quota release on delete, and orphan cleanup.

---

## Conceptual Prerequisites and Architecture

This lesson directly implements the invariants designed in [File Validation, SHA-256 Integrity, Concurrent Quotas, and Orphan Cleanup](/lesson/integrity-quotas-cleanup) and [Presigned URLs, Direct-to-Storage Uploads, and S3 Multipart Uploads](/lesson/presigned-urls-multipart-s3).

```mermaid
sequenceDiagram
    participant C as "Client"
    participant API as "DocuFlow API"
    participant S3 as "Private S3 (Moto)"
    participant PG as "PostgreSQL"

    C->>API: "POST .../complete-upload { uploadId }"
    API->>PG: "Load upload_intent (workspace_id + document_id + id)"
    API->>S3: "GetObject (bounded <= 10 MB) -> validate PDF/UTF-8 + SHA-256"
    alt "Invalid magic bytes / UTF-8 / size mismatch"
        API->>S3: "DeleteObject (clean rejected blob)"
        API-->>C: "422 Unprocessable Entity"
    else "Valid bytes"
        API->>PG: "BEGIN -> SELECT workspaces FOR UPDATE"
        alt "used_bytes + actualBytes > quota_bytes"
            API->>PG: "ROLLBACK"
            API->>S3: "DeleteObject (clean rejected blob)"
            API-->>C: "409 WORKSPACE_QUOTA_EXCEEDED"
        else "Quota OK"
            API->>PG: "UPDATE workspaces (+bytes), UPDATE documents (QUEUED), UPDATE upload_intents -> COMMIT"
            API-->>C: "200 OK { id, status: 'QUEUED', byteSize, contentSha256 }"
        end
    end
```

Notice the golden rule enforced by this diagram: **S3 network I/O (`GetObject` and `DeleteObject`) ALWAYS runs outside the PostgreSQL `FOR UPDATE` transaction**. The database lock is held for under 2 milliseconds—just long enough to check `used_bytes`, update two rows, and commit.

---

## Step 1: Add the `CompleteUploadDto`

Create `src/documents/dto/complete-upload.dto.ts`:

```ts
// src/documents/dto/complete-upload.dto.ts
import { IsUUID } from 'class-validator';

export class CompleteUploadDto {
  @IsUUID()
  uploadId!: string;
}
```

---

## Step 2: Implement `completeUpload`, `getDownloadUrl`, and Two-Phase `deleteDocument`

Extend `src/documents/document-storage.service.ts` with the three lifecycle methods below. Keep `createUploadUrl` from Part 1 in the same class:

```ts
// Add these imports and methods to src/documents/document-storage.service.ts
import {
  DocumentContentMissingError,
  DocumentNotFoundError,
  InvalidDocumentStateError,
  InvalidFileContentError,
  UploadIntentNotFoundError,
  WorkspaceQuotaExceededError,
} from '../common/errors/domain-errors.js';
import {
  validateUploadedBytes,
  type SupportedMimeType,
} from '../storage/file-validator.js';

export interface CompletedUploadResponse {
  id: string;
  workspaceId: string;
  status: string;
  mimeType: string;
  byteSize: number;
  contentSha256: string;
  uploadedAt: string;
}

export interface DownloadUrlResponse {
  url: string;
  expiresInSeconds: number;
  mimeType: string;
  byteSize: number;
  contentSha256: string;
}
```

Now add the three methods inside `DocumentStorageService`:

**Build `src/documents/dto/complete-upload.dto.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 12 · async completeUpload(.** Add this immediately after the preceding part in `src/documents/dto/complete-upload.dto.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0109
  async completeUpload(
    workspaceId: string,
    documentId: string,
    uploadId: string,
  ): Promise<CompletedUploadResponse> {
    // 1. Load upload intent strictly scoped to workspace + document
    const intentRes = await this.db.query<{
      id: string;
      object_key: string;
      expected_mime_type: SupportedMimeType;
      expected_byte_size: string;
      expires_at: Date;
      completed_at: Date | null;
    }>(
      `SELECT id, object_key, expected_mime_type, expected_byte_size, expires_at, completed_at
       FROM upload_intents
       WHERE id = $1 AND workspace_id = $2 AND document_id = $3`,
      [uploadId, workspaceId, documentId],
    );

    const intent = intentRes.rows[0];
    if (!intent) {
      throw new UploadIntentNotFoundError(uploadId);
    }

    // Idempotent replay: if this exact uploadId already completed, return the committed document
    if (intent.completed_at !== null) {
      return this.loadCompletedDocument(workspaceId, documentId);
    }

```

**Check this part.** ): Promise<CompletedUploadResponse> { 1. Load upload intent strictly scoped to workspace + document Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-quotas-downloads-cleanup-0109-practice-1" type="testing-challenge" title="Verify the failure boundary in complete-upload.dto.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `src/documents/dto/complete-upload.dto.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 12 · if (new Date(intent.expires_at).getTime() < Date.now()) {.** Add this immediately after the preceding part in `src/documents/dto/complete-upload.dto.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0109
    if (new Date(intent.expires_at).getTime() < Date.now()) {
      await this.s3.deleteObject(intent.object_key).catch(() => undefined);
      throw new UploadIntentNotFoundError(uploadId);
    }

    // 2. Fetch and validate bytes from S3 OUTSIDE any PostgreSQL transaction
    let rawBytes: Buffer;
    try {
      rawBytes = await this.s3.readObjectBounded(intent.object_key);
    } catch (err) {
      if (err instanceof InvalidFileContentError) {
        await this.s3.deleteObject(intent.object_key).catch(() => undefined);
        throw err;
      }
      throw new InvalidFileContentError(
        'Uploaded file could not be read from object storage; ensure the presigned PUT succeeded',
      );
    }

```

**Check this part.** if (new Date(intent.expires_at).getTime() < Date.now()) { await this.s3.deleteObject(intent.object_key).catch(() => undefined); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 12 · const expectedBytes = Number(intent.expected_byte_size);.** Add this immediately after the preceding part in `src/documents/dto/complete-upload.dto.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0109
    const expectedBytes = Number(intent.expected_byte_size);
    let validated: { byteSize: number; contentSha256: string };
    try {
      if (rawBytes.length !== expectedBytes) {
        throw new InvalidFileContentError(
          `Uploaded byte size (${rawBytes.length}) does not match declared size (${expectedBytes})`,
        );
      }
      validated = validateUploadedBytes(rawBytes, intent.expected_mime_type);
    } catch (err) {
      // Immediately purge invalid/spoofed object so it never lingers in S3
      await this.s3.deleteObject(intent.object_key).catch(() => undefined);
      throw err;
    }

    // 3. Atomic PostgreSQL transaction: lock workspace row, enforce quota, transition to QUEUED
    try {
      const committed = await this.db.withTransaction(async (client) => {
        // Parent lock FIRST (prevents deadlocks with DELETE)
        const wsRes = await client.query<{ quota_bytes: string; used_bytes: string }>(
          `SELECT quota_bytes, used_bytes
           FROM workspaces
           WHERE id = $1
           FOR UPDATE`,
          [workspaceId],
        );
        const ws = wsRes.rows[0];
        if (!ws) {
          throw new DocumentNotFoundError(workspaceId, documentId);
        }

```

**Check this part.** const expectedBytes = Number(intent.expected_byte_size); let validated: { byteSize: number; contentSha256: string }; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 12 · Re-check document & intent state inside the lock.** Add this immediately after the preceding part in `src/documents/dto/complete-upload.dto.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0109
        // Re-check document & intent state inside the lock
        const docRes = await client.query<{
          status: string;
          object_key: string | null;
          mime_type: string;
          byte_size: string | null;
          content_sha256: string | null;
          uploaded_at: Date | null;
        }>(
          `SELECT status, object_key, mime_type, byte_size, content_sha256, uploaded_at
           FROM documents
           WHERE workspace_id = $1 AND id = $2
           FOR UPDATE`,
          [workspaceId, documentId],
        );
        const doc = docRes.rows[0];
        if (!doc) {
          throw new DocumentNotFoundError(workspaceId, documentId);
        }

```

**Check this part.** Re-check document & intent state inside the lock const docRes = await client.query<{ Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 12 · Concurrent idempotent retry of the exact same uploadId.** Add this immediately after the preceding part in `src/documents/dto/complete-upload.dto.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0109
        // Concurrent idempotent retry of the exact same uploadId
        if (doc.object_key === intent.object_key && doc.uploaded_at) {
          return {
            id: documentId,
            workspaceId,
            status: doc.status,
            mimeType: doc.mime_type,
            byteSize: Number(doc.byte_size),
            contentSha256: doc.content_sha256!,
            uploadedAt: doc.uploaded_at.toISOString(),
          };
        }

        if (doc.status !== 'PENDING_UPLOAD' || doc.object_key !== null) {
          throw new InvalidDocumentStateError(
            `Document "${documentId}" already has uploaded content`,
          );
        }

        // Authoritative atomic quota check under exclusive workspace row lock
        const quotaBytes = Number(ws.quota_bytes);
        const usedBytes = Number(ws.used_bytes);
        if (usedBytes + validated.byteSize > quotaBytes) {
          throw new WorkspaceQuotaExceededError(
            workspaceId,
            quotaBytes,
            usedBytes,
            validated.byteSize,
          );
        }

```

**Check this part.** Concurrent idempotent retry of the exact same uploadId if (doc.object_key === intent.object_key && doc.uploaded_at) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 12 · await client.query(.** Add this immediately after the preceding part in `src/documents/dto/complete-upload.dto.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0109
        await client.query(
          `UPDATE workspaces
           SET used_bytes = used_bytes + $2
           WHERE id = $1`,
          [workspaceId, validated.byteSize],
        );

        const updatedDoc = await client.query<{
          status: string;
          mime_type: string;
          uploaded_at: Date;
        }>(
          `UPDATE documents
           SET object_key = $3,
               byte_size = $4,
               content_sha256 = $5,
               uploaded_at = now(),
               status = 'QUEUED',
               updated_at = now()
           WHERE workspace_id = $1 AND id = $2 AND status = 'PENDING_UPLOAD'
           RETURNING status, mime_type, uploaded_at`,
          [workspaceId, documentId, intent.object_key, validated.byteSize, validated.contentSha256],
        );

        await client.query(
          `UPDATE upload_intents
           SET completed_at = now()
           WHERE id = $1`,
          [uploadId],
        );

```

**Check this part.** SET used_bytes = used_bytes + $2 [workspaceId, validated.byteSize], Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 7 of 12 · const row = updatedDoc.rows[0];.** Add this immediately after the preceding part in `src/documents/dto/complete-upload.dto.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0109
        const row = updatedDoc.rows[0];
        return {
          id: documentId,
          workspaceId,
          status: row.status,
          mimeType: row.mime_type,
          byteSize: validated.byteSize,
          contentSha256: validated.contentSha256,
          uploadedAt: row.uploaded_at.toISOString(),
        };
      });

      return committed;
    } catch (err) {
      // If quota failed or doc was already completed by a different upload, delete the rejected S3 object
      if (
        err instanceof WorkspaceQuotaExceededError ||
        err instanceof InvalidDocumentStateError
      ) {
        await this.s3.deleteObject(intent.object_key).catch(() => undefined);
      }
      throw err;
    }
  }

```

**Check this part.** const row = updatedDoc.rows[0]; byteSize: validated.byteSize, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-quotas-downloads-cleanup-0109-practice-2" type="testing-challenge" title="Verify the failure boundary in complete-upload.dto.ts"}
**Your task.** Review the resource and failure paths assembled so far in `src/documents/dto/complete-upload.dto.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 8 of 12 · private async loadCompletedDocument(.** Add this immediately after the preceding part in `src/documents/dto/complete-upload.dto.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0109
  private async loadCompletedDocument(
    workspaceId: string,
    documentId: string,
  ): Promise<CompletedUploadResponse> {
    const res = await this.db.query<{
      status: string;
      mime_type: string;
      byte_size: string;
      content_sha256: string;
      uploaded_at: Date;
    }>(
      `SELECT status, mime_type, byte_size, content_sha256, uploaded_at
       FROM documents
       WHERE workspace_id = $1 AND id = $2 AND object_key IS NOT NULL`,
      [workspaceId, documentId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new DocumentNotFoundError(workspaceId, documentId);
    }
    return {
      id: documentId,
      workspaceId,
      status: row.status,
      mimeType: row.mime_type,
      byteSize: Number(row.byte_size),
      contentSha256: row.content_sha256,
      uploadedAt: row.uploaded_at.toISOString(),
    };
  }

```

**Check this part.** private async loadCompletedDocument( ): Promise<CompletedUploadResponse> { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 9 of 12 · async getDownloadUrl(.** Add this immediately after the preceding part in `src/documents/dto/complete-upload.dto.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0109
  async getDownloadUrl(
    workspaceId: string,
    documentId: string,
  ): Promise<DownloadUrlResponse> {
    const res = await this.db.query<{
      title: string;
      mime_type: string;
      object_key: string | null;
      byte_size: string | null;
      content_sha256: string | null;
    }>(
      `SELECT title, mime_type, object_key, byte_size, content_sha256
       FROM documents
       WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, documentId],
    );

    const doc = res.rows[0];
    if (!doc) {
      throw new DocumentNotFoundError(workspaceId, documentId);
    }
    if (!doc.object_key || !doc.byte_size || !doc.content_sha256) {
      throw new DocumentContentMissingError(documentId);
    }

    const ext = doc.mime_type === 'application/pdf' ? '.pdf' : '.txt';
    const filename = doc.title.toLowerCase().endsWith(ext) ? doc.title : `${doc.title}${ext}`;

```

**Check this part.** ): Promise<DownloadUrlResponse> { const res = await this.db.query<{ Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 10 of 12 · const presigned = await this.s3.createPresignedDownloadUrl({.** Add this immediately after the preceding part in `src/documents/dto/complete-upload.dto.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0109
    const presigned = await this.s3.createPresignedDownloadUrl({
      objectKey: doc.object_key,
      downloadFilename: filename,
      expiresInSeconds: 60,
    });

    return {
      url: presigned.url,
      expiresInSeconds: presigned.expiresInSeconds,
      mimeType: doc.mime_type,
      byteSize: Number(doc.byte_size),
      contentSha256: doc.content_sha256,
    };
  }

  /**
   * Two-phase deletion:
   * 1. Atomically lock workspace, delete document, and release used_bytes in PostgreSQL.
   * 2. After commit, delete the S3 object (if S3 fails, orphan sweep cleans it up).
   */
  async deleteDocumentWithStorage(workspaceId: string, documentId: string): Promise<void> {
    const deletedObjectKey = await this.db.withTransaction(async (client) => {
      // Lock workspace first (identical lock order to completeUpload -> deadlock-free)
      await client.query(
        `SELECT id FROM workspaces WHERE id = $1 FOR UPDATE`,
        [workspaceId],
      );

```

**Check this part.** const presigned = await this.s3.createPresignedDownloadUrl({ objectKey: doc.object_key, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 11 of 12 · const deleted = await client.query<{.** Add this immediately after the preceding part in `src/documents/dto/complete-upload.dto.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0109
      const deleted = await client.query<{
        object_key: string | null;
        byte_size: string | null;
      }>(
        `DELETE FROM documents
         WHERE workspace_id = $1 AND id = $2
         RETURNING object_key, byte_size`,
        [workspaceId, documentId],
      );

      const row = deleted.rows[0];
      if (!row) {
        throw new DocumentNotFoundError(workspaceId, documentId);
      }

      const freedBytes = row.byte_size ? Number(row.byte_size) : 0;
      if (freedBytes > 0) {
        await client.query(
          `UPDATE workspaces
           SET used_bytes = GREATEST(0, used_bytes - $2)
           WHERE id = $1`,
          [workspaceId, freedBytes],
        );
      }

      return row.object_key;
    });

```

**Check this part.** const deleted = await client.query<{ object_key: string | null; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 12 of 12 · if (deletedObjectKey) {.** Add this immediately after the preceding part in `src/documents/dto/complete-upload.dto.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0109
    if (deletedObjectKey) {
      await this.s3.deleteObject(deletedObjectKey).catch((err) => {
        // Log structured warning; do NOT fail the 204 response since DB commit succeeded.
        // StorageCleanupService will reclaim the unreferenced S3 key after the grace period.
        console.warn('Post-delete S3 cleanup failed; deferred to orphan sweep', {
          workspaceId,
          documentId,
          deletedObjectKey,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }
```

**Check this part.** await this.s3.deleteObject(deletedObjectKey).catch((err) => { Log structured warning; do NOT fail the 204 response since DB commit succeeded. Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-quotas-downloads-cleanup-0109" file="src/documents/dto/complete-upload.dto.ts" title="Complete complete-upload.dto.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
  async completeUpload(
    workspaceId: string,
    documentId: string,
    uploadId: string,
  ): Promise<CompletedUploadResponse> {
    // 1. Load upload intent strictly scoped to workspace + document
    const intentRes = await this.db.query<{
      id: string;
      object_key: string;
      expected_mime_type: SupportedMimeType;
      expected_byte_size: string;
      expires_at: Date;
      completed_at: Date | null;
    }>(
      `SELECT id, object_key, expected_mime_type, expected_byte_size, expires_at, completed_at
       FROM upload_intents
       WHERE id = $1 AND workspace_id = $2 AND document_id = $3`,
      [uploadId, workspaceId, documentId],
    );

    const intent = intentRes.rows[0];
    if (!intent) {
      throw new UploadIntentNotFoundError(uploadId);
    }

    // Idempotent replay: if this exact uploadId already completed, return the committed document
    if (intent.completed_at !== null) {
      return this.loadCompletedDocument(workspaceId, documentId);
    }

    if (new Date(intent.expires_at).getTime() < Date.now()) {
      await this.s3.deleteObject(intent.object_key).catch(() => undefined);
      throw new UploadIntentNotFoundError(uploadId);
    }

    // 2. Fetch and validate bytes from S3 OUTSIDE any PostgreSQL transaction
    let rawBytes: Buffer;
    try {
      rawBytes = await this.s3.readObjectBounded(intent.object_key);
    } catch (err) {
      if (err instanceof InvalidFileContentError) {
        await this.s3.deleteObject(intent.object_key).catch(() => undefined);
        throw err;
      }
      throw new InvalidFileContentError(
        'Uploaded file could not be read from object storage; ensure the presigned PUT succeeded',
      );
    }

    const expectedBytes = Number(intent.expected_byte_size);
    let validated: { byteSize: number; contentSha256: string };
    try {
      if (rawBytes.length !== expectedBytes) {
        throw new InvalidFileContentError(
          `Uploaded byte size (${rawBytes.length}) does not match declared size (${expectedBytes})`,
        );
      }
      validated = validateUploadedBytes(rawBytes, intent.expected_mime_type);
    } catch (err) {
      // Immediately purge invalid/spoofed object so it never lingers in S3
      await this.s3.deleteObject(intent.object_key).catch(() => undefined);
      throw err;
    }

    // 3. Atomic PostgreSQL transaction: lock workspace row, enforce quota, transition to QUEUED
    try {
      const committed = await this.db.withTransaction(async (client) => {
        // Parent lock FIRST (prevents deadlocks with DELETE)
        const wsRes = await client.query<{ quota_bytes: string; used_bytes: string }>(
          `SELECT quota_bytes, used_bytes
           FROM workspaces
           WHERE id = $1
           FOR UPDATE`,
          [workspaceId],
        );
        const ws = wsRes.rows[0];
        if (!ws) {
          throw new DocumentNotFoundError(workspaceId, documentId);
        }

        // Re-check document & intent state inside the lock
        const docRes = await client.query<{
          status: string;
          object_key: string | null;
          mime_type: string;
          byte_size: string | null;
          content_sha256: string | null;
          uploaded_at: Date | null;
        }>(
          `SELECT status, object_key, mime_type, byte_size, content_sha256, uploaded_at
           FROM documents
           WHERE workspace_id = $1 AND id = $2
           FOR UPDATE`,
          [workspaceId, documentId],
        );
        const doc = docRes.rows[0];
        if (!doc) {
          throw new DocumentNotFoundError(workspaceId, documentId);
        }

        // Concurrent idempotent retry of the exact same uploadId
        if (doc.object_key === intent.object_key && doc.uploaded_at) {
          return {
            id: documentId,
            workspaceId,
            status: doc.status,
            mimeType: doc.mime_type,
            byteSize: Number(doc.byte_size),
            contentSha256: doc.content_sha256!,
            uploadedAt: doc.uploaded_at.toISOString(),
          };
        }

        if (doc.status !== 'PENDING_UPLOAD' || doc.object_key !== null) {
          throw new InvalidDocumentStateError(
            `Document "${documentId}" already has uploaded content`,
          );
        }

        // Authoritative atomic quota check under exclusive workspace row lock
        const quotaBytes = Number(ws.quota_bytes);
        const usedBytes = Number(ws.used_bytes);
        if (usedBytes + validated.byteSize > quotaBytes) {
          throw new WorkspaceQuotaExceededError(
            workspaceId,
            quotaBytes,
            usedBytes,
            validated.byteSize,
          );
        }

        await client.query(
          `UPDATE workspaces
           SET used_bytes = used_bytes + $2
           WHERE id = $1`,
          [workspaceId, validated.byteSize],
        );

        const updatedDoc = await client.query<{
          status: string;
          mime_type: string;
          uploaded_at: Date;
        }>(
          `UPDATE documents
           SET object_key = $3,
               byte_size = $4,
               content_sha256 = $5,
               uploaded_at = now(),
               status = 'QUEUED',
               updated_at = now()
           WHERE workspace_id = $1 AND id = $2 AND status = 'PENDING_UPLOAD'
           RETURNING status, mime_type, uploaded_at`,
          [workspaceId, documentId, intent.object_key, validated.byteSize, validated.contentSha256],
        );

        await client.query(
          `UPDATE upload_intents
           SET completed_at = now()
           WHERE id = $1`,
          [uploadId],
        );

        const row = updatedDoc.rows[0];
        return {
          id: documentId,
          workspaceId,
          status: row.status,
          mimeType: row.mime_type,
          byteSize: validated.byteSize,
          contentSha256: validated.contentSha256,
          uploadedAt: row.uploaded_at.toISOString(),
        };
      });

      return committed;
    } catch (err) {
      // If quota failed or doc was already completed by a different upload, delete the rejected S3 object
      if (
        err instanceof WorkspaceQuotaExceededError ||
        err instanceof InvalidDocumentStateError
      ) {
        await this.s3.deleteObject(intent.object_key).catch(() => undefined);
      }
      throw err;
    }
  }

  private async loadCompletedDocument(
    workspaceId: string,
    documentId: string,
  ): Promise<CompletedUploadResponse> {
    const res = await this.db.query<{
      status: string;
      mime_type: string;
      byte_size: string;
      content_sha256: string;
      uploaded_at: Date;
    }>(
      `SELECT status, mime_type, byte_size, content_sha256, uploaded_at
       FROM documents
       WHERE workspace_id = $1 AND id = $2 AND object_key IS NOT NULL`,
      [workspaceId, documentId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new DocumentNotFoundError(workspaceId, documentId);
    }
    return {
      id: documentId,
      workspaceId,
      status: row.status,
      mimeType: row.mime_type,
      byteSize: Number(row.byte_size),
      contentSha256: row.content_sha256,
      uploadedAt: row.uploaded_at.toISOString(),
    };
  }

  async getDownloadUrl(
    workspaceId: string,
    documentId: string,
  ): Promise<DownloadUrlResponse> {
    const res = await this.db.query<{
      title: string;
      mime_type: string;
      object_key: string | null;
      byte_size: string | null;
      content_sha256: string | null;
    }>(
      `SELECT title, mime_type, object_key, byte_size, content_sha256
       FROM documents
       WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, documentId],
    );

    const doc = res.rows[0];
    if (!doc) {
      throw new DocumentNotFoundError(workspaceId, documentId);
    }
    if (!doc.object_key || !doc.byte_size || !doc.content_sha256) {
      throw new DocumentContentMissingError(documentId);
    }

    const ext = doc.mime_type === 'application/pdf' ? '.pdf' : '.txt';
    const filename = doc.title.toLowerCase().endsWith(ext) ? doc.title : `${doc.title}${ext}`;

    const presigned = await this.s3.createPresignedDownloadUrl({
      objectKey: doc.object_key,
      downloadFilename: filename,
      expiresInSeconds: 60,
    });

    return {
      url: presigned.url,
      expiresInSeconds: presigned.expiresInSeconds,
      mimeType: doc.mime_type,
      byteSize: Number(doc.byte_size),
      contentSha256: doc.content_sha256,
    };
  }

  /**
   * Two-phase deletion:
   * 1. Atomically lock workspace, delete document, and release used_bytes in PostgreSQL.
   * 2. After commit, delete the S3 object (if S3 fails, orphan sweep cleans it up).
   */
  async deleteDocumentWithStorage(workspaceId: string, documentId: string): Promise<void> {
    const deletedObjectKey = await this.db.withTransaction(async (client) => {
      // Lock workspace first (identical lock order to completeUpload -> deadlock-free)
      await client.query(
        `SELECT id FROM workspaces WHERE id = $1 FOR UPDATE`,
        [workspaceId],
      );

      const deleted = await client.query<{
        object_key: string | null;
        byte_size: string | null;
      }>(
        `DELETE FROM documents
         WHERE workspace_id = $1 AND id = $2
         RETURNING object_key, byte_size`,
        [workspaceId, documentId],
      );

      const row = deleted.rows[0];
      if (!row) {
        throw new DocumentNotFoundError(workspaceId, documentId);
      }

      const freedBytes = row.byte_size ? Number(row.byte_size) : 0;
      if (freedBytes > 0) {
        await client.query(
          `UPDATE workspaces
           SET used_bytes = GREATEST(0, used_bytes - $2)
           WHERE id = $1`,
          [workspaceId, freedBytes],
        );
      }

      return row.object_key;
    });

    if (deletedObjectKey) {
      await this.s3.deleteObject(deletedObjectKey).catch((err) => {
        // Log structured warning; do NOT fail the 204 response since DB commit succeeded.
        // StorageCleanupService will reclaim the unreferenced S3 key after the grace period.
        console.warn('Post-delete S3 cleanup failed; deferred to orphan sweep', {
          workspaceId,
          documentId,
          deletedObjectKey,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }
```
::::
---

## Step 3: Wire the Controller Endpoints (`complete-upload`, `download`, `DELETE`)

Update `src/documents/documents.controller.ts` to expose `POST .../complete-upload`, `GET .../download` (with `Cache-Control: no-store`), and route `DELETE` through `deleteDocumentWithStorage`:

```ts
// Inside src/documents/documents.controller.ts
  @Post(':documentId/complete-upload')
  @HttpCode(HttpStatus.OK)
  completeUpload(
    @Param('workspaceId') workspaceId: string,
    @Param('documentId') documentId: string,
    @Body() dto: CompleteUploadDto,
  ) {
    return this.documentStorage.completeUpload(workspaceId, documentId, dto.uploadId);
  }

  @Get(':documentId/download')
  @Header('Cache-Control', 'no-store')
  download(
    @Param('workspaceId') workspaceId: string,
    @Param('documentId') documentId: string,
  ) {
    return this.documentStorage.getDownloadUrl(workspaceId, documentId);
  }

  @Delete(':documentId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @Param('workspaceId') workspaceId: string,
    @Param('documentId') documentId: string,
  ): Promise<void> {
    await this.documentStorage.deleteDocumentWithStorage(workspaceId, documentId);
  }
```

Check how `WorkspaceAccessGuard` (built in Milestone 4) automatically enforces least privilege on every route:
- `POST .../upload-url`, `POST .../complete-upload`, and `DELETE .../:documentId` require `writer` or `admin` role in `:workspaceId`.
- `GET .../:documentId/download` allows `reader`, `writer`, or `admin` in `:workspaceId` and rejects non-members with `403 Forbidden`.

---

## Step 4: Implement `StorageCleanupService` for Orphan Sweeps

Create `src/storage/storage-cleanup.service.ts` and register it in `StorageModule`:

**Build `src/storage/storage-cleanup.service.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 3 · src/storage/storage-cleanup.service.ts.** Add this immediately after the preceding part in `src/storage/storage-cleanup.service.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0474
// src/storage/storage-cleanup.service.ts
import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { S3StorageService } from './s3-storage.service.js';

export interface CleanupSweepReport {
  expiredIntentsDeleted: number;
  unreferencedObjectsDeleted: number;
}

@Injectable()
export class StorageCleanupService {
  constructor(
    private readonly db: DatabaseService,
    private readonly s3: S3StorageService,
  ) {}

  /**
   * Sweeps two classes of orphaned objects safely:
   * 1. Expired, uncompleted upload_intents past the grace window.
   * 2. S3 objects under workspaces/ older than gracePeriodMs not referenced by
   *    either documents.object_key or an active upload_intents.object_key.
   */
  async sweepOrphans(options?: { gracePeriodMs?: number; now?: Date }): Promise<CleanupSweepReport> {
    const gracePeriodMs = options?.gracePeriodMs ?? 5 * 60 * 1000; // default 5 minutes
    const now = options?.now ?? new Date();
    const cutoff = new Date(now.getTime() - gracePeriodMs);

```

**Check this part.** src/storage/storage-cleanup.service.ts import { Injectable } from '@nestjs/common'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-quotas-downloads-cleanup-0474-practice-1" type="testing-challenge" title="Verify the failure boundary in storage-cleanup.service.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `src/storage/storage-cleanup.service.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 3 · Phase 1: Delete expired incomplete upload intents and their S3 blobs.** Add this immediately after the preceding part in `src/storage/storage-cleanup.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0474
    // Phase 1: Delete expired incomplete upload intents and their S3 blobs
    const expiredRes = await this.db.query<{ id: string; object_key: string }>(
      `SELECT id, object_key
       FROM upload_intents
       WHERE completed_at IS NULL AND expires_at < $1
       ORDER BY expires_at ASC
       LIMIT 200`,
      [cutoff],
    );

    let expiredIntentsDeleted = 0;
    for (const row of expiredRes.rows) {
      await this.s3.deleteObject(row.object_key);
      await this.db.query(
        `DELETE FROM upload_intents WHERE id = $1 AND completed_at IS NULL`,
        [row.id],
      );
      expiredIntentsDeleted += 1;
    }

    // Phase 2: Reconcile any unreferenced S3 objects older than gracePeriodMs
    const listed = await this.s3.listObjectsByPrefix('workspaces/', 500);
    const candidates = listed.filter(
      (obj) => obj.lastModified && obj.lastModified.getTime() < cutoff.getTime(),
    );

```

**Check this part.** Phase 1: Delete expired incomplete upload intents and their S3 blobs const expiredRes = await this.db.query<{ id: string; object_key: string }>( Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 3 · let unreferencedObjectsDeleted = 0;.** Add this immediately after the preceding part in `src/storage/storage-cleanup.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0474
    let unreferencedObjectsDeleted = 0;
    if (candidates.length > 0) {
      const candidateKeys = candidates.map((c) => c.key);
      const referenced = await this.db.query<{ object_key: string }>(
        `SELECT object_key FROM documents WHERE object_key = ANY($1::text[])
         UNION
         SELECT object_key FROM upload_intents WHERE object_key = ANY($1::text[])`,
        [candidateKeys],
      );
      const liveSet = new Set(referenced.rows.map((r) => r.object_key));

      for (const obj of candidates) {
        if (!liveSet.has(obj.key)) {
          await this.s3.deleteObject(obj.key);
          unreferencedObjectsDeleted += 1;
        }
      }
    }

    return { expiredIntentsDeleted, unreferencedObjectsDeleted };
  }
}
```

**Check this part.** let unreferencedObjectsDeleted = 0; if (candidates.length > 0) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-quotas-downloads-cleanup-0474" file="src/storage/storage-cleanup.service.ts" title="Complete storage-cleanup.service.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// src/storage/storage-cleanup.service.ts
import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { S3StorageService } from './s3-storage.service.js';

export interface CleanupSweepReport {
  expiredIntentsDeleted: number;
  unreferencedObjectsDeleted: number;
}

@Injectable()
export class StorageCleanupService {
  constructor(
    private readonly db: DatabaseService,
    private readonly s3: S3StorageService,
  ) {}

  /**
   * Sweeps two classes of orphaned objects safely:
   * 1. Expired, uncompleted upload_intents past the grace window.
   * 2. S3 objects under workspaces/ older than gracePeriodMs not referenced by
   *    either documents.object_key or an active upload_intents.object_key.
   */
  async sweepOrphans(options?: { gracePeriodMs?: number; now?: Date }): Promise<CleanupSweepReport> {
    const gracePeriodMs = options?.gracePeriodMs ?? 5 * 60 * 1000; // default 5 minutes
    const now = options?.now ?? new Date();
    const cutoff = new Date(now.getTime() - gracePeriodMs);

    // Phase 1: Delete expired incomplete upload intents and their S3 blobs
    const expiredRes = await this.db.query<{ id: string; object_key: string }>(
      `SELECT id, object_key
       FROM upload_intents
       WHERE completed_at IS NULL AND expires_at < $1
       ORDER BY expires_at ASC
       LIMIT 200`,
      [cutoff],
    );

    let expiredIntentsDeleted = 0;
    for (const row of expiredRes.rows) {
      await this.s3.deleteObject(row.object_key);
      await this.db.query(
        `DELETE FROM upload_intents WHERE id = $1 AND completed_at IS NULL`,
        [row.id],
      );
      expiredIntentsDeleted += 1;
    }

    // Phase 2: Reconcile any unreferenced S3 objects older than gracePeriodMs
    const listed = await this.s3.listObjectsByPrefix('workspaces/', 500);
    const candidates = listed.filter(
      (obj) => obj.lastModified && obj.lastModified.getTime() < cutoff.getTime(),
    );

    let unreferencedObjectsDeleted = 0;
    if (candidates.length > 0) {
      const candidateKeys = candidates.map((c) => c.key);
      const referenced = await this.db.query<{ object_key: string }>(
        `SELECT object_key FROM documents WHERE object_key = ANY($1::text[])
         UNION
         SELECT object_key FROM upload_intents WHERE object_key = ANY($1::text[])`,
        [candidateKeys],
      );
      const liveSet = new Set(referenced.rows.map((r) => r.object_key));

      for (const obj of candidates) {
        if (!liveSet.has(obj.key)) {
          await this.s3.deleteObject(obj.key);
          unreferencedObjectsDeleted += 1;
        }
      }
    }

    return { expiredIntentsDeleted, unreferencedObjectsDeleted };
  }
}
```
::::
Add `StorageCleanupService` to `providers` and `exports` in `src/storage/storage.module.ts`.

---

## Step 5: Comprehensive End-to-End, Quota Race, and Security Tests

Create `test/storage-quotas-downloads-cleanup.e2e.test.ts` verifying every invariant—including a real concurrent quota race against PostgreSQL `FOR UPDATE` and cross-tenant download isolation:

**Build `test/storage-quotas-downloads-cleanup.e2e.test.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 10 · test/storage-quotas-downloads-cleanup.e2e.test.ts.** Add this immediately after the preceding part in `test/storage-quotas-downloads-cleanup.e2e.test.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0561
// test/storage-quotas-downloads-cleanup.e2e.test.ts
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { DatabaseService } from '../src/database/database.service.js';
import { S3StorageService } from '../src/storage/s3-storage.service.js';
import { StorageCleanupService } from '../src/storage/storage-cleanup.service.js';

const VALID_PDF = Buffer.from(
  '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n',
  'latin1',
);

describe('Milestone 5 Part 2: Verification, Quotas, Secure Downloads, and Cleanup', () => {
  let app: INestApplication;
  let db: DatabaseService;
  let s3: S3StorageService;
  let cleanup: StorageCleanupService;

  let acmeWriter: string;
  let acmeReader: string;
  let otherWriter: string;
  const wsAcme = 'acme-m5-p2';
  const wsOther = 'other-m5-p2';

```

**Check this part.** test/storage-quotas-downloads-cleanup.e2e.test.ts import { afterAll, beforeAll, describe, expect, it } from 'vitest'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-quotas-downloads-cleanup-0561-practice-1" type="testing-challenge" title="Verify the failure boundary in storage-quotas-downloads-cleanup.e2e.test.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `test/storage-quotas-downloads-cleanup.e2e.test.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 10 · beforeAll(async () => {.** Add this immediately after the preceding part in `test/storage-quotas-downloads-cleanup.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0561
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    db = app.get(DatabaseService);
    s3 = app.get(S3StorageService);
    cleanup = app.get(StorageCleanupService);
    await s3.ensureLocalBucket();

    ({ writerToken: acmeWriter, readerToken: acmeReader } = await seedWorkspaceAndUsers(
      app,
      wsAcme,
      { quotaBytes: 1024 * 1024 },
    ));
    ({ writerToken: otherWriter } = await seedWorkspaceAndUsers(app, wsOther, {
      quotaBytes: 1024 * 1024,
    }));
  });

  afterAll(async () => {
    await app.close();
  });

  it('completes PDF upload, verifies SHA-256, serves attachment download, and enforces tenant isolation', async () => {
    const server = app.getHttpServer();

```

**Check this part.** const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile(); app = moduleRef.createNestApplication(); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 10 · 1. Create document.** Add this immediately after the preceding part in `test/storage-quotas-downloads-cleanup.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0561
    // 1. Create document
    const created = await request(server)
      .post(`/api/v1/workspaces/${wsAcme}/documents`)
      .set('Authorization', `Bearer ${acmeWriter}`)
      .send({ title: 'Q4 "Board" Report', mimeType: 'application/pdf' })
      .expect(201);
    const docId = created.body.id;

    // 2. Request upload URL & upload bytes directly to Moto S3
    const intent = await request(server)
      .post(`/api/v1/workspaces/${wsAcme}/documents/${docId}/upload-url`)
      .set('Authorization', `Bearer ${acmeWriter}`)
      .send({ mimeType: 'application/pdf', byteSize: VALID_PDF.length })
      .expect(201);

    const putRes = await fetch(intent.body.uploadUrl, {
      method: 'PUT',
      headers: intent.body.requiredHeaders,
      body: VALID_PDF,
    });
    expect(putRes.status).toBe(200);

    // 3. Complete upload -> transitions to QUEUED with verified SHA-256
    const expectedSha = createHash('sha256').update(VALID_PDF).digest('hex');
    const completed = await request(server)
      .post(`/api/v1/workspaces/${wsAcme}/documents/${docId}/complete-upload`)
      .set('Authorization', `Bearer ${acmeWriter}`)
      .send({ uploadId: intent.body.uploadId })
      .expect(200);

```

**Check this part.** const created = await request(server) .post(`/api/v1/workspaces/${wsAcme}/documents`) Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 10 · expect(completed.body.status).toBe('QUEUED');.** Add this immediately after the preceding part in `test/storage-quotas-downloads-cleanup.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0561
    expect(completed.body.status).toBe('QUEUED');
    expect(completed.body.byteSize).toBe(VALID_PDF.length);
    expect(completed.body.contentSha256).toBe(expectedSha);

    // Idempotent replay with the same uploadId succeeds cleanly
    const replay = await request(server)
      .post(`/api/v1/workspaces/${wsAcme}/documents/${docId}/complete-upload`)
      .set('Authorization', `Bearer ${acmeWriter}`)
      .send({ uploadId: intent.body.uploadId })
      .expect(200);
    expect(replay.body.contentSha256).toBe(expectedSha);

    // 4. Cross-tenant download attempts MUST fail
    await request(server)
      .get(`/api/v1/workspaces/${wsAcme}/documents/${docId}/download`)
      .set('Authorization', `Bearer ${otherWriter}`)
      .expect(403);

    await request(server)
      .get(`/api/v1/workspaces/${wsOther}/documents/${docId}/download`)
      .set('Authorization', `Bearer ${otherWriter}`)
      .expect(404);

    // 5. Authorized workspace reader gets 60s presigned attachment URL + Cache-Control: no-store
    const dl = await request(server)
      .get(`/api/v1/workspaces/${wsAcme}/documents/${docId}/download`)
      .set('Authorization', `Bearer ${acmeReader}`)
      .expect(200);

```

**Check this part.** expect(completed.body.status).toBe('QUEUED'); expect(completed.body.byteSize).toBe(VALID_PDF.length); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 10 · expect(dl.headers['cache-control']).toBe('no-store');.** Add this immediately after the preceding part in `test/storage-quotas-downloads-cleanup.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0561
    expect(dl.headers['cache-control']).toBe('no-store');
    expect(dl.body.expiresInSeconds).toBe(60);

    const fetched = await fetch(dl.body.url);
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get('content-disposition')).toMatch(/^attachment; filename="/);
    const downloadedBytes = Buffer.from(await fetched.arrayBuffer());
    expect(downloadedBytes.equals(VALID_PDF)).toBe(true);
  });

  it('rejects spoofed HTML uploaded as PDF, deletes the S3 blob, and leaves quota unchanged', async () => {
    const server = app.getHttpServer();
    const spoofed = Buffer.from('<html><script>alert(1)</script></html>', 'utf8');

    const created = await request(server)
      .post(`/api/v1/workspaces/${wsAcme}/documents`)
      .set('Authorization', `Bearer ${acmeWriter}`)
      .send({ title: 'Spoofed PDF', mimeType: 'application/pdf' })
      .expect(201);

    const intent = await request(server)
      .post(`/api/v1/workspaces/${wsAcme}/documents/${created.body.id}/upload-url`)
      .set('Authorization', `Bearer ${acmeWriter}`)
      .send({ mimeType: 'application/pdf', byteSize: spoofed.length })
      .expect(201);

```

**Check this part.** expect(dl.headers['cache-control']).toBe('no-store'); expect(dl.body.expiresInSeconds).toBe(60); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 10 · await fetch(intent.body.uploadUrl, {.** Add this immediately after the preceding part in `test/storage-quotas-downloads-cleanup.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0561
    await fetch(intent.body.uploadUrl, {
      method: 'PUT',
      headers: intent.body.requiredHeaders,
      body: spoofed,
    });

    await request(server)
      .post(`/api/v1/workspaces/${wsAcme}/documents/${created.body.id}/complete-upload`)
      .set('Authorization', `Bearer ${acmeWriter}`)
      .send({ uploadId: intent.body.uploadId })
      .expect(422);

    // Verify invalid object was purged from S3
    await expect(s3.readObjectBounded(intent.body.objectKey)).rejects.toThrow();
  });

  it('serializes concurrent quota completion races via PostgreSQL FOR UPDATE', async () => {
    const server = app.getHttpServer();
    const raceWs = 'quota-race-ws';
    const { writerToken } = await seedWorkspaceAndUsers(app, raceWs, { quotaBytes: 100 });

    const payload = Buffer.from('A'.repeat(70), 'utf8'); // 70 bytes each; 70 + 70 = 140 > 100

```

**Check this part.** await fetch(intent.body.uploadUrl, { headers: intent.body.requiredHeaders, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-quotas-downloads-cleanup-0561-practice-2" type="testing-challenge" title="Verify the failure boundary in storage-quotas-downloads-cleanup.e2e.test.ts"}
**Your task.** Review the resource and failure paths assembled so far in `test/storage-quotas-downloads-cleanup.e2e.test.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 7 of 10 · Create two documents and upload both directly to S3 BEFORE completing either.** Add this immediately after the preceding part in `test/storage-quotas-downloads-cleanup.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0561
    // Create two documents and upload both directly to S3 BEFORE completing either
    const [d1, d2] = await Promise.all([
      request(server)
        .post(`/api/v1/workspaces/${raceWs}/documents`)
        .set('Authorization', `Bearer ${writerToken}`)
        .send({ title: 'Race Doc 1', mimeType: 'text/plain' })
        .expect(201),
      request(server)
        .post(`/api/v1/workspaces/${raceWs}/documents`)
        .set('Authorization', `Bearer ${writerToken}`)
        .send({ title: 'Race Doc 2', mimeType: 'text/plain' })
        .expect(201),
    ]);

    const [i1, i2] = await Promise.all([
      request(server)
        .post(`/api/v1/workspaces/${raceWs}/documents/${d1.body.id}/upload-url`)
        .set('Authorization', `Bearer ${writerToken}`)
        .send({ mimeType: 'text/plain', byteSize: payload.length })
        .expect(201),
      request(server)
        .post(`/api/v1/workspaces/${raceWs}/documents/${d2.body.id}/upload-url`)
        .set('Authorization', `Bearer ${writerToken}`)
        .send({ mimeType: 'text/plain', byteSize: payload.length })
        .expect(201),
    ]);

```

**Check this part.** Create two documents and upload both directly to S3 BEFORE completing either const [d1, d2] = await Promise.all([ Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 8 of 10 · await Promise.all([.** Add this immediately after the preceding part in `test/storage-quotas-downloads-cleanup.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0561
    await Promise.all([
      fetch(i1.body.uploadUrl, { method: 'PUT', headers: i1.body.requiredHeaders, body: payload }),
      fetch(i2.body.uploadUrl, { method: 'PUT', headers: i2.body.requiredHeaders, body: payload }),
    ]);

    // Fire BOTH completions concurrently!
    const [r1, r2] = await Promise.all([
      request(server)
        .post(`/api/v1/workspaces/${raceWs}/documents/${d1.body.id}/complete-upload`)
        .set('Authorization', `Bearer ${writerToken}`)
        .send({ uploadId: i1.body.uploadId }),
      request(server)
        .post(`/api/v1/workspaces/${raceWs}/documents/${d2.body.id}/complete-upload`)
        .set('Authorization', `Bearer ${writerToken}`)
        .send({ uploadId: i2.body.uploadId }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const wsRow = await db.query<{ used_bytes: string }>(
      'SELECT used_bytes FROM workspaces WHERE id = $1',
      [raceWs],
    );
    expect(Number(wsRow.rows[0].used_bytes)).toBe(70);

```

**Check this part.** fetch(i1.body.uploadUrl, { method: 'PUT', headers: i1.body.requiredHeaders, body: payload }), fetch(i2.body.uploadUrl, { method: 'PUT', headers: i2.body.requiredHeaders, body: payload }), Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 9 of 10 · Deleting the winning document releases all 70 bytes of quota back to 0.** Add this immediately after the preceding part in `test/storage-quotas-downloads-cleanup.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0561
    // Deleting the winning document releases all 70 bytes of quota back to 0
    const winnerDocId = r1.status === 200 ? d1.body.id : d2.body.id;
    await request(server)
      .delete(`/api/v1/workspaces/${raceWs}/documents/${winnerDocId}`)
      .set('Authorization', `Bearer ${writerToken}`)
      .expect(204);

    const afterDelete = await db.query<{ used_bytes: string }>(
      'SELECT used_bytes FROM workspaces WHERE id = $1',
      [raceWs],
    );
    expect(Number(afterDelete.rows[0].used_bytes)).toBe(0);
  });

  it('sweeps expired abandoned upload intents and removes their orphaned S3 objects', async () => {
    const server = app.getHttpServer();
    const created = await request(server)
      .post(`/api/v1/workspaces/${wsAcme}/documents`)
      .set('Authorization', `Bearer ${acmeWriter}`)
      .send({ title: 'Abandoned Upload', mimeType: 'text/plain' })
      .expect(201);

    const payload = Buffer.from('abandoned bytes', 'utf8');
    const intent = await request(server)
      .post(`/api/v1/workspaces/${wsAcme}/documents/${created.body.id}/upload-url`)
      .set('Authorization', `Bearer ${acmeWriter}`)
      .send({ mimeType: 'text/plain', byteSize: payload.length })
      .expect(201);

```

**Check this part.** Deleting the winning document releases all 70 bytes of quota back to 0 const winnerDocId = r1.status === 200 ? d1.body.id : d2.body.id; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 10 of 10 · Client uploads to S3 and abandons without calling complete-upload.** Add this immediately after the preceding part in `test/storage-quotas-downloads-cleanup.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-quotas-downloads-cleanup-0561
    // Client uploads to S3 and abandons without calling complete-upload
    await fetch(intent.body.uploadUrl, {
      method: 'PUT',
      headers: intent.body.requiredHeaders,
      body: payload,
    });

    // Backdate expires_at to simulate expiry past grace window
    await db.query(
      `UPDATE upload_intents SET expires_at = now() - interval '20 minutes' WHERE id = $1`,
      [intent.body.uploadId],
    );

    const report = await cleanup.sweepOrphans({ gracePeriodMs: 5 * 60 * 1000 });
    expect(report.expiredIntentsDeleted).toBeGreaterThanOrEqual(1);

    // Orphaned S3 object is gone
    await expect(s3.readObjectBounded(intent.body.objectKey)).rejects.toThrow();
  });
});
```

**Check this part.** Client uploads to S3 and abandons without calling complete-upload await fetch(intent.body.uploadUrl, { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-quotas-downloads-cleanup-0561" file="test/storage-quotas-downloads-cleanup.e2e.test.ts" title="Complete storage-quotas-downloads-cleanup.e2e.test.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// test/storage-quotas-downloads-cleanup.e2e.test.ts
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { DatabaseService } from '../src/database/database.service.js';
import { S3StorageService } from '../src/storage/s3-storage.service.js';
import { StorageCleanupService } from '../src/storage/storage-cleanup.service.js';

const VALID_PDF = Buffer.from(
  '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n',
  'latin1',
);

describe('Milestone 5 Part 2: Verification, Quotas, Secure Downloads, and Cleanup', () => {
  let app: INestApplication;
  let db: DatabaseService;
  let s3: S3StorageService;
  let cleanup: StorageCleanupService;

  let acmeWriter: string;
  let acmeReader: string;
  let otherWriter: string;
  const wsAcme = 'acme-m5-p2';
  const wsOther = 'other-m5-p2';

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    db = app.get(DatabaseService);
    s3 = app.get(S3StorageService);
    cleanup = app.get(StorageCleanupService);
    await s3.ensureLocalBucket();

    ({ writerToken: acmeWriter, readerToken: acmeReader } = await seedWorkspaceAndUsers(
      app,
      wsAcme,
      { quotaBytes: 1024 * 1024 },
    ));
    ({ writerToken: otherWriter } = await seedWorkspaceAndUsers(app, wsOther, {
      quotaBytes: 1024 * 1024,
    }));
  });

  afterAll(async () => {
    await app.close();
  });

  it('completes PDF upload, verifies SHA-256, serves attachment download, and enforces tenant isolation', async () => {
    const server = app.getHttpServer();

    // 1. Create document
    const created = await request(server)
      .post(`/api/v1/workspaces/${wsAcme}/documents`)
      .set('Authorization', `Bearer ${acmeWriter}`)
      .send({ title: 'Q4 "Board" Report', mimeType: 'application/pdf' })
      .expect(201);
    const docId = created.body.id;

    // 2. Request upload URL & upload bytes directly to Moto S3
    const intent = await request(server)
      .post(`/api/v1/workspaces/${wsAcme}/documents/${docId}/upload-url`)
      .set('Authorization', `Bearer ${acmeWriter}`)
      .send({ mimeType: 'application/pdf', byteSize: VALID_PDF.length })
      .expect(201);

    const putRes = await fetch(intent.body.uploadUrl, {
      method: 'PUT',
      headers: intent.body.requiredHeaders,
      body: VALID_PDF,
    });
    expect(putRes.status).toBe(200);

    // 3. Complete upload -> transitions to QUEUED with verified SHA-256
    const expectedSha = createHash('sha256').update(VALID_PDF).digest('hex');
    const completed = await request(server)
      .post(`/api/v1/workspaces/${wsAcme}/documents/${docId}/complete-upload`)
      .set('Authorization', `Bearer ${acmeWriter}`)
      .send({ uploadId: intent.body.uploadId })
      .expect(200);

    expect(completed.body.status).toBe('QUEUED');
    expect(completed.body.byteSize).toBe(VALID_PDF.length);
    expect(completed.body.contentSha256).toBe(expectedSha);

    // Idempotent replay with the same uploadId succeeds cleanly
    const replay = await request(server)
      .post(`/api/v1/workspaces/${wsAcme}/documents/${docId}/complete-upload`)
      .set('Authorization', `Bearer ${acmeWriter}`)
      .send({ uploadId: intent.body.uploadId })
      .expect(200);
    expect(replay.body.contentSha256).toBe(expectedSha);

    // 4. Cross-tenant download attempts MUST fail
    await request(server)
      .get(`/api/v1/workspaces/${wsAcme}/documents/${docId}/download`)
      .set('Authorization', `Bearer ${otherWriter}`)
      .expect(403);

    await request(server)
      .get(`/api/v1/workspaces/${wsOther}/documents/${docId}/download`)
      .set('Authorization', `Bearer ${otherWriter}`)
      .expect(404);

    // 5. Authorized workspace reader gets 60s presigned attachment URL + Cache-Control: no-store
    const dl = await request(server)
      .get(`/api/v1/workspaces/${wsAcme}/documents/${docId}/download`)
      .set('Authorization', `Bearer ${acmeReader}`)
      .expect(200);

    expect(dl.headers['cache-control']).toBe('no-store');
    expect(dl.body.expiresInSeconds).toBe(60);

    const fetched = await fetch(dl.body.url);
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get('content-disposition')).toMatch(/^attachment; filename="/);
    const downloadedBytes = Buffer.from(await fetched.arrayBuffer());
    expect(downloadedBytes.equals(VALID_PDF)).toBe(true);
  });

  it('rejects spoofed HTML uploaded as PDF, deletes the S3 blob, and leaves quota unchanged', async () => {
    const server = app.getHttpServer();
    const spoofed = Buffer.from('<html><script>alert(1)</script></html>', 'utf8');

    const created = await request(server)
      .post(`/api/v1/workspaces/${wsAcme}/documents`)
      .set('Authorization', `Bearer ${acmeWriter}`)
      .send({ title: 'Spoofed PDF', mimeType: 'application/pdf' })
      .expect(201);

    const intent = await request(server)
      .post(`/api/v1/workspaces/${wsAcme}/documents/${created.body.id}/upload-url`)
      .set('Authorization', `Bearer ${acmeWriter}`)
      .send({ mimeType: 'application/pdf', byteSize: spoofed.length })
      .expect(201);

    await fetch(intent.body.uploadUrl, {
      method: 'PUT',
      headers: intent.body.requiredHeaders,
      body: spoofed,
    });

    await request(server)
      .post(`/api/v1/workspaces/${wsAcme}/documents/${created.body.id}/complete-upload`)
      .set('Authorization', `Bearer ${acmeWriter}`)
      .send({ uploadId: intent.body.uploadId })
      .expect(422);

    // Verify invalid object was purged from S3
    await expect(s3.readObjectBounded(intent.body.objectKey)).rejects.toThrow();
  });

  it('serializes concurrent quota completion races via PostgreSQL FOR UPDATE', async () => {
    const server = app.getHttpServer();
    const raceWs = 'quota-race-ws';
    const { writerToken } = await seedWorkspaceAndUsers(app, raceWs, { quotaBytes: 100 });

    const payload = Buffer.from('A'.repeat(70), 'utf8'); // 70 bytes each; 70 + 70 = 140 > 100

    // Create two documents and upload both directly to S3 BEFORE completing either
    const [d1, d2] = await Promise.all([
      request(server)
        .post(`/api/v1/workspaces/${raceWs}/documents`)
        .set('Authorization', `Bearer ${writerToken}`)
        .send({ title: 'Race Doc 1', mimeType: 'text/plain' })
        .expect(201),
      request(server)
        .post(`/api/v1/workspaces/${raceWs}/documents`)
        .set('Authorization', `Bearer ${writerToken}`)
        .send({ title: 'Race Doc 2', mimeType: 'text/plain' })
        .expect(201),
    ]);

    const [i1, i2] = await Promise.all([
      request(server)
        .post(`/api/v1/workspaces/${raceWs}/documents/${d1.body.id}/upload-url`)
        .set('Authorization', `Bearer ${writerToken}`)
        .send({ mimeType: 'text/plain', byteSize: payload.length })
        .expect(201),
      request(server)
        .post(`/api/v1/workspaces/${raceWs}/documents/${d2.body.id}/upload-url`)
        .set('Authorization', `Bearer ${writerToken}`)
        .send({ mimeType: 'text/plain', byteSize: payload.length })
        .expect(201),
    ]);

    await Promise.all([
      fetch(i1.body.uploadUrl, { method: 'PUT', headers: i1.body.requiredHeaders, body: payload }),
      fetch(i2.body.uploadUrl, { method: 'PUT', headers: i2.body.requiredHeaders, body: payload }),
    ]);

    // Fire BOTH completions concurrently!
    const [r1, r2] = await Promise.all([
      request(server)
        .post(`/api/v1/workspaces/${raceWs}/documents/${d1.body.id}/complete-upload`)
        .set('Authorization', `Bearer ${writerToken}`)
        .send({ uploadId: i1.body.uploadId }),
      request(server)
        .post(`/api/v1/workspaces/${raceWs}/documents/${d2.body.id}/complete-upload`)
        .set('Authorization', `Bearer ${writerToken}`)
        .send({ uploadId: i2.body.uploadId }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const wsRow = await db.query<{ used_bytes: string }>(
      'SELECT used_bytes FROM workspaces WHERE id = $1',
      [raceWs],
    );
    expect(Number(wsRow.rows[0].used_bytes)).toBe(70);

    // Deleting the winning document releases all 70 bytes of quota back to 0
    const winnerDocId = r1.status === 200 ? d1.body.id : d2.body.id;
    await request(server)
      .delete(`/api/v1/workspaces/${raceWs}/documents/${winnerDocId}`)
      .set('Authorization', `Bearer ${writerToken}`)
      .expect(204);

    const afterDelete = await db.query<{ used_bytes: string }>(
      'SELECT used_bytes FROM workspaces WHERE id = $1',
      [raceWs],
    );
    expect(Number(afterDelete.rows[0].used_bytes)).toBe(0);
  });

  it('sweeps expired abandoned upload intents and removes their orphaned S3 objects', async () => {
    const server = app.getHttpServer();
    const created = await request(server)
      .post(`/api/v1/workspaces/${wsAcme}/documents`)
      .set('Authorization', `Bearer ${acmeWriter}`)
      .send({ title: 'Abandoned Upload', mimeType: 'text/plain' })
      .expect(201);

    const payload = Buffer.from('abandoned bytes', 'utf8');
    const intent = await request(server)
      .post(`/api/v1/workspaces/${wsAcme}/documents/${created.body.id}/upload-url`)
      .set('Authorization', `Bearer ${acmeWriter}`)
      .send({ mimeType: 'text/plain', byteSize: payload.length })
      .expect(201);

    // Client uploads to S3 and abandons without calling complete-upload
    await fetch(intent.body.uploadUrl, {
      method: 'PUT',
      headers: intent.body.requiredHeaders,
      body: payload,
    });

    // Backdate expires_at to simulate expiry past grace window
    await db.query(
      `UPDATE upload_intents SET expires_at = now() - interval '20 minutes' WHERE id = $1`,
      [intent.body.uploadId],
    );

    const report = await cleanup.sweepOrphans({ gracePeriodMs: 5 * 60 * 1000 });
    expect(report.expiredIntentsDeleted).toBeGreaterThanOrEqual(1);

    // Orphaned S3 object is gone
    await expect(s3.readObjectBounded(intent.body.objectKey)).rejects.toThrow();
  });
});
```
::::
Run the full test suite:

```bash
npm run build && npx vitest run test/storage-quotas-downloads-cleanup.e2e.test.ts
```

Expected output:

```text
 ✓ test/storage-quotas-downloads-cleanup.e2e.test.ts (4 tests)
 Test Files  1 passed (1)
      Tests  4 passed (4)
```

---

## Troubleshooting and Debugging Guide

- **Concurrent quota race returns `[409, 409]` instead of `[200, 409]`**: Check whether you had leftover `used_bytes` in the test workspace from a previous run; seed a fresh workspace ID or reset `used_bytes = 0`.
- **Download response missing `Content-Disposition: attachment`**: Verify `ResponseContentDisposition` is passed inside `GetObjectCommand` *before* calling `getSignedUrl()`. Query-string response overrides must be part of the SigV4 signature.
- **`complete-upload` fails with `InvalidFileContentError` right after `PUT`**: Check `putRes.status` from `fetch(uploadUrl, { method: 'PUT' })`. If `PUT` returned `403`, S3 rejected the upload (usually due to mismatched `Content-Type` or `Content-Length`), so `GetObject` sees `NoSuchKey`.
- **Deadlock (`40P01`) during concurrent upload + delete**: Double-check that *both* `completeUpload` and `deleteDocumentWithStorage` execute `SELECT ... FROM workspaces WHERE id = $1 FOR UPDATE` **before** touching `documents`.

---

## Independent Challenges and Acceptance Criteria

### Independent Challenges

1. **Conflicting Upload Rejection Test**: Create a document, upload and complete a valid `text/plain` file (`uploadId1`), then simulate a second `upload_intent` (`uploadId2`) pointing to different bytes and verify `POST .../complete-upload` with `uploadId2` returns `409 Conflict` and deletes the second S3 object.
2. **Invalid UTF-8 Rejection E2E**: Upload a buffer containing invalid UTF-8 bytes (`[0x48, 0x69, 0xff, 0xfe]`) via a presigned `PUT` URL for a `text/plain` document, call `POST .../complete-upload`, and assert `422 Unprocessable Entity`, S3 cleanup, and `status === 'PENDING_UPLOAD'`.
3. **Grace-Period Safety Verification**: Write a test confirming that `cleanup.sweepOrphans()` does **not** delete an active, non-expired `upload_intent` whose S3 object was just uploaded 1 second ago.

### Acceptance Criteria Checklist

- [ ] `POST .../complete-upload` reads S3 bytes outside the DB transaction, verifies exact size, `%PDF-` magic bytes or strict UTF-8, and SHA-256 digest, and purges invalid S3 objects (`422`).
- [ ] `POST .../complete-upload` atomically enforces `used_bytes + actualBytes <= quota_bytes` using `SELECT ... FROM workspaces WHERE id = $1 FOR UPDATE` and transitions the document to `QUEUED`.
- [ ] Replaying `POST .../complete-upload` with the same `uploadId` is idempotent (`200`), while conflicting uploads return `409`.
- [ ] `GET .../download` enforces workspace RBAC, sets `Cache-Control: no-store`, and returns a 60-second presigned URL with `ResponseContentDisposition: attachment`.
- [ ] `DELETE .../:documentId` atomically releases workspace quota before deleting the S3 object.
- [ ] `StorageCleanupService.sweepOrphans()` deletes expired abandoned intents and unreferenced S3 objects past the grace period without harming live uploads.

In Module 7, starting with [Synchronous vs Asynchronous Workloads, Queues, and Message Brokers](/lesson/sync-vs-async-queues-brokers), our background workers will lease these newly `QUEUED` documents, verify their `content_sha256` against S3, and extract searchable text from real PDFs and plain-text files.

---

## References and Further Reading

- [PostgreSQL Documentation: Explicit Locking](https://www.postgresql.org/docs/current/explicit-locking.html)
- [AWS S3 User Guide: Using Presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html)
- [OWASP File Upload Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html)
- [Node.js Crypto Documentation: SHA-256 Hashing](https://nodejs.org/api/crypto.html)
