## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed [Serialization, Deserialization, DTOs, and Runtime Validation](/lesson/serialization-validation-dtos), [API Versioning, Pagination, and Filtering Patterns](/lesson/versioning-pagination-filtering), and [Real-Time Backends: Polling, Server-Sent Events, and WebSockets](/lesson/realtime-sse-websockets).

By the end of this lesson, you will be able to:

1. Explain why machine-readable API contracts outperform informal wiki documentation and eliminate silent client-server drift.
2. Read and write an **OpenAPI 3.1** specification covering `info`, `servers`, `paths`, `parameters`, `requestBody`, `responses`, `components.schemas`, and `components.securitySchemes`.
3. Evaluate **contract-first** versus **code-first** workflows and choose the right balance for a team.
4. Classify API changes accurately as **backward-compatible (non-breaking)** versus **breaking**, and plan safe API evolution.
5. Build an automated contract validator in Node.js that verifies live HTTP responses against OpenAPI JSON Schemas inside CI.

---

## The Engineering Problem: Drift Between Backend Code and Client Expectations

Every HTTP API already has a contract—whether you write it down or not. The contract is the set of URLs, HTTP methods, authentication headers, status codes, JSON field names, data types, nullability rules, and error envelopes that clients depend on.

When that contract lives only in Slack messages, Markdown wikis, or developers' heads, three predictable failures happen:

1. **Silent regressions**: A backend engineer renames `used_bytes` to `usedBytes`, changes `pageCount` from `integer | null` to `string`, or forgets to include `ETag` on a `200 OK` response. Unit tests pass because they test the new code, while mobile apps and partner webhook consumers crash in production.
2. **Slow integration cycles**: Frontend teams and external partners guess which fields are optional, what validation bounds exist (`limit: 1..100`), or what error payload shape `409 Conflict` returns, leading to endless back-and-forth debugging.
3. **Unverifiable documentation**: Hand-written API docs decay within weeks because nothing in the CI pipeline checks whether the running server still matches what the docs claim.

**OpenAPI 3.1** solves this by expressing your entire HTTP interface as a **machine-readable JSON/YAML document** aligned with **JSON Schema Draft 2020-12**. Because the specification is formal data, a single source of truth can drive interactive API explorers, generated TypeScript/Python/Go client SDKs, mock servers for frontend development, breaking-change linters in pull requests, and automated response-conformance tests against your running backend.

---

## OpenAPI 3.1 Anatomy

An OpenAPI 3.1 document has five core top-level sections:

```mermaid
flowchart TD
    Root["OpenAPI 3.1 Document"] --> Meta["openapi: '3.1.0' + info + servers"]
    Root --> Paths["paths (/api/v1/workspaces/{workspaceId}/...)"]
    Root --> Components["components (Reusable Definitions)"]
    Root --> Security["security (Default Auth Requirements)"]
    Paths --> Op["Operation (get, post, delete)"]
    Op --> Params["parameters (path, query, header)"]
    Op --> ReqBody["requestBody (application/json, etc.)"]
    Op --> Resps["responses (200, 201, 304, 400, 401, 409...)"]
    Components --> Schemas["schemas (JSON Schema 2020-12 DTOs)"]
    Components --> SecSchemes["securitySchemes (bearerAuth, apiKey)"]
    Components --> CommonResp["responses (Reusable Error Envelopes)"]
```

Here is a minimal but complete OpenAPI 3.1 snippet illustrating the structure:

**Build `openapi-contracts-lab.yaml` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 4 · openapi: 3.1.0.** Add this immediately after the preceding part in `openapi-contracts-lab.yaml`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-openapi-contracts-0050
openapi: 3.1.0
info:
  title: DocuFlow API
  version: 1.0.0
  description: Multi-tenant document intake, processing, search, and webhook platform.
servers:
  - url: http://127.0.0.1:3000
    description: Local development server
security:
  - bearerAuth: []
paths:
  /api/v1/workspaces/{workspaceId}/documents:
    get:
      operationId: listDocuments
      summary: List documents in a workspace
      parameters:
        - name: workspaceId
          in: path
          required: true
          schema:
            type: string
            minLength: 1
        - name: limit
          in: query
          required: false
          schema:
            type: integer
            minimum: 1
            maximum: 100
            default: 20
      responses:
```

**Check this part.** description: Multi-tenant document intake, processing, search, and webhook platform. - url: http://127.0.0.1:3000 Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-openapi-contracts-0050-practice-1" type="testing-challenge" title="Verify the failure boundary in openapi-contracts-lab.yaml"}
**Your task.** Trace one success and one failure through the unit you just added to `openapi-contracts-lab.yaml`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 4 · description: Paginated list of documents.** Add this immediately after the preceding part in `openapi-contracts-lab.yaml`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-openapi-contracts-0050
        '200':
          description: Paginated list of documents
          headers:
            ETag:
              description: Strong SHA-256 entity tag for conditional GET
              schema:
                type: string
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/DocumentListResponse'
        '304':
          description: Not Modified (If-None-Match matched current ETag)
        '401':
          $ref: '#/components/responses/ProblemDetailsError'
components:
  securitySchemes:
    bearerAuth:
      type: http
      scheme: bearer
      description: Opaque 32-byte random Bearer session token
  schemas:
    Document:
      type: object
      additionalProperties: false
      required: [id, workspaceId, title, mimeType, status, pageCount]
      properties:
        id:
          type: string
          format: uuid
        workspaceId:
```

**Check this part.** description: Paginated list of documents description: Strong SHA-256 entity tag for conditional GET Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 4 · maxLength: 200.** Add this immediately after the preceding part in `openapi-contracts-lab.yaml`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-openapi-contracts-0050
          type: string
        title:
          type: string
          minLength: 1
          maxLength: 200
        mimeType:
          type: string
          enum: [application/pdf, text/plain]
        status:
          type: string
          enum: [PENDING_UPLOAD, QUEUED, PROCESSING, INDEXED, FAILED]
        pageCount:
          type: [integer, 'null']
    DocumentListResponse:
      type: object
      required: [data, pagination]
      properties:
        data:
          type: array
          items:
            $ref: '#/components/schemas/Document'
        pagination:
          type: object
          required: [limit, offset, total]
          properties:
            limit: { type: integer }
            offset: { type: integer }
            total: { type: integer }
    ProblemDetails:
      type: object
      required: [type, title, status, detail]
```

**Check this part.** enum: [application/pdf, text/plain] enum: [PENDING_UPLOAD, QUEUED, PROCESSING, INDEXED, FAILED] Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 4 · type: { type: string }.** Add this immediately after the preceding part in `openapi-contracts-lab.yaml`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-openapi-contracts-0050
      properties:
        type: { type: string }
        title: { type: string }
        status: { type: integer }
        detail: { type: string }
        code: { type: string }
        requestId: { type: string }
  responses:
    ProblemDetailsError:
      description: RFC 9457 Problem Details error response
      content:
        application/problem+json:
          schema:
            $ref: '#/components/schemas/ProblemDetails'
```

**Check this part.** status: { type: integer } requestId: { type: string } Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-openapi-contracts-0050" file="openapi-contracts-lab.yaml" title="Complete openapi-contracts-lab.yaml reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```yaml
openapi: 3.1.0
info:
  title: DocuFlow API
  version: 1.0.0
  description: Multi-tenant document intake, processing, search, and webhook platform.
servers:
  - url: http://127.0.0.1:3000
    description: Local development server
security:
  - bearerAuth: []
paths:
  /api/v1/workspaces/{workspaceId}/documents:
    get:
      operationId: listDocuments
      summary: List documents in a workspace
      parameters:
        - name: workspaceId
          in: path
          required: true
          schema:
            type: string
            minLength: 1
        - name: limit
          in: query
          required: false
          schema:
            type: integer
            minimum: 1
            maximum: 100
            default: 20
      responses:
        '200':
          description: Paginated list of documents
          headers:
            ETag:
              description: Strong SHA-256 entity tag for conditional GET
              schema:
                type: string
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/DocumentListResponse'
        '304':
          description: Not Modified (If-None-Match matched current ETag)
        '401':
          $ref: '#/components/responses/ProblemDetailsError'
components:
  securitySchemes:
    bearerAuth:
      type: http
      scheme: bearer
      description: Opaque 32-byte random Bearer session token
  schemas:
    Document:
      type: object
      additionalProperties: false
      required: [id, workspaceId, title, mimeType, status, pageCount]
      properties:
        id:
          type: string
          format: uuid
        workspaceId:
          type: string
        title:
          type: string
          minLength: 1
          maxLength: 200
        mimeType:
          type: string
          enum: [application/pdf, text/plain]
        status:
          type: string
          enum: [PENDING_UPLOAD, QUEUED, PROCESSING, INDEXED, FAILED]
        pageCount:
          type: [integer, 'null']
    DocumentListResponse:
      type: object
      required: [data, pagination]
      properties:
        data:
          type: array
          items:
            $ref: '#/components/schemas/Document'
        pagination:
          type: object
          required: [limit, offset, total]
          properties:
            limit: { type: integer }
            offset: { type: integer }
            total: { type: integer }
    ProblemDetails:
      type: object
      required: [type, title, status, detail]
      properties:
        type: { type: string }
        title: { type: string }
        status: { type: integer }
        detail: { type: string }
        code: { type: string }
        requestId: { type: string }
  responses:
    ProblemDetailsError:
      description: RFC 9457 Problem Details error response
      content:
        application/problem+json:
          schema:
            $ref: '#/components/schemas/ProblemDetails'
```
::::
### Key OpenAPI 3.1 Improvements Over 3.0

