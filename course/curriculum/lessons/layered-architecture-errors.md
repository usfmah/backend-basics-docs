## Prerequisites and Learning Objectives

Before starting this lesson, review [Dependency Injection, Inversion of Control, and Providers](/lesson/di-ioc-providers), [Middleware, Pipes, Guards, Interceptors, and Exception Filters](/lesson/nestjs-request-lifecycle), and [Serialization, Deserialization, DTOs, and Runtime Validation](/lesson/serialization-validation-dtos).

By the end of this lesson, you will be able to:

- Assign clear, non-overlapping responsibilities to **Controllers**, **Services**, and **Repositories**.
- Apply the **Dependency Inversion Principle** using repository interfaces and NestJS injection tokens so storage implementations can be swapped from in-memory maps to PostgreSQL without rewriting business logic.
- Separate transport-agnostic **domain exceptions** from HTTP status codes.
- Design a global `HttpExceptionFilter` that maps every expected and unexpected failure into a consistent **RFC 9457 Problem Details** JSON envelope without ever leaking stack traces or internal infrastructure details.

---

## The Motivating Engineering Problem

When engineers first build an API, it is tempting to put everything inside the controller method:

```ts
// Conceptual anti-pattern — tightly coupled "Fat Controller"
@Post()
async create(@Param('workspaceId') ws: string, @Body() body: any, @Res() res: Response) {
  try {
    const title = body.title.trim();
    const row = await pool.query(
      'INSERT INTO documents(workspace_id, title) VALUES($1, $2) RETURNING *',
      [ws, title],
    );
    res.status(201).json(row.rows[0]);
  } catch (err: any) {
    if (err.code === '23505') {
      res.status(409).json({ err: 'duplicate!' });
    } else {
      res.status(500).json({ message: err.message, stack: err.stack });
    }
  }
}
```

Four painful failure modes emerge almost immediately as the codebase grows:

1. **Untestable business logic.** You cannot unit-test title normalization, quota rules, or state transitions without booting a live PostgreSQL database and constructing fake Express `Response` objects.
2. **Duplicated rules across entry points.** When Module 7 adds a background worker or Module 10 adds a webhook processor that also reads or updates documents, the logic trapped inside the HTTP controller cannot be reused without copy-pasting SQL.
3. **Inconsistent error envelopes.** One endpoint returns `{ "err": "duplicate!" }`, another returns `{ "error": "not found" }`, and NestJS's default pipe returns `{ "statusCode": 400, "message": [...], "error": "Bad Request" }`. Frontend and SDK clients have to write fragile `if/else` parsing for every endpoint.
4. **Information disclosure in production.** Returning `err.message` and `err.stack` on unexpected errors exposes database table names, SQL queries, filesystem paths, and dependency versions directly to attackers.

Layered architecture and centralized exception translation solve all four problems systematically.

---

## The Three-Layer Responsibility Contract

A clean backend feature module divides work into three distinct layers, each with strict boundaries about what it **owns** and what it is **forbidden** to know.

### 1. Controller Layer (HTTP Transport Adapter)

- **Owns**: Route paths and HTTP verbs (`@Get`, `@Post`, `@Patch`, `@Delete`, `@Head`), parameter extraction (`@Param`, `@Query`, `@Body`, `@Headers`), invoking the validation boundary, setting HTTP status codes (`201`, `204`, `304`) and HTTP headers (`Location`, `ETag`, `Cache-Control`), and delegating work to a service.
- **Forbidden**: Writing SQL, enforcing business invariants (like duplicate-title checks or state-machine transitions), holding mutable in-memory state, or catching low-level database error codes.

### 2. Service Layer (Domain & Application Logic)

- **Owns**: Business workflows, domain invariants (e.g., normalizing titles, checking allowed status transitions, coordinating document creation with idempotency records or quota checks), mapping domain entities to response DTOs, and throwing **domain exceptions** (`DocumentNotFoundError`, `DuplicateDocumentTitleError`).
- **Forbidden**: Importing Express `Request`/`Response` types, constructing HTTP headers, or writing raw storage queries. A well-written service does not even know whether it was invoked by an HTTP controller, a CLI script, or a background worker.

### 3. Repository Layer (Persistence Adapter)

