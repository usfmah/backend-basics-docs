## Where DocuFlow Stands and What We Are Building

After completing [DocuFlow Milestone 2: Workspace-Scoped Document CRUD and Validation](/lesson/docuflow-documents-crud), DocuFlow has a cleanly layered `DocumentsModule` supporting workspace-scoped CRUD, strict DTO validation, and global RFC 9457 Problem Details error handling.

However, our `GET /api/v1/workspaces/:workspaceId/documents` endpoint still hardcodes `{ limit: 20, offset: 0 }`, ignores query filters, emits no `ETag` or `Cache-Control` headers, has no `HEAD` handler, and is not retry-safe on `POST`.

In **Milestone 2 (Part 2)**, we complete DocuFlow's HTTP API contract by implementing:

1. **Strict query parameter parsing** for `status`, `limit` (`1..100`, default `20`), and `offset` (`0..100000`, default `0`) rejecting floats (`1.1`), negative values, non-numeric strings, and repeated query params.
2. **Strong SHA-256 `ETag` generation**, `Cache-Control: private, must-revalidate`, `HEAD /:documentId`, and `If-None-Match` -> **`304 Not Modified`** conditional revalidation on both collection and singleton reads.
3. **`Idempotency-Key` deduplication on `POST`** with SHA-256 request payload fingerprinting (exact `201` replay on identical retry; `409 Conflict` with `IDEMPOTENCY_CONFLICT` when reused with a different payload).
4. A **comprehensive Vitest + Supertest contract test suite** verifying every happy path, header, and malformed edge case.

---

## Conceptual Prerequisites and Request Flow

This lesson applies [API Versioning, Pagination, and Filtering Patterns](/lesson/versioning-pagination-filtering) and [Idempotency Keys, Conditional Requests, ETags, and API Contracts](/lesson/idempotency-etags-contracts).

```mermaid
flowchart TD
    GetReq["GET /documents?status=...&limit=...&offset=..."] --> QParse["Strict Query Parsers (status, limit, offset)"]
    QParse -->|Invalid query| E400["400 Problem Details"]
    QParse -->|Valid| SvcList["DocumentsService.listDocuments(...)"]
    SvcList --> Payload["Build { data, pagination } + SHA-256 ETag"]
    Payload --> Cond{"If-None-Match matches ETag?"}
    Cond -->|Yes| R304["304 Not Modified (ETag + Cache-Control, empty body)"]
    Cond -->|No| R200["200 OK (ETag + Cache-Control + JSON payload)"]
```

### Files Added or Modified

```text
docuflow/
├── src/documents/
│   ├── documents.http-utils.ts        (new: SHA-256 ETag, If-None-Match, strict query parsers)
│   ├── idempotency.store.ts           (new: workspace-scoped Idempotency-Key store with TTL)
│   ├── documents.controller.ts        (updated: pagination, filtering, ETags, HEAD, Idempotency-Key)
│   └── documents.module.ts            (updated: registers IdempotencyStore)
└── test/
    └── documents-contracts.e2e.test.ts (new: full pagination, ETag, HEAD, and idempotency contract tests)
```

No new npm packages are required—all cryptographic hashing uses Node.js 24's built-in `node:crypto` module.

---

## Step 1: Implement HTTP Utilities (ETags and Strict Query Parsers)

Create `src/documents/documents.http-utils.ts` containing pure, easily unit-testable functions for strong SHA-256 ETags, RFC 9110 `If-None-Match` matching, and strict query-string parsing:

**Assembly guide for `src/documents/documents.http-utils.ts`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Build a quoted validator from the serialized representation.**

```ts part=build-docuflow-pagination-etags-tests-src-documents-documents-http-utils-ts
// src/documents/documents.http-utils.ts
import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  DOCUMENT_STATUSES,
  type DocumentStatus,
} from './document.types.js';

const VALID_STATUSES = new Set<string>(DOCUMENT_STATUSES);

/**
 * Generates a strong quoted SHA-256 ETag (32 hex chars = 128 bits of entropy).
 */
export function makeStrongEtag(data: unknown): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(data))
    .digest('hex')
    .slice(0, 32);
  return `"${digest}"`;
}
```

Check that changing a visible field changes the tag. Stable field order matters. A tag is evidence of representation equality, never authorization.

**2 · Compare the supplied cache validators using weak semantics.**

```ts part=build-docuflow-pagination-etags-tests-src-documents-documents-http-utils-ts
/**
 * Evaluates RFC 9110 weak comparison for If-None-Match (handles "*", comma lists, and W/ prefixes).
 */
export function ifNoneMatchMatches(
  headerValue: string | string[] | undefined,
  currentEtag: string,
): boolean {
  if (headerValue === undefined) return false;
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;

  const stripWeak = (tag: string) => tag.trim().replace(/^W\//, '');
  const normalizedCurrent = stripWeak(currentEtag);

  return trimmed
    .split(',')
    .some((candidate) => stripWeak(candidate) === normalizedCurrent);
}
```

Try a wildcard, a list containing a weak match and an absent header. This splitting strategy assumes generated tags without embedded commas.

**3 · Convert an optional numeric query parameter without permissive coercion.**

```ts part=build-docuflow-pagination-etags-tests-src-documents-documents-http-utils-ts
/**
 * Strictly parses a non-negative integer query parameter.
 * Rejects floats ("1.1"), trailing chars ("10px"), negatives ("-1"), empty strings, and duplicate params.
 */
export function parseStrictIntegerQuery(
  raw: unknown,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) {
    throw new BadRequestException(
      `Query parameter "${name}" must be a base-10 integer between ${min} and ${max}`,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new BadRequestException(
      `Query parameter "${name}" must be between ${min} and ${max}`,
    );
  }
  return value;
}
```

Inspect how absent values differ from malformed ones. Verify that fractional input, negative numbers and out-of-range values cannot alter repository bounds.

::::exercise{id="build-docuflow-pagination-etags-tests-src-documents-documents-http-utils-ts-4" type="your-turn" title="Parse a single optional document status"}

Continue `src/documents/documents.http-utils.ts` at the current insertion point. Export parseStatusQuery(raw: unknown) returning DocumentStatus or undefined. Reject unexpected values with BadRequestException and enumerate the accepted choices.

:::hint
Only undefined means no filter. Reject an array even if it contains one allowed string.
:::

:::hint
Check typeof and VALID_STATUSES.has before narrowing to DocumentStatus.
:::

:::solution
```ts part=build-docuflow-pagination-etags-tests-src-documents-documents-http-utils-ts
/**
 * Validates the optional ?status=... query filter against the DocumentStatus whitelist.
 */
export function parseStatusQuery(raw: unknown): DocumentStatus | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !VALID_STATUSES.has(raw)) {
    throw new BadRequestException(
      `Invalid status "${String(raw)}". Expected one of: ${DOCUMENT_STATUSES.join(', ')}`,
    );
  }
  return raw as DocumentStatus;
}
```

