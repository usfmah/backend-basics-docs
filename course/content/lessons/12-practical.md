## What We Are Building in This Lesson & Why

In Lesson 10, you built working HTTP endpoints under `/documents`. That was a great start, but notice two real-world problems with a flat `/documents` URL:

1. **No company separation:** Remember our apartment building analogy from Lesson 02? Right now, every company shares one flat `/documents` list. In DocuFlow, **Acme Legal** and **Globex Finance** must each have their own workspace URL: `/workspaces/:workspaceId/documents`.
2. **No API version or pagination:** What if DocuFlow grows to 50,000 documents, or we need to change our API format next year without breaking existing customers?

In [Lesson 11 — Concepts](/lesson/11-concepts), Sriniously taught **routing**: static vs. dynamic routes, path parameters vs. query parameters, nested routes, API versioning, and pagination metadata. Today, we will upgrade DocuFlow's routes cleanly—step by step!

---

## Plain-English Primer: Path Params vs. Query Params in NestJS

- **Path Parameters (`@Param()`):** Part of the URL path itself. They identify **which resource** you want.
  - Example: `/api/v1/workspaces/acme-legal/documents/doc_1` -> `workspaceId = "acme-legal"`, `documentId = "doc_1"`.
- **Query Parameters (`@Query()`):** Come after the `?` in a URL. They **filter, sort, or paginate** a list.
  - Example: `/api/v1/workspaces/acme-legal/documents?status=INDEXED&limit=10&offset=0`.
  - *Important beginner gotcha:* Every query parameter arrives as a **string** (`"10"`, not the number `10`), so we convert `limit` and `offset` to numbers carefully!