- **Owns**: Reading and writing domain records to a backing store (an in-memory `Map` in Module 3, PostgreSQL via `pg` in Module 4, or an ORM), enforcing storage-level constraints (such as per-workspace uniqueness), and translating storage-specific errors (like PostgreSQL `23505 unique_violation`) into domain exceptions (`DuplicateDocumentTitleError`).
- **Forbidden**: HTTP concepts, authentication logic, or cross-feature orchestration.

| Layer | Knows About HTTP? | Knows About Business Rules? | Knows About Storage / SQL? |
| :--- | :--- | :--- | :--- |
| **Controller** | Yes | No | No |
| **Service** | No | Yes | Only through a `Repository` interface |
| **Repository** | No | Storage invariants only | Yes |

---

## Dependency Inversion with Repository Interfaces

In a naive layered design, `DocumentsService` imports `PostgresDocumentsRepository` directly. That means the high-level business logic depends directly on low-level database plumbing—making Milestone 2 (before PostgreSQL is introduced) and fast unit tests awkward.

The **Dependency Inversion Principle (DIP)** flips that arrow:

1. Define a narrow TypeScript interface (`DocumentsRepository`) owned by the domain layer.
2. `DocumentsService` depends **only** on `DocumentsRepository`.
3. Concrete adapters (`InMemoryDocumentsRepository` in Milestone 2, `PostgresDocumentsRepository` in Milestone 3) implement `DocumentsRepository`.

```mermaid
flowchart TD
    Ctrl["DocumentsController (HTTP Transport)"] --> Svc["DocumentsService (Business Rules)"]
    Svc --> RepoIface["DocumentsRepository Interface (Contract)"]
    MemRepo["InMemoryDocumentsRepository (Module 3)"] -. implements .-> RepoIface
    PgRepo["PostgresDocumentsRepository (Module 4)"] -. implements .-> RepoIface
```

### The TypeScript + NestJS Injection Token Pattern

Remember from [Serialization, Deserialization, DTOs, and Runtime Validation](/lesson/serialization-validation-dtos) that TypeScript interfaces vanish at runtime. Therefore, NestJS's DI container cannot look up a provider by `interface DocumentsRepository`.

Instead, as introduced in [Dependency Injection, Inversion of Control, and Providers](/lesson/di-ioc-providers), we pair the interface with a runtime **injection token** (a `Symbol`):

```ts
// src/documents/documents.repository.ts (conceptual preview)
export const DOCUMENTS_REPOSITORY = Symbol('DOCUMENTS_REPOSITORY');

export interface DocumentsRepository {
  create(input: CreateDocumentRecordInput): Promise<DocumentRecord>;
  findById(workspaceId: string, documentId: string): Promise<DocumentRecord | null>;
  listByWorkspace(workspaceId: string, options: ListDocumentsOptions): Promise<ListDocumentsResult>;
  updateTitle(workspaceId: string, documentId: string, title: string): Promise<DocumentRecord>;
  delete(workspaceId: string, documentId: string): Promise<boolean>;
}
```

Then in `DocumentsService`:

```ts
@Injectable()
export class DocumentsService {
  constructor(
    @Inject(DOCUMENTS_REPOSITORY)
    private readonly repository: DocumentsRepository,
  ) {}
}
```

And in `DocumentsModule`:

```ts
@Module({
  controllers: [DocumentsController],
  providers: [
    DocumentsService,
    {
      provide: DOCUMENTS_REPOSITORY,
      useClass: InMemoryDocumentsRepository,
    },
  ],
})
export class DocumentsModule {}
```

When we introduce PostgreSQL in Module 4, we swap **one line** in `DocumentsModule` (`useClass: PostgresDocumentsRepository`)—and `DocumentsService`, `DocumentsController`, and all HTTP contract tests continue working unchanged! Notice also that every repository method returns a `Promise<...>` even when backed by an in-memory `Map` in Module 3. Making the interface asynchronous from day one avoids a breaking signature rewrite when real network I/O arrives in Module 4.

---

## Domain Exceptions vs HTTP Exceptions and RFC 9457 Problem Details

When a document does not exist or a title collides within a workspace, should `DocumentsService` throw NestJS's `NotFoundException` or a domain-specific `DocumentNotFoundError`?

