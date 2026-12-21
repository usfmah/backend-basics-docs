## Where DocuFlow Stands and Milestone 6 (Part 2) Goals

At the end of [DocuFlow Milestone 6: Durable Job Scheduling, Leasing, and Crash Recovery](/lesson/docuflow-job-leasing-workers), `IngestionWorkerService` atomically claims documents with `FOR UPDATE SKIP LOCKED`, enforces 60-second leases, and fences stale writers—but it still runs a placeholder processor instead of reading real files from S3.

In **Milestone 6 (Part 2)**, we complete the end-to-end **Document Extraction, Retry Backoff, and Dead-Letter Queue (DLQ) Pipeline**:

1. Create typed, classified extraction errors (`TransientIngestionError` vs. `PermanentIngestionError`).
2. Implement `ExtractionService` supporting:
   - Bounded raw object reads from S3 (`StorageService` / `@aws-sdk/client-s3`) with strict 10 MiB ceiling and transient vs. permanent S3 error classification.
   - Real **PDF text and page-count extraction** via `pdf-parse` with `%PDF-` magic-byte verification, execution timeout guard (`15_000 ms`), extracted-text length cap (`2_000_000` chars), null-byte stripping, and encrypted/corrupted PDF error classification.
   - Strict **UTF-8 plain text extraction** via `TextDecoder('utf-8', { fatal: true })` with null-byte rejection and normalization.
3. Implement **exponential backoff with Full Jitter** (`src/processing/backoff.ts`) for transient retry scheduling.
4. Upgrade `IngestionWorkerService.failJobFenced` to insert poison and retry-exhausted jobs atomically into **`dead_letter_jobs`** inside the same SQL transaction as marking `documents.status = 'FAILED'`—gated on `rowCount === 1` so fenced-out zombie workers can never create duplicate DLQ records!
5. Verify the full S3 -> Worker -> PDF/Text Extraction -> Retry -> DLQ pipeline with automated Vitest integration tests.

### Conceptual Prerequisites

This milestone applies [Document Parsing, PDF Text Extraction, and CPU-Safe Ingestion](/lesson/pdf-text-extraction-ingestion) and [Delivery Guarantees, Acknowledgments, Backoff, Idempotency, and DLQs](/lesson/delivery-guarantees-retries-dlq).

---

## Architecture and Directory Structure

```mermaid
flowchart TD
    Worker["IngestionWorkerService (Claimed Job)"] --> Extract["ExtractionService"]
    Extract --> S3["S3 Object Storage (GetObject <= 10 MiB)"]
    S3 -->|"503 / ETIMEDOUT"| Transient["TransientIngestionError"]
    S3 -->|"Raw Buffer"| Branch{"mimeType?"}
    Branch -->|"application/pdf"| Pdf["pdf-parse (Timeout + Text Cap + Null Strip)"]
    Branch -->|"text/plain"| Txt["TextDecoder UTF-8 Fatal Mode"]
    Pdf -->|"Corrupted / Encrypted / Timeout"| Perm["PermanentIngestionError"]
    Txt -->|"Invalid UTF-8 / Null Byte"| Perm
    Pdf -->|"Valid text + pageCount"| Ok["Fenced UPDATE -> INDEXED"]
    Txt -->|"Valid text + pageCount = 1"| Ok
    Transient -->|"attempts < 3"| Retry["Fenced UPDATE -> QUEUED (Exp Backoff + Full Jitter)"]
    Transient -->|"attempts >= 3"| DLQ["Atomic Tx: Fenced FAILED + INSERT dead_letter_jobs"]
    Perm -->|"Immediate (No Retry Waste)"| DLQ
```

Files added or updated in `docuflow/`:

```text
docuflow/
├── src/
│   ├── types/
│   │   └── pdf-parse.d.ts                      (new: clean ESM type declaration for pdf-parse/lib/pdf-parse.js)
│   └── processing/
│       ├── backoff.ts                          (new: exponential backoff with Full Jitter)
│       ├── extraction.errors.ts                (new: TransientIngestionError & PermanentIngestionError)
│       ├── extraction.service.ts               (new: S3 read + real PDF & UTF-8 text extraction)
│       ├── ingestion-worker.service.ts         (updated: backoff + atomic fenced DLQ transaction)
│       └── processing.module.ts                (updated: binds ExtractionService as DOCUMENT_CONTENT_PROCESSOR)
└── test/
    └── extraction-pipeline.e2e.spec.ts         (new: real PDF, UTF-8, transient retry & DLQ tests)
```

---

## Step 1: Install `pdf-parse` and Add a Clean TypeScript Declaration

Install `pdf-parse` inside `docuflow/`:

```bash
npm install pdf-parse@^1.1.1
```

### Real-World Node.js ESM Quirk You Must Know About `pdf-parse`

In `pdf-parse@1.1.1`, importing the top-level package entry (`import pdfParse from 'pdf-parse'`) executes a legacy debug check (`!module.parent`) inside its `index.js` that tries to read a non-existent file `./test/data/05-versions-space.pdf` under ESM and crashes immediately on startup!

Importing the internal library entry (`pdf-parse/lib/pdf-parse.js`) bypasses that debug check completely and exports the clean parser function directly. Create a small ambient declaration in `src/types/pdf-parse.d.ts` so strict TypeScript (`module: "nodenext"`) type-checks it cleanly:

```ts
// src/types/pdf-parse.d.ts
declare module 'pdf-parse/lib/pdf-parse.js' {
  export interface PdfParseResult {
    numpages: number;
    numrender: number;
    info: Record<string, unknown>;
    metadata: unknown;
    text: string;
    version: string;
  }

  export interface PdfParseOptions {
    max?: number;
  }

  export default function pdfParse(
    dataBuffer: Buffer,
    options?: PdfParseOptions,
  ): Promise<PdfParseResult>;
}
```

---

## Step 2: Create Classified Errors and Jittered Backoff Helpers

Create `src/processing/extraction.errors.ts`:

```ts
// src/processing/extraction.errors.ts
export class IngestionError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class TransientIngestionError extends IngestionError {
  constructor(code: string, message: string) {
    super(code, message, true);
  }
}

export class PermanentIngestionError extends IngestionError {
  constructor(code: string, message: string) {
    super(code, message, false);
  }
}
```

Create `src/processing/backoff.ts`:

```ts
// src/processing/backoff.ts

/**
 * Exponential backoff with Full Jitter:
 * delay = random(minDelayMs, min(capMs, baseMs * 2^(attempt - 1)))
 *
 * Prevents synchronized retry storms when many jobs fail during a shared S3 hiccup.
 */
export function computeRetryDelayMs(
  attempt: number,
  options: { baseMs?: number; capMs?: number; minDelayMs?: number; rng?: () => number } = {},
): number {
  const baseMs = options.baseMs ?? 2_000;
  const capMs = options.capMs ?? 60_000;
  const minDelayMs = options.minDelayMs ?? 250;
  const rng = options.rng ?? Math.random;

  const safeAttempt = Math.max(1, attempt);
  const exponentialCeiling = Math.min(capMs, baseMs * 2 ** (safeAttempt - 1));
  const jittered = Math.floor(rng() * (exponentialCeiling + 1));
  return Math.max(minDelayMs, jittered);
}
```

Injecting an optional `rng` parameter lets unit tests assert deterministic bounds while production uses `Math.random`.

---

## Step 3: Build `ExtractionService` (S3 + Real PDF + Strict UTF-8 Text)