OpenAPI 3.1 achieves **100% compatibility with JSON Schema Draft 2020-12**. Two practical differences you will notice immediately:

1. **Nullable types use arrays**: Instead of OpenAPI 3.0's non-standard `nullable: true`, OpenAPI 3.1 writes `type: [integer, 'null']` (quoting `'null'` in YAML so YAML does not parse it as an actual `null` value!).
2. **`webhooks` top-level keyword**: OpenAPI 3.1 formally supports documenting outbound webhook payloads alongside inbound `paths`, so your partners can generate typed models for both API requests *and* the webhook callbacks your server sends them.
3. **Standard JSON Schema validators work directly**: Any Draft 2020-12 JSON Schema validator can validate payloads directly against `#/components/schemas/*` without awkward OpenAPI-3.0-to-JSON-Schema translation shims.

---

## Contract-First vs. Code-First Workflows

Teams adopt OpenAPI through two primary workflows, each with distinct engineering trade-offs:

| Workflow | How It Works | Strengths | Risks |
|---|---|---|---|
| **Contract-First** | Engineers author and review `openapi.yaml` in a PR *before* writing NestJS controllers. Code generators produce TypeScript interfaces, mock servers, and validation schemas; CI validates live API responses against `openapi.yaml`. | API design is reviewed thoughtfully without framework bias; frontend/mobile/partners can start immediately against mocks; accidental breaking changes show up directly in `git diff openapi.yaml`. | Requires discipline to keep spec and implementation aligned unless CI runs automated contract tests. |
| **Code-First** | Engineers annotate NestJS DTOs and controllers with decorators (`@ApiProperty()`, `@ApiResponse()` via `@nestjs/swagger`) and generate `openapi.json` from compiled metadata. | Single place to edit during rapid prototyping; low initial friction for small internal teams. | Controllers become cluttered with verbose decorators; refactoring an internal TypeScript class can silently break the public wire contract; runtime behavior (like headers or custom pipes) can still diverge from decorator claims. |

**Best practice for serious APIs**: Treat your OpenAPI spec as a **checked-in, versioned artifact** (`openapi.json` or `openapi.yaml`), regardless of whether you write it by hand or generate a snapshot. Run two automated checks in CI on every pull request:
1. **Conformance test**: Exercise the live app against the contract and fail if any response status, header, or JSON property violates the schema.
2. **Breaking-change diff**: Compare the PR's OpenAPI spec against `main` (for example with `oasdiff`) and block merges that remove fields, tighten input constraints, or alter response types without a new API version.

---

## Breaking vs. Non-Breaking API Changes

Once external clients (mobile apps, customer scripts, partner services) depend on `/api/v1/...`, you cannot force everyone to upgrade simultaneously. Every schema edit falls into one of two buckets:

### Generally Non-Breaking (Backward-Compatible)
- Adding a new endpoint (`GET /workspaces/{workspaceId}/webhooks`).
- Adding a new **optional** request field or query parameter with a sensible default.
- Adding a new property to a **response** object (assuming clients ignore unknown fields—which well-behaved clients must do).
- Loosening a request constraint (e.g., increasing `title` `maxLength` from `200` to `500`, or accepting an additional MIME type).
- Adding a new optional response header.

