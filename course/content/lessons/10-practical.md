## What We Are Building in This Lesson & Why

In [Lesson 09 — Concepts](/lesson/09-concepts), Sriniously walked through the entire HTTP protocol: methods (`GET`, `POST`, `PATCH`, `DELETE`, `HEAD`), status codes (`200`, `201`, `204`, `304`, `400`, `404`, `409`), headers, CORS preflights, and `ETag` caching.

Now it's time to build **DocuFlow's very first real API endpoints**!

Don't worry—we will keep data in a simple JavaScript `Map` in memory (no database yet!) and we will **walk through every single new NestJS feature step by step** so a complete beginner can follow along easily.

---

## Plain-English Primer: 5 New NestJS Building Blocks You'll Use Today

Before writing code, here is what each new NestJS piece does:

1. **Provider / Service (`@Injectable()`):** A regular TypeScript class that holds logic or data (like our temporary `DocumentsStore`). Putting `@Injectable()` on it lets NestJS automatically hand it to any controller that asks for it in its `constructor(...)`.
2. **`@Post()`, `@Patch(':id')`, `@Delete(':id')`, `@Head(':id')`:** Decorators that tell NestJS which HTTP method and URL path a controller method handles. `:id` is a placeholder for any document ID (like `/documents/doc_1`).
3. **`@Body()` and `@Param('id')`:** Parameter decorators that pull data out of the incoming HTTP request for you (`@Body()` reads the parsed JSON body; `@Param('id')` reads `:id` from the URL).
4. **Built-in HTTP Exceptions:** Throwing `new NotFoundException('...')`, `new BadRequestException('...')`, or `new ConflictException('...')` tells NestJS to immediately stop and return a clean JSON `404`, `400`, or `409` response!
5. **`@Res({ passthrough: true }) res: Response`:** Gives you access to Express's response object so you can set custom HTTP headers like `ETag`, `Cache-Control`, or `Location` while still letting NestJS send your returned JSON normally.

> [!TIP]
> **Read the Official Docs (5 minutes):** Skim [NestJS Providers](https://docs.nestjs.com/providers) and [NestJS CORS](https://docs.nestjs.com/security/cors) to see how `@Injectable()` and `app.enableCors()` work in the official NestJS docs.

---

## Requirements & Expected Behavior

By the end of this lesson, your DocuFlow server will support these real HTTP endpoints:

| Method & URL | Status Codes | What It Does |
|---|---|---|
| `GET /documents` | `200 OK` or `304 Not Modified` | Lists all documents, sends `ETag` + `Cache-Control`, returns `304` when `If-None-Match` matches. |
| `POST /documents` | `201 Created`, `400`, or `409` | Creates a new document intake record; returns `400` if `title`/`mimeType` missing, `409` if duplicate title; sets `Location` header. |
| `PATCH /documents/:id` | `200 OK` or `404` | Partially updates `title` or `status` and refreshes `updatedAt` (which changes the `ETag`!). |
| `DELETE /documents/:id` | `204 No Content` or `404` | Deletes a document and returns an **empty body** (`204`). |
| `HEAD /documents/:id` | `200 OK` or `404` | Returns only headers (`ETag`, `Cache-Control`) with **no body**. |

Plus two server-wide HTTP hygiene improvements in `src/main.ts`:
- Disable the `X-Powered-By: Express` header (`app.disable('x-powered-by')`).
- Enable CORS (`app.enableCors(...)`) so browser apps on another port (like `localhost:5173`) can talk to DocuFlow.

---

## Step-by-Step Implementation Guidance

### Step 1 — Configure HTTP Hygiene & CORS in `src/main.ts`

Open `src/main.ts`. To call `app.disable('x-powered-by')`, tell `NestFactory.create` that we are using the Express adapter (`NestExpressApplication`):

```typescript
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // Stop Express from advertising itself in every response header
  app.disable('x-powered-by');

  // Allow cross-origin browser requests (e.g., frontend on localhost:5173)
  app.enableCors({
    origin: true,
    methods: ['GET', 'HEAD', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Accept', 'If-None-Match'],
    exposedHeaders: ['ETag', 'Location'],
    maxAge: 0, // Set to 0 while learning so you can see every OPTIONS preflight
  });

  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
  console.log(`DocuFlow is running at http://localhost:${port}`);
}
bootstrap();
```

### Step 2 — Create a Simple In-Memory Store (`src/documents/documents.store.ts`)

Create a `src/documents/` folder. Inside it, create `documents.store.ts` with a simple TypeScript type and a `Map` pre-loaded with 2 sample documents so `GET /documents` has data right away:

```typescript
import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