Create `src/processing/extraction.service.ts`. This service reads bounded object bytes from S3 (configured via `S3_ENDPOINT`, `S3_BUCKET`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` from Milestone 5), validates file signatures, extracts text and page counts, enforces memory and time bounds, and classifies every failure cleanly:

**Build `src/processing/backoff.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 9 · src/processing/extraction.service.ts.** Add this immediately after the preceding part in `src/processing/backoff.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0164
// src/processing/extraction.service.ts
import { Injectable } from '@nestjs/common';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { Readable } from 'node:stream';
import pdfParse from 'pdf-parse/lib/pdf-parse.js';
import {
  PermanentIngestionError,
  TransientIngestionError,
} from './extraction.errors.js';
import type {
  ClaimedDocumentJob,
  DocumentContentProcessor,
  ExtractedDocumentContent,
} from './processing.types.js';

const MAX_OBJECT_BYTES = 10 * 1024 * 1024; // 10 MiB hard ceiling matching migration 003
const MAX_EXTRACTED_CHARS = 2_000_000;     // ~2 MB UTF-8 cap protecting PostgreSQL & GIN index
const PDF_PARSE_TIMEOUT_MS = 15_000;
const PDF_MAGIC = Buffer.from('%PDF-');

@Injectable()
export class ExtractionService implements DocumentContentProcessor {
  private readonly s3: S3Client;
  private readonly bucket: string;

```

**Check this part.** src/processing/extraction.service.ts import { Injectable } from '@nestjs/common'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-pdf-extraction-pipeline-0164-practice-1" type="testing-challenge" title="Verify the failure boundary in backoff.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `src/processing/backoff.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 9 · constructor() {.** Add this immediately after the preceding part in `src/processing/backoff.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0164
  constructor() {
    this.bucket = process.env.S3_BUCKET ?? 'docuflow-local';
    this.s3 = new S3Client({
      region: process.env.AWS_REGION ?? 'us-east-1',
      endpoint: process.env.S3_ENDPOINT ?? 'http://127.0.0.1:59000',
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
      },
    });
  }

  async extract(job: ClaimedDocumentJob): Promise<ExtractedDocumentContent> {
    if (!job.objectKey) {
      throw new PermanentIngestionError(
        'MISSING_OBJECT_KEY',
        `Document ${job.id} has no S3 object_key`,
      );
    }

    const bytes = await this.fetchBoundedObject(job.objectKey);
    return this.extractFromBuffer(bytes, job.mimeType);
  }

```

**Check this part.** this.bucket = process.env.S3_BUCKET ?? 'docuflow-local'; region: process.env.AWS_REGION ?? 'us-east-1', Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 9 · * Public helper allowing unit/integration tests to verify extraction logic.** Add this immediately after the preceding part in `src/processing/backoff.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0164
  /**
   * Public helper allowing unit/integration tests to verify extraction logic
   * directly on raw Buffers as well as via S3.
   */
  async extractFromBuffer(
    bytes: Buffer,
    mimeType: 'application/pdf' | 'text/plain',
  ): Promise<ExtractedDocumentContent> {
    if (bytes.length === 0) {
      throw new PermanentIngestionError('EMPTY_DOCUMENT', 'Uploaded object contains 0 bytes');
    }
    if (bytes.length > MAX_OBJECT_BYTES) {
      throw new PermanentIngestionError(
        'OBJECT_TOO_LARGE',
        `Object size ${bytes.length} exceeds ${MAX_OBJECT_BYTES} byte extraction cap`,
      );
    }

    if (mimeType === 'text/plain') {
      return this.extractPlainText(bytes);
    }
    if (mimeType === 'application/pdf') {
      return this.extractPdf(bytes);
    }

    throw new PermanentIngestionError(
      'UNSUPPORTED_MIME_TYPE',
      `Unsupported mime type: ${String(mimeType)}`,
    );
  }