### Breaking (Requires Version Bump or Expand-and-Contract Deprecation)
- Removing or renaming a URL path, query parameter, or JSON field.
- Making an optional request field **required**, or tightening validation (e.g., lowering `maxLength` from `200` to `100`).
- Changing a field's type (`integer` -> `string`) or making a non-null response field nullable (`string` -> `["string", "null"]`).
- Adding a new enum value to a **response** field when strict clients switch exhaustively on known statuses (note: adding a new enum value to a *request* field is non-breaking, while adding one to a *response* can break strict typed clients!).
- Changing HTTP status codes (e.g., returning `200` where clients assert `201`).

When you must evolve a field (say, replacing `contentLength` with `byteSize`), use **expand-and-contract**:
1. **Expand**: Add `byteSize` alongside `contentLength`, populate both, and mark `contentLength` with `deprecated: true` in OpenAPI plus an HTTP `Deprecation` / `Sunset` header.
2. **Migrate**: Notify consumers and monitor metrics until zero traffic relies on the old shape.
3. **Contract**: Remove `contentLength` in `/api/v2/...` or after the published sunset date.

---

## Executable Local Experiment: Live OpenAPI Response-Contract Validator

Instead of assuming a running server obeys its OpenAPI specification, let's write a zero-dependency Node.js 24 contract validator that loads an OpenAPI 3.1 JSON document, resolves `$ref` pointers, calls a live HTTP server, and validates every response status code, required header, and JSON Schema constraint—catching a deliberate schema drift bug!

**Filename**: `openapi-contract-lab.mjs`
**Dependencies**: Node.js 24 built-ins only (`node:http`)
**Run command**: `node openapi-contract-lab.mjs`

**Build `openapi-contracts-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 9 · openapi-contract-lab.mjs.** Add this immediately after the preceding part in `openapi-contracts-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-openapi-contracts-0218
// openapi-contract-lab.mjs
import http from 'node:http';

