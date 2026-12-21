## What We Are Building in This Lesson & Why

**Where We Left Off:** In [Lesson 20](/lesson/20-practical), you wrapped up Milestone 2 by refactoring DocuFlow into a clean **Controller -> Service -> `DocumentRepository`** architecture (backed by `InMemoryDocumentRepository`) with `X-Request-ID` middleware and `AsyncLocalStorage` request context.

Now we open **Milestone 3**! Before we swap in PostgreSQL in Lesson 24, let's finish designing **DocuFlow's complete REST API** using every best practice Sriniously taught in [Lesson 21 — Concepts](/lesson/21-concepts):
1. **Complete CRUD:** `POST` (`201`), `GET` list (`200`, returning `data: []` when empty—never `404`), `GET /:id` (`200`/`404`), `PATCH /:id` (`200` partial update), and `DELETE /:id` (`204 No Content` with an empty body).
2. **Filtering, Deterministic Sorting & Dual Pagination:** Filter by `status`, `mimeType`, and title search `q`; sort by `createdAt`, `title`, or `sizeBytes` (defaulting to `createdAt desc`); support both offset (`?page=1`) and cursor (`?cursor=...`) pagination.
3. **Custom Non-CRUD Actions:** `archive` (`200`), `retry` (`200` if `FAILED`, else `409 Conflict`), and `clone` (`201 Created`).
4. **Idempotent `POST /documents` (`Idempotency-Key`):** If a client's network drops and they retry the exact same `POST`, DocuFlow safely replays the original `201` document instead of creating a duplicate!

> [!IMPORTANT]
> **Stay on Schedule:** Do **not** install PostgreSQL or TypeORM yet—that is the star of [Lesson 24](/lesson/24-practical)! Keep implementing every new method cleanly on `DocumentRepository` and `InMemoryDocumentRepository` so Lesson 24 is a smooth swap.

---

## Plain-English Primer: `@HttpCode`, Partial DTOs, Cursors & Idempotency Keys

Before writing code, here are the 4 concepts you'll use today:

1. **NestJS Default Status Codes + `@HttpCode(...)`:** By default, NestJS returns `201 Created` for `@Post()` and `200 OK` for everything else. That means:
   - `DELETE /:documentId` needs `@HttpCode(HttpStatus.NO_CONTENT)` so it sends **`204`** with an empty body.
   - Non-creating POST actions (`archive`, `retry`) need `@HttpCode(HttpStatus.OK)` so they send **`200`**, while `clone` keeps the default **`201`**.
2. **Partial Updates (`UpdateDocumentDto`):** For `PATCH`, every mutable field (`title`, `tags`, `confidential`, `retentionDays`) is `@IsOptional()`, so a client can send just `{ "title": "Renamed Contract" }`.
3. **Cursor vs. Offset Pagination:** Offset (`?page=2&limit=20`) is great for page numbers, while cursor (`?cursor=<base64>&limit=20`) remembers the exact last item you saw so infinite scrolling never skips or duplicates rows when new documents arrive.
4. **`Idempotency-Key` (`@Headers('idempotency-key')`):** Think of it like a unique receipt number on a payment. If the client retries with the same key and same payload, we return the saved response with `Idempotency-Replayed: true`. If they reuse the same key with a *different* payload, we reject it with `409 Conflict`!