Try a repeated status parameter and an unknown value. Both must fail with 400. A cast alone would accept them at runtime and turn invalid filters into misleading empty results.
:::
::::

**5 · Normalize a replay key before looking up stored state.**

```ts part=build-docuflow-pagination-etags-tests-src-documents-documents-http-utils-ts
/**
 * Validates an optional Idempotency-Key header value.
 */
export function parseIdempotencyKey(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new BadRequestException('Idempotency-Key header must be a single string');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 128) {
    throw new BadRequestException(
      'Idempotency-Key header must be between 1 and 128 characters',
    );
  }
  return trimmed;
}
```

A supplied empty key must fail rather than silently opting out of deduplication. Check length boundaries with a valid payload.

::::complete-implementation{id="build-docuflow-pagination-etags-tests-src-documents-documents-http-utils-ts" file="src/documents/documents.http-utils.ts" title="documents.http-utils.ts" assembled="true"}
```ts
// src/documents/documents.http-utils.ts
import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  DOCUMENT_STATUSES,
  type DocumentStatus,
} from './document.types.js';

const VALID_STATUSES = new Set<string>(DOCUMENT_STATUSES);

/**
 * Generates a strong quoted SHA-256 ETag (32 hex chars = 128 bits of entropy).
 */
export function makeStrongEtag(data: unknown): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(data))
    .digest('hex')
    .slice(0, 32);
  return `"${digest}"`;
}
/**
 * Evaluates RFC 9110 weak comparison for If-None-Match (handles "*", comma lists, and W/ prefixes).
 */
export function ifNoneMatchMatches(
  headerValue: string | string[] | undefined,
  currentEtag: string,
): boolean {
  if (headerValue === undefined) return false;
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;

  const stripWeak = (tag: string) => tag.trim().replace(/^W\//, '');
  const normalizedCurrent = stripWeak(currentEtag);

  return trimmed
    .split(',')
    .some((candidate) => stripWeak(candidate) === normalizedCurrent);
}
/**
 * Strictly parses a non-negative integer query parameter.
 * Rejects floats ("1.1"), trailing chars ("10px"), negatives ("-1"), empty strings, and duplicate params.
 */
export function parseStrictIntegerQuery(
  raw: unknown,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) {
    throw new BadRequestException(
      `Query parameter "${name}" must be a base-10 integer between ${min} and ${max}`,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new BadRequestException(
      `Query parameter "${name}" must be between ${min} and ${max}`,
    );
  }
  return value;
}
/**
 * Validates the optional ?status=... query filter against the DocumentStatus whitelist.
 */
export function parseStatusQuery(raw: unknown): DocumentStatus | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !VALID_STATUSES.has(raw)) {
    throw new BadRequestException(
      `Invalid status "${String(raw)}". Expected one of: ${DOCUMENT_STATUSES.join(', ')}`,
    );
  }
  return raw as DocumentStatus;
}
/**
 * Validates an optional Idempotency-Key header value.
 */
export function parseIdempotencyKey(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new BadRequestException('Idempotency-Key header must be a single string');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 128) {
    throw new BadRequestException(
      'Idempotency-Key header must be between 1 and 128 characters',
    );
  }
  return trimmed;
}
```
::::

Why 32 hex characters (128 bits) of SHA-256? By the birthday paradox, 128 bits of cryptographic digest requires on the order of $2^{64}$ distinct payloads before a collision becomes plausible—eliminating false `304 Not Modified` hits while keeping the HTTP header compact.

---

## Step 2: Implement Workspace-Scoped `IdempotencyStore`

Create `src/documents/idempotency.store.ts`. Notice four careful design choices:

1. **Tenant-scoped key**: Keys are stored as `${workspaceId}\0${idempotencyKey}` so Workspace A and Workspace B never collide even if two clients happen to pick the same key string.
2. **Canonical payload hashing**: We hash `{ title, mimeType }` (already validated and trimmed by `ValidationPipe`), so whitespace or JSON property-order differences on retry do not cause false `409` errors.
3. **Payload mismatch detection**: Reusing an existing key with a different canonical hash immediately throws `IdempotencyConflictError`, which `GlobalHttpExceptionFilter` translates to `409 Conflict` (`code: "IDEMPOTENCY_CONFLICT"`).
4. **TTL expiration**: Records expire automatically after 24 hours (configurable in the constructor for tests) so memory does not grow forever.

**Assembly guide for `src/documents/idempotency.store.ts`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Record enough response information to reproduce a creation and fingerprint the accepted input.**

```ts part=build-docuflow-pagination-etags-tests-src-documents-idempotency-store-ts
// src/documents/idempotency.store.ts
import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { IdempotencyConflictError } from '../common/errors/domain-errors.js';
import type { DocumentResponseDto } from './document.types.js';

export interface StoredIdempotentCreation {
  requestHash: string;
  location: string;
  etag: string;
  body: DocumentResponseDto;
  expiresAt: number;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class IdempotencyStore {
  private readonly entries = new Map<string, StoredIdempotentCreation>();

  computeCreateHash(payload: { title: string; mimeType: string }): string {
    const canonical = JSON.stringify({
      title: payload.title,
      mimeType: payload.mimeType,
    });
    return createHash('sha256').update(canonical).digest('hex');
  }
```

Two normalized payloads with the same key should yield the same fingerprint. Preserve the first response independently of later changes to the document.

**2 · Distinguish a miss, an expired entry and a conflicting reuse.**

```ts part=build-docuflow-pagination-etags-tests-src-documents-idempotency-store-ts
  lookup(
    workspaceId: string,
    key: string,
    requestHash: string,
  ): StoredIdempotentCreation | null {
    const compositeKey = this.compositeKey(workspaceId, key);
    const existing = this.entries.get(compositeKey);
    if (!existing) {
      return null;
    }
    if (Date.now() > existing.expiresAt) {
      this.entries.delete(compositeKey);
      return null;
    }
    if (existing.requestHash !== requestHash) {
      throw new IdempotencyConflictError();
    }
    return {
      ...existing,
      body: { ...existing.body },
    };
  }
```

Trace the expiry comparison before checking the request hash. Once the retention window has elapsed the client cannot assume a replay. Exercise both sides with a controlled clock.

**3 · Store the replay under a workspace-specific key.**

```ts part=build-docuflow-pagination-etags-tests-src-documents-idempotency-store-ts
  save(
    workspaceId: string,
    key: string,
    record: Omit<StoredIdempotentCreation, 'expiresAt'>,
    ttlMs = DEFAULT_TTL_MS,
  ): void {
    this.entries.set(this.compositeKey(workspaceId, key), {
      ...record,
      body: { ...record.body },
      expiresAt: Date.now() + ttlMs,
    });
  }

  private compositeKey(workspaceId: string, key: string): string {
    return `${workspaceId}\0${key}`;
  }
}
```

