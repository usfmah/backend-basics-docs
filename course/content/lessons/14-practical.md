## What We Are Building in This Lesson & Why

**Where We Left Off:** In [Lesson 12](/lesson/12-practical), you upgraded DocuFlow to multi-tenant, versioned routes (`/api/v1/workspaces/:workspaceId/documents`) backed by `DocumentsStore`, with workspace isolation (`acme-legal` and `globex-finance`) and query pagination.

That works great for getting started, but right now DocuFlow returns raw `DocumentRecord` objects straight from memory. In a real backend, that creates three classic bugs:
1. **Internal fields leak to clients:** As soon as you add internal server fields—like `internalStorageKey`, `ingestionAttempts`, `internalNotes`, or `deletedAt`—returning the raw object exposes them in your public JSON!
2. **Inconsistent JSON shapes:** JavaScript `Date` objects, missing `undefined` fields, and internal flags can change unpredictably on the wire.
3. **Messy errors on broken JSON:** If a client sends broken JSON (like single quotes or a trailing comma) or forgets `Content-Type: application/json`, default error handlers often return confusing messages instead of clean, predictable JSON errors.

In [Lesson 13 — Concepts](/lesson/13-concepts), Sriniously explained how **serialization** and **deserialization** form the contract between clients and servers. Today, we will **finish Milestone 1** by adding a clean **Serialization & Wire Contract Layer** to DocuFlow—step by step!

> [!IMPORTANT]
> **Stay on Schedule (End of Milestone 1):** Keep using DocuFlow's in-memory `DocumentsStore` with plain TypeScript today. Do **not** add JWT/RBAC auth yet ([Lesson 16](/lesson/16-practical)), do **not** install `class-validator` / `class-transformer` yet ([Lesson 18](/lesson/18-practical)), and do **not** add PostgreSQL yet ([Lesson 24](/lesson/24-practical)).

---

## Plain-English Primer: Wire Contracts, JSON Parsing & Exception Filters

Before writing code, here are the 4 new ideas you'll use today:

1. **Internal Record vs. Wire DTO (`DocumentRecord` vs. `DocumentWireDto`):** Think of a restaurant kitchen. The kitchen ticket (`DocumentRecord`) has internal staff notes you never show the customer. The plate that leaves the kitchen (`DocumentWireDto`) contains *only* what the customer is supposed to see.
2. **Default JSON Parsing (`express.json`):** NestJS runs on Express under the hood. When a `POST` request arrives, Express parses the JSON text into `req.body` *before* your controller runs. If the JSON syntax is broken, Express throws a JavaScript `SyntaxError` immediately.
3. **Exception Filter (`@Catch(...)` + `ExceptionFilter`):** A NestJS safety net that catches thrown errors globally (via `app.useGlobalFilters(...)`) and turns them into a clean JSON response. It receives an `ArgumentsHost`—a wrapper where `host.switchToHttp().getResponse()` gives you Express's `Response` object.
4. **`UnsupportedMediaTypeException` (`415`):** A built-in NestJS exception that politely tells a client: *"I only accept `Content-Type: application/json` here."*