export interface DocumentRecord {
  id: string;
  title: string;
  mimeType: string;
  status: 'PENDING_UPLOAD' | 'QUEUED' | 'PROCESSING' | 'INDEXED' | 'FAILED';
  updatedAt: string;
}

@Injectable()
export class DocumentsStore {
  private readonly items = new Map<string, DocumentRecord>();

  constructor() {
    // Seed 2 starter documents so GET /documents works immediately
    const seed: DocumentRecord[] = [
      {
        id: 'doc_msa_2026',
        title: 'Master Services Agreement.pdf',
        mimeType: 'application/pdf',
        status: 'INDEXED',
        updatedAt: '2026-01-15T10:00:00.000Z',
      },
      {
        id: 'doc_vendor_nda',
        title: 'Vendor Mutual NDA.pdf',
        mimeType: 'application/pdf',
        status: 'PENDING_UPLOAD',
        updatedAt: '2026-01-16T14:30:00.000Z',
      },
    ];
    for (const doc of seed) this.items.set(doc.id, doc);
  }

  findAll(): DocumentRecord[] {
    return Array.from(this.items.values());
  }

  findById(id: string): DocumentRecord | undefined {
    return this.items.get(id);
  }

  hasTitle(title: string): boolean {
    const target = title.trim().toLowerCase();
    return this.findAll().some((d) => d.title.toLowerCase() === target);
  }

  create(title: string, mimeType: string): DocumentRecord {
    const doc: DocumentRecord = {
      id: `doc_${randomUUID().slice(0, 8)}`,
      title: title.trim(),
      mimeType: mimeType.trim(),
      status: 'PENDING_UPLOAD',
      updatedAt: new Date().toISOString(),
    };
    this.items.set(doc.id, doc);
    return doc;
  }

  // Your turn in Step 4: add update(id, partial) and delete(id) methods here!
}
```

### Step 3 — Build `GET /documents` with `ETag` & `304` (Lead by Example)

Create `src/documents/documents.controller.ts`. Let's walk through the first endpoint (`GET /documents`) completely so you see how `ETag` and `If-None-Match` work in code:

```typescript
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Res,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Response } from 'express';
import { DocumentsStore } from './documents.store';

function makeEtag(data: unknown): string {
  const hash = createHash('sha256')
    .update(JSON.stringify(data))
    .digest('hex')
    .slice(0, 16);
  return `"${hash}"`;
}

@Controller('documents')
export class DocumentsController {
  // NestJS automatically injects DocumentsStore here!
  constructor(private readonly store: DocumentsStore) {}