> [!TIP]
> **Read the Official Docs (5 minutes):** Skim [NestJS Controllers & Status Codes](https://docs.nestjs.com/controllers#status-code) and [NestJS Interceptors](https://docs.nestjs.com/interceptors) to see how NestJS handles status codes, headers, and cross-cutting response behavior.

---

## Requirements & Expected Behavior

| Endpoint | Roles | Status Codes & Behavior |
|---|---|---|
| `POST /documents` | `owner`, `editor` | `201 Created` (supports `Idempotency-Key`; replays with `Idempotency-Replayed: true`, or `409` on payload mismatch). |
| `GET /documents` | `owner`, `editor`, `viewer` | `200 OK` (empty matches return `data: []`, never `404`). Supports `?status=&mimeType=&q=&sortBy=&sortOrder=&page=&limit=&cursor=`. |
| `GET /documents/:documentId` | `owner`, `editor`, `viewer` | `200 OK` or `404 Not Found`. |
| `PATCH /documents/:documentId` | `owner`, `editor` | `200 OK` updating only provided fields. |
| `DELETE /documents/:documentId` | `owner` | `204 No Content` with empty body (or `404`). |
| `POST /documents/:documentId/archive` | `owner`, `editor` | `200 OK` setting `archived: true`. |
| `POST /documents/:documentId/retry` | `owner`, `editor` | `200 OK` (`FAILED -> QUEUED` + increments `ingestionAttempts`), or `409 Conflict` if not `FAILED`. |
| `POST /documents/:documentId/clone` | `owner`, `editor` | `201 Created` returning a new `PENDING_UPLOAD` copy titled `"{title} (Copy)"`. |

Pagination defaults: `page=1`, `limit=20`, `sortBy='createdAt'`, `sortOrder='desc'`.
- In **cursor mode** (`?cursor=` provided): return `pagination: { mode: 'cursor', limit, nextCursor, hasMore }`.
- In **offset mode** (default): return `pagination: { mode: 'offset', page, limit, total, totalPages }`.

---

## Step-by-Step Implementation Guidance

### Step 1 — Build `IdempotencyStore` & Safe `POST` Replay (Lead by Example)

Let's walk through idempotent `POST` handling completely. Create `src/documents/idempotency/idempotency.store.ts` (we'll back this with Redis/PostgreSQL later, but an in-memory `Map` shows the exact logic cleanly):

```typescript
// src/documents/idempotency/idempotency.store.ts
import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DocumentWireDto } from '../contracts/document.contracts';

interface StoredIdempotencyEntry {
  payloadHash: string;
  response: DocumentWireDto;
  createdAt: number;
}

@Injectable()
export class IdempotencyStore {
  private readonly entries = new Map<string, StoredIdempotencyEntry>();

  // Fingerprint the request body so we can detect mismatched retries
  hashPayload(payload: unknown): string {
    return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  }

  get(workspaceId: string, key: string): StoredIdempotencyEntry | undefined {
    return this.entries.get(`${workspaceId}:${key}`);
  }

  set(workspaceId: string, key: string, payloadHash: string, response: DocumentWireDto): void {
    this.entries.set(`${workspaceId}:${key}`, {
      payloadHash,
      response,
      createdAt: Date.now(),
    });
  }
}
```

Then inside `DocumentsController.create(...)`, read `@Headers('idempotency-key') idempotencyKey?: string`:
1. If `idempotencyKey` is provided, compute `const payloadHash = this.idempotencyStore.hashPayload(dto)` and check `const existing = this.idempotencyStore.get(workspaceId, idempotencyKey)`.
2. If `existing` is found:
   - If `existing.payloadHash !== payloadHash`, throw `new ConflictException({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT', message: 'Idempotency-Key was already used with a different request payload.' })`.
   - Otherwise set `res.setHeader('Idempotency-Replayed', 'true')` and return `existing.response` (`201 Created`).
3. If not found, create the document via `DocumentsService`, serialize it to `DocumentWireDto`, save it in `idempotencyStore.set(...)`, and return it!

### Step 2 — Now Your Turn: Add `UpdateDocumentDto` & Extend `ListDocumentsQueryDto`

1. Create `src/documents/dto/update-document.dto.ts` with `@IsOptional()` on `title`, `tags`, `confidential`, and `retentionDays` (reusing the same validation/sanitization rules from `CreateDocumentDto`).
2. Extend `ListDocumentsQueryDto` with optional `mimeType` (trimmed + lowercased), `q` (trimmed search string, max 100 chars), `sortBy` (`'createdAt' | 'title' | 'sizeBytes'`, default `'createdAt'`), `sortOrder` (`'asc' | 'desc'`, default `'desc'`), and `cursor?: string`.