- **NestJS `HttpException` subclasses** (`BadRequestException`, `NotFoundException`, `ConflictException`) are convenient inside controllers and pipes where HTTP semantics directly apply.
- **Domain exceptions** (`DocumentNotFoundError`, `DuplicateDocumentTitleError`, `IdempotencyConflictError`) are plain `Error` subclasses with stable machine-readable error codes (`DOCUMENT_NOT_FOUND`, `DUPLICATE_DOCUMENT_TITLE`). They keep services and repositories completely decoupled from HTTP, so a background worker calling `documentsService` can catch `DocumentNotFoundError` cleanly without importing `@nestjs/common`.

### Consistent Error Envelopes with RFC 9457 Problem Details

RFC 9457 (*Problem Details for HTTP APIs*, superseding RFC 7807) defines a standard JSON schema with `Content-Type: application/problem+json` for HTTP error responses:

```json
{
  "type": "https://docuflow.local/problems/duplicate-document-title",
  "title": "Conflict",
  "status": 409,
  "detail": "A document titled \"Q4 Architecture\" already exists in workspace ws_alpha",
  "instance": "/api/v1/workspaces/ws_alpha/documents",
  "code": "DUPLICATE_DOCUMENT_TITLE"
}
```

Every field has a clear purpose:

- `type`: A stable URI identifying the problem class (allows automated clients to branch reliably).
- `title`: A short, human-readable summary of the problem type (does not vary between occurrences).
- `status`: The HTTP status code echoed in the body for convenience when inspecting logs.
- `detail`: A specific, safe explanation for this occurrence (never raw SQL or stack traces!).
- `instance`: The request URI that triggered the problem.
- `code` (extension member): A concise uppercase machine-readable error code (`VALIDATION_ERROR`, `DOCUMENT_NOT_FOUND`, `DUPLICATE_DOCUMENT_TITLE`, `INTERNAL_ERROR`).
- `errors` (optional extension member on `400` validation failures): An array of field-level validation issues so UIs can highlight exact inputs.

### How the Global `HttpExceptionFilter` Works

A single global exception filter registered in `main.ts` (and in the Supertest test harness!) catches **every** thrown value—whether it originated from a pipe (`ValidationPipe`), a guard, a controller (`HttpException`), a service (`DomainError`), or an unexpected runtime bug (`TypeError`, database disconnect):

```mermaid
sequenceDiagram
    participant C as "HTTP Client"
    participant Ctrl as "DocumentsController"
    participant Svc as "DocumentsService"
    participant Repo as "DocumentsRepository"
    participant Filter as "GlobalHttpExceptionFilter"

    C->>Ctrl: "POST /api/v1/workspaces/ws_alpha/documents"
    Ctrl->>Svc: "createDocument(ws_alpha, dto)"
    Svc->>Repo: "create(...)"
    Repo--xSvc: "throws DuplicateDocumentTitleError"
    Svc--xCtrl: "propagates DomainError"
    Ctrl--xFilter: "uncaught in handler -> NestJS routes to Filter"
    Note over Filter: "Maps DomainError -> 409 Problem Details (no stack trace)"
    Filter-->>C: "409 Conflict (application/problem+json)"
```

For unexpected, unclassified errors (`!(err instanceof HttpException)` and `!(err instanceof DomainError)`):

1. Log the full error message and stack trace **server-side** (to `stderr` / structured logger) for operators.
2. Return a sanitized `500 Internal Server Error` Problem Details response with `"detail": "An unexpected internal error occurred"` and `"code": "INTERNAL_ERROR"`.

---

## Executable Local Experiment: 3-Layer Architecture and Centralized Error Mapping

Let us run a complete, zero-dependency Node.js 24 program that wires a 3-layer stack (`DocumentsController` -> `DocumentsService` -> `DocumentsRepository`), swaps in a failing repository adapter to simulate an unexpected database crash, and verifies that a centralized RFC 9457 exception boundary translates every error cleanly without leaking internals.

Save this file as `layered-errors-lab.mjs` (dependencies: Node.js 24 built-ins only):

**Assembly guide for `layered-errors-lab.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Represent business failures as named errors carrying stable codes.**

```js part=build-layered-architecture-errors-layered-errors-lab-mjs
// layered-errors-lab.mjs — Node.js 24 built-ins only
import assert from 'node:assert/strict';