Inspect two identical client keys in different tenants. Lazy expiry only reclaims revisited entries. Production needs bounded cleanup and atomic reservation across concurrent writers.

::::complete-implementation{id="build-docuflow-pagination-etags-tests-src-documents-idempotency-store-ts" file="src/documents/idempotency.store.ts" title="idempotency.store.ts" assembled="true"}
```ts
// src/documents/idempotency.store.ts
import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { IdempotencyConflictError } from '../common/errors/domain-errors.js';
import type { DocumentResponseDto } from './document.types.js';

export interface StoredIdempotentCreation {
  requestHash: string;
  location: string;
  etag: string;
  body: DocumentResponseDto;
  expiresAt: number;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class IdempotencyStore {
  private readonly entries = new Map<string, StoredIdempotentCreation>();

  computeCreateHash(payload: { title: string; mimeType: string }): string {
    const canonical = JSON.stringify({
      title: payload.title,
      mimeType: payload.mimeType,
    });
    return createHash('sha256').update(canonical).digest('hex');
  }
  lookup(
    workspaceId: string,
    key: string,
    requestHash: string,
  ): StoredIdempotentCreation | null {
    const compositeKey = this.compositeKey(workspaceId, key);
    const existing = this.entries.get(compositeKey);
    if (!existing) {
      return null;
    }
    if (Date.now() > existing.expiresAt) {
      this.entries.delete(compositeKey);
      return null;
    }
    if (existing.requestHash !== requestHash) {
      throw new IdempotencyConflictError();
    }
    return {
      ...existing,
      body: { ...existing.body },
    };
  }
  save(
    workspaceId: string,
    key: string,
    record: Omit<StoredIdempotentCreation, 'expiresAt'>,
    ttlMs = DEFAULT_TTL_MS,
  ): void {
    this.entries.set(this.compositeKey(workspaceId, key), {
      ...record,
      body: { ...record.body },
      expiresAt: Date.now() + ttlMs,
    });
  }

  private compositeKey(workspaceId: string, key: string): string {
    return `${workspaceId}\0${key}`;
  }
}
```
::::

---

## Step 3: Upgrade `DocumentsController` and `DocumentsModule`

Replace `src/documents/documents.controller.ts` with the complete Milestone 2 controller. Notice how `@Head(':documentId')` is declared alongside `@Get(':documentId')`, returning identical `ETag` and `Cache-Control: private, must-revalidate` headers with zero response body, and how `GET /` and `GET /:documentId` both short-circuit to `304 Not Modified` when `If-None-Match` matches.

**Replace `src/documents/documents.controller.ts`.** This sequence includes the previous mutation routes. Keep the remaining files intact. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Replace the previous controller imports with the HTTP utilities and replay provider.**

```ts part=build-docuflow-pagination-etags-tests-src-documents-documents-controller-ts
// src/documents/documents.controller.ts
import {
  Body,
  Controller,
  Delete,
  Get,
  Head,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  ifNoneMatchMatches,
  makeStrongEtag,
  parseIdempotencyKey,
  parseStatusQuery,
  parseStrictIntegerQuery,
} from './documents.http-utils.js';
import { DocumentsService } from './documents.service.js';
import { CreateDocumentDto } from './dto/create-document.dto.js';
import { UpdateDocumentDto } from './dto/update-document.dto.js';
import { IdempotencyStore } from './idempotency.store.js';

const PRIVATE_REVALIDATE = 'private, must-revalidate';
```

Keep DTOs as runtime imports where Nest inspects parameter types. A missing provider registration will fail during application bootstrap. Complete the module update below before starting.

**2 · Collect route, request, response and idempotency inputs for creation.**

```ts part=build-docuflow-pagination-etags-tests-src-documents-documents-controller-ts
@Controller('api/v1/workspaces/:workspaceId/documents')
export class DocumentsController {
  constructor(
    private readonly documentsService: DocumentsService,
    private readonly idempotencyStore: IdempotencyStore,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createDocument(
    @Param('workspaceId') workspaceId: string,
    @Body() dto: CreateDocumentDto,
    @Headers('idempotency-key') rawIdempotencyKey: string | string[] | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const idempotencyKey = parseIdempotencyKey(rawIdempotencyKey);
    const requestHash = idempotencyKey
      ? this.idempotencyStore.computeCreateHash({
          title: dto.title,
          mimeType: dto.mimeType,
        })
      : undefined;
```

Compute a fingerprint only for requests participating in replay. The response handle uses passthrough so returning a DTO still lets Nest serialize it.

**3 · Return a previous outcome before creating another resource.**

```ts part=build-docuflow-pagination-etags-tests-src-documents-documents-controller-ts
    if (idempotencyKey && requestHash) {
      const replayed = this.idempotencyStore.lookup(
        workspaceId,
        idempotencyKey,
        requestHash,
      );
      if (replayed) {
        res.setHeader('Location', replayed.location);
        res.setHeader('ETag', replayed.etag);
        res.setHeader('Cache-Control', PRIVATE_REVALIDATE);
        return replayed.body;
      }
    }
```

A replay must reproduce the prior location and validator. A different hash for the same key is a conflict. Confirm the early return bypasses createDocument.

**4 · Record the first successful result before sending it.**

```ts part=build-docuflow-pagination-etags-tests-src-documents-documents-controller-ts
    const created = await this.documentsService.createDocument(workspaceId, dto);
    const location = `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/documents/${created.id}`;
    const etag = makeStrongEtag(created);

    if (idempotencyKey && requestHash) {
      this.idempotencyStore.save(workspaceId, idempotencyKey, {
        requestHash,
        location,
        etag,
        body: created,
      });
    }

    res.setHeader('Location', location);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', PRIVATE_REVALIDATE);
    return created;
  }
```

Compare both sets of headers. An asynchronous gap between lookup and save permits two concurrent misses. Sequential retries are covered here. Database uniqueness will address stronger guarantees.

**5 · Validate query inputs and build a page before evaluating its validator.**

```ts part=build-docuflow-pagination-etags-tests-src-documents-documents-controller-ts
  @Get()
  async listDocuments(
    @Param('workspaceId') workspaceId: string,
    @Query('status') rawStatus: unknown,
    @Query('limit') rawLimit: unknown,
    @Query('offset') rawOffset: unknown,
    @Headers('if-none-match') ifNoneMatch: string | string[] | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const status = parseStatusQuery(rawStatus);
    const limit = parseStrictIntegerQuery(rawLimit, 'limit', 20, 1, 100);
    const offset = parseStrictIntegerQuery(rawOffset, 'offset', 0, 0, 100000);

    const { items, total } = await this.documentsService.listDocuments(
      workspaceId,
      { status, limit, offset },
    );

    const payload = {
      data: items,
      pagination: {
        total,
        limit,
        offset,
        hasMore: offset + items.length < total,
      },
    };
```