### Step 3 — Now Your Turn: Upgrade `DocumentRepository` & `InMemoryDocumentRepository`

1. Add `update(record: DocumentRecord): Promise<DocumentRecord>` to `DocumentRepository` and extend `FindManyDocumentsParams` with `mimeType`, `q`, `sortBy`, `sortOrder`, and `cursor`.
2. In `InMemoryDocumentRepository.findMany(params)`:
   - Filter by `workspaceId`, optional `status`, optional `mimeType`, and optional `q` (case-insensitive substring match on `title`).
   - Sort deterministically by `(sortBy, id)` using `sortOrder`—breaking ties by `id` keeps ordering stable even if two documents share the exact same millisecond!
   - **Cursor mode (`if (params.cursor)`):** Decode the Base64 JSON cursor `{ id }` (throw `400` if malformed), slice the next `limit + 1` items after that ID, set `hasMore = slice.length > limit`, take `items = slice.slice(0, limit)`, and encode `nextCursor` from the last item if `hasMore`.
   - **Offset mode:** Slice `[offset, offset + limit]` and return `{ items, total }`.

### Step 4 — Now Your Turn: Add Partial Update & Custom Actions in `DocumentsService`

Add four pure domain methods to `DocumentsService` (still zero Express imports!):
- `updateDocument(workspaceId, documentId, dto)`: loads doc (throws `DocumentNotFoundError` if missing), merges only defined fields, refreshes `updatedAt`, saves via `repo.update()`.
- `archiveDocument(workspaceId, documentId)`: sets `archived = true` (expose `archived` on `DocumentWireDto`), refreshes `updatedAt`, saves via `repo.update()`.
- `retryDocument(workspaceId, documentId)`: if `doc.status !== 'FAILED'`, throw `InvalidDocumentStateError` (map it to `409 Conflict` in `DomainExceptionFilter`). Otherwise set `status = 'QUEUED'`, increment `ingestionAttempts`, and persist.
- `cloneDocument(workspaceId, documentId)`: creates a new `DocumentRecord` with a fresh ID, `title: "${source.title} (Copy)"`, `status: 'PENDING_UPLOAD'`, and `createdBy` from `RequestContextService`, then persists via `repo.create()`.

### Step 5 — Now Your Turn: Wire All 8 Routes in `DocumentsController`

Wire `PATCH :documentId`, `DELETE :documentId` (`@HttpCode(HttpStatus.NO_CONTENT)`), `POST :documentId/archive` (`@HttpCode(HttpStatus.OK)`), `POST :documentId/retry` (`@HttpCode(HttpStatus.OK)`), and `POST :documentId/clone` (default `201`) with the `@Roles(...)` permissions from the table above.

---

## Exercises & Independent Challenges

### Exercise 1 — Reject Mixing `page` and `cursor` Together
If a client sends *both* `?page=2` and `?cursor=...` in the same request, fail fast with `400 Bad Request` explaining that offset and cursor pagination cannot be combined.

### Exercise 2 — Set the `Location` Header on Every `201 Created`
On both `POST /documents` and `POST /documents/:documentId/clone`, set `res.setHeader('Location', \`/api/v1/workspaces/${workspaceId}/documents/${created.id}\`)` alongside `201 Created`.

---

## Testing & Verification Instructions

Start DocuFlow (`npm run start:dev`) and test the complete REST contract:

```bash
# 1. Idempotent POST -> first call creates (201)
curl -i -X POST http://localhost:3000/api/v1/workspaces/acme-legal/documents \
  -H "X-API-Key: df_live_acme_intake_key_001" \
  -H "Idempotency-Key: idem-contract-001" \
  -H "Content-Type: application/json" \
  -d '{"title":"Vendor NDA","mimeType":"application/pdf","sizeBytes":12000,"tags":["legal"]}'

# Repeat exact same call -> expect identical document id + header Idempotency-Replayed: true
curl -i -X POST http://localhost:3000/api/v1/workspaces/acme-legal/documents \
  -H "X-API-Key: df_live_acme_intake_key_001" \
  -H "Idempotency-Key: idem-contract-001" \
  -H "Content-Type: application/json" \
  -d '{"title":"Vendor NDA","mimeType":"application/pdf","sizeBytes":12000,"tags":["legal"]}'

# Reuse same key with DIFFERENT payload -> expect 409 Conflict (IDEMPOTENCY_KEY_CONFLICT)
curl -i -X POST http://localhost:3000/api/v1/workspaces/acme-legal/documents \
  -H "X-API-Key: df_live_acme_intake_key_001" \
  -H "Idempotency-Key: idem-contract-001" \
  -H "Content-Type: application/json" \
  -d '{"title":"Different Payload","mimeType":"application/pdf"}'

# 2. Empty filtered list -> expect 200 OK with data: [] (NEVER 404!)
curl -i -H "X-API-Key: df_live_acme_intake_key_001" \
  "http://localhost:3000/api/v1/workspaces/acme-legal/documents?status=FAILED"

# 3. Partial PATCH update -> expect 200 OK (replace <DOC_ID> with the id from step 1)
curl -i -X PATCH http://localhost:3000/api/v1/workspaces/acme-legal/documents/<DOC_ID> \
  -H "X-API-Key: df_live_acme_intake_key_001" \
  -H "Content-Type: application/json" \
  -d '{"title":"Vendor NDA (Signed)"}'

# 4. Custom actions: clone -> 201, retry on PENDING_UPLOAD -> 409, archive -> 200
curl -i -X POST -H "X-API-Key: df_live_acme_intake_key_001" \
  http://localhost:3000/api/v1/workspaces/acme-legal/documents/<DOC_ID>/clone
curl -i -X POST -H "X-API-Key: df_live_acme_intake_key_001" \
  http://localhost:3000/api/v1/workspaces/acme-legal/documents/<DOC_ID>/retry
curl -i -X POST -H "X-API-Key: df_live_acme_intake_key_001" \
  http://localhost:3000/api/v1/workspaces/acme-legal/documents/<DOC_ID>/archive

# 5. Sorting + pagination
curl -i -H "X-API-Key: df_live_acme_intake_key_001" \
  "http://localhost:3000/api/v1/workspaces/acme-legal/documents?limit=1&sortBy=title&sortOrder=asc"
```

---

## Acceptance Criteria

- [ ] All five CRUD endpoints (`POST` `201`, `GET` list `200`, `GET :id` `200`/`404`, `PATCH :id` `200`, `DELETE :id` `204` empty body) follow consistent REST status codes and `camelCase` JSON conventions.
- [ ] Empty list/filter results return `200 OK` with `data: []` (never `404`).
- [ ] `GET /documents` supports filtering (`status`, `mimeType`, `q`), deterministic sorting (`sortBy`, `sortOrder`, defaulting to `createdAt desc`), and both offset and cursor pagination.
- [ ] Custom actions (`archive` -> `200`, `retry` -> `200` or `409`, `clone` -> `201`) enforce RBAC and document state-machine rules.
- [ ] `POST /documents` honors `Idempotency-Key` (replaying identical retries with `Idempotency-Replayed: true` and rejecting payload mismatches with `409 Conflict`).
- [ ] All data access remains cleanly behind `DocumentRepository` (`InMemoryDocumentRepository`) ready for PostgreSQL in Lesson 24, and I read [NestJS Controllers & Status Codes](https://docs.nestjs.com/controllers#status-code) and committed my work.