// --- Domain Error Hierarchy (transport-agnostic) ---
class DomainError extends Error {
  constructor(code, message, metadata = {}) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.metadata = metadata;
  }
}

class DocumentNotFoundError extends DomainError {
  constructor(workspaceId, documentId) {
    super(
      'DOCUMENT_NOT_FOUND',
      `Document "${documentId}" was not found in workspace "${workspaceId}"`,
    );
  }
}

class DuplicateDocumentTitleError extends DomainError {
  constructor(workspaceId, title) {
    super(
      'DUPLICATE_DOCUMENT_TITLE',
      `A document titled "${title}" already exists in workspace "${workspaceId}"`,
    );
  }
}
```

Callers should be able to branch without matching translated messages. Check that both subclasses satisfy instanceof DomainError and retain their distinct codes.

**2 · Make the in-memory adapter enforce title uniqueness and generate record identity.**

```js part=build-layered-architecture-errors-layered-errors-lab-mjs
// --- Repository Adapter 1: In-Memory Implementation ---
class InMemoryDocumentsRepository {
  constructor() {
    this.byId = new Map();
    this.seq = 1;
  }

  async create({ workspaceId, title, mimeType }) {
    const normalized = title.toLowerCase();
    for (const doc of this.byId.values()) {
      if (doc.workspaceId === workspaceId && doc.title.toLowerCase() === normalized) {
        throw new DuplicateDocumentTitleError(workspaceId, title);
      }
    }
    const record = {
      id: `doc_${this.seq++}`,
      workspaceId,
      title,
      mimeType,
      status: 'PENDING_UPLOAD',
      updatedAt: new Date().toISOString(),
    };
    this.byId.set(record.id, record);
    return record;
  }
```

Keep duplicate detection in the same operation as insertion. Trace two titles differing only by case. A real concurrent database needs a unique constraint to close the race.

::::exercise{id="build-layered-architecture-errors-layered-errors-lab-mjs-3" type="your-turn" title="Keep lookups inside the workspace"}

Continue `layered-errors-lab.mjs` at the current insertion point. Add async findById(workspaceId, documentId) using this.byId. Return null for both an unknown ID and an existing record in another tenant. Close the class.

:::hint
The map key contains no workspace information.
:::

:::hint
Check existence before accessing record.workspaceId. Return the record only on equality.
:::

:::solution
```js part=build-layered-architecture-errors-layered-errors-lab-mjs
  async findById(workspaceId, documentId) {
    const record = this.byId.get(documentId);
    if (!record || record.workspaceId !== workspaceId) {
      return null;
    }
    return record;
  }
}
```

Try a known ID under the wrong workspace. A null result lets the service produce the same outward failure as a missing ID. This implementation still shares mutable references, which the practical repository will address.
:::
::::

**4 · Swap in a failing adapter without changing the service contract.**

```js part=build-layered-architecture-errors-layered-errors-lab-mjs
// --- Repository Adapter 2: Simulated Crashing DB Adapter ---
class CrashingDocumentsRepository {
  async create() {
    throw new Error('ECONNREFUSED 127.0.0.1:56432 password=localonly');
  }
  async findById() {
    throw new Error('relation "documents" does not exist');
  }
}
```

An asynchronous throw rejects the returned promise. Use this controlled failure to exercise the unknown-error branch without depending on a real database outage.

**5 · Express use cases in terms of repository outcomes.**

```js part=build-layered-architecture-errors-layered-errors-lab-mjs
// --- Service Layer (Zero HTTP imports, depends only on repository contract) ---
class DocumentsService {
  constructor(repository) {
    this.repository = repository;
  }

  async createDocument(workspaceId, dto) {
    return this.repository.create({
      workspaceId,
      title: dto.title.trim(),
      mimeType: dto.mimeType,
    });
  }