Page metadata is part of the response. Compare two different offsets and verify that the tag describes each entire payload.

**6 · Set revalidation headers on both the normal response and the 304 path.**

```ts part=build-docuflow-pagination-etags-tests-src-documents-documents-controller-ts
    const etag = makeStrongEtag(payload);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', PRIVATE_REVALIDATE);

    if (ifNoneMatchMatches(ifNoneMatch, etag)) {
      res.status(HttpStatus.NOT_MODIFIED);
      return;
    }

    return payload;
  }
```

A cache can reuse bytes on a match. Ensure the 304 branch stops before serializing the page. Check the private directive on both responses.

**7 · Serve metadata for a single resource without sending a body.**

```ts part=build-docuflow-pagination-etags-tests-src-documents-documents-controller-ts
  @Head(':documentId')
  async headDocument(
    @Param('workspaceId') workspaceId: string,
    @Param('documentId') documentId: string,
    @Headers('if-none-match') ifNoneMatch: string | string[] | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    const document = await this.documentsService.getDocument(
      workspaceId,
      documentId,
    );
    const etag = makeStrongEtag(document);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', PRIVATE_REVALIDATE);

    if (ifNoneMatchMatches(ifNoneMatch, etag)) {
      res.status(HttpStatus.NOT_MODIFIED);
    }
  }
```

Use the same projection as GET when computing a tag. Compare HEAD with the following GET for the same ID. Verify both statuses when the validator is stale.

**8 · Revalidate member reads after checking workspace access.**

```ts part=build-docuflow-pagination-etags-tests-src-documents-documents-controller-ts
  @Get(':documentId')
  async getDocument(
    @Param('workspaceId') workspaceId: string,
    @Param('documentId') documentId: string,
    @Headers('if-none-match') ifNoneMatch: string | string[] | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const document = await this.documentsService.getDocument(
      workspaceId,
      documentId,
    );
    const etag = makeStrongEtag(document);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', PRIVATE_REVALIDATE);

    if (ifNoneMatchMatches(ifNoneMatch, etag)) {
      res.status(HttpStatus.NOT_MODIFIED);
      return;
    }

    return document;
  }
```

Performing the scoped lookup first prevents cached metadata from exposing another tenant’s record. Test another workspace with a known good validator.

**9 · Retain mutations when replacing the old controller.**

```ts part=build-docuflow-pagination-etags-tests-src-documents-documents-controller-ts
  @Patch(':documentId')
  async updateDocument(
    @Param('workspaceId') workspaceId: string,
    @Param('documentId') documentId: string,
    @Body() dto: UpdateDocumentDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const updated = await this.documentsService.updateDocument(
      workspaceId,
      documentId,
      dto,
    );
    res.setHeader('ETag', makeStrongEtag(updated));
    res.setHeader('Cache-Control', PRIVATE_REVALIDATE);
    return updated;
  }

  @Delete(':documentId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteDocument(
    @Param('workspaceId') workspaceId: string,
    @Param('documentId') documentId: string,
  ): Promise<void> {
    await this.documentsService.deleteDocument(workspaceId, documentId);
  }
}
```

A PATCH changes the representation, so the next conditional read with the old tag must return the new bytes. A successful DELETE still returns no body.

::::complete-implementation{id="build-docuflow-pagination-etags-tests-src-documents-documents-controller-ts" file="src/documents/documents.controller.ts" title="documents.controller.ts" assembled="true"}
```ts
// src/documents/documents.controller.ts
import {
  Body,
  Controller,
  Delete,
  Get,
  Head,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  ifNoneMatchMatches,
  makeStrongEtag,
  parseIdempotencyKey,
  parseStatusQuery,
  parseStrictIntegerQuery,
} from './documents.http-utils.js';
import { DocumentsService } from './documents.service.js';
import { CreateDocumentDto } from './dto/create-document.dto.js';
import { UpdateDocumentDto } from './dto/update-document.dto.js';
import { IdempotencyStore } from './idempotency.store.js';

const PRIVATE_REVALIDATE = 'private, must-revalidate';
@Controller('api/v1/workspaces/:workspaceId/documents')
export class DocumentsController {
  constructor(
    private readonly documentsService: DocumentsService,
    private readonly idempotencyStore: IdempotencyStore,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createDocument(
    @Param('workspaceId') workspaceId: string,
    @Body() dto: CreateDocumentDto,
    @Headers('idempotency-key') rawIdempotencyKey: string | string[] | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const idempotencyKey = parseIdempotencyKey(rawIdempotencyKey);
    const requestHash = idempotencyKey
      ? this.idempotencyStore.computeCreateHash({
          title: dto.title,
          mimeType: dto.mimeType,
        })
      : undefined;
    if (idempotencyKey && requestHash) {
      const replayed = this.idempotencyStore.lookup(
        workspaceId,
        idempotencyKey,
        requestHash,
      );
      if (replayed) {
        res.setHeader('Location', replayed.location);
        res.setHeader('ETag', replayed.etag);
        res.setHeader('Cache-Control', PRIVATE_REVALIDATE);
        return replayed.body;
      }
    }
    const created = await this.documentsService.createDocument(workspaceId, dto);
    const location = `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/documents/${created.id}`;
    const etag = makeStrongEtag(created);

    if (idempotencyKey && requestHash) {
      this.idempotencyStore.save(workspaceId, idempotencyKey, {
        requestHash,
        location,
        etag,
        body: created,
      });
    }

    res.setHeader('Location', location);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', PRIVATE_REVALIDATE);
    return created;
  }
  @Get()
  async listDocuments(
    @Param('workspaceId') workspaceId: string,
    @Query('status') rawStatus: unknown,
    @Query('limit') rawLimit: unknown,
    @Query('offset') rawOffset: unknown,
    @Headers('if-none-match') ifNoneMatch: string | string[] | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const status = parseStatusQuery(rawStatus);
    const limit = parseStrictIntegerQuery(rawLimit, 'limit', 20, 1, 100);
    const offset = parseStrictIntegerQuery(rawOffset, 'offset', 0, 0, 100000);

    const { items, total } = await this.documentsService.listDocuments(
      workspaceId,
      { status, limit, offset },
    );

    const payload = {
      data: items,
      pagination: {
        total,
        limit,
        offset,
        hasMore: offset + items.length < total,
      },
    };
    const etag = makeStrongEtag(payload);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', PRIVATE_REVALIDATE);

    if (ifNoneMatchMatches(ifNoneMatch, etag)) {
      res.status(HttpStatus.NOT_MODIFIED);
      return;
    }

    return payload;
  }
  @Head(':documentId')
  async headDocument(
    @Param('workspaceId') workspaceId: string,
    @Param('documentId') documentId: string,
    @Headers('if-none-match') ifNoneMatch: string | string[] | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    const document = await this.documentsService.getDocument(
      workspaceId,
      documentId,
    );
    const etag = makeStrongEtag(document);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', PRIVATE_REVALIDATE);

    if (ifNoneMatchMatches(ifNoneMatch, etag)) {
      res.status(HttpStatus.NOT_MODIFIED);
    }
  }
  @Get(':documentId')
  async getDocument(
    @Param('workspaceId') workspaceId: string,
    @Param('documentId') documentId: string,
    @Headers('if-none-match') ifNoneMatch: string | string[] | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const document = await this.documentsService.getDocument(
      workspaceId,
      documentId,
    );
    const etag = makeStrongEtag(document);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', PRIVATE_REVALIDATE);

    if (ifNoneMatchMatches(ifNoneMatch, etag)) {
      res.status(HttpStatus.NOT_MODIFIED);
      return;
    }

    return document;
  }
  @Patch(':documentId')
  async updateDocument(
    @Param('workspaceId') workspaceId: string,
    @Param('documentId') documentId: string,
    @Body() dto: UpdateDocumentDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const updated = await this.documentsService.updateDocument(
      workspaceId,
      documentId,
      dto,
    );
    res.setHeader('ETag', makeStrongEtag(updated));
    res.setHeader('Cache-Control', PRIVATE_REVALIDATE);
    return updated;
  }

  @Delete(':documentId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteDocument(
    @Param('workspaceId') workspaceId: string,
    @Param('documentId') documentId: string,
  ): Promise<void> {
    await this.documentsService.deleteDocument(workspaceId, documentId);
  }
}
```
::::

