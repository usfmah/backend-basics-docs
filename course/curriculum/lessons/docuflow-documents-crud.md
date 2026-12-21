## Where DocuFlow Stands and What We Are Building

At the end of [DocuFlow Milestone 1: Modular Architecture and Test Harness](/lesson/docuflow-modular-architecture), your local `docuflow/` repository is a working Node.js 24 ESM + TypeScript (`nodenext`) + NestJS 12 application with a `/health` feature module and a reusable Vitest + Supertest integration test harness.

In **Milestone 2 (Part 1)**, we build the core **Documents Management API** under `/api/v1/workspaces/:workspaceId/documents`:

- Full workspace-scoped CRUD (`POST`, `GET` collection, `GET` singleton, `PATCH`, `DELETE`).
- Clean three-layer architecture (`DocumentsController` -> `DocumentsService` -> `DocumentsRepository` interface backed by `InMemoryDocumentsRepository`), ready for a seamless one-line swap to PostgreSQL in Module 4.
- Strict runtime DTO validation via `class-validator`, `class-transformer`, and NestJS's global `ValidationPipe` (`whitelist: true`, `forbidNonWhitelisted: true`, `transform: true`) blocking mass-assignment probes like client-supplied `workspaceId` or `status`.
- Proper HTTP wire semantics (`201 Created` + `Location` header, `204 No Content` on `DELETE`, `409 Conflict` on per-workspace case-insensitive duplicate titles, `404 Not Found` across tenant boundaries).
- A centralized `GlobalHttpExceptionFilter` translating NestJS `HttpException`s, domain errors, and unexpected failures into consistent **RFC 9457 Problem Details** (`application/problem+json`) envelopes without leaking stack traces.

---

## Conceptual Prerequisites and Architecture

This milestone directly applies the engineering principles from:

- [HTTP Methods, Status Codes, and Wire Semantics](/lesson/http-methods-status-codes)
- [REST Architecture, Routing, and Resource Modeling](/lesson/rest-routing-resources)
- [Serialization, Deserialization, DTOs, and Runtime Validation](/lesson/serialization-validation-dtos)
- [Controllers, Services, Repositories, and Exception Handling](/lesson/layered-architecture-errors)

```mermaid
flowchart TD
    Req["HTTP Request"] --> Pipe["Global ValidationPipe (whitelist + forbidNonWhitelisted + transform)"]
    Pipe -->|Validation failed| Filter["GlobalHttpExceptionFilter (RFC 9457 Problem Details)"]
    Pipe -->|Valid DTO| Ctrl["DocumentsController (/api/v1/workspaces/:workspaceId/documents)"]
    Ctrl --> Svc["DocumentsService (Domain Rules & Response Mapping)"]
    Svc --> Token["DOCUMENTS_REPOSITORY Interface Token"]
    MemRepo["InMemoryDocumentsRepository"] -. implements .-> Token
    Svc -. throws DomainError .-> Filter
    Ctrl --> Res["HTTP Response (200 / 201 + Location / 204)"]
```

### Target Directory Structure

By the end of this lesson, your `docuflow/` workspace will contain these new and updated files:

```text
docuflow/
├── src/
│   ├── app.module.ts                            (updated: imports DocumentsModule)
│   ├── app.setup.ts                             (new: shared pipe + filter + express config)
│   ├── main.ts                                  (updated: calls configureApp)
│   ├── common/
│   │   ├── errors/
│   │   │   └── domain-errors.ts                 (new: transport-agnostic domain exceptions)
│   │   └── filters/
│   │       └── http-exception.filter.ts         (new: global RFC 9457 Problem Details filter)
│   ├── health/                                  (existing from Milestone 1)
│   └── documents/
│       ├── document.types.ts                    (new: domain types & response DTO)
│       ├── documents.controller.ts              (new: HTTP transport adapter)
│       ├── documents.module.ts                  (new: NestJS DI wiring)
│       ├── documents.repository.ts              (new: repository interface + Symbol token)
│       ├── documents.service.ts                 (new: business rules & projection)
│       ├── in-memory-documents.repository.ts    (new: Map-backed repository adapter)
│       └── dto/
│           ├── create-document.dto.ts           (new: validated create payload)
│           └── update-document.dto.ts           (new: validated patch payload)
└── test/
    └── documents-crud.e2e.test.ts               (new: full CRUD & validation tests)
```