  async getDocument(workspaceId, documentId) {
    const doc = await this.repository.findById(workspaceId, documentId);
    if (!doc) {
      throw new DocumentNotFoundError(workspaceId, documentId);
    }
    return doc;
  }
}
```

The service can distinguish expected absence from an operational exception. Check that only absence becomes a document-not-found error. A blanket catch would hide outages as missing documents.

**6 · Translate known domain codes into HTTP problems.**

```js part=build-layered-architecture-errors-layered-errors-lab-mjs
// --- Centralized RFC 9457 Problem Details Exception Filter ---
const DOMAIN_STATUS_MAP = new Map([
  ['DOCUMENT_NOT_FOUND', { status: 404, title: 'Not Found', slug: 'document-not-found' }],
  ['DUPLICATE_DOCUMENT_TITLE', { status: 409, title: 'Conflict', slug: 'duplicate-document-title' }],
]);

function mapErrorToProblemDetails(err, instancePath, serverLogs) {
  if (err instanceof DomainError && DOMAIN_STATUS_MAP.has(err.code)) {
    const spec = DOMAIN_STATUS_MAP.get(err.code);
    return {
      status: spec.status,
      contentType: 'application/problem+json',
      body: {
        type: `https://docuflow.local/problems/${spec.slug}`,
        title: spec.title,
        status: spec.status,
        detail: err.message,
        instance: instancePath,
        code: err.code,
      },
    };
  }
```

Mapping at this boundary allows the same service to support another transport. Trace the duplicate case to 409 and inspect the public fields for unintended metadata.

**7 · Keep unexpected diagnostics on the server.**

```js part=build-layered-architecture-errors-layered-errors-lab-mjs
  // Unexpected failure: log full details internally, return sanitized 500 externally
  serverLogs.push({ level: 'error', path: instancePath, internalError: err?.message ?? String(err) });
  return {
    status: 500,
    contentType: 'application/problem+json',
    body: {
      type: 'https://docuflow.local/problems/internal-error',
      title: 'Internal Server Error',
      status: 500,
      detail: 'An unexpected internal error occurred',
      instance: instancePath,
      code: 'INTERNAL_ERROR',
    },
  };
}
```

A generic 500 conceals implementation details. Compare the internal log entry with the response in the final scenario and ensure sensitive details do not cross the boundary.

::::exercise{id="build-layered-architecture-errors-layered-errors-lab-mjs-8" type="find-the-bug" title="Catch a rejected handler promise"}

Continue `layered-errors-lab.mjs` at the current insertion point. Implement async dispatch(instancePath, handler, serverLogs). Return the handler result or map a failure using mapErrorToProblemDetails(error, instancePath, serverLogs). Ensure asynchronous failures reach catch.

:::hint
Try returning handler() directly and observe the rejected-promise case.
:::

:::hint
Await the handler inside the try so rejection throws in the current frame.
:::

:::solution
```js part=build-layered-architecture-errors-layered-errors-lab-mjs
// --- Thin Controller Harness ---
async function dispatch(instancePath, handler, serverLogs) {
  try {
    return await handler();
  } catch (err) {
    return mapErrorToProblemDetails(err, instancePath, serverLogs);
  }
}
```

Run the crashing adapter case. It must produce a mapped 500 and an internal log. Removing await lets the rejection escape after dispatch leaves its try scope.
:::
::::

**9 · Establish a successful fixture and deliberately violate its title constraint.**

```js part=build-layered-architecture-errors-layered-errors-lab-mjs
const serverLogs = [];
const memService = new DocumentsService(new InMemoryDocumentsRepository());

// 1. Happy path creation
const res1 = await dispatch(
  '/api/v1/workspaces/ws_alpha/documents',
  async () => {
    const created = await memService.createDocument('ws_alpha', {
      title: '  Runbook  ',
      mimeType: 'text/plain',
    });
    return { status: 201, headers: { Location: `/api/v1/workspaces/ws_alpha/documents/${created.id}` }, body: created };
  },
  serverLogs,
);
assert.equal(res1.status, 201);
assert.equal(res1.body.title, 'Runbook');
console.log('1. Created:', res1.status, res1.headers.Location, res1.body.id);