Register `IdempotencyStore` in `src/documents/documents.module.ts`:

```ts
// src/documents/documents.module.ts
import { Module } from '@nestjs/common';
import { DocumentsController } from './documents.controller.js';
import { DOCUMENTS_REPOSITORY } from './documents.repository.js';
import { DocumentsService } from './documents.service.js';
import { IdempotencyStore } from './idempotency.store.js';
import { InMemoryDocumentsRepository } from './in-memory-documents.repository.js';

@Module({
  controllers: [DocumentsController],
  providers: [
    DocumentsService,
    IdempotencyStore,
    {
      provide: DOCUMENTS_REPOSITORY,
      useClass: InMemoryDocumentsRepository,
    },
  ],
  exports: [DocumentsService],
})
export class DocumentsModule {}
```

Notice the ordering inside `DocumentsController`: `@Head(':documentId')` is registered **above** `@Get(':documentId')`! In Express, registering a `GET` route automatically registers an implicit `HEAD` handler for the same path unless an explicit `HEAD` route is registered first. Putting `@Head(':documentId')` above `@Get(':documentId')` guarantees our dedicated `headDocument` method executes cleanly.

---

## Step 4: Verify Live Behavior with `curl`

Start the server (`npm run dev`) and exercise pagination, `ETag`/`304`, `HEAD`, and `Idempotency-Key` from a second terminal:

```bash
# 1. Create with Idempotency-Key (repeat twice -> identical ID and 201 both times)
curl -i -X POST http://127.0.0.1:3000/api/v1/workspaces/ws_alpha/documents \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: req-1001" \
  -d '{"title":"API Contract","mimeType":"text/plain"}'

curl -i -X POST http://127.0.0.1:3000/api/v1/workspaces/ws_alpha/documents \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: req-1001" \
  -d '{"title":"API Contract","mimeType":"text/plain"}'

# 2. Fetch collection and note the quoted ETag header
curl -i "http://127.0.0.1:3000/api/v1/workspaces/ws_alpha/documents?status=PENDING_UPLOAD&limit=10&offset=0"

# 3. Revalidate with If-None-Match (substitute the ETag from step 2) -> 304 Not Modified
curl -i "http://127.0.0.1:3000/api/v1/workspaces/ws_alpha/documents?status=PENDING_UPLOAD&limit=10&offset=0" \
  -H 'If-None-Match: "<paste-etag-here>"'

# 4. Malformed float limit -> 400 Problem Details
curl -i "http://127.0.0.1:3000/api/v1/workspaces/ws_alpha/documents?limit=1.1"
```

---

## Step 5: Comprehensive Contract Test Suite

Create `test/documents-contracts.e2e.test.ts` covering pagination bounds, malformed queries, status filtering, SHA-256 `ETag` + `304` revalidation, `HEAD`, and `Idempotency-Key` replay & conflict:

**Assembly guide for `test/documents-contracts.e2e.test.ts`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Create a fresh module graph per contract case.**

```ts part=build-docuflow-pagination-etags-tests-test-documents-contracts-e2e-test-ts
// test/documents-contracts.e2e.test.ts
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../dist/app.module.js';
import { configureApp } from '../dist/app.setup.js';

describe('Documents API — Pagination, Filtering, ETags, and Idempotency Contracts', () => {
  let app: INestApplication;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });
```

A fresh store isolates replay keys between cases. Requests within a case must share the same instance or the retry assertions become meaningless.

**2 · Seed more records than fit on one page and check both ends of the result set.**

```ts part=build-docuflow-pagination-etags-tests-test-documents-contracts-e2e-test-ts
  it('paginates deterministically and validates limit, offset, and status query params', async () => {
    const server = app.getHttpServer();

    for (let i = 1; i <= 5; i++) {
      await request(server)
        .post('/api/v1/workspaces/ws_alpha/documents')
        .send({ title: `Doc ${i}`, mimeType: 'text/plain' })
        .expect(201);
    }

    // Page 1: limit=2, offset=0
    const page1 = await request(server)
      .get('/api/v1/workspaces/ws_alpha/documents?limit=2&offset=0')
      .expect(200);
    expect(page1.body.data).toHaveLength(2);
    expect(page1.body.pagination).toEqual({
      total: 5,
      limit: 2,
      offset: 0,
      hasMore: true,
    });

    // Page 3 (final partial page): limit=2, offset=4
    const page3 = await request(server)
      .get('/api/v1/workspaces/ws_alpha/documents?limit=2&offset=4')
      .expect(200);
    expect(page3.body.data).toHaveLength(1);
    expect(page3.body.pagination).toEqual({
      total: 5,
      limit: 2,
      offset: 4,
      hasMore: false,
    });
```

The final page can be short while total remains constant. Confirm adjacent pages contain distinct identifiers and a stable order.

**3 · Compare a valid empty filter result with malformed query input.**