// 1. OpenAPI 3.1 Specification (source of truth)
const openApiSpec = {
  openapi: '3.1.0',
  info: { title: 'DocuFlow Mini Contract', version: '1.0.0' },
  paths: {
    '/api/v1/workspaces/{workspaceId}/documents/{documentId}': {
      get: {
        operationId: 'getDocument',
        responses: {
          '200': {
            description: 'Document details',
            headers: {
              etag: { required: true, schema: { type: 'string' } },
            },
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Document' },
              },
            },
          },
          '404': {
            description: 'Not found',
            content: {
              'application/problem+json': {
                schema: { $ref: '#/components/schemas/ProblemDetails' },
              },
            },
          },
```

**Check this part.** import http from 'node:http'; 1. OpenAPI 3.1 Specification (source of truth) Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-openapi-contracts-0218-practice-1" type="testing-challenge" title="Verify the failure boundary in openapi-contracts-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `openapi-contracts-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 9 · components: {.** Add this immediately after the preceding part in `openapi-contracts-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-openapi-contracts-0218
        },
      },
    },
  },
  components: {
    schemas: {
      Document: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'workspaceId', 'title', 'status', 'pageCount'],
        properties: {
          id: { type: 'string', minLength: 1 },
          workspaceId: { type: 'string', minLength: 1 },
          title: { type: 'string', minLength: 1, maxLength: 200 },
          status: {
            type: 'string',
            enum: ['PENDING_UPLOAD', 'QUEUED', 'PROCESSING', 'INDEXED', 'FAILED'],
          },
          pageCount: { type: ['integer', 'null'], minimum: 1 },
        },
      },
      ProblemDetails: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'title', 'status', 'detail'],
        properties: {
          type: { type: 'string' },
          title: { type: 'string' },
          status: { type: 'integer' },
          detail: { type: 'string' },
        },
```

**Check this part.** additionalProperties: false, required: ['id', 'workspaceId', 'title', 'status', 'pageCount'], Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 9 · 2. Minimal JSON Schema 2020-12 Validator supporting $ref, types, enum, bounds, required, additionalProperties.** Add this immediately after the preceding part in `openapi-contracts-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-openapi-contracts-0218
      },
    },
  },
};

// 2. Minimal JSON Schema 2020-12 Validator supporting $ref, types, enum, bounds, required, additionalProperties
function resolveRef(root, schema) {
  if (!schema || !schema.$ref) return schema;
  const parts = schema.$ref.replace(/^#\//, '').split('/');
  let current = root;
  for (const part of parts) {
    current = current?.[part];
  }
  if (!current) throw new Error(`Unresolved $ref: ${schema.$ref}`);
  return current;
}

function checkType(value, expectedType) {
  if (expectedType === 'null') return value === null;
  if (expectedType === 'array') return Array.isArray(value);
  if (expectedType === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (expectedType === 'object') return typeof value === 'object' && value !== null && !Array.isArray(value);
  return typeof value === expectedType;
}

function validateValue(root, rawSchema, value, path = '$') {
  const schema = resolveRef(root, rawSchema);
  const errors = [];

```

**Check this part.** 2. Minimal JSON Schema 2020-12 Validator supporting $ref, types, enum, bounds, required, additionalProperties function resolveRef(root, schema) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 9 · if (schema.type) {.** Add this immediately after the preceding part in `openapi-contracts-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-openapi-contracts-0218
  if (schema.type) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((t) => checkType(value, t))) {
      errors.push(`${path}: expected type ${allowed.join('|')}, got ${value === null ? 'null' : typeof value}`);
      return errors;
    }
  }

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: value ${JSON.stringify(value)} not in enum [${schema.enum.join(', ')}]`);
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: string length ${value.length} < minLength ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${path}: string length ${value.length} > maxLength ${schema.maxLength}`);
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path}: number ${value} < minimum ${schema.minimum}`);
    }
  }

```

**Check this part.** const allowed = Array.isArray(schema.type) ? schema.type : [schema.type]; if (!allowed.some((t) => checkType(value, t))) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 9 · if (typeof value === 'object' && value !== null && !Array.isArray(value)) {.** Add this immediately after the preceding part in `openapi-contracts-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-openapi-contracts-0218
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    for (const reqKey of schema.required ?? []) {
      if (!(reqKey in value)) {
        errors.push(`${path}: missing required property "${reqKey}"`);
      }
    }
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(value)) {
      if (props[k]) {
        errors.push(...validateValue(root, props[k], v, `${path}.${k}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}: unexpected property "${k}" (additionalProperties: false)`);
      }
    }
  }

  return errors;
}