// 2. Duplicate title -> 409 Problem Details
const res2 = await dispatch(
  '/api/v1/workspaces/ws_alpha/documents',
  () => memService.createDocument('ws_alpha', { title: 'runbook', mimeType: 'text/plain' }),
  serverLogs,
);
assert.equal(res2.status, 409);
assert.equal(res2.contentType, 'application/problem+json');
assert.equal(res2.body.code, 'DUPLICATE_DOCUMENT_TITLE');
console.log('2. Conflict:', res2.body);
```

Reusing the repository preserves the first record. Verify creation succeeds before treating the second response as evidence of a conflict.

**10 · Compare an inaccessible document with an unavailable repository.**

```js part=build-layered-architecture-errors-layered-errors-lab-mjs
// 3. Cross-workspace lookup -> 404 Problem Details
const res3 = await dispatch(
  '/api/v1/workspaces/ws_beta/documents/doc_1',
  () => memService.getDocument('ws_beta', 'doc_1'),
  serverLogs,
);
assert.equal(res3.status, 404);
assert.equal(res3.body.code, 'DOCUMENT_NOT_FOUND');
console.log('3. Cross-tenant 404:', res3.body);

// 4. Swap repository adapter to CrashingDocumentsRepository -> sanitized 500
const crashingService = new DocumentsService(new CrashingDocumentsRepository());
const res4 = await dispatch(
  '/api/v1/workspaces/ws_alpha/documents',
  () => crashingService.createDocument('ws_alpha', { title: 'Spec', mimeType: 'application/pdf' }),
  serverLogs,
);
assert.equal(res4.status, 500);
assert.equal(JSON.stringify(res4.body).includes('localonly'), false);
assert.equal(serverLogs.length, 1);
console.log('4. Sanitized 500 response:', res4.body);
console.log('   Internal operator log:', serverLogs[0]);
```

Hold the controller boundary fixed and change the tenant or adapter. Confirm the former gets a 404 and the latter a sanitized 500. Only the latter should require investigation as an infrastructure failure.

::::complete-implementation{id="build-layered-architecture-errors-layered-errors-lab-mjs" file="layered-errors-lab.mjs" title="layered-errors-lab.mjs" assembled="true"}
```js
// layered-errors-lab.mjs — Node.js 24 built-ins only
import assert from 'node:assert/strict';

// --- Domain Error Hierarchy (transport-agnostic) ---
class DomainError extends Error {
  constructor(code, message, metadata = {}) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.metadata = metadata;
  }
}

class DocumentNotFoundError extends DomainError {
  constructor(workspaceId, documentId) {
    super(
      'DOCUMENT_NOT_FOUND',
      `Document "${documentId}" was not found in workspace "${workspaceId}"`,
    );
  }
}

class DuplicateDocumentTitleError extends DomainError {
  constructor(workspaceId, title) {
    super(
      'DUPLICATE_DOCUMENT_TITLE',
      `A document titled "${title}" already exists in workspace "${workspaceId}"`,
    );
  }
}
// --- Repository Adapter 1: In-Memory Implementation ---
class InMemoryDocumentsRepository {
  constructor() {
    this.byId = new Map();
    this.seq = 1;
  }

  async create({ workspaceId, title, mimeType }) {
    const normalized = title.toLowerCase();
    for (const doc of this.byId.values()) {
      if (doc.workspaceId === workspaceId && doc.title.toLowerCase() === normalized) {
        throw new DuplicateDocumentTitleError(workspaceId, title);
      }
    }
    const record = {
      id: `doc_${this.seq++}`,
      workspaceId,
      title,
      mimeType,
      status: 'PENDING_UPLOAD',
      updatedAt: new Date().toISOString(),
    };
    this.byId.set(record.id, record);
    return record;
  }
  async findById(workspaceId, documentId) {
    const record = this.byId.get(documentId);
    if (!record || record.workspaceId !== workspaceId) {
      return null;
    }
    return record;
  }
}
// --- Repository Adapter 2: Simulated Crashing DB Adapter ---
class CrashingDocumentsRepository {
  async create() {
    throw new Error('ECONNREFUSED 127.0.0.1:56432 password=localonly');
  }
  async findById() {
    throw new Error('relation "documents" does not exist');
  }
}
// --- Service Layer (Zero HTTP imports, depends only on repository contract) ---
class DocumentsService {
  constructor(repository) {
    this.repository = repository;
  }

  async createDocument(workspaceId, dto) {
    return this.repository.create({
      workspaceId,
      title: dto.title.trim(),
      mimeType: dto.mimeType,
    });
  }