```ts part=build-docuflow-pagination-etags-tests-test-documents-contracts-e2e-test-ts
    // Status filter: PENDING_UPLOAD returns 5, INDEXED returns 0
    const pendingRes = await request(server)
      .get('/api/v1/workspaces/ws_alpha/documents?status=PENDING_UPLOAD')
      .expect(200);
    expect(pendingRes.body.pagination.total).toBe(5);

    const indexedRes = await request(server)
      .get('/api/v1/workspaces/ws_alpha/documents?status=INDEXED')
      .expect(200);
    expect(indexedRes.body.data).toEqual([]);
    expect(indexedRes.body.pagination.total).toBe(0);

    // Malformed query parameters must all fail with 400 Problem Details
    const badQueries = [
      'limit=1.1',
      'limit=0',
      'limit=101',
      'limit=10px',
      'limit=',
      'limit=10&limit=20',
      'offset=-1',
      'offset=NaN',
      'offset=100001',
      'status=UNKNOWN_STATE',
      'status=pending_upload',
    ];

    for (const qs of badQueries) {
      const res = await request(server)
        .get(`/api/v1/workspaces/ws_alpha/documents?${qs}`)
        .expect(400);
      expect(res.headers['content-type']).toContain('application/problem+json');
    }
  });
```

An empty page can legitimately return 200. Invalid syntax must produce a client error instead. Verify every malformed query actually runs through the loop.

**4 · Capture a collection tag and submit it unchanged.**

```ts part=build-docuflow-pagination-etags-tests-test-documents-contracts-e2e-test-ts
  it('supports strong SHA-256 ETags, HEAD, and If-None-Match 304 revalidation', async () => {
    const server = app.getHttpServer();

    const created = await request(server)
      .post('/api/v1/workspaces/ws_alpha/documents')
      .send({ title: 'Cacheable Spec', mimeType: 'application/pdf' })
      .expect(201);

    const docId = created.body.id;

    // 1. Collection GET returns strong quoted ETag and private Cache-Control
    const list1 = await request(server)
      .get('/api/v1/workspaces/ws_alpha/documents')
      .expect(200);
    const listEtag = list1.headers.etag;
    expect(listEtag).toMatch(/^"[a-f0-9]{32}"$/);
    expect(list1.headers['cache-control']).toBe('private, must-revalidate');

    // 2. Collection GET with matching If-None-Match -> 304 Not Modified, empty body
    const list304 = await request(server)
      .get('/api/v1/workspaces/ws_alpha/documents')
      .set('If-None-Match', listEtag)
      .expect(304);
    expect(list304.text).toBe('');
    expect(list304.headers.etag).toBe(listEtag);
```

Inspect both ETag and body. A 304 carrying data violates the contract even if the status assertion succeeds. Keep this comparison separate from document tags.

**5 · Compare HEAD and GET validators before and after mutation.**

```ts part=build-docuflow-pagination-etags-tests-test-documents-contracts-e2e-test-ts
    // 3. HEAD singleton returns matching strong ETag and empty body
    const docGet = await request(server)
      .get(`/api/v1/workspaces/ws_alpha/documents/${docId}`)
      .expect(200);
    const docEtag = docGet.headers.etag;
    expect(docEtag).toMatch(/^"[a-f0-9]{32}"$/);

    const docHead = await request(server)
      .head(`/api/v1/workspaces/ws_alpha/documents/${docId}`)
      .expect(200);
    expect(docHead.headers.etag).toBe(docEtag);
    expect(docHead.headers['cache-control']).toBe('private, must-revalidate');
    expect(docHead.text).toBeUndefined();

    // 4. Singleton If-None-Match -> 304 Not Modified
    await request(server)
      .get(`/api/v1/workspaces/ws_alpha/documents/${docId}`)
      .set('If-None-Match', docEtag)
      .expect(304);

    // 5. Mutating document via PATCH invalidates old ETag (returns 200 with fresh ETag)
    const patched = await request(server)
      .patch(`/api/v1/workspaces/ws_alpha/documents/${docId}`)
      .send({ title: 'Cacheable Spec v2' })
      .expect(200);
    expect(patched.headers.etag).not.toBe(docEtag);

    const docAfterMutation = await request(server)
      .get(`/api/v1/workspaces/ws_alpha/documents/${docId}`)
      .set('If-None-Match', docEtag)
      .expect(200);
    expect(docAfterMutation.body.title).toBe('Cacheable Spec v2');
    expect(docAfterMutation.headers.etag).toBe(patched.headers.etag);
  });
```

The initial representation should agree across methods. A new title invalidates the old validator. Confirm the new response contains the update instead of merely checking a changed hash.

**6 · Replay a successful request and inspect the collection.**

```ts part=build-docuflow-pagination-etags-tests-test-documents-contracts-e2e-test-ts
  it('replays identical POST requests with Idempotency-Key and rejects mismatched payloads with 409', async () => {
    const server = app.getHttpServer();
    const key = '550e8400-e29b-41d4-a716-446655440000';

    // 1. First POST creates document
    const first = await request(server)
      .post('/api/v1/workspaces/ws_alpha/documents')
      .set('Idempotency-Key', key)
      .send({ title: 'Retry Safe Doc', mimeType: 'application/pdf' })
      .expect(201);

    // 2. Identical retry (even with extra whitespace around title) replays exact same 201 response
    const replay = await request(server)
      .post('/api/v1/workspaces/ws_alpha/documents')
      .set('Idempotency-Key', key)
      .send({ title: '  Retry Safe Doc  ', mimeType: 'application/pdf' })
      .expect(201);

    expect(replay.body).toEqual(first.body);
    expect(replay.headers.location).toBe(first.headers.location);
    expect(replay.headers.etag).toBe(first.headers.etag);

    // Verify only 1 document exists in the workspace
    const list = await request(server)
      .get('/api/v1/workspaces/ws_alpha/documents')
      .expect(200);
    expect(list.body.pagination.total).toBe(1);
```

A matching response could hide two stored resources. The list assertion rules out this sequential duplicate. Check that identity and location survive the replay too.

::::exercise{id="build-docuflow-pagination-etags-tests-test-documents-contracts-e2e-test-ts-7" type="testing-challenge" title="Prove the scope of a replay conflict"}

Continue `test/documents-contracts.e2e.test.ts` at the current insertion point. POST a different text/plain document using key under ws_alpha. Assert a 409 problem with code IDEMPOTENCY_CONFLICT. Repeat under ws_beta expecting a new identity and 201.

:::hint
Use the same title and MIME for both new requests. Change only the workspace.
:::

:::hint
Inspect content-type on the conflict and compare the second ID with first.body.id.
:::