function validateHttpResponse(spec, pathTemplate, method, res, body) {
  const op = spec.paths[pathTemplate]?.[method.toLowerCase()];
  if (!op) return [`Operation ${method} ${pathTemplate} not defined in OpenAPI spec`];

  const respSpec = op.responses[String(res.status)];
  if (!respSpec) return [`Undocumented HTTP status ${res.status} for ${method} ${pathTemplate}`];

```

**Check this part.** if (typeof value === 'object' && value !== null && !Array.isArray(value)) { for (const reqKey of schema.required ?? []) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-openapi-contracts-0218-practice-2" type="testing-challenge" title="Verify the failure boundary in openapi-contracts-lab.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `openapi-contracts-lab.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 6 of 9 · const errors = [];.** Add this immediately after the preceding part in `openapi-contracts-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-openapi-contracts-0218
  const errors = [];
  for (const [hdrName, hdrDef] of Object.entries(respSpec.headers ?? {})) {
    if (hdrDef.required && !res.headers.get(hdrName)) {
      errors.push(`Missing required response header "${hdrName}"`);
    }
  }

  const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim();
  const mediaSpec = respSpec.content?.[contentType];
  if (!mediaSpec) {
    errors.push(`Undocumented Content-Type "${contentType}" for status ${res.status}`);
    return errors;
  }

  errors.push(...validateValue(spec, mediaSpec.schema, body));
  return errors;
}

```

**Check this part.** for (const [hdrName, hdrDef] of Object.entries(respSpec.headers ?? {})) { if (hdrDef.required && !res.headers.get(hdrName)) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 7 of 9 · 3. Simulated Server with 2 compliant endpoints and 1 drifted endpoint.** Add this immediately after the preceding part in `openapi-contracts-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-openapi-contracts-0218
// 3. Simulated Server with 2 compliant endpoints and 1 drifted endpoint
const server = http.createServer((req, res) => {
  if (req.url === '/api/v1/workspaces/acme/documents/doc_ok') {
    res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"a1b2c3d4"' });
    res.end(
      JSON.stringify({
        id: 'doc_ok',
        workspaceId: 'acme',
        title: 'Q4 Report.pdf',
        status: 'INDEXED',
        pageCount: 14,
      }),
    );
    return;
  }

```

**Check this part.** 3. Simulated Server with 2 compliant endpoints and 1 drifted endpoint const server = http.createServer((req, res) => { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 8 of 9 · if (req.url === '/api/v1/workspaces/acme/documents/doc_drifted') {.** Add this immediately after the preceding part in `openapi-contracts-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-openapi-contracts-0218
  if (req.url === '/api/v1/workspaces/acme/documents/doc_drifted') {
    // Contract drift bugs: missing ETag, string pageCount, leaked internal field
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'doc_drifted',
        workspaceId: 'acme',
        title: 'Broken.pdf',
        status: 'DONE', // invalid enum!
        pageCount: '14', // wrong type!
        internalSecretNote: 'leaked', // violates additionalProperties: false!
      }),
    );
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/problem+json' });
  res.end(
    JSON.stringify({
      type: 'https://docuflow.example/problems/not-found',
      title: 'Not Found',
      status: 404,
      detail: 'Document does not exist in workspace.',
    }),
  );
});

```

**Check this part.** if (req.url === '/api/v1/workspaces/acme/documents/doc_drifted') { Contract drift bugs: missing ETag, string pageCount, leaked internal field Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 9 of 9 · await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));.** Add this immediately after the preceding part in `openapi-contracts-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-openapi-contracts-0218
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;
const routeTemplate = '/api/v1/workspaces/{workspaceId}/documents/{documentId}';

for (const docId of ['doc_ok', 'doc_missing', 'doc_drifted']) {
  const res = await fetch(`${base}/api/v1/workspaces/acme/documents/${docId}`);
  const body = await res.json();
  const violations = validateHttpResponse(openApiSpec, routeTemplate, 'GET', res, body);
  console.log(`\nGET .../documents/${docId} (HTTP ${res.status}):`);
  if (violations.length === 0) {
    console.log('  PASS — response conforms strictly to OpenAPI 3.1 contract');
  } else {
    console.log('  FAIL — contract violations detected:');
    for (const v of violations) console.log(`   - ${v}`);
  }
}

server.close();
```

**Check this part.** await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); const { port } = server.address(); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-openapi-contracts-0218" file="openapi-contracts-lab.mjs" title="Complete openapi-contracts-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// openapi-contract-lab.mjs
import http from 'node:http';

// 1. OpenAPI 3.1 Specification (source of truth)
const openApiSpec = {
  openapi: '3.1.0',
  info: { title: 'DocuFlow Mini Contract', version: '1.0.0' },
  paths: {
    '/api/v1/workspaces/{workspaceId}/documents/{documentId}': {
      get: {
        operationId: 'getDocument',
        responses: {
          '200': {
            description: 'Document details',
            headers: {
              etag: { required: true, schema: { type: 'string' } },
            },
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Document' },
              },
            },
          },
          '404': {
            description: 'Not found',
            content: {
              'application/problem+json': {
                schema: { $ref: '#/components/schemas/ProblemDetails' },
              },
            },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      Document: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'workspaceId', 'title', 'status', 'pageCount'],
        properties: {
          id: { type: 'string', minLength: 1 },
          workspaceId: { type: 'string', minLength: 1 },
          title: { type: 'string', minLength: 1, maxLength: 200 },
          status: {
            type: 'string',
            enum: ['PENDING_UPLOAD', 'QUEUED', 'PROCESSING', 'INDEXED', 'FAILED'],
          },
          pageCount: { type: ['integer', 'null'], minimum: 1 },
        },
      },
      ProblemDetails: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'title', 'status', 'detail'],
        properties: {
          type: { type: 'string' },
          title: { type: 'string' },
          status: { type: 'integer' },
          detail: { type: 'string' },
        },
      },
    },
  },
};