  async getDocument(workspaceId, documentId) {
    const doc = await this.repository.findById(workspaceId, documentId);
    if (!doc) {
      throw new DocumentNotFoundError(workspaceId, documentId);
    }
    return doc;
  }
}
// --- Centralized RFC 9457 Problem Details Exception Filter ---
const DOMAIN_STATUS_MAP = new Map([
  ['DOCUMENT_NOT_FOUND', { status: 404, title: 'Not Found', slug: 'document-not-found' }],
  ['DUPLICATE_DOCUMENT_TITLE', { status: 409, title: 'Conflict', slug: 'duplicate-document-title' }],
]);

function mapErrorToProblemDetails(err, instancePath, serverLogs) {
  if (err instanceof DomainError && DOMAIN_STATUS_MAP.has(err.code)) {
    const spec = DOMAIN_STATUS_MAP.get(err.code);
    return {
      status: spec.status,
      contentType: 'application/problem+json',
      body: {
        type: `https://docuflow.local/problems/${spec.slug}`,
        title: spec.title,
        status: spec.status,
        detail: err.message,
        instance: instancePath,
        code: err.code,
      },
    };
  }
  // Unexpected failure: log full details internally, return sanitized 500 externally
  serverLogs.push({ level: 'error', path: instancePath, internalError: err?.message ?? String(err) });
  return {
    status: 500,
    contentType: 'application/problem+json',
    body: {
      type: 'https://docuflow.local/problems/internal-error',
      title: 'Internal Server Error',
      status: 500,
      detail: 'An unexpected internal error occurred',
      instance: instancePath,
      code: 'INTERNAL_ERROR',
    },
  };
}
// --- Thin Controller Harness ---
async function dispatch(instancePath, handler, serverLogs) {
  try {
    return await handler();
  } catch (err) {
    return mapErrorToProblemDetails(err, instancePath, serverLogs);
  }
}
const serverLogs = [];
const memService = new DocumentsService(new InMemoryDocumentsRepository());

// 1. Happy path creation
const res1 = await dispatch(
  '/api/v1/workspaces/ws_alpha/documents',
  async () => {
    const created = await memService.createDocument('ws_alpha', {
      title: '  Runbook  ',
      mimeType: 'text/plain',
    });
    return { status: 201, headers: { Location: `/api/v1/workspaces/ws_alpha/documents/${created.id}` }, body: created };
  },
  serverLogs,
);
assert.equal(res1.status, 201);
assert.equal(res1.body.title, 'Runbook');
console.log('1. Created:', res1.status, res1.headers.Location, res1.body.id);

// 2. Duplicate title -> 409 Problem Details
const res2 = await dispatch(
  '/api/v1/workspaces/ws_alpha/documents',
  () => memService.createDocument('ws_alpha', { title: 'runbook', mimeType: 'text/plain' }),
  serverLogs,
);
assert.equal(res2.status, 409);
assert.equal(res2.contentType, 'application/problem+json');
assert.equal(res2.body.code, 'DUPLICATE_DOCUMENT_TITLE');
console.log('2. Conflict:', res2.body);
// 3. Cross-workspace lookup -> 404 Problem Details
const res3 = await dispatch(
  '/api/v1/workspaces/ws_beta/documents/doc_1',
  () => memService.getDocument('ws_beta', 'doc_1'),
  serverLogs,
);
assert.equal(res3.status, 404);
assert.equal(res3.body.code, 'DOCUMENT_NOT_FOUND');
console.log('3. Cross-tenant 404:', res3.body);