:::solution
```ts part=build-docuflow-pagination-etags-tests-test-documents-contracts-e2e-test-ts
    // 3. Reusing the same Idempotency-Key with a DIFFERENT payload -> 409 IDEMPOTENCY_CONFLICT
    const conflict = await request(server)
      .post('/api/v1/workspaces/ws_alpha/documents')
      .set('Idempotency-Key', key)
      .send({ title: 'Different Payload', mimeType: 'text/plain' })
      .expect(409);
    expect(conflict.headers['content-type']).toContain('application/problem+json');
    expect(conflict.body.code).toBe('IDEMPOTENCY_CONFLICT');

    // 4. Same Idempotency-Key in a DIFFERENT workspace is isolated and succeeds
    const otherWorkspace = await request(server)
      .post('/api/v1/workspaces/ws_beta/documents')
      .set('Idempotency-Key', key)
      .send({ title: 'Different Payload', mimeType: 'text/plain' })
      .expect(201);
    expect(otherWorkspace.body.workspaceId).toBe('ws_beta');
    expect(otherWorkspace.body.id).not.toBe(first.body.id);
```

Run npm test. Removing workspace from the composite key should make the second request collide. Restore it. The test establishes tenant scoping while leaving simultaneous first requests for the concurrency milestone.
:::
::::

**8 · Treat an empty header as an explicit contract violation.**

```ts part=build-docuflow-pagination-etags-tests-test-documents-contracts-e2e-test-ts
    // 5. Empty Idempotency-Key header is rejected with 400
    await request(server)
      .post('/api/v1/workspaces/ws_alpha/documents')
      .set('Idempotency-Key', '   ')
      .send({ title: 'Another Doc', mimeType: 'text/plain' })
      .expect(400);
  });
});
```

An empty key shared by unrelated clients would cause accidental collisions. Verify a 400 before concluding the suite. Run all earlier CRUD cases too.

::::complete-implementation{id="build-docuflow-pagination-etags-tests-test-documents-contracts-e2e-test-ts" file="test/documents-contracts.e2e.test.ts" title="documents-contracts.e2e.test.ts" assembled="true"}
```ts
// test/documents-contracts.e2e.test.ts
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../dist/app.module.js';
import { configureApp } from '../dist/app.setup.js';

describe('Documents API — Pagination, Filtering, ETags, and Idempotency Contracts', () => {
  let app: INestApplication;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });
  it('paginates deterministically and validates limit, offset, and status query params', async () => {
    const server = app.getHttpServer();

    for (let i = 1; i <= 5; i++) {
      await request(server)
        .post('/api/v1/workspaces/ws_alpha/documents')
        .send({ title: `Doc ${i}`, mimeType: 'text/plain' })
        .expect(201);
    }

    // Page 1: limit=2, offset=0
    const page1 = await request(server)
      .get('/api/v1/workspaces/ws_alpha/documents?limit=2&offset=0')
      .expect(200);
    expect(page1.body.data).toHaveLength(2);
    expect(page1.body.pagination).toEqual({
      total: 5,
      limit: 2,
      offset: 0,
      hasMore: true,
    });

    // Page 3 (final partial page): limit=2, offset=4
    const page3 = await request(server)
      .get('/api/v1/workspaces/ws_alpha/documents?limit=2&offset=4')
      .expect(200);
    expect(page3.body.data).toHaveLength(1);
    expect(page3.body.pagination).toEqual({
      total: 5,
      limit: 2,
      offset: 4,
      hasMore: false,
    });
    // Status filter: PENDING_UPLOAD returns 5, INDEXED returns 0
    const pendingRes = await request(server)
      .get('/api/v1/workspaces/ws_alpha/documents?status=PENDING_UPLOAD')
      .expect(200);
    expect(pendingRes.body.pagination.total).toBe(5);

    const indexedRes = await request(server)
      .get('/api/v1/workspaces/ws_alpha/documents?status=INDEXED')
      .expect(200);
    expect(indexedRes.body.data).toEqual([]);
    expect(indexedRes.body.pagination.total).toBe(0);

    // Malformed query parameters must all fail with 400 Problem Details
    const badQueries = [
      'limit=1.1',
      'limit=0',
      'limit=101',
      'limit=10px',
      'limit=',
      'limit=10&limit=20',
      'offset=-1',
      'offset=NaN',
      'offset=100001',
      'status=UNKNOWN_STATE',
      'status=pending_upload',
    ];

    for (const qs of badQueries) {
      const res = await request(server)
        .get(`/api/v1/workspaces/ws_alpha/documents?${qs}`)
        .expect(400);
      expect(res.headers['content-type']).toContain('application/problem+json');
    }
  });
  it('supports strong SHA-256 ETags, HEAD, and If-None-Match 304 revalidation', async () => {
    const server = app.getHttpServer();

    const created = await request(server)
      .post('/api/v1/workspaces/ws_alpha/documents')
      .send({ title: 'Cacheable Spec', mimeType: 'application/pdf' })
      .expect(201);

    const docId = created.body.id;

    // 1. Collection GET returns strong quoted ETag and private Cache-Control
    const list1 = await request(server)
      .get('/api/v1/workspaces/ws_alpha/documents')
      .expect(200);
    const listEtag = list1.headers.etag;
    expect(listEtag).toMatch(/^"[a-f0-9]{32}"$/);
    expect(list1.headers['cache-control']).toBe('private, must-revalidate');

    // 2. Collection GET with matching If-None-Match -> 304 Not Modified, empty body
    const list304 = await request(server)
      .get('/api/v1/workspaces/ws_alpha/documents')
      .set('If-None-Match', listEtag)
      .expect(304);
    expect(list304.text).toBe('');
    expect(list304.headers.etag).toBe(listEtag);
    // 3. HEAD singleton returns matching strong ETag and empty body
    const docGet = await request(server)
      .get(`/api/v1/workspaces/ws_alpha/documents/${docId}`)
      .expect(200);
    const docEtag = docGet.headers.etag;
    expect(docEtag).toMatch(/^"[a-f0-9]{32}"$/);

    const docHead = await request(server)
      .head(`/api/v1/workspaces/ws_alpha/documents/${docId}`)
      .expect(200);
    expect(docHead.headers.etag).toBe(docEtag);
    expect(docHead.headers['cache-control']).toBe('private, must-revalidate');
    expect(docHead.text).toBeUndefined();

    // 4. Singleton If-None-Match -> 304 Not Modified
    await request(server)
      .get(`/api/v1/workspaces/ws_alpha/documents/${docId}`)
      .set('If-None-Match', docEtag)
      .expect(304);

    // 5. Mutating document via PATCH invalidates old ETag (returns 200 with fresh ETag)
    const patched = await request(server)
      .patch(`/api/v1/workspaces/ws_alpha/documents/${docId}`)
      .send({ title: 'Cacheable Spec v2' })
      .expect(200);
    expect(patched.headers.etag).not.toBe(docEtag);

    const docAfterMutation = await request(server)
      .get(`/api/v1/workspaces/ws_alpha/documents/${docId}`)
      .set('If-None-Match', docEtag)
      .expect(200);
    expect(docAfterMutation.body.title).toBe('Cacheable Spec v2');
    expect(docAfterMutation.headers.etag).toBe(patched.headers.etag);
  });
  it('replays identical POST requests with Idempotency-Key and rejects mismatched payloads with 409', async () => {
    const server = app.getHttpServer();
    const key = '550e8400-e29b-41d4-a716-446655440000';

    // 1. First POST creates document
    const first = await request(server)
      .post('/api/v1/workspaces/ws_alpha/documents')
      .set('Idempotency-Key', key)
      .send({ title: 'Retry Safe Doc', mimeType: 'application/pdf' })
      .expect(201);

    // 2. Identical retry (even with extra whitespace around title) replays exact same 201 response
    const replay = await request(server)
      .post('/api/v1/workspaces/ws_alpha/documents')
      .set('Idempotency-Key', key)
      .send({ title: '  Retry Safe Doc  ', mimeType: 'application/pdf' })
      .expect(201);

    expect(replay.body).toEqual(first.body);
    expect(replay.headers.location).toBe(first.headers.location);
    expect(replay.headers.etag).toBe(first.headers.etag);

    // Verify only 1 document exists in the workspace
    const list = await request(server)
      .get('/api/v1/workspaces/ws_alpha/documents')
      .expect(200);
    expect(list.body.pagination.total).toBe(1);
    // 3. Reusing the same Idempotency-Key with a DIFFERENT payload -> 409 IDEMPOTENCY_CONFLICT
    const conflict = await request(server)
      .post('/api/v1/workspaces/ws_alpha/documents')
      .set('Idempotency-Key', key)
      .send({ title: 'Different Payload', mimeType: 'text/plain' })
      .expect(409);
    expect(conflict.headers['content-type']).toContain('application/problem+json');
    expect(conflict.body.code).toBe('IDEMPOTENCY_CONFLICT');

    // 4. Same Idempotency-Key in a DIFFERENT workspace is isolated and succeeds
    const otherWorkspace = await request(server)
      .post('/api/v1/workspaces/ws_beta/documents')
      .set('Idempotency-Key', key)
      .send({ title: 'Different Payload', mimeType: 'text/plain' })
      .expect(201);
    expect(otherWorkspace.body.workspaceId).toBe('ws_beta');
    expect(otherWorkspace.body.id).not.toBe(first.body.id);
    // 5. Empty Idempotency-Key header is rejected with 400
    await request(server)
      .post('/api/v1/workspaces/ws_alpha/documents')
      .set('Idempotency-Key', '   ')
      .send({ title: 'Another Doc', mimeType: 'text/plain' })
      .expect(400);
  });
});
```
::::