// 2. Minimal JSON Schema 2020-12 Validator supporting $ref, types, enum, bounds, required, additionalProperties
function resolveRef(root, schema) {
  if (!schema || !schema.$ref) return schema;
  const parts = schema.$ref.replace(/^#\//, '').split('/');
  let current = root;
  for (const part of parts) {
    current = current?.[part];
  }
  if (!current) throw new Error(`Unresolved $ref: ${schema.$ref}`);
  return current;
}

function checkType(value, expectedType) {
  if (expectedType === 'null') return value === null;
  if (expectedType === 'array') return Array.isArray(value);
  if (expectedType === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (expectedType === 'object') return typeof value === 'object' && value !== null && !Array.isArray(value);
  return typeof value === expectedType;
}

function validateValue(root, rawSchema, value, path = '$') {
  const schema = resolveRef(root, rawSchema);
  const errors = [];

  if (schema.type) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((t) => checkType(value, t))) {
      errors.push(`${path}: expected type ${allowed.join('|')}, got ${value === null ? 'null' : typeof value}`);
      return errors;
    }
  }

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: value ${JSON.stringify(value)} not in enum [${schema.enum.join(', ')}]`);
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: string length ${value.length} < minLength ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${path}: string length ${value.length} > maxLength ${schema.maxLength}`);
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path}: number ${value} < minimum ${schema.minimum}`);
    }
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    for (const reqKey of schema.required ?? []) {
      if (!(reqKey in value)) {
        errors.push(`${path}: missing required property "${reqKey}"`);
      }
    }
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(value)) {
      if (props[k]) {
        errors.push(...validateValue(root, props[k], v, `${path}.${k}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}: unexpected property "${k}" (additionalProperties: false)`);
      }
    }
  }

  return errors;
}

function validateHttpResponse(spec, pathTemplate, method, res, body) {
  const op = spec.paths[pathTemplate]?.[method.toLowerCase()];
  if (!op) return [`Operation ${method} ${pathTemplate} not defined in OpenAPI spec`];

  const respSpec = op.responses[String(res.status)];
  if (!respSpec) return [`Undocumented HTTP status ${res.status} for ${method} ${pathTemplate}`];

  const errors = [];
  for (const [hdrName, hdrDef] of Object.entries(respSpec.headers ?? {})) {
    if (hdrDef.required && !res.headers.get(hdrName)) {
      errors.push(`Missing required response header "${hdrName}"`);
    }
  }

  const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim();
  const mediaSpec = respSpec.content?.[contentType];
  if (!mediaSpec) {
    errors.push(`Undocumented Content-Type "${contentType}" for status ${res.status}`);
    return errors;
  }

  errors.push(...validateValue(spec, mediaSpec.schema, body));
  return errors;
}

// 3. Simulated Server with 2 compliant endpoints and 1 drifted endpoint
const server = http.createServer((req, res) => {
  if (req.url === '/api/v1/workspaces/acme/documents/doc_ok') {
    res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"a1b2c3d4"' });
    res.end(
      JSON.stringify({
        id: 'doc_ok',
        workspaceId: 'acme',
        title: 'Q4 Report.pdf',
        status: 'INDEXED',
        pageCount: 14,
      }),
    );
    return;
  }

  if (req.url === '/api/v1/workspaces/acme/documents/doc_drifted') {
    // Contract drift bugs: missing ETag, string pageCount, leaked internal field
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'doc_drifted',
        workspaceId: 'acme',
        title: 'Broken.pdf',
        status: 'DONE', // invalid enum!
        pageCount: '14', // wrong type!
        internalSecretNote: 'leaked', // violates additionalProperties: false!
      }),
    );
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/problem+json' });
  res.end(
    JSON.stringify({
      type: 'https://docuflow.example/problems/not-found',
      title: 'Not Found',
      status: 404,
      detail: 'Document does not exist in workspace.',
    }),
  );
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;
const routeTemplate = '/api/v1/workspaces/{workspaceId}/documents/{documentId}';

for (const docId of ['doc_ok', 'doc_missing', 'doc_drifted']) {
  const res = await fetch(`${base}/api/v1/workspaces/acme/documents/${docId}`);
  const body = await res.json();
  const violations = validateHttpResponse(openApiSpec, routeTemplate, 'GET', res, body);
  console.log(`\nGET .../documents/${docId} (HTTP ${res.status}):`);
  if (violations.length === 0) {
    console.log('  PASS — response conforms strictly to OpenAPI 3.1 contract');
  } else {
    console.log('  FAIL — contract violations detected:');
    for (const v of violations) console.log(`   - ${v}`);
  }
}

server.close();
```
::::
**Expected output**:

```text
GET .../documents/doc_ok (HTTP 200):
  PASS — response conforms strictly to OpenAPI 3.1 contract

GET .../documents/doc_missing (HTTP 404):
  PASS — response conforms strictly to OpenAPI 3.1 contract

GET .../documents/doc_drifted (HTTP 200):
  FAIL — contract violations detected:
   - Missing required response header "etag"
   - $.status: value "DONE" not in enum [PENDING_UPLOAD, QUEUED, PROCESSING, INDEXED, FAILED]
   - $.pageCount: expected type integer|null, got string
   - $: unexpected property "internalSecretNote" (additionalProperties: false)
```

Notice how setting `additionalProperties: false` on response schemas acts as an automated **data-leak detector** too: if a developer accidentally runs `SELECT *` and returns `password_hash` or internal metadata columns in an API response, contract validation fails the test suite immediately.

---

## Common Mistakes and Production Failure Scenarios

1. **Documenting only `200 OK` happy paths**: Clients spend half their error-handling code dealing with `400`, `401`, `403`, `404`, `409`, `429`, and `503`. An OpenAPI spec that omits error responses forces SDK users to parse untyped failure bodies. Always define reusable error responses (`#/components/responses/ProblemDetailsError`).
2. **Omitting `operationId`**: Code generators (`openapi-typescript`, `orval`, `openapi-generator`) turn `operationId` into SDK method names (`client.listDocuments(...)`). Without explicit `operationId`s, generators synthesize ugly, unstable names like `getApiV1WorkspacesWorkspaceIdDocuments` that break whenever a path changes.
3. **Treating OpenAPI as runtime validation**: Writing `maximum: 100` in `openapi.yaml` does *not* protect your Express/NestJS server unless you enforce the same rule in your runtime validation pipes (or wire an OpenAPI validation middleware). Docs without runtime enforcement create a false sense of security.
4. **Leaking secrets in `examples`**: Never paste real Bearer tokens, production S3 presigned URLs, or real user emails into OpenAPI `example` fields—specifications are routinely published publicly or bundled into frontend builds.
5. **Forgetting streaming and binary content types**: APIs don't only return `application/json`. OpenAPI 3.1 cleanly models `text/event-stream` for SSE endpoints, `application/problem+json` for RFC 9457 errors, and `application/pdf` / `text/plain` (`type: string, contentEncoding: binary`) for file uploads and downloads.

---

## Exercises and Knowledge Checks

1. **Array Validation Extension**: Extend `validateValue` in `openapi-contract-lab.mjs` to validate `type: 'array'` with `items` schemas, then add `GET /api/v1/workspaces/{workspaceId}/documents` returning `{ data: Document[], pagination: { limit, offset, total } }` and verify both a valid list response and a list containing one malformed item.
2. **Breaking Change Audit**: A teammate opens a PR making four changes to `openapi.yaml`:
   - (a) Adds optional query param `sort` defaulting to `updated_desc`.
   - (b) Changes `Document.byteSize` from `type: ["integer", "null"]` to `type: "integer"`.
   - (c) Adds a new status `ARCHIVED` to `Document.status` enum returned by `GET /documents/{id}`.
   - (d) Increases `CreateDocumentRequest.title.maxLength` from `200` to `255`.
   Classify each change as breaking or non-breaking from an existing API client's perspective and explain why.
3. **Outbound Webhook Schema**: Write an OpenAPI 3.1 top-level `webhooks:` entry documenting DocuFlow's `document.indexed` and `document.failed` outbound POST events, including the required `X-DocuFlow-Signature` header.

---

## References and Further Reading

- [OpenAPI 3.1.0 Specification](https://spec.openapis.org/oas/latest.html)
- [JSON Schema Draft 2020-12 Core Specification](https://json-schema.org/draft/2020-12/json-schema-core)
- [NestJS OpenAPI (Swagger) Module](https://docs.nestjs.com/openapi/introduction)
- [RFC 9457: Problem Details for HTTP APIs](https://www.rfc-editor.org/rfc/rfc9457)