// 4. Swap repository adapter to CrashingDocumentsRepository -> sanitized 500
const crashingService = new DocumentsService(new CrashingDocumentsRepository());
const res4 = await dispatch(
  '/api/v1/workspaces/ws_alpha/documents',
  () => crashingService.createDocument('ws_alpha', { title: 'Spec', mimeType: 'application/pdf' }),
  serverLogs,
);
assert.equal(res4.status, 500);
assert.equal(JSON.stringify(res4.body).includes('localonly'), false);
assert.equal(serverLogs.length, 1);
console.log('4. Sanitized 500 response:', res4.body);
console.log('   Internal operator log:', serverLogs[0]);
```
::::

Run the experiment:

```bash
node layered-errors-lab.mjs
```

Expected output:

```text
1. Created: 201 /api/v1/workspaces/ws_alpha/documents/doc_1
2. Conflict: {
  type: 'https://docuflow.local/problems/duplicate-document-title',
  title: 'Conflict',
  status: 409,
  detail: 'A document titled "runbook" already exists in workspace "ws_alpha"',
  instance: '/api/v1/workspaces/ws_alpha/documents',
  code: 'DUPLICATE_DOCUMENT_TITLE'
}
3. Cross-tenant 404: {
  type: 'https://docuflow.local/problems/document-not-found',
  title: 'Not Found',
  status: 404,
  detail: 'Document "doc_1" was not found in workspace "ws_beta"',
  instance: '/api/v1/workspaces/ws_beta/documents/doc_1',
  code: 'DOCUMENT_NOT_FOUND'
}
4. Sanitized 500 response: {
  type: 'https://docuflow.local/problems/internal-error',
  title: 'Internal Server Error',
  status: 500,
  detail: 'An unexpected internal error occurred',
  instance: '/api/v1/workspaces/ws_alpha/documents',
  code: 'INTERNAL_ERROR'
}
   Internal operator log: {
  level: 'error',
  path: '/api/v1/workspaces/ws_alpha/documents',
  internalError: 'ECONNREFUSED 127.0.0.1:56432 password=localonly'
}
```

Notice how the sensitive connection string (`password=localonly`) was captured in the internal operator log while the external client received only a safe, structured `500` envelope.

---

## Common Mistakes and Production Failure Scenarios

1. **Passing Express `req` or `res` into a Service.** Once a service depends on Express objects, it can no longer run inside background job workers, CLI migrations, or fast unit tests without heavy mocking. Extract primitive values and DTOs in the controller before calling the service.
2. **Swallowing exceptions in `catch` blocks.** Writing `catch (err) { return null; }` inside a repository turns a PostgreSQL network outage into a `404 Not Found`, misleading clients into thinking their data was deleted! Only catch *known* storage errors (such as unique constraint violation `23505`) and rethrow everything else.
3. **Registering the global exception filter only in `main.ts`, not in the test harness.** When integration tests create a NestJS app via `Test.createTestingModule(...)`, anything configured solely inside `main.ts` (`app.useGlobalPipes(...)`, `app.useGlobalFilters(...)`) will be missing during tests unless you extract a shared `configureApp(app)` helper called by both `main.ts` and your Supertest harness!
4. **Over-abstracting trivial code.** Layered architecture exists to isolate changing boundaries (HTTP transport, business rules, database driver). Do not create empty pass-through interfaces for every helper function or utility class; apply interfaces specifically at true architectural seams like repositories, external API clients, and storage adapters.

---

## Exercises and Knowledge Checks

1. **Layer Classification**: Identify which layer (Controller, Service, Repository, or Exception Filter) owns each of the following tasks:
   - Translating PostgreSQL error code `23505` into `DuplicateDocumentTitleError`.
   - Setting the `Location: /api/v1/workspaces/ws_1/documents/doc_9` response header.
   - Checking whether a document in status `INDEXED` is permitted to transition to `QUEUED`.
   - Formatting a `ValidationPipe` `BadRequestException` into `application/problem+json` with field-level `errors`.
2. **Extend the Experiment**: Add an `InvalidStateTransitionError` domain error to `layered-errors-lab.mjs` mapped to `409 Conflict` (`code: 'INVALID_STATE_TRANSITION'`), add a `markQueued(workspaceId, documentId)` method to `DocumentsService` that rejects documents not currently in `PENDING_UPLOAD`, and test both success and `409` failure paths.
3. **Test Parity Question**: Explain why putting `app.useGlobalFilters(new GlobalHttpExceptionFilter())` directly inside `bootstrap()` in `src/main.ts` without extracting a shared `configureApp(app)` helper causes false-green or mismatched integration tests.

---

## References and Further Reading

- [RFC 9457: Problem Details for HTTP APIs](https://www.rfc-editor.org/rfc/rfc9457)
- [NestJS Exception Filters](https://docs.nestjs.com/exception-filters)
- [Node.js Best Practices: Error Handling](https://github.com/goldbergyoni/nodebestpractices)