  @Get()
  listDocuments(
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const docs = this.store.findAll();
    const etag = makeEtag(docs);

    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, must-revalidate');

    // If the client already has this exact version, return 304 with no body!
    if (ifNoneMatch === etag) {
      res.status(HttpStatus.NOT_MODIFIED);
      return;
    }

    return docs;
  }
}
```

### Step 4 — Now Your Turn: Add `POST`, `PATCH`, `DELETE`, and `HEAD`

Using the exact same pattern, add these methods to `DocumentsController` (and matching helper methods in `DocumentsStore`):

1. **`@Post()` + `@HttpCode(HttpStatus.CREATED)`:**
   - Read `@Body() body: { title?: string; mimeType?: string }`.
   - If `!body?.title?.trim()` or `!body?.mimeType?.includes('/')`, throw `new BadRequestException('Both title and mimeType are required')`.
   - If `this.store.hasTitle(body.title)`, throw `new ConflictException('A document with that title already exists')` (just like Sriniously's duplicate-folder `409` example!).
   - Create the document, set `res.setHeader('Location', '/documents/' + created.id)` and `res.setHeader('ETag', makeEtag(created))`, and return `created`.
2. **`@Patch(':id')`:**
   - Read `@Param('id') id: string` and `@Body() body: { title?: string; status?: DocumentRecord['status'] }`.
   - If the document does not exist, throw `new NotFoundException(...)`.
   - Update only the fields provided, refresh `updatedAt = new Date().toISOString()`, and return the updated record.
3. **`@Delete(':id')` + `@HttpCode(HttpStatus.NO_CONTENT)`:**
   - Delete by ID; if it didn't exist, throw `new NotFoundException(...)`. Return nothing (`void`) so HTTP `204` has an empty body.
4. **`@Head(':id')`:**
   - Look up by ID (throw `404` if missing), set `ETag` and `Cache-Control`, and return nothing.

### Step 5 — Wire Up `DocumentsModule`

Create `src/documents/documents.module.ts` with `controllers: [DocumentsController]` and `providers: [DocumentsStore]`, then add `DocumentsModule` to `imports` in `src/app.module.ts`.

---

## Exercises & Independent Challenges

### Exercise 1 — Watch `ETag` Invalidation in Action
1. Call `GET /documents` and copy the `ETag` header.
2. Call `GET /documents` again with `-H 'If-None-Match: "<your-etag>"'` -> verify you get **`304 Not Modified`** with an empty body.
3. Now create a new document with `POST /documents`.
4. Re-run step 2 with the **old** `ETag` -> verify you now get **`200 OK`** with a **brand-new `ETag`**!

### Exercise 2 — Simulate a Browser CORS Preflight
Run an `OPTIONS` request with `curl` pretending to be a React frontend on `http://localhost:5173` trying to send JSON via `POST`:
```bash
curl -i -X OPTIONS http://localhost:3000/documents \
  -H "Origin: http://localhost:5173" \
  -H "Access-Control-Request-Method: POST" \
  -H "Access-Control-Request-Headers: content-type"
```
Check the response headers—can you spot `Access-Control-Allow-Origin`, `Access-Control-Allow-Methods`, and `Access-Control-Allow-Headers`?

---

## Testing & Verification Instructions

Run these commands against your live DocuFlow server:

```bash
# 1. List documents (check that X-Powered-By is gone and ETag is present)
curl -i http://localhost:3000/documents

# 2. Create a new document (expect 201 Created + Location header)
curl -i -X POST http://localhost:3000/documents \
  -H "Content-Type: application/json" \
  -d '{"title":"Q2 Tax Filing.pdf","mimeType":"application/pdf"}'

# 3. Send the exact same POST again (expect 409 Conflict)
curl -i -X POST http://localhost:3000/documents \
  -H "Content-Type: application/json" \
  -d '{"title":"Q2 Tax Filing.pdf","mimeType":"application/pdf"}'

# 4. Missing fields (expect 400 Bad Request)
curl -i -X POST http://localhost:3000/documents \
  -H "Content-Type: application/json" \
  -d '{"title":""}'

# 5. Partial update with PATCH (expect 200 OK)
curl -i -X PATCH http://localhost:3000/documents/doc_vendor_nda \
  -H "Content-Type: application/json" \
  -d '{"status":"QUEUED"}'

# 6. HEAD check (expect 200 OK with headers and empty body)
curl -I http://localhost:3000/documents/doc_vendor_nda

# 7. Delete (expect 204 No Content with empty body)
curl -i -X DELETE http://localhost:3000/documents/doc_vendor_nda
```

---

## Acceptance Criteria

- [ ] `X-Powered-By` is no longer present in any response header.
- [ ] `GET /documents` returns `200 OK` with `ETag`, and returns `304 Not Modified` when `If-None-Match` matches.
- [ ] `POST /documents` returns `201 Created` with a `Location` header, `400` on invalid input, and `409` on duplicate title.
- [ ] `PATCH /documents/:id` updates the document and changes the `ETag` returned by `GET /documents`.
- [ ] `DELETE /documents/:id` returns `204 No Content` with an empty body (and `404` if not found).
- [ ] `HEAD /documents/:id` returns `200 OK` with `ETag` and no body.
- [ ] `OPTIONS` preflight returns `204 No Content` with valid CORS headers.
- [ ] I read [NestJS Providers](https://docs.nestjs.com/providers) and [NestJS CORS](https://docs.nestjs.com/security/cors) and committed my work.