```

**Check this part.** * Public helper allowing unit/integration tests to verify extraction logic * directly on raw Buffers as well as via S3. Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 9 · private async fetchBoundedObject(objectKey: string): Promise<Buffer> {.** Add this immediately after the preceding part in `src/processing/backoff.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0164
  private async fetchBoundedObject(objectKey: string): Promise<Buffer> {
    try {
      const response = await this.s3.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: objectKey }),
      );

      if (!response.Body) {
        throw new PermanentIngestionError('EMPTY_S3_BODY', `S3 returned empty body for ${objectKey}`);
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      for await (const chunk of response.Body as Readable) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_OBJECT_BYTES) {
          throw new PermanentIngestionError(
            'OBJECT_TOO_LARGE',
            `Streamed S3 object exceeded ${MAX_OBJECT_BYTES} bytes`,
          );
        }
        chunks.push(buf);
      }

      return Buffer.concat(chunks, totalBytes);
    } catch (err) {
      if (err instanceof PermanentIngestionError || err instanceof TransientIngestionError) {
        throw err;
      }

```

**Check this part.** private async fetchBoundedObject(objectKey: string): Promise<Buffer> { const response = await this.s3.send( Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 9 · const code = (err as { name?: string; Code?: string; code?: string })?.name ??.** Add this immediately after the preceding part in `src/processing/backoff.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0164
      const code = (err as { name?: string; Code?: string; code?: string })?.name ??
        (err as { Code?: string })?.Code ??
        '';
      const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
      const msg = err instanceof Error ? err.message : String(err);

      // Missing key or forbidden access is permanent; 5xx/429/socket errors are transient
      if (code === 'NoSuchKey' || status === 404) {
        throw new PermanentIngestionError('S3_OBJECT_NOT_FOUND', `S3 key not found: ${objectKey}`);
      }
      if (status === 403 || code === 'AccessDenied') {
        throw new PermanentIngestionError('S3_ACCESS_DENIED', `S3 access denied for ${objectKey}`);
      }

      throw new TransientIngestionError(
        'S3_READ_TRANSIENT',
        `Transient S3 error reading ${objectKey}: ${msg}`,
      );
    }
  }

  private extractPlainText(bytes: Buffer): ExtractedDocumentContent {
    if (bytes.includes(0x00)) {
      throw new PermanentIngestionError(
        'NULL_BYTE_DETECTED',
        'Plain text document contains forbidden NUL (0x00) byte',
      );
    }

```

**Check this part.** const code = (err as { name?: string; Code?: string; code?: string })?.name ?? (err as { Code?: string })?.Code ?? Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-pdf-extraction-pipeline-0164-practice-2" type="testing-challenge" title="Verify the failure boundary in backoff.ts"}
**Your task.** Review the resource and failure paths assembled so far in `src/processing/backoff.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 6 of 9 · let decoded: string;.** Add this immediately after the preceding part in `src/processing/backoff.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0164
    let decoded: string;
    try {
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new PermanentIngestionError(
        'INVALID_UTF8',
        'Plain text document is not valid UTF-8',
      );
    }

    return {
      text: this.normalizeText(decoded),
      pageCount: 1,
    };
  }

  private async extractPdf(bytes: Buffer): Promise<ExtractedDocumentContent> {
    if (bytes.length < PDF_MAGIC.length || !bytes.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
      throw new PermanentIngestionError(
        'PDF_INVALID_HEADER',
        'Document declared as application/pdf does not begin with %PDF- magic bytes',
      );
    }

```

**Check this part.** decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes); throw new PermanentIngestionError( Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 7 of 9 · let timer: NodeJS.Timeout | undefined;.** Add this immediately after the preceding part in `src/processing/backoff.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0164
    let timer: NodeJS.Timeout | undefined;
    try {
      const parsed = await Promise.race([
        pdfParse(bytes),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              new PermanentIngestionError(
                'PDF_EXTRACTION_TIMEOUT',
                `PDF parsing exceeded ${PDF_PARSE_TIMEOUT_MS}ms budget`,
              ),
            );
          }, PDF_PARSE_TIMEOUT_MS);
        }),
      ]);

      const pageCount = Number.isInteger(parsed.numpages) && parsed.numpages >= 0
        ? parsed.numpages
        : 0;

```

**Check this part.** let timer: NodeJS.Timeout | undefined; const parsed = await Promise.race([ Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 8 of 9 · Scanned image-only PDFs yield empty text with pageCount >= 1: valid INDEXED outcome.** Add this immediately after the preceding part in `src/processing/backoff.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0164
      // Scanned image-only PDFs yield empty text with pageCount >= 1: valid INDEXED outcome
      const cleaned = this.normalizeText(parsed.text ?? '');
      return {
        text: cleaned,
        pageCount,
      };
    } catch (err) {
      if (err instanceof PermanentIngestionError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const lower = message.toLowerCase();

      if (lower.includes('password') || lower.includes('encrypt')) {
        throw new PermanentIngestionError(
          'PDF_ENCRYPTED',
          'Password-protected or encrypted PDF cannot be extracted',
        );
      }

      throw new PermanentIngestionError(
        'PDF_CORRUPTED',
        `Failed to parse PDF structure: ${message}`,
      );
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

```

**Check this part.** Scanned image-only PDFs yield empty text with pageCount >= 1: valid INDEXED outcome const cleaned = this.normalizeText(parsed.text ?? ''); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 9 of 9 · private normalizeText(raw: string): string {.** Add this immediately after the preceding part in `src/processing/backoff.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0164
  private normalizeText(raw: string): string {
    const cleaned = raw
      .replace(/\u0000/g, '')          // PostgreSQL text columns forbid 0x00
      .replace(/\r\n?/g, '\n')        // Normalize CRLF / CR to LF
      .replace(/[ \t]+/g, ' ')        // Collapse horizontal whitespace runs
      .replace(/\n{3,}/g, '\n\n')     // Collapse excessive blank lines
      .trim();

    if (cleaned.length > MAX_EXTRACTED_CHARS) {
      return cleaned.slice(0, MAX_EXTRACTED_CHARS);
    }
    return cleaned;
  }
}
```

**Check this part.** private normalizeText(raw: string): string { .replace(/\u0000/g, '')          // PostgreSQL text columns forbid 0x00 Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-pdf-extraction-pipeline-0164" file="src/processing/backoff.ts" title="Complete backoff.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// src/processing/extraction.service.ts
import { Injectable } from '@nestjs/common';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { Readable } from 'node:stream';
import pdfParse from 'pdf-parse/lib/pdf-parse.js';
import {
  PermanentIngestionError,
  TransientIngestionError,
} from './extraction.errors.js';
import type {
  ClaimedDocumentJob,
  DocumentContentProcessor,
  ExtractedDocumentContent,
} from './processing.types.js';

const MAX_OBJECT_BYTES = 10 * 1024 * 1024; // 10 MiB hard ceiling matching migration 003
const MAX_EXTRACTED_CHARS = 2_000_000;     // ~2 MB UTF-8 cap protecting PostgreSQL & GIN index
const PDF_PARSE_TIMEOUT_MS = 15_000;
const PDF_MAGIC = Buffer.from('%PDF-');

@Injectable()
export class ExtractionService implements DocumentContentProcessor {
  private readonly s3: S3Client;
  private readonly bucket: string;

  constructor() {
    this.bucket = process.env.S3_BUCKET ?? 'docuflow-local';
    this.s3 = new S3Client({
      region: process.env.AWS_REGION ?? 'us-east-1',
      endpoint: process.env.S3_ENDPOINT ?? 'http://127.0.0.1:59000',
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
      },
    });
  }

  async extract(job: ClaimedDocumentJob): Promise<ExtractedDocumentContent> {
    if (!job.objectKey) {
      throw new PermanentIngestionError(
        'MISSING_OBJECT_KEY',
        `Document ${job.id} has no S3 object_key`,
      );
    }

    const bytes = await this.fetchBoundedObject(job.objectKey);
    return this.extractFromBuffer(bytes, job.mimeType);
  }

  /**
   * Public helper allowing unit/integration tests to verify extraction logic
   * directly on raw Buffers as well as via S3.
   */
  async extractFromBuffer(
    bytes: Buffer,
    mimeType: 'application/pdf' | 'text/plain',
  ): Promise<ExtractedDocumentContent> {
    if (bytes.length === 0) {
      throw new PermanentIngestionError('EMPTY_DOCUMENT', 'Uploaded object contains 0 bytes');
    }
    if (bytes.length > MAX_OBJECT_BYTES) {
      throw new PermanentIngestionError(
        'OBJECT_TOO_LARGE',
        `Object size ${bytes.length} exceeds ${MAX_OBJECT_BYTES} byte extraction cap`,
      );
    }

    if (mimeType === 'text/plain') {
      return this.extractPlainText(bytes);
    }
    if (mimeType === 'application/pdf') {
      return this.extractPdf(bytes);
    }

    throw new PermanentIngestionError(
      'UNSUPPORTED_MIME_TYPE',
      `Unsupported mime type: ${String(mimeType)}`,
    );
  }

  private async fetchBoundedObject(objectKey: string): Promise<Buffer> {
    try {
      const response = await this.s3.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: objectKey }),
      );

      if (!response.Body) {
        throw new PermanentIngestionError('EMPTY_S3_BODY', `S3 returned empty body for ${objectKey}`);
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      for await (const chunk of response.Body as Readable) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_OBJECT_BYTES) {
          throw new PermanentIngestionError(
            'OBJECT_TOO_LARGE',
            `Streamed S3 object exceeded ${MAX_OBJECT_BYTES} bytes`,
          );
        }
        chunks.push(buf);
      }

      return Buffer.concat(chunks, totalBytes);
    } catch (err) {
      if (err instanceof PermanentIngestionError || err instanceof TransientIngestionError) {
        throw err;
      }

      const code = (err as { name?: string; Code?: string; code?: string })?.name ??
        (err as { Code?: string })?.Code ??
        '';
      const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
      const msg = err instanceof Error ? err.message : String(err);

      // Missing key or forbidden access is permanent; 5xx/429/socket errors are transient
      if (code === 'NoSuchKey' || status === 404) {
        throw new PermanentIngestionError('S3_OBJECT_NOT_FOUND', `S3 key not found: ${objectKey}`);
      }
      if (status === 403 || code === 'AccessDenied') {
        throw new PermanentIngestionError('S3_ACCESS_DENIED', `S3 access denied for ${objectKey}`);
      }

      throw new TransientIngestionError(
        'S3_READ_TRANSIENT',
        `Transient S3 error reading ${objectKey}: ${msg}`,
      );
    }
  }

  private extractPlainText(bytes: Buffer): ExtractedDocumentContent {
    if (bytes.includes(0x00)) {
      throw new PermanentIngestionError(
        'NULL_BYTE_DETECTED',
        'Plain text document contains forbidden NUL (0x00) byte',
      );
    }

    let decoded: string;
    try {
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new PermanentIngestionError(
        'INVALID_UTF8',
        'Plain text document is not valid UTF-8',
      );
    }

    return {
      text: this.normalizeText(decoded),
      pageCount: 1,
    };
  }

  private async extractPdf(bytes: Buffer): Promise<ExtractedDocumentContent> {
    if (bytes.length < PDF_MAGIC.length || !bytes.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
      throw new PermanentIngestionError(
        'PDF_INVALID_HEADER',
        'Document declared as application/pdf does not begin with %PDF- magic bytes',
      );
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      const parsed = await Promise.race([
        pdfParse(bytes),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              new PermanentIngestionError(
                'PDF_EXTRACTION_TIMEOUT',
                `PDF parsing exceeded ${PDF_PARSE_TIMEOUT_MS}ms budget`,
              ),
            );
          }, PDF_PARSE_TIMEOUT_MS);
        }),
      ]);

      const pageCount = Number.isInteger(parsed.numpages) && parsed.numpages >= 0
        ? parsed.numpages
        : 0;

      // Scanned image-only PDFs yield empty text with pageCount >= 1: valid INDEXED outcome
      const cleaned = this.normalizeText(parsed.text ?? '');
      return {
        text: cleaned,
        pageCount,
      };
    } catch (err) {
      if (err instanceof PermanentIngestionError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const lower = message.toLowerCase();

      if (lower.includes('password') || lower.includes('encrypt')) {
        throw new PermanentIngestionError(
          'PDF_ENCRYPTED',
          'Password-protected or encrypted PDF cannot be extracted',
        );
      }

      throw new PermanentIngestionError(
        'PDF_CORRUPTED',
        `Failed to parse PDF structure: ${message}`,
      );
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private normalizeText(raw: string): string {
    const cleaned = raw
      .replace(/\u0000/g, '')          // PostgreSQL text columns forbid 0x00
      .replace(/\r\n?/g, '\n')        // Normalize CRLF / CR to LF
      .replace(/[ \t]+/g, ' ')        // Collapse horizontal whitespace runs
      .replace(/\n{3,}/g, '\n\n')     // Collapse excessive blank lines
      .trim();

    if (cleaned.length > MAX_EXTRACTED_CHARS) {
      return cleaned.slice(0, MAX_EXTRACTED_CHARS);
    }
    return cleaned;
  }
}
```
::::
### Non-Obvious Design Decisions

- **Streaming byte counter while reading `GetObjectCommand`**: Even though upload endpoints enforce a 10 MiB limit, defense in depth never trusts S3 metadata blindly. Counting bytes per stream chunk stops a tampered object from blowing past 10 MiB in worker memory.
- **Null-byte policy differs between `text/plain` and `application/pdf`**: A `.txt` file containing `0x00` is almost always a mislabeled binary executable or corrupted upload, so we reject it as `NULL_BYTE_DETECTED`. By contrast, legacy PDF generators occasionally embed `\u0000` inside extracted glyph strings, so stripping `\u0000` in `normalizeText()` prevents unnecessary PostgreSQL `22021` crashes on valid PDFs.

---

## Step 4: Upgrade `IngestionWorkerService` with Jittered Backoff & Transactional DLQ

Update `src/processing/ingestion-worker.service.ts` so `failJobFenced` and `processOne` use `IngestionError` classification, `computeRetryDelayMs`, and a single PostgreSQL transaction when routing terminal failures into `dead_letter_jobs`:

**Build `src/processing/ingestion-worker.service.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 7 · src/processing/ingestion-worker.service.ts (updated imports and failure methods).** Add this immediately after the preceding part in `src/processing/ingestion-worker.service.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0408
// src/processing/ingestion-worker.service.ts (updated imports and failure methods)
import {
  BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { computeRetryDelayMs } from './backoff.js';
import { IngestionError } from './extraction.errors.js';
import {
  DOCUMENT_CONTENT_PROCESSOR,
  type ClaimedDocumentJob,
  type DocumentContentProcessor,
  type ExtractedDocumentContent,
} from './processing.types.js';

// ... keep constants, onModuleInit, beforeApplicationShutdown, drainAvailable,
//     claimNextJob, and completeJobFenced identical to Part 1 ...

```

**Check this part.** src/processing/ingestion-worker.service.ts (updated imports and failure methods) BeforeApplicationShutdown, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-pdf-extraction-pipeline-0408-practice-1" type="testing-challenge" title="Verify the failure boundary in ingestion-worker.service.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `src/processing/ingestion-worker.service.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 7 · * Attempt-fenced retry or terminal failure + transactional Dead-Letter Queue write.** Add this immediately after the preceding part in `src/processing/ingestion-worker.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0408
  /**
   * Attempt-fenced retry or terminal failure + transactional Dead-Letter Queue write.
   * Because the DLQ INSERT runs ONLY if the fenced UPDATE matched rowCount === 1
   * inside the same transaction, a zombie worker can never create a spurious DLQ row!
   */
  async failJobFenced(
    job: ClaimedDocumentJob,
    errorCode: string,
    errorMessage: string,
    retryable: boolean,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
  ): Promise<boolean> {
    const truncatedError = `${errorCode}: ${errorMessage}`.slice(0, 1000);
    const shouldRetry = retryable && job.attempts < maxAttempts;

```

**Check this part.** * Attempt-fenced retry or terminal failure + transactional Dead-Letter Queue write. * Because the DLQ INSERT runs ONLY if the fenced UPDATE matched rowCount === 1 Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 7 · if (shouldRetry) {.** Add this immediately after the preceding part in `src/processing/ingestion-worker.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0408
    if (shouldRetry) {
      const delayMs = computeRetryDelayMs(job.attempts);
      const res = await this.db.query(
        `UPDATE documents
         SET
           status = 'QUEUED',
           lease_expires_at = NULL,
           next_run_at = now() + ($3 * interval '1 millisecond'),
           last_error = $4,
           updated_at = now()
         WHERE id = $1
           AND attempts = $2
           AND status = 'PROCESSING'`,
        [job.id, job.attempts, delayMs, truncatedError],
      );
      return (res.rowCount ?? 0) === 1;
    }

    // Terminal failure: atomically mark FAILED and insert into dead_letter_jobs
    const client = await this.db.pool.connect();
    try {
      await client.query('BEGIN');

```

**Check this part.** const delayMs = computeRetryDelayMs(job.attempts); const res = await this.db.query( Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 7 · const updateRes = await client.query(.** Add this immediately after the preceding part in `src/processing/ingestion-worker.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0408
      const updateRes = await client.query(
        `UPDATE documents
         SET
           status = 'FAILED',
           lease_expires_at = NULL,
           last_error = $3,
           updated_at = now()
         WHERE id = $1
           AND attempts = $2
           AND status = 'PROCESSING'`,
        [job.id, job.attempts, truncatedError],
      );

      if ((updateRes.rowCount ?? 0) === 0) {
        await client.query('ROLLBACK');
        this.logger.warn(
          JSON.stringify({
            event: 'worker_lease_lost_on_fail',
            documentId: job.id,
            attempt: job.attempts,
          }),
        );
        return false;
      }

```

**Check this part.** const updateRes = await client.query( AND status = 'PROCESSING'`, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-pdf-extraction-pipeline-0408-practice-2" type="testing-challenge" title="Verify the failure boundary in ingestion-worker.service.ts"}
**Your task.** Review the resource and failure paths assembled so far in `src/processing/ingestion-worker.service.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 5 of 7 · await client.query(.** Add this immediately after the preceding part in `src/processing/ingestion-worker.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0408
      await client.query(
        `INSERT INTO dead_letter_jobs (
           document_id, workspace_id, object_key, mime_type, attempts, error_code, error_message
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          job.id,
          job.workspaceId,
          job.objectKey,
          job.mimeType,
          job.attempts,
          errorCode,
          errorMessage.slice(0, 1000),
        ],
      );

      await client.query('COMMIT');
      return true;
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }
  }

```

**Check this part.** `INSERT INTO dead_letter_jobs ( document_id, workspace_id, object_key, mime_type, attempts, error_code, error_message Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 7 · async processOne(.** Add this immediately after the preceding part in `src/processing/ingestion-worker.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0408
  async processOne(
    onlyDocumentId?: string,
    overrideProcessor?: DocumentContentProcessor,
  ): Promise<boolean> {
    const job = await this.claimNextJob(onlyDocumentId);
    if (!job) {
      return false;
    }

    const runner = overrideProcessor ?? this.processor;
    try {
      const extracted = await runner.extract(job);
      await this.completeJobFenced(job.id, job.attempts, extracted);
    } catch (err) {
      const code = err instanceof IngestionError ? err.code : 'UNEXPECTED_INGESTION_ERROR';
      const retryable = err instanceof IngestionError ? err.retryable : true;
      const message = err instanceof Error ? err.message : String(err);

      this.logger.warn(
        JSON.stringify({
          event: 'ingestion_attempt_failed',
          documentId: job.id,
          workspaceId: job.workspaceId,
          attempt: job.attempts,
          code,
          retryable,
          error: message,
        }),
      );

```

**Check this part.** overrideProcessor?: DocumentContentProcessor, const job = await this.claimNextJob(onlyDocumentId); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 7 of 7 · await this.failJobFenced(job, code, message, retryable);.** Add this immediately after the preceding part in `src/processing/ingestion-worker.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0408
      await this.failJobFenced(job, code, message, retryable);
    }

    return true;
  }
```

**Check this part.** await this.failJobFenced(job, code, message, retryable); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-pdf-extraction-pipeline-0408" file="src/processing/ingestion-worker.service.ts" title="Complete ingestion-worker.service.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// src/processing/ingestion-worker.service.ts (updated imports and failure methods)
import {
  BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { computeRetryDelayMs } from './backoff.js';
import { IngestionError } from './extraction.errors.js';
import {
  DOCUMENT_CONTENT_PROCESSOR,
  type ClaimedDocumentJob,
  type DocumentContentProcessor,
  type ExtractedDocumentContent,
} from './processing.types.js';

// ... keep constants, onModuleInit, beforeApplicationShutdown, drainAvailable,
//     claimNextJob, and completeJobFenced identical to Part 1 ...

  /**
   * Attempt-fenced retry or terminal failure + transactional Dead-Letter Queue write.
   * Because the DLQ INSERT runs ONLY if the fenced UPDATE matched rowCount === 1
   * inside the same transaction, a zombie worker can never create a spurious DLQ row!
   */
  async failJobFenced(
    job: ClaimedDocumentJob,
    errorCode: string,
    errorMessage: string,
    retryable: boolean,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
  ): Promise<boolean> {
    const truncatedError = `${errorCode}: ${errorMessage}`.slice(0, 1000);
    const shouldRetry = retryable && job.attempts < maxAttempts;

    if (shouldRetry) {
      const delayMs = computeRetryDelayMs(job.attempts);
      const res = await this.db.query(
        `UPDATE documents
         SET
           status = 'QUEUED',
           lease_expires_at = NULL,
           next_run_at = now() + ($3 * interval '1 millisecond'),
           last_error = $4,
           updated_at = now()
         WHERE id = $1
           AND attempts = $2
           AND status = 'PROCESSING'`,
        [job.id, job.attempts, delayMs, truncatedError],
      );
      return (res.rowCount ?? 0) === 1;
    }

    // Terminal failure: atomically mark FAILED and insert into dead_letter_jobs
    const client = await this.db.pool.connect();
    try {
      await client.query('BEGIN');

      const updateRes = await client.query(
        `UPDATE documents
         SET
           status = 'FAILED',
           lease_expires_at = NULL,
           last_error = $3,
           updated_at = now()
         WHERE id = $1
           AND attempts = $2
           AND status = 'PROCESSING'`,
        [job.id, job.attempts, truncatedError],
      );

      if ((updateRes.rowCount ?? 0) === 0) {
        await client.query('ROLLBACK');
        this.logger.warn(
          JSON.stringify({
            event: 'worker_lease_lost_on_fail',
            documentId: job.id,
            attempt: job.attempts,
          }),
        );
        return false;
      }

      await client.query(
        `INSERT INTO dead_letter_jobs (
           document_id, workspace_id, object_key, mime_type, attempts, error_code, error_message
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          job.id,
          job.workspaceId,
          job.objectKey,
          job.mimeType,
          job.attempts,
          errorCode,
          errorMessage.slice(0, 1000),
        ],
      );

      await client.query('COMMIT');
      return true;
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }
  }

  async processOne(
    onlyDocumentId?: string,
    overrideProcessor?: DocumentContentProcessor,
  ): Promise<boolean> {
    const job = await this.claimNextJob(onlyDocumentId);
    if (!job) {
      return false;
    }

    const runner = overrideProcessor ?? this.processor;
    try {
      const extracted = await runner.extract(job);
      await this.completeJobFenced(job.id, job.attempts, extracted);
    } catch (err) {
      const code = err instanceof IngestionError ? err.code : 'UNEXPECTED_INGESTION_ERROR';
      const retryable = err instanceof IngestionError ? err.retryable : true;
      const message = err instanceof Error ? err.message : String(err);

      this.logger.warn(
        JSON.stringify({
          event: 'ingestion_attempt_failed',
          documentId: job.id,
          workspaceId: job.workspaceId,
          attempt: job.attempts,
          code,
          retryable,
          error: message,
        }),
      );

      await this.failJobFenced(job, code, message, retryable);
    }

    return true;
  }
```
::::
Now wire `ExtractionService` into `src/processing/processing.module.ts`:

```ts
// src/processing/processing.module.ts
import { Module } from '@nestjs/common';
import { ExtractionService } from './extraction.service.js';
import { IngestionWorkerService } from './ingestion-worker.service.js';
import { DOCUMENT_CONTENT_PROCESSOR } from './processing.types.js';

@Module({
  providers: [
    ExtractionService,
    {
      provide: DOCUMENT_CONTENT_PROCESSOR,
      useExisting: ExtractionService,
    },
    IngestionWorkerService,
  ],
  exports: [IngestionWorkerService, ExtractionService],
})
export class ProcessingModule {}
```

Notice `useExisting: ExtractionService`: NestJS reuses the single `ExtractionService` singleton instance for both direct injection (in tests or controllers) and the `DOCUMENT_CONTENT_PROCESSOR` token.

---

## Step 5: End-to-End Integration Tests (Real PDF, UTF-8, Backoff Retries, and DLQ)

Create `test/extraction-pipeline.e2e.spec.ts`. This suite uploads real PDF and UTF-8 bytes into your local Moto S3 emulator (`127.0.0.1:59000`) and verifies the entire ingestion pipeline against PostgreSQL 17:

**Build `test/extraction-pipeline.e2e.spec.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 9 · test/extraction-pipeline.e2e.spec.ts.** Add this immediately after the preceding part in `test/extraction-pipeline.e2e.spec.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0586
// test/extraction-pipeline.e2e.spec.ts
import { randomUUID } from 'node:crypto';
import { CreateBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module.js';
import { DatabaseService } from '../src/database/database.service.js';
import { IngestionWorkerService } from '../src/processing/ingestion-worker.service.js';
import { TransientIngestionError } from '../src/processing/extraction.errors.js';

function createValidMinimalPdf(text: string): Buffer {
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const streamContent = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(streamContent, 'latin1')} >>\nstream\n${streamContent}endstream`,
  ];