---

## Step 1: Install Runtime Validation Dependencies

Inside your `docuflow/` directory, install `class-validator` and `class-transformer` so NestJS's built-in `ValidationPipe` can transform JSON bodies into DTO class instances and validate decorators at runtime:

```bash
npm install class-validator class-transformer
```

Verify that your `tsconfig.json` (configured in Milestone 1) still includes `"experimentalDecorators": true`, `"emitDecoratorMetadata": true`, `"module": "nodenext"`, and `"moduleResolution": "nodenext"`. Remember that under `nodenext`, all relative TypeScript imports must end with the `.js` extension.

---

## Step 2: Create Domain Exceptions and the Global RFC 9457 Exception Filter

Create `src/common/errors/domain-errors.ts` first. Notice there are zero `@nestjs/common` imports here—these errors belong purely to your domain layer:

```ts
// src/common/errors/domain-errors.ts
export class DomainError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class DocumentNotFoundError extends DomainError {
  constructor(workspaceId: string, documentId: string) {
    super(
      'DOCUMENT_NOT_FOUND',
      `Document "${documentId}" was not found in workspace "${workspaceId}"`,
    );
  }
}

export class DuplicateDocumentTitleError extends DomainError {
  constructor(workspaceId: string, title: string) {
    super(
      'DUPLICATE_DOCUMENT_TITLE',
      `A document titled "${title}" already exists in workspace "${workspaceId}"`,
    );
  }
}

export class IdempotencyConflictError extends DomainError {
  constructor(message = 'Idempotency-Key was already used with a different request payload') {
    super('IDEMPOTENCY_CONFLICT', message);
  }
}
```

Now create `src/common/filters/http-exception.filter.ts`. It handles three categories of failures uniformly and always responds with `Content-Type: application/problem+json; charset=utf-8`:

1. `DomainError` instances (mapped via an explicit table to exact HTTP status codes and Problem Details URIs).
2. NestJS `HttpException` instances (including `ValidationPipe`'s `BadRequestException` carrying an array of validation messages).
3. Any unexpected error (logged server-side; sanitized `500 Internal Server Error` sent to the caller without stack traces).

```ts
// src/common/filters/http-exception.filter.ts
import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { DomainError } from '../errors/domain-errors.js';

interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance: string;
  code: string;
  errors?: string[];
}

const DOMAIN_ERROR_MAP: Record<string, { status: number; title: string; slug: string }> = {
  DOCUMENT_NOT_FOUND: {
    status: HttpStatus.NOT_FOUND,
    title: 'Not Found',
    slug: 'document-not-found',
  },
  DUPLICATE_DOCUMENT_TITLE: {
    status: HttpStatus.CONFLICT,
    title: 'Conflict',
    slug: 'duplicate-document-title',
  },
  IDEMPOTENCY_CONFLICT: {
    status: HttpStatus.CONFLICT,
    title: 'Conflict',
    slug: 'idempotency-conflict',
  },
};

function statusTitle(status: number): string {
  switch (status) {
    case 400:
      return 'Bad Request';
    case 401:
      return 'Unauthorized';
    case 403:
      return 'Forbidden';
    case 404:
      return 'Not Found';
    case 405:
      return 'Method Not Allowed';
    case 409:
      return 'Conflict';
    case 412:
      return 'Precondition Failed';
    case 415:
      return 'Unsupported Media Type';
    case 429:
      return 'Too Many Requests';
    default:
      return status >= 500 ? 'Internal Server Error' : 'HTTP Error';
  }
}

@Catch()
export class GlobalHttpExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<Request>();
    const response = ctx.getResponse<Response>();
    const instance = request.originalUrl || request.url;

    let problem: ProblemDetails;

    if (exception instanceof DomainError) {
      const mapping = DOMAIN_ERROR_MAP[exception.code];
      if (mapping) {
        problem = {
          type: `https://docuflow.local/problems/${mapping.slug}`,
          title: mapping.title,
          status: mapping.status,
          detail: exception.message,
          instance,
          code: exception.code,
        };
      } else {
        problem = {
          type: 'https://docuflow.local/problems/domain-error',
          title: 'Bad Request',
          status: HttpStatus.BAD_REQUEST,
          detail: exception.message,
          instance,
          code: exception.code,
        };
      }
    } else if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const rawResponse = exception.getResponse();

      let detail = exception.message;
      let errors: string[] | undefined;

      if (typeof rawResponse === 'string') {
        detail = rawResponse;
      } else if (rawResponse && typeof rawResponse === 'object') {
        const body = rawResponse as { message?: string | string[] };
        if (Array.isArray(body.message)) {
          errors = body.message;
          detail = 'Request validation failed';
        } else if (typeof body.message === 'string') {
          detail = body.message;
        }
      }

      problem = {
        type: `https://docuflow.local/problems/http-${status}`,
        title: statusTitle(status),
        status,
        detail,
        instance,
        code: errors ? 'VALIDATION_ERROR' : `HTTP_${status}`,
        ...(errors ? { errors } : {}),
      };
    } else {
      // Log full error internally for operators; never leak internals on the wire.
      console.error('[GlobalHttpExceptionFilter] Unhandled exception:', exception);
      problem = {
        type: 'https://docuflow.local/problems/internal-error',
        title: 'Internal Server Error',
        status: HttpStatus.INTERNAL_SERVER_ERROR,
        detail: 'An unexpected internal error occurred',
        instance,
        code: 'INTERNAL_ERROR',
      };
    }

    response
      .status(problem.status)
      .setHeader('Content-Type', 'application/problem+json; charset=utf-8')
      .setHeader('X-Content-Type-Options', 'nosniff')
      .json(problem);
  }
}
```

---

## Step 3: Extract a Shared `configureApp()` Setup Helper

To guarantee that both production (`src/main.ts`) and integration tests (`test/*.e2e.test.ts`) execute the exact same global pipes, filters, and Express settings, create `src/app.setup.ts`:

```ts
// src/app.setup.ts
import { INestApplication, ValidationPipe } from '@nestjs/common';
import type { Express } from 'express';
import { GlobalHttpExceptionFilter } from './common/filters/http-exception.filter.js';

export function configureApp(app: INestApplication): void {
  // Disable Express's default weak ETag generator so our explicit strong SHA-256 ETags
  // are never shadowed or rewritten.
  const expressApp = app.getHttpAdapter().getInstance() as Express;
  expressApp.set('etag', false);

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      // Keep implicit conversion off so query params are parsed strictly, never coerced loosely.
      transformOptions: { enableImplicitConversion: false },
    }),
  );

  app.useGlobalFilters(new GlobalHttpExceptionFilter());
}
```

Update `src/main.ts` so it calls `configureApp(app)` before `app.listen(...)`:

```ts
// src/main.ts
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { configureApp } from './app.setup.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  configureApp(app);

  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? '127.0.0.1';
  await app.listen(port, host);
  console.log(`DocuFlow listening on http://${host}:${port}`);
}

await bootstrap();
```

---

## Step 4: Define Domain Types, Input DTOs, and the Repository Interface

Create `src/documents/document.types.ts`:

```ts
// src/documents/document.types.ts
export const DOCUMENT_STATUSES = [
  'PENDING_UPLOAD',
  'QUEUED',
  'PROCESSING',
  'INDEXED',
  'FAILED',
] as const;

export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export const DOCUMENT_MIME_TYPES = ['application/pdf', 'text/plain'] as const;

export type DocumentMimeType = (typeof DOCUMENT_MIME_TYPES)[number];

export interface DocumentRecord {
  id: string;
  workspaceId: string;
  title: string;
  mimeType: DocumentMimeType;
  status: DocumentStatus;
  createdAt: string;
  updatedAt: string;
}

export interface DocumentResponseDto {
  id: string;
  workspaceId: string;
  title: string;
  mimeType: DocumentMimeType;
  status: DocumentStatus;
  updatedAt: string;
}

export interface CreateDocumentRecordInput {
  workspaceId: string;
  title: string;
  mimeType: DocumentMimeType;
}

export interface ListDocumentsOptions {
  status?: DocumentStatus;
  limit: number;
  offset: number;
}

export interface ListDocumentsResult {
  items: DocumentRecord[];
  total: number;
}
```

Now create the two strict input DTO classes in `src/documents/dto/`. Notice how `@Transform` trims strings *before* `@IsNotEmpty()` and `@MaxLength(160)` execute, and how neither DTO declares `workspaceId`, `status`, `id`, or `updatedAt`—so `forbidNonWhitelisted: true` immediately rejects any mass-assignment attempt with `400 Bad Request`.

```ts
// src/documents/dto/create-document.dto.ts
import { Transform } from 'class-transformer';
import { IsIn, IsNotEmpty, IsString, MaxLength } from 'class-validator';
import {
  DOCUMENT_MIME_TYPES,
  type DocumentMimeType,
} from '../document.types.js';

export class CreateDocumentDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  title!: string;

  @IsString()
  @IsIn(DOCUMENT_MIME_TYPES)
  mimeType!: DocumentMimeType;
}
```

```ts
// src/documents/dto/update-document.dto.ts
import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class UpdateDocumentDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  title!: string;
}
```

Next, define the repository contract and NestJS injection token in `src/documents/documents.repository.ts`:

```ts
// src/documents/documents.repository.ts
import type {
  CreateDocumentRecordInput,
  DocumentRecord,
  ListDocumentsOptions,
  ListDocumentsResult,
} from './document.types.js';

export const DOCUMENTS_REPOSITORY = Symbol('DOCUMENTS_REPOSITORY');

export interface DocumentsRepository {
  create(input: CreateDocumentRecordInput): Promise<DocumentRecord>;
  findById(workspaceId: string, documentId: string): Promise<DocumentRecord | null>;
  listByWorkspace(
    workspaceId: string,
    options: ListDocumentsOptions,
  ): Promise<ListDocumentsResult>;
  updateTitle(
    workspaceId: string,
    documentId: string,
    title: string,
  ): Promise<DocumentRecord>;
  delete(workspaceId: string, documentId: string): Promise<boolean>;
}
```

---

## Step 5: Implement `InMemoryDocumentsRepository`, `DocumentsService`, and `DocumentsController`

Create `src/documents/in-memory-documents.repository.ts`. Pay close attention to three subtle engineering details:

1. **Case-insensitive per-workspace uniqueness**: Mirrors PostgreSQL's `UNIQUE (workspace_id, lower(title))` constraint we will create in Module 4 (`001_workspaces_and_documents.sql`). Two different workspaces *may* share the same title; two documents in the *same* workspace cannot.
2. **Deterministic sorting**: Orders by `updatedAt DESC, id ASC` so pagination order never flickers when two documents share the exact same millisecond timestamp.
3. **Defensive copies (`{ ...record }`)**: Returns shallow clones so no caller outside the repository can accidentally mutate stored records in place.

```ts
// src/documents/in-memory-documents.repository.ts
import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  DocumentNotFoundError,
  DuplicateDocumentTitleError,
} from '../common/errors/domain-errors.js';
import type {
  CreateDocumentRecordInput,
  DocumentRecord,
  ListDocumentsOptions,
  ListDocumentsResult,
} from './document.types.js';
import type { DocumentsRepository } from './documents.repository.js';

@Injectable()
export class InMemoryDocumentsRepository implements DocumentsRepository {
  private readonly records = new Map<string, DocumentRecord>();

  async create(input: CreateDocumentRecordInput): Promise<DocumentRecord> {
    this.assertUniqueTitle(input.workspaceId, input.title);

    const now = new Date().toISOString();
    const record: DocumentRecord = {
      id: `doc_${randomUUID()}`,
      workspaceId: input.workspaceId,
      title: input.title,
      mimeType: input.mimeType,
      status: 'PENDING_UPLOAD',
      createdAt: now,
      updatedAt: now,
    };

    this.records.set(record.id, record);
    return { ...record };
  }

  async findById(
    workspaceId: string,
    documentId: string,
  ): Promise<DocumentRecord | null> {
    const record = this.records.get(documentId);
    if (!record || record.workspaceId !== workspaceId) {
      return null;
    }
    return { ...record };
  }

  async listByWorkspace(
    workspaceId: string,
    options: ListDocumentsOptions,
  ): Promise<ListDocumentsResult> {
    const matching = Array.from(this.records.values())
      .filter(
        (doc) =>
          doc.workspaceId === workspaceId &&
          (options.status === undefined || doc.status === options.status),
      )
      .sort((a, b) => {
        if (a.updatedAt !== b.updatedAt) {
          return b.updatedAt.localeCompare(a.updatedAt);
        }
        return a.id.localeCompare(b.id);
      });

    const slice = matching
      .slice(options.offset, options.offset + options.limit)
      .map((doc) => ({ ...doc }));

    return {
      items: slice,
      total: matching.length,
    };
  }

  async updateTitle(
    workspaceId: string,
    documentId: string,
    title: string,
  ): Promise<DocumentRecord> {
    const existing = this.records.get(documentId);
    if (!existing || existing.workspaceId !== workspaceId) {
      throw new DocumentNotFoundError(workspaceId, documentId);
    }

    this.assertUniqueTitle(workspaceId, title, documentId);

    const updated: DocumentRecord = {
      ...existing,
      title,
      updatedAt: new Date().toISOString(),
    };

    this.records.set(documentId, updated);
    return { ...updated };
  }

  async delete(workspaceId: string, documentId: string): Promise<boolean> {
    const existing = this.records.get(documentId);
    if (!existing || existing.workspaceId !== workspaceId) {
      return false;
    }
    return this.records.delete(documentId);
  }

  private assertUniqueTitle(
    workspaceId: string,
    title: string,
    excludeDocumentId?: string,
  ): void {
    const normalized = title.toLowerCase();
    for (const doc of this.records.values()) {
      if (
        doc.workspaceId === workspaceId &&
        doc.id !== excludeDocumentId &&
        doc.title.toLowerCase() === normalized
      ) {
        throw new DuplicateDocumentTitleError(workspaceId, title);
      }
    }
  }
}
```

Now create `src/documents/documents.service.ts`. Notice how `toResponseDto` explicitly projects public fields (omitting internal fields like `createdAt` or future storage keys until the API contract exposes them):

```ts
// src/documents/documents.service.ts
import { Inject, Injectable } from '@nestjs/common';
import { DocumentNotFoundError } from '../common/errors/domain-errors.js';
import {
  DOCUMENTS_REPOSITORY,
  type DocumentsRepository,
} from './documents.repository.js';
import type {
  DocumentRecord,
  DocumentResponseDto,
  ListDocumentsOptions,
} from './document.types.js';
import type { CreateDocumentDto } from './dto/create-document.dto.js';
import type { UpdateDocumentDto } from './dto/update-document.dto.js';

@Injectable()
export class DocumentsService {
  constructor(
    @Inject(DOCUMENTS_REPOSITORY)
    private readonly repository: DocumentsRepository,
  ) {}

  async createDocument(
    workspaceId: string,
    dto: CreateDocumentDto,
  ): Promise<DocumentResponseDto> {
    const record = await this.repository.create({
      workspaceId,
      title: dto.title,
      mimeType: dto.mimeType,
    });
    return this.toResponseDto(record);
  }

  async listDocuments(
    workspaceId: string,
    options: ListDocumentsOptions,
  ): Promise<{ items: DocumentResponseDto[]; total: number }> {
    const { items, total } = await this.repository.listByWorkspace(
      workspaceId,
      options,
    );
    return {
      items: items.map((doc) => this.toResponseDto(doc)),
      total,
    };
  }

  async getDocument(
    workspaceId: string,
    documentId: string,
  ): Promise<DocumentResponseDto> {
    const record = await this.repository.findById(workspaceId, documentId);
    if (!record) {
      throw new DocumentNotFoundError(workspaceId, documentId);
    }
    return this.toResponseDto(record);
  }

  async updateDocument(
    workspaceId: string,
    documentId: string,
    dto: UpdateDocumentDto,
  ): Promise<DocumentResponseDto> {
    const updated = await this.repository.updateTitle(
      workspaceId,
      documentId,
      dto.title,
    );
    return this.toResponseDto(updated);
  }

  async deleteDocument(workspaceId: string, documentId: string): Promise<void> {
    const deleted = await this.repository.delete(workspaceId, documentId);
    if (!deleted) {
      throw new DocumentNotFoundError(workspaceId, documentId);
    }
  }

  private toResponseDto(record: DocumentRecord): DocumentResponseDto {
    return {
      id: record.id,
      workspaceId: record.workspaceId,
      title: record.title,
      mimeType: record.mimeType,
      status: record.status,
      updatedAt: record.updatedAt,
    };
  }
}
```

Now create `src/documents/documents.controller.ts`. Notice how thin the controller is: it deals strictly with HTTP routes, status codes, `Location` header, and delegating to `DocumentsService`. Using `@Res({ passthrough: true }) res: Response` lets us set response headers while still letting NestJS serialize the returned object automatically!

```ts
// src/documents/documents.controller.ts
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { DocumentsService } from './documents.service.js';
import { CreateDocumentDto } from './dto/create-document.dto.js';
import { UpdateDocumentDto } from './dto/update-document.dto.js';

@Controller('api/v1/workspaces/:workspaceId/documents')
export class DocumentsController {
  constructor(private readonly documentsService: DocumentsService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createDocument(
    @Param('workspaceId') workspaceId: string,
    @Body() dto: CreateDocumentDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const created = await this.documentsService.createDocument(workspaceId, dto);
    res.setHeader(
      'Location',
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/documents/${created.id}`,
    );
    return created;
  }

  @Get()
  async listDocuments(@Param('workspaceId') workspaceId: string) {
    const { items, total } = await this.documentsService.listDocuments(
      workspaceId,
      { limit: 20, offset: 0 },
    );
    return {
      data: items,
      pagination: {
        total,
        limit: 20,
        offset: 0,
        hasMore: items.length < total,
      },
    };
  }

  @Get(':documentId')
  async getDocument(
    @Param('workspaceId') workspaceId: string,
    @Param('documentId') documentId: string,
  ) {
    return this.documentsService.getDocument(workspaceId, documentId);
  }

  @Patch(':documentId')
  async updateDocument(
    @Param('workspaceId') workspaceId: string,
    @Param('documentId') documentId: string,
    @Body() dto: UpdateDocumentDto,
  ) {
    return this.documentsService.updateDocument(workspaceId, documentId, dto);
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

Wire the module in `src/documents/documents.module.ts`:

```ts
// src/documents/documents.module.ts
import { Module } from '@nestjs/common';
import { DocumentsController } from './documents.controller.js';
import { DOCUMENTS_REPOSITORY } from './documents.repository.js';
import { DocumentsService } from './documents.service.js';
import { InMemoryDocumentsRepository } from './in-memory-documents.repository.js';

@Module({
  controllers: [DocumentsController],
  providers: [
    DocumentsService,
    {
      provide: DOCUMENTS_REPOSITORY,
      useClass: InMemoryDocumentsRepository,
    },
  ],
  exports: [DocumentsService],
})
export class DocumentsModule {}
```

And import `DocumentsModule` inside `src/app.module.ts`:

```ts
// src/app.module.ts
import { Module } from '@nestjs/common';
import { DocumentsModule } from './documents/documents.module.js';
import { HealthModule } from './health/health.module.js';

@Module({
  imports: [HealthModule, DocumentsModule],
})
export class AppModule {}
```

---

## Step 6: Run Locally and Inspect Wire Responses with `curl`

Run type-checking and start the development server:

```bash
npm run typecheck
npm run dev
```

In a second terminal, test creation, mass-assignment rejection, and duplicate conflict:

```bash
# 1. Create a valid document -> 201 Created + Location header
curl -i -X POST http://127.0.0.1:3000/api/v1/workspaces/ws_alpha/documents \
  -H "Content-Type: application/json" \
  -d '{"title":"  Architecture Spec  ","mimeType":"application/pdf"}'

# 2. Attempt mass assignment (supplying workspaceId and status) -> 400 Problem Details
curl -i -X POST http://127.0.0.1:3000/api/v1/workspaces/ws_alpha/documents \
  -H "Content-Type: application/json" \
  -d '{"title":"Forged","mimeType":"text/plain","workspaceId":"ws_victim","status":"INDEXED"}'

# 3. Attempt duplicate title in same workspace (case-insensitive) -> 409 Problem Details
curl -i -X POST http://127.0.0.1:3000/api/v1/workspaces/ws_alpha/documents \
  -H "Content-Type: application/json" \
  -d '{"title":"architecture spec","mimeType":"text/plain"}'
```

Expected output for request 1:

```http
HTTP/1.1 201 Created
Location: /api/v1/workspaces/ws_alpha/documents/doc_...
Content-Type: application/json; charset=utf-8

{"id":"doc_...","workspaceId":"ws_alpha","title":"Architecture Spec","mimeType":"application/pdf","status":"PENDING_UPLOAD","updatedAt":"2026-..."}
```

Expected output for request 2:

```http
HTTP/1.1 400 Bad Request
Content-Type: application/problem+json; charset=utf-8
X-Content-Type-Options: nosniff

{"type":"https://docuflow.local/problems/http-400","title":"Bad Request","status":400,"detail":"Request validation failed","instance":"/api/v1/workspaces/ws_alpha/documents","code":"VALIDATION_ERROR","errors":["property workspaceId should not exist","property status should not exist"]}
```

---

## Step 7: Automated Vitest + Supertest CRUD & Validation Suite

Create `test/documents-crud.e2e.test.ts` to verify every CRUD transition, mass-assignment defense, workspace isolation, and RFC 9457 error response:

```ts
// test/documents-crud.e2e.test.ts
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';

describe('Documents API — CRUD, Validation, and Error Envelopes', () => {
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

  it('creates, reads, lists, updates, and deletes a document with proper HTTP semantics', async () => {
    const server = app.getHttpServer();

    // 1. POST -> 201 Created + Location header + trimmed title
    const createdRes = await request(server)
      .post('/api/v1/workspaces/ws_alpha/documents')
      .send({ title: '  Q4 Architecture  ', mimeType: 'application/pdf' })
      .expect(201);

    const created = createdRes.body;
    expect(created.id).toMatch(/^doc_/);
    expect(created.workspaceId).toBe('ws_alpha');
    expect(created.title).toBe('Q4 Architecture');
    expect(created.mimeType).toBe('application/pdf');
    expect(created.status).toBe('PENDING_UPLOAD');
    expect(createdRes.headers.location).toBe(
      `/api/v1/workspaces/ws_alpha/documents/${created.id}`,
    );

    // 2. GET singleton -> 200 OK
    const fetchedRes = await request(server)
      .get(`/api/v1/workspaces/ws_alpha/documents/${created.id}`)
      .expect(200);
    expect(fetchedRes.body).toEqual(created);

    // 3. GET collection -> 200 OK with pagination envelope
    const listRes = await request(server)
      .get('/api/v1/workspaces/ws_alpha/documents')
      .expect(200);
    expect(listRes.body.data).toHaveLength(1);
    expect(listRes.body.pagination).toEqual({
      total: 1,
      limit: 20,
      offset: 0,
      hasMore: false,
    });

    // 4. PATCH title -> 200 OK
    const patchedRes = await request(server)
      .patch(`/api/v1/workspaces/ws_alpha/documents/${created.id}`)
      .send({ title: '  Q4 Architecture (Final)  ' })
      .expect(200);
    expect(patchedRes.body.title).toBe('Q4 Architecture (Final)');

    // 5. DELETE -> 204 No Content with empty body
    const deletedRes = await request(server)
      .delete(`/api/v1/workspaces/ws_alpha/documents/${created.id}`)
      .expect(204);
    expect(deletedRes.text).toBe('');

    // 6. Second DELETE -> 404 Problem Details
    const secondDel = await request(server)
      .delete(`/api/v1/workspaces/ws_alpha/documents/${created.id}`)
      .expect(404);
    expect(secondDel.headers['content-type']).toContain('application/problem+json');
    expect(secondDel.body.code).toBe('DOCUMENT_NOT_FOUND');
  });

  it('rejects mass-assignment fields and invalid payloads with 400 Problem Details', async () => {
    const server = app.getHttpServer();

    const massAssign = await request(server)
      .post('/api/v1/workspaces/ws_alpha/documents')
      .send({
        title: 'Safe Title',
        mimeType: 'text/plain',
        workspaceId: 'ws_victim',
        status: 'INDEXED',
      })
      .expect(400);

    expect(massAssign.headers['content-type']).toContain('application/problem+json');
    expect(massAssign.body.code).toBe('VALIDATION_ERROR');
    expect(massAssign.body.errors).toEqual(
      expect.arrayContaining([
        'property workspaceId should not exist',
        'property status should not exist',
      ]),
    );

    await request(server)
      .post('/api/v1/workspaces/ws_alpha/documents')
      .send({ title: '   ', mimeType: 'text/plain' })
      .expect(400);

    await request(server)
      .post('/api/v1/workspaces/ws_alpha/documents')
      .send({ title: 'Bad Mime', mimeType: 'text/html' })
      .expect(400);
  });

  it('enforces case-insensitive title uniqueness per workspace and isolates tenants', async () => {
    const server = app.getHttpServer();

    const created = await request(server)
      .post('/api/v1/workspaces/ws_alpha/documents')
      .send({ title: 'Onboarding Guide', mimeType: 'text/plain' })
      .expect(201);

    // Same workspace, different casing -> 409 Conflict
    const dup = await request(server)
      .post('/api/v1/workspaces/ws_alpha/documents')
      .send({ title: 'onboarding guide', mimeType: 'application/pdf' })
      .expect(409);
    expect(dup.body.code).toBe('DUPLICATE_DOCUMENT_TITLE');

    // Different workspace with identical title -> 201 Created (allowed!)
    await request(server)
      .post('/api/v1/workspaces/ws_beta/documents')
      .send({ title: 'Onboarding Guide', mimeType: 'text/plain' })
      .expect(201);

    // Cross-workspace GET and PATCH must return 404
    await request(server)
      .get(`/api/v1/workspaces/ws_beta/documents/${created.body.id}`)
      .expect(404);

    await request(server)
      .patch(`/api/v1/workspaces/ws_beta/documents/${created.body.id}`)
      .send({ title: 'Hijacked' })
      .expect(404);
  });
});
```

Run the test suite:

```bash
npm test
```

Expected output:

```text
✓ test/documents-crud.e2e.test.ts (3 tests)
Test Files  2 passed (2)
```

---

## Troubleshooting and Debugging Guide

- **Error: `Cannot find module './documents.service.js'`**: Under TypeScript `moduleResolution: "nodenext"`, every relative import in `.ts` files must include the `.js` extension (TypeScript resolves `.js` imports to `.ts` sources at compile time and Vitest resolves them at test time).
- **`ValidationPipe` ignores decorators or fails to transform DTOs**: Ensure `import 'reflect-metadata';` runs at the top of both `src/main.ts` and your test files, and confirm `emitDecoratorMetadata: true` is enabled in `tsconfig.json`.
- **Tests return default NestJS `{ statusCode, message, error }` instead of `application/problem+json`**: You forgot to call `configureApp(app)` inside `beforeEach` in your test file before `await app.init()`.
- **Unknown fields are silently stripped instead of returning `400`**: Verify both `whitelist: true` AND `forbidNonWhitelisted: true` are set in `ValidationPipe` (`forbidNonWhitelisted` has no effect unless `whitelist: true` is also enabled).

---

## Independent Challenges and Acceptance Criteria

### Independent Challenges

1. **Reject `PATCH` with forbidden fields**: Add a test verifying that `PATCH /api/v1/workspaces/ws_alpha/documents/:id` with `{ "title": "Valid", "status": "INDEXED" }` or `{ "mimeType": "text/plain" }` returns `400 Bad Request` (`VALIDATION_ERROR`).
2. **Same-title `PATCH` idempotency**: Verify what happens if a client sends `PATCH` with the document's *existing* title (different casing or exact same title). Because `assertUniqueTitle` excludes `documentId`, renaming `"Guide"` to `"GUIDE"` succeeds without triggering a self-conflict `409`. Write a test locking in this behavior.

### Milestone 2 (Part 1) Acceptance Criteria Checklist

- [ ] `POST /api/v1/workspaces/:workspaceId/documents` returns `201 Created`, a `Location` header, and a trimmed `DocumentResponseDto` with `status: "PENDING_UPLOAD"`.
- [ ] Unknown properties (`workspaceId`, `status`, `id`), invalid `mimeType`, and empty/whitespace-only titles are rejected with `400 Bad Request` and `Content-Type: application/problem+json`.
- [ ] Per-workspace case-insensitive title uniqueness returns `409 Conflict` (`DUPLICATE_DOCUMENT_TITLE`) while allowing identical titles in different workspaces.
- [ ] Cross-workspace `GET`, `PATCH`, and `DELETE` requests return `404 Not Found` (`DOCUMENT_NOT_FOUND`).
- [ ] `DELETE` returns `204 No Content` with an empty body, and a repeated `DELETE` returns `404 Not Found`.
- [ ] `DocumentsService` depends strictly on the `DOCUMENTS_REPOSITORY` interface token, with zero HTTP or storage-engine coupling.

---

## References and Further Reading

- [NestJS Controllers](https://docs.nestjs.com/controllers)
- [NestJS ValidationPipe](https://docs.nestjs.com/techniques/validation)
- [NestJS Exception Filters](https://docs.nestjs.com/exception-filters)
- [RFC 9457: Problem Details for HTTP APIs](https://www.rfc-editor.org/rfc/rfc9457)