> [!TIP]
> **Read the Official Docs (5 minutes):** Read the **Route parameters** and **Query parameters** sections of [NestJS Controllers](https://docs.nestjs.com/controllers) and skim [NestJS API Versioning](https://docs.nestjs.com/techniques/versioning) to see how NestJS handles URL parameters and `/v1/` prefixes.

---

## Requirements & Expected Behavior

1. Move your document routes to a **versioned, multi-tenant** prefix:
   - `GET /api/v1/workspaces/:workspaceId/documents`
   - `POST /api/v1/workspaces/:workspaceId/documents`
   - `GET /api/v1/workspaces/:workspaceId/documents/:documentId`
   - `PATCH /api/v1/workspaces/:workspaceId/documents/:documentId`
   - `DELETE /api/v1/workspaces/:workspaceId/documents/:documentId`
   - `HEAD /api/v1/workspaces/:workspaceId/documents/:documentId`
2. Add `workspaceId` to `DocumentRecord` in `DocumentsStore` and seed documents for **two** different workspaces (`acme-legal` and `globex-finance`) so you can prove workspace isolation works!
3. Support query parameters on `GET /api/v1/workspaces/:workspaceId/documents`:
   - `status` (optional filter: `PENDING_UPLOAD`, `QUEUED`, `PROCESSING`, `INDEXED`, `FAILED` — return `400 Bad Request` for unknown values).
   - `limit` (default `20`, capped between `1` and `100`).
   - `offset` (default `0`, minimum `0`).
4. Return a clean paginated envelope from `GET .../documents`:
   ```json
   {
     "data": [ ... ],
     "pagination": {
       "total": 2,
       "limit": 20,
       "offset": 0,
       "hasMore": false
     }
   }
   ```

---

## Step-by-Step Implementation Guidance

### Step 1 — Add `workspaceId` to `DocumentsStore`

Update `DocumentRecord` in `src/documents/documents.store.ts` to include `workspaceId: string`.

Seed at least 2 documents in `acme-legal` and 1 document in `globex-finance`. Update your store methods so **every lookup and mutation checks `workspaceId`**:
- `listByWorkspace(workspaceId, { status, limit, offset })` -> filters to `doc.workspaceId === workspaceId`, applies optional `status` filter, and returns `{ items, total }`.
- `findOne(workspaceId, documentId)` -> returns the document **only** if both `workspaceId` and `id` match (otherwise `undefined`).
- `hasTitle(workspaceId, title)` -> duplicate titles are checked **per workspace** (so Acme Legal and Globex Finance can both upload a file named `"NDA.pdf"` without colliding!).

### Step 2 — Upgrade the Controller Prefix & Add Query Pagination (Lead by Example)

Update `@Controller(...)` in `src/documents/documents.controller.ts` to `'api/v1/workspaces/:workspaceId/documents'`.

Here is how the upgraded `listDocuments` method looks using `@Param` and `@Query`:

```typescript
const VALID_STATUSES = new Set([
  'PENDING_UPLOAD',
  'QUEUED',
  'PROCESSING',
  'INDEXED',
  'FAILED',
]);

@Controller('api/v1/workspaces/:workspaceId/documents')
export class DocumentsController {
  constructor(private readonly store: DocumentsStore) {}

  @Get()
  listDocuments(
    @Param('workspaceId') workspaceId: string,
    @Query('status') status: string | undefined,
    @Query('limit') limitRaw: string | undefined,
    @Query('offset') offsetRaw: string | undefined,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (status && !VALID_STATUSES.has(status)) {
      throw new BadRequestException(`Invalid status "${status}"`);
    }

    const limit = Math.min(Math.max(Number(limitRaw ?? 20) || 20, 1), 100);
    const offset = Math.max(Number(offsetRaw ?? 0) || 0, 0);

    const { items, total } = this.store.listByWorkspace(workspaceId, {
      status,
      limit,
      offset,
    });

    const payload = {
      data: items,
      pagination: {
        total,
        limit,
        offset,
        hasMore: offset + items.length < total,
      },
    };

    // Keep your ETag / 304 logic from Lesson 10 here!
    return payload;
  }
}
```

### Step 3 — Update `POST`, `GET :documentId`, `PATCH`, `DELETE`, and `HEAD`

Update the remaining controller methods so each one reads `@Param('workspaceId') workspaceId: string` and passes it to `this.store`:
- Add a new `@Get(':documentId')` route to fetch a single document by ID (returning `404` if it doesn't exist in that workspace).
- Update the `Location` header in `POST` to `/api/v1/workspaces/${workspaceId}/documents/${created.id}`.

---

## Exercises & Independent Challenges

### Exercise 1 — Prove Tenant Isolation
Try requesting a document that belongs to `globex-finance` while using `acme-legal` in the URL:
```bash
curl -i http://localhost:3000/api/v1/workspaces/acme-legal/documents/<globex-doc-id>
```
Verify it returns **`404 Not Found`**—never leaking another company's document!

### Exercise 2 — Test Pagination Edge Cases
1. Request `?limit=1&offset=0` on `acme-legal` -> verify `data` has 1 item and `pagination.hasMore` is `true`.
2. Request `?limit=1&offset=1` -> verify you get the second item and `hasMore` is `false`.
3. Request `?limit=999999` -> verify your cap clamps `limit` safely to `100`.

### Exercise 3 — Add a Static Route Before a Dynamic Route
Try adding `@Get('stats')` (returning `{ total }` for the workspace) to `DocumentsController`.
- **Hint from Lesson 11:** Where must `@Get('stats')` be placed relative to `@Get(':documentId')` so NestJS doesn't mistake `"stats"` for a `:documentId`? Test it!

---

## Testing & Verification Instructions

```bash
# 1. List Acme Legal documents
curl -i http://localhost:3000/api/v1/workspaces/acme-legal/documents

# 2. Filter by status + paginate
curl -i "http://localhost:3000/api/v1/workspaces/acme-legal/documents?status=INDEXED&limit=1&offset=0"

# 3. Invalid status -> expect 400 Bad Request
curl -i "http://localhost:3000/api/v1/workspaces/acme-legal/documents?status=BOGUS"

# 4. Create the same title in two different workspaces -> both should succeed (201)!
curl -i -X POST http://localhost:3000/api/v1/workspaces/acme-legal/documents \
  -H "Content-Type: application/json" \
  -d '{"title":"Annual Audit.pdf","mimeType":"application/pdf"}'

curl -i -X POST http://localhost:3000/api/v1/workspaces/globex-finance/documents \
  -H "Content-Type: application/json" \
  -d '{"title":"Annual Audit.pdf","mimeType":"application/pdf"}'
```

---

## Acceptance Criteria

- [ ] All document endpoints live under `/api/v1/workspaces/:workspaceId/documents`.
- [ ] `GET` returns `{ data, pagination: { total, limit, offset, hasMore } }` and supports `?status=&limit=&offset=`.
- [ ] Requesting a `globex-finance` document from the `acme-legal` URL returns `404 Not Found`.
- [ ] Duplicate titles are rejected (`409`) within the same workspace, but allowed across different workspaces.
- [ ] Static route `@Get('stats')` is placed **before** `@Get(':documentId')` and returns `200 OK`.
- [ ] I read the routing & versioning sections of [NestJS Controllers](https://docs.nestjs.com/controllers) and committed my changes.