```

**Check this part.** test/extraction-pipeline.e2e.spec.ts import { randomUUID } from 'node:crypto'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-pdf-extraction-pipeline-0586-practice-1" type="testing-challenge" title="Verify the failure boundary in extraction-pipeline.e2e.spec.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `test/extraction-pipeline.e2e.spec.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 9 · let body = '%PDF-1.4\n';.** Add this immediately after the preceding part in `test/extraction-pipeline.e2e.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0586
  let body = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefStart = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

describe('DocuFlow Milestone 6 (Part 2): Real PDF & Text Extraction, Retries, and DLQ', () => {
  let app: INestApplication;
  let db: DatabaseService;
  let worker: IngestionWorkerService;
  let s3: S3Client;
  const bucket = process.env.S3_BUCKET ?? 'docuflow-local';
  const workspaceId = `ws_extract_${randomUUID().slice(0, 8)}`;

```

**Check this part.** for (let i = 0; i < objects.length; i += 1) { offsets.push(Buffer.byteLength(body, 'latin1')); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 9 · beforeAll(async () => {.** Add this immediately after the preceding part in `test/extraction-pipeline.e2e.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0586
  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    s3 = new S3Client({
      region: process.env.AWS_REGION ?? 'us-east-1',
      endpoint: process.env.S3_ENDPOINT ?? 'http://127.0.0.1:59000',
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
      },
    });
    await s3.send(new CreateBucketCommand({ Bucket: bucket })).catch(() => undefined);

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();

    db = app.get(DatabaseService);
    worker = app.get(IngestionWorkerService);

    await db.query(`INSERT INTO workspaces (id, name) VALUES ($1, $2)`, [
      workspaceId,
      'Extraction Pipeline Workspace',
    ]);
  });

```

**Check this part.** process.env.NODE_ENV = 'test'; region: process.env.AWS_REGION ?? 'us-east-1', Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 9 · afterAll(async () => {.** Add this immediately after the preceding part in `test/extraction-pipeline.e2e.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0586
  afterAll(async () => {
    await db.query(`DELETE FROM workspaces WHERE id = $1`, [workspaceId]);
    await app.close();
  });

  async function uploadAndQueue(
    title: string,
    mimeType: 'application/pdf' | 'text/plain',
    bytes: Buffer,
  ): Promise<string> {
    const docId = `doc_${randomUUID().slice(0, 12)}`;
    const objectKey = `workspaces/${workspaceId}/${docId}`;
    await s3.send(
      new PutObjectCommand({ Bucket: bucket, Key: objectKey, Body: bytes, ContentType: mimeType }),
    );
    await db.query(
      `INSERT INTO documents (id, workspace_id, title, mime_type, status, object_key, byte_size, next_run_at)
       VALUES ($1, $2, $3, $4, 'QUEUED', $5, $6, now())`,
      [docId, workspaceId, title, mimeType, objectKey, bytes.length],
    );
    return docId;
  }

  it('extracts real PDF text and page_count from S3 and marks document INDEXED', async () => {
    const pdfBytes = createValidMinimalPdf('Quarterly Lantern Revenue Summary');
    const docId = await uploadAndQueue('Q4 Financial PDF', 'application/pdf', pdfBytes);

    expect(await worker.processOne(docId)).toBe(true);

```

**Check this part.** await db.query(`DELETE FROM workspaces WHERE id = $1`, [workspaceId]); async function uploadAndQueue( Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 9 · const row = (.** Add this immediately after the preceding part in `test/extraction-pipeline.e2e.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0586
    const row = (
      await db.query(
        `SELECT status, attempts, page_count, extracted_text, last_error
         FROM documents WHERE id = $1`,
        [docId],
      )
    ).rows[0];

    expect(row.status).toBe('INDEXED');
    expect(row.attempts).toBe(1);
    expect(row.page_count).toBe(1);
    expect(row.extracted_text).toContain('Quarterly Lantern Revenue Summary');
    expect(row.last_error).toBeNull();
  });

  it('extracts strict UTF-8 plain text with normalized line endings', async () => {
    const txtBytes = Buffer.from('Line one\r\nLine   two\r\n\r\n\r\nLine three', 'utf8');
    const docId = await uploadAndQueue('Release Notes', 'text/plain', txtBytes);

    expect(await worker.processOne(docId)).toBe(true);

    const row = (
      await db.query(`SELECT status, page_count, extracted_text FROM documents WHERE id = $1`, [docId])
    ).rows[0];

    expect(row.status).toBe('INDEXED');
    expect(row.page_count).toBe(1);
    expect(row.extracted_text).toBe('Line one\nLine two\n\nLine three');
  });

```

**Check this part.** `SELECT status, attempts, page_count, extracted_text, last_error FROM documents WHERE id = $1`, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-pdf-extraction-pipeline-0586-practice-2" type="testing-challenge" title="Verify the failure boundary in extraction-pipeline.e2e.spec.ts"}
**Your task.** Review the resource and failure paths assembled so far in `test/extraction-pipeline.e2e.spec.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 6 of 9 · it('retries transient S3 failures with backoff and recovers on the next attempt', async () => {.** Add this immediately after the preceding part in `test/extraction-pipeline.e2e.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0586
  it('retries transient S3 failures with backoff and recovers on the next attempt', async () => {
    const txtBytes = Buffer.from('Recovered after transient outage', 'utf8');
    const docId = await uploadAndQueue('Flaky S3 Doc', 'text/plain', txtBytes);

    // Attempt 1 fails with a transient error
    await worker.processOne(docId, {
      async extract() {
        throw new TransientIngestionError('S3_503_SLOWDOWN', 'Simulated S3 503');
      },
    });

    const afterAttempt1 = (
      await db.query(
        `SELECT status, attempts, last_error, next_run_at > now() AS delayed
         FROM documents WHERE id = $1`,
        [docId],
      )
    ).rows[0];

    expect(afterAttempt1.status).toBe('QUEUED');
    expect(afterAttempt1.attempts).toBe(1);
    expect(afterAttempt1.delayed).toBe(true);
    expect(afterAttempt1.last_error).toContain('S3_503_SLOWDOWN');

    // Fast-forward next_run_at so attempt 2 runs immediately with real ExtractionService
    await db.query(`UPDATE documents SET next_run_at = now() WHERE id = $1`, [docId]);
    expect(await worker.processOne(docId)).toBe(true);

```

**Check this part.** it('retries transient S3 failures with backoff and recovers on the next attempt', async () => { const txtBytes = Buffer.from('Recovered after transient outage', 'utf8'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 7 of 9 · const afterAttempt2 = (.** Add this immediately after the preceding part in `test/extraction-pipeline.e2e.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0586
    const afterAttempt2 = (
      await db.query(`SELECT status, attempts, extracted_text FROM documents WHERE id = $1`, [docId])
    ).rows[0];

    expect(afterAttempt2.status).toBe('INDEXED');
    expect(afterAttempt2.attempts).toBe(2);
    expect(afterAttempt2.extracted_text).toBe('Recovered after transient outage');
  });

  it('routes permanent poison PDFs immediately to FAILED and dead_letter_jobs on attempt 1', async () => {
    const corruptedBytes = Buffer.from('%PDF-1.4\nGARBAGE_TRUNCATED_STREAM_NO_XREF', 'ascii');
    const docId = await uploadAndQueue('Poison Pill PDF', 'application/pdf', corruptedBytes);

    expect(await worker.processOne(docId)).toBe(true);

    const docRow = (
      await db.query(`SELECT status, attempts, last_error FROM documents WHERE id = $1`, [docId])
    ).rows[0];
    expect(docRow.status).toBe('FAILED');
    expect(docRow.attempts).toBe(1); // Did NOT waste attempts 2 and 3!
    expect(docRow.last_error).toContain('PDF_CORRUPTED');

```

**Check this part.** await db.query(`SELECT status, attempts, extracted_text FROM documents WHERE id = $1`, [docId]) expect(afterAttempt2.status).toBe('INDEXED'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 8 of 9 · const dlqRows = (.** Add this immediately after the preceding part in `test/extraction-pipeline.e2e.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0586
    const dlqRows = (
      await db.query(
        `SELECT document_id, workspace_id, attempts, error_code
         FROM dead_letter_jobs WHERE document_id = $1`,
        [docId],
      )
    ).rows;
    expect(dlqRows).toHaveLength(1);
    expect(dlqRows[0].workspace_id).toBe(workspaceId);
    expect(dlqRows[0].attempts).toBe(1);
    expect(dlqRows[0].error_code).toBe('PDF_CORRUPTED');
  });

  it('routes exhausted transient failures to dead_letter_jobs after attempt 3', async () => {
    const txtBytes = Buffer.from('Unreachable doc', 'utf8');
    const docId = await uploadAndQueue('Exhausted Transient Doc', 'text/plain', txtBytes);

    const alwaysTransient = {
      async extract() {
        throw new TransientIngestionError('S3_ETIMEDOUT', 'Socket timeout');
      },
    };

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await db.query(`UPDATE documents SET next_run_at = now() WHERE id = $1`, [docId]);
      await worker.processOne(docId, alwaysTransient);
    }

```

**Check this part.** `SELECT document_id, workspace_id, attempts, error_code FROM dead_letter_jobs WHERE document_id = $1`, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 9 of 9 · const docRow = (.** Add this immediately after the preceding part in `test/extraction-pipeline.e2e.spec.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-pdf-extraction-pipeline-0586
    const docRow = (
      await db.query(`SELECT status, attempts FROM documents WHERE id = $1`, [docId])
    ).rows[0];
    expect(docRow.status).toBe('FAILED');
    expect(docRow.attempts).toBe(3);

    const dlqRows = (
      await db.query(`SELECT attempts, error_code FROM dead_letter_jobs WHERE document_id = $1`, [
        docId,
      ])
    ).rows;
    expect(dlqRows).toHaveLength(1);
    expect(dlqRows[0].attempts).toBe(3);
    expect(dlqRows[0].error_code).toBe('S3_ETIMEDOUT');
  });
});
```

**Check this part.** await db.query(`SELECT status, attempts FROM documents WHERE id = $1`, [docId]) expect(docRow.status).toBe('FAILED'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-pdf-extraction-pipeline-0586" file="test/extraction-pipeline.e2e.spec.ts" title="Complete extraction-pipeline.e2e.spec.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// test/extraction-pipeline.e2e.spec.ts
import { randomUUID } from 'node:crypto';
import { CreateBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module.js';
import { DatabaseService } from '../src/database/database.service.js';
import { IngestionWorkerService } from '../src/processing/ingestion-worker.service.js';
import { TransientIngestionError } from '../src/processing/extraction.errors.js';

function createValidMinimalPdf(text: string): Buffer {
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const streamContent = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(streamContent, 'latin1')} >>\nstream\n${streamContent}endstream`,
  ];

  let body = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefStart = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

describe('DocuFlow Milestone 6 (Part 2): Real PDF & Text Extraction, Retries, and DLQ', () => {
  let app: INestApplication;
  let db: DatabaseService;
  let worker: IngestionWorkerService;
  let s3: S3Client;
  const bucket = process.env.S3_BUCKET ?? 'docuflow-local';
  const workspaceId = `ws_extract_${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    s3 = new S3Client({
      region: process.env.AWS_REGION ?? 'us-east-1',
      endpoint: process.env.S3_ENDPOINT ?? 'http://127.0.0.1:59000',
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
      },
    });
    await s3.send(new CreateBucketCommand({ Bucket: bucket })).catch(() => undefined);

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();

    db = app.get(DatabaseService);
    worker = app.get(IngestionWorkerService);

    await db.query(`INSERT INTO workspaces (id, name) VALUES ($1, $2)`, [
      workspaceId,
      'Extraction Pipeline Workspace',
    ]);
  });

  afterAll(async () => {
    await db.query(`DELETE FROM workspaces WHERE id = $1`, [workspaceId]);
    await app.close();
  });

  async function uploadAndQueue(
    title: string,
    mimeType: 'application/pdf' | 'text/plain',
    bytes: Buffer,
  ): Promise<string> {
    const docId = `doc_${randomUUID().slice(0, 12)}`;
    const objectKey = `workspaces/${workspaceId}/${docId}`;
    await s3.send(
      new PutObjectCommand({ Bucket: bucket, Key: objectKey, Body: bytes, ContentType: mimeType }),
    );
    await db.query(
      `INSERT INTO documents (id, workspace_id, title, mime_type, status, object_key, byte_size, next_run_at)
       VALUES ($1, $2, $3, $4, 'QUEUED', $5, $6, now())`,
      [docId, workspaceId, title, mimeType, objectKey, bytes.length],
    );
    return docId;
  }

  it('extracts real PDF text and page_count from S3 and marks document INDEXED', async () => {
    const pdfBytes = createValidMinimalPdf('Quarterly Lantern Revenue Summary');
    const docId = await uploadAndQueue('Q4 Financial PDF', 'application/pdf', pdfBytes);

    expect(await worker.processOne(docId)).toBe(true);

    const row = (
      await db.query(
        `SELECT status, attempts, page_count, extracted_text, last_error
         FROM documents WHERE id = $1`,
        [docId],
      )
    ).rows[0];

    expect(row.status).toBe('INDEXED');
    expect(row.attempts).toBe(1);
    expect(row.page_count).toBe(1);
    expect(row.extracted_text).toContain('Quarterly Lantern Revenue Summary');
    expect(row.last_error).toBeNull();
  });

  it('extracts strict UTF-8 plain text with normalized line endings', async () => {
    const txtBytes = Buffer.from('Line one\r\nLine   two\r\n\r\n\r\nLine three', 'utf8');
    const docId = await uploadAndQueue('Release Notes', 'text/plain', txtBytes);

    expect(await worker.processOne(docId)).toBe(true);

    const row = (
      await db.query(`SELECT status, page_count, extracted_text FROM documents WHERE id = $1`, [docId])
    ).rows[0];

    expect(row.status).toBe('INDEXED');
    expect(row.page_count).toBe(1);
    expect(row.extracted_text).toBe('Line one\nLine two\n\nLine three');
  });

  it('retries transient S3 failures with backoff and recovers on the next attempt', async () => {
    const txtBytes = Buffer.from('Recovered after transient outage', 'utf8');
    const docId = await uploadAndQueue('Flaky S3 Doc', 'text/plain', txtBytes);

    // Attempt 1 fails with a transient error
    await worker.processOne(docId, {
      async extract() {
        throw new TransientIngestionError('S3_503_SLOWDOWN', 'Simulated S3 503');
      },
    });

    const afterAttempt1 = (
      await db.query(
        `SELECT status, attempts, last_error, next_run_at > now() AS delayed
         FROM documents WHERE id = $1`,
        [docId],
      )
    ).rows[0];

    expect(afterAttempt1.status).toBe('QUEUED');
    expect(afterAttempt1.attempts).toBe(1);
    expect(afterAttempt1.delayed).toBe(true);
    expect(afterAttempt1.last_error).toContain('S3_503_SLOWDOWN');

    // Fast-forward next_run_at so attempt 2 runs immediately with real ExtractionService
    await db.query(`UPDATE documents SET next_run_at = now() WHERE id = $1`, [docId]);
    expect(await worker.processOne(docId)).toBe(true);

    const afterAttempt2 = (
      await db.query(`SELECT status, attempts, extracted_text FROM documents WHERE id = $1`, [docId])
    ).rows[0];

    expect(afterAttempt2.status).toBe('INDEXED');
    expect(afterAttempt2.attempts).toBe(2);
    expect(afterAttempt2.extracted_text).toBe('Recovered after transient outage');
  });

  it('routes permanent poison PDFs immediately to FAILED and dead_letter_jobs on attempt 1', async () => {
    const corruptedBytes = Buffer.from('%PDF-1.4\nGARBAGE_TRUNCATED_STREAM_NO_XREF', 'ascii');
    const docId = await uploadAndQueue('Poison Pill PDF', 'application/pdf', corruptedBytes);

    expect(await worker.processOne(docId)).toBe(true);

    const docRow = (
      await db.query(`SELECT status, attempts, last_error FROM documents WHERE id = $1`, [docId])
    ).rows[0];
    expect(docRow.status).toBe('FAILED');
    expect(docRow.attempts).toBe(1); // Did NOT waste attempts 2 and 3!
    expect(docRow.last_error).toContain('PDF_CORRUPTED');

    const dlqRows = (
      await db.query(
        `SELECT document_id, workspace_id, attempts, error_code
         FROM dead_letter_jobs WHERE document_id = $1`,
        [docId],
      )
    ).rows;
    expect(dlqRows).toHaveLength(1);
    expect(dlqRows[0].workspace_id).toBe(workspaceId);
    expect(dlqRows[0].attempts).toBe(1);
    expect(dlqRows[0].error_code).toBe('PDF_CORRUPTED');
  });

  it('routes exhausted transient failures to dead_letter_jobs after attempt 3', async () => {
    const txtBytes = Buffer.from('Unreachable doc', 'utf8');
    const docId = await uploadAndQueue('Exhausted Transient Doc', 'text/plain', txtBytes);

    const alwaysTransient = {
      async extract() {
        throw new TransientIngestionError('S3_ETIMEDOUT', 'Socket timeout');
      },
    };

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await db.query(`UPDATE documents SET next_run_at = now() WHERE id = $1`, [docId]);
      await worker.processOne(docId, alwaysTransient);
    }

    const docRow = (
      await db.query(`SELECT status, attempts FROM documents WHERE id = $1`, [docId])
    ).rows[0];
    expect(docRow.status).toBe('FAILED');
    expect(docRow.attempts).toBe(3);

    const dlqRows = (
      await db.query(`SELECT attempts, error_code FROM dead_letter_jobs WHERE document_id = $1`, [
        docId,
      ])
    ).rows;
    expect(dlqRows).toHaveLength(1);
    expect(dlqRows[0].attempts).toBe(3);
    expect(dlqRows[0].error_code).toBe('S3_ETIMEDOUT');
  });
});
```
::::
Run the test suite with PostgreSQL 17 and Moto S3 running:

```bash
docker compose up -d --wait db s3
export DATABASE_URL="postgres://postgres:localonly@127.0.0.1:56432/docuflow"
export S3_ENDPOINT="http://127.0.0.1:59000"
export S3_BUCKET="docuflow-local"
npx vitest run test/extraction-pipeline.e2e.spec.ts
```

Expected output:

```text
 ✓ test/extraction-pipeline.e2e.spec.ts (5 tests) 412ms
   ✓ DocuFlow Milestone 6 (Part 2): Real PDF & Text Extraction, Retries, and DLQ (5)
     ✓ extracts real PDF text and page_count from S3 and marks document INDEXED
     ✓ extracts strict UTF-8 plain text with normalized line endings
     ✓ retries transient S3 failures with backoff and recovers on the next attempt
     ✓ routes permanent poison PDFs immediately to FAILED and dead_letter_jobs on attempt 1
     ✓ routes exhausted transient failures to dead_letter_jobs after attempt 3

 Test Files  1 passed (1)
      Tests  5 passed (5)
```

---

## Troubleshooting and Debugging Guide

- **Error: `ENOENT: no such file or directory, open './test/data/05-versions-space.pdf'`**: You imported `'pdf-parse'` instead of `'pdf-parse/lib/pdf-parse.js'`. Update your import path and verify `src/types/pdf-parse.d.ts` is included in `tsconfig.json`.
- **S3 `ConnectionRefused` on `127.0.0.1:59000`**: Confirm the Moto S3 container is running (`docker compose ps`) and `S3_ENDPOINT=http://127.0.0.1:59000` is exported.
- **`invalid byte sequence for encoding "UTF8": 0x00` from PostgreSQL**: A PDF yielded a raw NUL byte that bypassed `normalizeText()`. Ensure `.replace(/\u0000/g, '')` runs before every `UPDATE documents SET extracted_text = ...`.

---

## Independent Implementation Challenges

1. **Admin DLQ Replay Endpoint**: Add an admin-only endpoint `POST /api/v1/workspaces/:workspaceId/dead-letter-jobs/:dlqId/replay` that atomically deletes (or marks replayed) the `dead_letter_jobs` row and resets the corresponding document to `status = 'QUEUED', attempts = 0, next_run_at = now(), last_error = NULL`—enforcing `workspace_id = $1` so one tenant can never replay another tenant's failed jobs.
2. **Offload `pdf-parse` to `node:worker_threads`**: Move the `pdfParse(bytes)` invocation inside `ExtractionService.extractPdf` into a dedicated `src/processing/pdf-parse.worker.ts` thread with `resourceLimits: { maxOldGenerationSizeMb: 128 }` and hard `worker.terminate()` on timeout so large PDFs cannot block DocuFlow's main event loop.

---

## Acceptance Criteria Checklist

- [ ] `ExtractionService` fetches bounded bytes (<= 10 MiB) from S3 and supports both `application/pdf` (via `pdf-parse/lib/pdf-parse.js`) and `text/plain` (strict UTF-8 + NUL rejection).
- [ ] Extracted text strips `\u0000`, normalizes whitespace, caps length at `2_000_000` characters, and records `page_count` accurately.
- [ ] Transient errors schedule retries using exponential backoff with Full Jitter (`computeRetryDelayMs`) up to 3 attempts.
- [ ] Permanent errors and exhausted transient errors atomically transition the document to `FAILED` and insert a diagnostic row into `dead_letter_jobs` inside one fenced PostgreSQL transaction.
- [ ] All 5 integration tests in `test/extraction-pipeline.e2e.spec.ts` pass.

---

## References and Further Reading

- [Node.js Documentation: `TextDecoder` (WHATWG Encoding Standard)](https://nodejs.org/api/util.html#class-utiltextdecoder)
- [AWS SDK for JavaScript v3: `GetObjectCommand`](https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/client/s3/command/GetObjectCommand/)
- [PostgreSQL Documentation: Character Sets & NUL Byte Restriction](https://www.postgresql.org/docs/current/multibyte.html)