> [!TIP]
> **Read the Official Docs (5 minutes):** Skim [NestJS Serialization](https://docs.nestjs.com/techniques/serialization) and [NestJS Exception Filters](https://docs.nestjs.com/exception-filters) to see how NestJS separates internal objects from public responses and catches errors cleanly.

---

## Requirements & Expected Behavior

By the end of this lesson, your DocuFlow server must satisfy these rules:

| Area | Expected Behavior |
|---|---|
| **Internal vs. Public Models** | `DocumentRecord` holds internal fields (`internalStorageKey`, `ingestionAttempts`, `internalNotes`, `deletedAt`); `DocumentWireDto` exposes **only** whitelisted public fields (`id`, `workspaceId`, `title`, `mimeType`, `sizeBytes`, `status`, `tags`, `createdAt`, `updatedAt`). |
| **Deterministic Serialization** | Every response goes through `DocumentSerializer`. Timestamps (`createdAt`, `updatedAt`) serialize as ISO-8601 UTC strings, and empty `sizeBytes` serializes explicitly as `null` (never omitted). |
| **Malformed JSON (`400`)** | Broken JSON syntax returns `400 Bad Request` with `{ "statusCode": 400, "error": "Bad Request", "code": "MALFORMED_JSON", "message": "Request body contains invalid JSON syntax." }`. |
| **Wrong `Content-Type` (`415`)** | `POST` with `Content-Type: text/plain` (anything other than `application/json`) returns `415 Unsupported Media Type` with a structured JSON error. |
| **Payload Size Cap (`413`)** | JSON request bodies are capped at `100kb` (larger bodies are rejected with `413 Payload Too Large`). |

---

## Step-by-Step Implementation Guidance

### Step 1 — Separate Internal Records from Public Wire DTOs (Lead by Example)

Let's walk through the core pattern first. Create `src/documents/contracts/document.contracts.ts` to define your two shapes side-by-side, and `src/documents/serializers/document.serializer.ts` to convert between them:

```typescript
// src/documents/contracts/document.contracts.ts
export type DocumentStatus =
  | 'PENDING_UPLOAD'
  | 'QUEUED'
  | 'PROCESSING'
  | 'INDEXED'
  | 'FAILED';

// Internal record stored in memory — NEVER return this directly from a controller
export interface DocumentRecord {
  id: string;
  workspaceId: string;
  title: string;
  mimeType: string;
  sizeBytes: number | null;
  status: DocumentStatus;
  tags: string[];
  createdAt: Date;
  updatedAt: Date;
  // Internal-only operational fields
  internalStorageKey: string;
  ingestionAttempts: number;
  internalNotes: string | null;
  deletedAt: Date | null;
}

// Public JSON shape sent over HTTP
export interface DocumentWireDto {
  id: string;
  workspaceId: string;
  title: string;
  mimeType: string;
  sizeBytes: number | null;
  status: DocumentStatus;
  tags: string[];
  createdAt: string; // ISO-8601 UTC string
  updatedAt: string; // ISO-8601 UTC string
}
```

Now build the serializer that acts as a **strict whitelist**:

```typescript
// src/documents/serializers/document.serializer.ts
import { DocumentRecord, DocumentWireDto } from '../contracts/document.contracts';

export class DocumentSerializer {
  static toWire(record: DocumentRecord): DocumentWireDto {
    return {
      id: record.id,
      workspaceId: record.workspaceId,
      title: record.title,
      mimeType: record.mimeType,
      sizeBytes: record.sizeBytes ?? null, // Always send null, never undefined
      status: record.status,
      tags: [...record.tags],              // Copy array so callers can't mutate store state
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    };
  }

  static toWireList(
    records: DocumentRecord[],
    pagination: { total: number; limit: number; offset: number; hasMore: boolean },
  ) {
    return {
      data: records.map((record) => DocumentSerializer.toWire(record)),
      pagination,
    };
  }
}
```

Notice why this is so safe: even if a teammate adds `s3BucketName` or `internalAuditFlag` to `DocumentRecord` next month, `DocumentSerializer.toWire()` will **never** accidentally leak it onto the wire.

### Step 2 — Now Your Turn: Update `DocumentsStore`

Update `src/documents/documents.store.ts` from Lesson 12 so your seeded and newly created records match the new `DocumentRecord` interface:
- Store `createdAt` and `updatedAt` as real `Date` objects (`new Date(...)`).
- Populate the internal fields (`internalStorageKey: \`s3://docuflow-raw/${workspaceId}/${id}\``, `ingestionAttempts: 0`, `internalNotes: null`, `deletedAt: null`) and `sizeBytes` + `tags`.

### Step 3 — Now Your Turn: Catch Malformed JSON & Cap Body Size

1. Create `src/common/filters/json-syntax.filter.ts` implementing `ExceptionFilter` with `@Catch(SyntaxError, BadRequestException)`:
   - Inside `catch(exception, host)`, grab the Express response via `const res = host.switchToHttp().getResponse<Response>()`.
   - Express's JSON parser throws a `SyntaxError` with `status === 400` and a `'body'` property on it. When you detect that, return `400` with `{ statusCode: 400, error: 'Bad Request', code: 'MALFORMED_JSON', message: 'Request body contains invalid JSON syntax.' }`.
   - For normal `BadRequestException`s, return `res.status(400).json(exception.getResponse())`.
2. In `src/main.ts`, add two lines inside `bootstrap()`:
   - `app.use(express.json({ limit: '100kb' }));` (caps incoming JSON size to 100 KB).
   - `app.useGlobalFilters(new JsonSyntaxExceptionFilter());`.

### Step 4 — Now Your Turn: Enforce `Content-Type` & Serialize Every Response

In `src/documents/documents.controller.ts`:
1. On `POST` (and `PATCH`), read `@Headers('content-type') contentType = ''`. If `!contentType.toLowerCase().includes('application/json')`, throw `new UnsupportedMediaTypeException({ statusCode: 415, error: 'Unsupported Media Type', code: 'UNSUPPORTED_CONTENT_TYPE', message: 'Content-Type header must be application/json.' })`.
2. Pass **every** single-document response through `DocumentSerializer.toWire(doc)` and **every** list response through `DocumentSerializer.toWireList(items, pagination)`.
3. **Subtle pro move:** Compute your `ETag` (from Lesson 10) from the **serialized wire DTO**, not the raw `DocumentRecord`. That way, changing an internal field like `internalNotes` won't needlessly bust your clients' HTTP caches!

---

## Exercises & Independent Challenges

### Exercise 1 — Build a Safe Request Deserializer Helper
Write a pure helper function `deserializeCreateDocumentPayload(raw: unknown)` that:
1. Checks that `raw` is a non-null plain object (rejecting JSON arrays `[]`, strings `"hello"`, or `null` with `400 Bad Request`).
2. Extracts **only** allowed input keys (`title`, `mimeType`, `sizeBytes`, `tags`)—completely ignoring attacker-supplied fields like `status: "INDEXED"` or `internalStorageKey: "hack"`.

### Exercise 2 — Handle Two Real-World HTTP Edge Cases
Test and make sure your server handles both cleanly:
1. `Content-Type: application/json; charset=utf-8` with valid JSON -> succeeds with **`201 Created`**.
2. `Content-Type: application/json` with a completely empty body (`-d ''`) -> returns **`400 Bad Request`** with a clean JSON error instead of crashing with `TypeError`.

---

## Testing & Verification Instructions

Start DocuFlow (`npm run start:dev`) and run each check below:

```bash
# 1. Valid POST with attacker-supplied internal fields -> expect 201 Created,
#    status stays "PENDING_UPLOAD", NO internal fields leaked, ISO-8601 dates
curl -i -X POST http://localhost:3000/api/v1/workspaces/acme-legal/documents \
  -H "Content-Type: application/json" \
  -d '{"title":"Master Services Agreement","mimeType":"application/pdf","sizeBytes":245760,"tags":["legal","msa"],"status":"INDEXED","internalStorageKey":"hack"}'

# 2. Malformed JSON (single quotes + trailing comma) -> expect 400 Bad Request (MALFORMED_JSON)
curl -i -X POST http://localhost:3000/api/v1/workspaces/acme-legal/documents \
  -H "Content-Type: application/json" \
  -d "{ 'title': 'Broken JSON', }"

# 3. Wrong Content-Type -> expect 415 Unsupported Media Type
curl -i -X POST http://localhost:3000/api/v1/workspaces/acme-legal/documents \
  -H "Content-Type: text/plain" \
  -d '{"title":"Wrong Header"}'

# 4. List documents -> expect { data: [...], pagination: {...} } with zero internal keys
curl -i http://localhost:3000/api/v1/workspaces/acme-legal/documents
```

---

## Acceptance Criteria

- [ ] `DocumentRecord` (internal) and `DocumentWireDto` (public) are cleanly separated.
- [ ] `DocumentSerializer.toWire()` and `DocumentSerializer.toWireList()` strip all internal fields (`internalStorageKey`, `ingestionAttempts`, `internalNotes`, `deletedAt`) and format timestamps as ISO-8601 UTC strings.
- [ ] Malformed JSON bodies return `400 Bad Request` with `"code": "MALFORMED_JSON"` instead of raw parser stack traces.
- [ ] Non-JSON `Content-Type` headers on write routes return `415 Unsupported Media Type`.
- [ ] JSON request body size is capped at `100kb`, and attacker-supplied fields (`status`, `internalStorageKey`) are ignored during deserialization.
- [ ] I read [NestJS Serialization](https://docs.nestjs.com/techniques/serialization) and [NestJS Exception Filters](https://docs.nestjs.com/exception-filters) and committed my work, completing **Milestone 1**!