Run the full test suite and typecheck:

```bash
npm run typecheck && npm test
```

Expected output:

```text
✓ test/documents-crud.e2e.test.ts (3 tests)
✓ test/documents-contracts.e2e.test.ts (3 tests)
Test Files  3 passed (3)
```

---

## Troubleshooting and Debugging Guide

- **Response hangs forever when using `@Res()`**: Never write `@Res() res: Response` without `{ passthrough: true }` when returning a value from a NestJS controller method! Without `passthrough: true`, NestJS hands full response ownership to you and ignores your `return payload` statement, causing the HTTP request to hang until timeout.
- **ETag begins with `W/"..."` instead of `"<32-hex>"`**: Verify `expressApp.set('etag', false)` is active in `src/app.setup.ts`. Otherwise Express may generate a weak ETag on responses where your handler did not set one.
- **Supertest `HEAD` response has `res.text === undefined` instead of `''`**: Supertest does not buffer a body stream on `HEAD` requests, so `res.text` is `undefined` (whereas `304` on `GET` has `res.text === ''`). Both confirm zero response body bytes were transmitted.
- **Duplicate `POST` retry triggers `409 DUPLICATE_DOCUMENT_TITLE` instead of replaying `201`**: Verify `idempotencyStore.lookup(...)` runs *before* `documentsService.createDocument(...)` in `DocumentsController.createDocument`.

---

## Independent Challenges and Milestone 2 Acceptance Criteria

### Independent Challenges

1. **Optimistic Concurrency with `If-Match`**: Add an optional `If-Match` header check to `PATCH /api/v1/workspaces/:workspaceId/documents/:documentId` using RFC 9110 strong comparison (`W/` tags must never match). If `If-Match` is provided and does not match the document's current `ETag`, return `412 Precondition Failed` (`PreconditionFailedException`) without modifying the document. Add automated tests for both matching (`200`) and stale (`412`) updates.
2. **List `HEAD` Support**: Add `@Head()` above `@Get()` on the collection endpoint so clients can inspect the collection's `ETag` without downloading the JSON list, and verify `HEAD` + `If-None-Match` -> `304` in `test/documents-contracts.e2e.test.ts`.

### Milestone 2 Complete Acceptance Criteria Checklist

- [ ] `GET /api/v1/workspaces/:workspaceId/documents` validates `status`, `limit` (`1..100`, default `20`), and `offset` (`0..100000`, default `0`), rejecting floats (`1.1`), negative integers, non-digits, and repeated query parameters with `400` Problem Details.
- [ ] Pagination metadata (`total`, `limit`, `offset`, `hasMore`) accurately reflects filtered results within the workspace.
- [ ] `GET /documents`, `GET /documents/:documentId`, and `HEAD /documents/:documentId` emit strong quoted SHA-256 `ETag` headers and `Cache-Control: private, must-revalidate`.
- [ ] Matching `If-None-Match` headers return `304 Not Modified` with zero body bytes, and mutations invalidate the previous `ETag`.
- [ ] `POST /documents` with `Idempotency-Key` replays the exact `201` response (`id`, `Location`, `ETag`) on identical retry without creating duplicate records, returns `409 Conflict` (`IDEMPOTENCY_CONFLICT`) on payload mismatch, and isolates keys per workspace.
- [ ] `npm run typecheck && npm test` passes with zero warnings or skipped tests.

With Milestone 2 complete, DocuFlow's HTTP API contract is solid and thoroughly tested. In Module 4—starting with [Why Databases Exist, the Relational Model, and SQL Foundations](/lesson/why-databases-relational-model)—we will replace `InMemoryDocumentsRepository` with durable PostgreSQL storage without breaking a single HTTP contract test!

---

## References and Further Reading

- [MDN: HTTP Caching](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Caching)
- [RFC 9110: HTTP Conditional Requests](https://www.rfc-editor.org/rfc/rfc9110#section-13)
- [NestJS Testing Guide](https://docs.nestjs.com/fundamentals/testing)
