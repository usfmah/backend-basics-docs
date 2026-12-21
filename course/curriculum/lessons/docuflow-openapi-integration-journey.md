## Where DocuFlow Stands and What We Are Building

With [DocuFlow Milestone 8B: Live SSE Document Status and Signed Outbox Webhooks](/lesson/docuflow-sse-webhooks) complete, DocuFlow now implements every major functional surface of the system: authentication and revocable sessions, workspace-scoped document CRUD with ETags and idempotency, presigned S3 uploads and downloads, background PDF/text ingestion with leasing and DLQ recovery, PostgreSQL full-text search, Redis-cached counts, health/metrics probes, live SSE status streams, and signed transactional-outbox webhooks.

Yet two critical pieces are still missing before we scale and deploy:

1. **A canonical machine-readable API contract**: Right now, callers must inspect NestJS controller source code across six different modules to discover every URL, header, schema, status code, and error envelope.
2. **A true black-box end-to-end verification client**: Unit and Supertest integration tests mock parts of the boundary or run in-process. We need a standalone external HTTP client script that drives the real running DocuFlow server, real PostgreSQL, real Redis, and real Moto S3 emulator across the entire user intake journey—without importing a single line of `src/`.

In **Milestone 8B (Part 2)**, we apply [OpenAPI 3.1 Specifications, Contract Testing, and API Evolution](/lesson/openapi-contracts) to build:

1. **`docs/openapi.yaml` (and JSON export)**: DocuFlow's complete OpenAPI 3.1.0 contract covering sessions, documents, presigned uploads/completion, signed downloads, full-text search, dashboard counts, SSE status events, webhook endpoint management, outbound webhook payloads, and `/health/*` probes.
2. **`scripts/verify-intake-journey.mjs`**: A standalone Node.js 24 end-to-end journey verifier that executes login -> register webhook -> create document -> presigned S3 upload -> complete upload -> stream SSE until `INDEXED` -> full-text search -> dashboard counts -> signed download + SHA-256 verification -> assert signed webhook delivery -> logout.

---

## End-to-End Intake Journey Architecture

```mermaid
sequenceDiagram
    participant C as "verify-intake-journey.mjs"
    participant API as "DocuFlow API (127.0.0.1:3000)"
    participant S3 as "Moto S3 (127.0.0.1:59000)"
    participant W as "Ingestion Worker"
    participant PG as "PostgreSQL 17"
    C->>API: "1. POST /api/v1/sessions (login)"
    API-->>C: "201 { token }"
    C->>API: "2. POST .../documents (create + Idempotency-Key)"
    API-->>C: "201 { id, status: PENDING_UPLOAD }"
    C->>API: "3. POST .../documents/:id/upload-url"
    API-->>C: "200 { uploadUrl, objectKey }"
    C->>S3: "4. PUT uploadUrl (real PDF bytes)"
    S3-->>C: "200 OK"
    C->>API: "5. POST .../documents/:id/complete"
    API-->>C: "202 { status: QUEUED }"
    C->>API: "6. GET .../documents/:id/events (SSE stream)"
    W->>PG: "Lease job -> extract PDF text -> status = INDEXED"
    PG-->>PG: "trg_document_terminal_outbox inserts webhook_deliveries"
    API-->>C: "SSE frame: { status: INDEXED, pageCount: 1 }"
    C->>API: "7. GET .../search?q=... & GET .../counts"
    C->>API: "8. GET .../documents/:id/download-url -> GET S3 -> verify SHA-256"
    C->>API: "9. DELETE /api/v1/sessions (logout)"
```

### Files Added

```text
docuflow/
├── docs/
│   └── openapi.yaml                       (new: complete OpenAPI 3.1.0 specification)
├── scripts/
│   ├── validate-openapi.mjs               (new: structural OpenAPI 3.1 + $ref validator)
│   └── verify-intake-journey.mjs          (new: standalone black-box E2E journey client)
└── package.json                           (updated: adds verify:openapi and verify:journey scripts)
```

---

## Step 1: Author DocuFlow's Complete OpenAPI 3.1 Specification

Create `docs/openapi.yaml`. Notice how it documents every operational contract detail: Bearer authentication, `Idempotency-Key`, `ETag`/`If-None-Match` (`304`), `text/event-stream` for SSE, `application/problem+json` for errors, and the OpenAPI 3.1 top-level `webhooks` section for outbound signed events.

**Assembly guide for `docs/openapi.yaml`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Set the document dialect, service version, local server and default identity policy.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
openapi: 3.1.0
info:
  title: DocuFlow API
  version: 1.0.0
  description: >
    Multi-tenant document intake, private S3 storage, background PDF/text
    extraction, PostgreSQL full-text search, Redis-cached counts, SSE status
    streaming, and HMAC-signed transactional-outbox webhooks.
servers:
  - url: http://127.0.0.1:3000
    description: Local development instance
security:
  - bearerAuth: []
```

The first version selects OpenAPI syntax. The second identifies the API release. Operations inherit bearerAuth unless they override security. Keep the indentation at each new root key flush left.

**2 · Describe liveness as a public read under paths.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
paths:
  /health/live:
    get:
      operationId: getLiveness
      summary: Process liveness probe
      security: []
      responses:
        '200':
          description: Event loop and HTTP listener are alive
          content:
            application/json:
              schema:
                type: object
                required: [status]
                properties:
                  status: { type: string, const: ok }
```

The empty security array removes the inherited requirement. Verify the status against a request with no Authorization header. A working HTTP listener alone cannot prove database connectivity.

**3 · Separate admission of new traffic from process liveness.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
  /health/ready:
    get:
      operationId: getReadiness
      summary: Dependency readiness probe (PostgreSQL connectivity)
      security: []
      responses:
        '200':
          description: Service is ready to receive traffic
          content:
            application/json:
              schema:
                type: object
                required: [status, checks]
                properties:
                  status: { type: string, enum: [ready, degraded] }
                  checks:
                    type: object
                    required: [postgres, redis]
                    properties:
                      postgres: { type: string, enum: [up, down] }
                      redis: { type: string, enum: [up, down, disabled] }
        '503':
          $ref: '#/components/responses/ProblemDetailsError'
```

A dependency failure can give 503 here while live still returns 200. Check the readiness payload against the probe implementation before routing traffic on this signal.

**4 · Specify the request that obtains the first credential and its possible outcomes.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
  /api/v1/sessions:
    post:
      operationId: createSession
      summary: Authenticate with email and password to mint an opaque Bearer session token
      security: []
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              additionalProperties: false
              required: [email, password]
              properties:
                email: { type: string, format: email }
                password: { type: string, minLength: 8, maxLength: 128 }
      responses:
        '201':
          description: Session created
          content:
            application/json:
              schema:
                type: object
                required: [token, expiresAt]
                properties:
                  token: { type: string }
                  expiresAt: { type: string, format: date-time }
        '401':
          $ref: '#/components/responses/ProblemDetailsError'
        '429':
          $ref: '#/components/responses/ProblemDetailsError'
```

Requiring an existing bearer here would make initial login impossible. Compare 401 and 429 with the login service. A client should address throttling before submitting another credential attempt.

::::exercise{id="build-docuflow-openapi-integration-journey-docs-openapi-yaml-5" type="your-turn" title="Describe logout beside login"}

Continue `docs/openapi.yaml` at the current insertion point. Under the same session path, add delete with operationId revokeCurrentSession. Inherit bearer authentication and describe a successful 204 without a response body.

:::hint
Indent delete at the same level as post. Avoid repeating the YAML path key.
:::

:::hint
Quote the response code and give it a description. Do not add a content entry.
:::

:::solution
```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
    delete:
      operationId: revokeCurrentSession
      summary: Immediately revoke the caller's active Bearer session token
      responses:
        '204':
          description: Session revoked
```

A client must skip JSON parsing for 204. The service treats a previously deleted token as already revoked. Check that both operations share a path and only post overrides security.
:::
::::

**6 · Locate a document page by tenant, filters, pagination and a conditional header.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
  /api/v1/workspaces/{workspaceId}/documents:
    get:
      operationId: listDocuments
      summary: List workspace documents with optional status filter and ETag revalidation
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
        - name: status
          in: query
          schema:
            $ref: '#/components/schemas/DocumentStatus'
        - name: limit
          in: query
          schema: { type: integer, minimum: 1, maximum: 100, default: 20 }
        - name: offset
          in: query
          schema: { type: integer, minimum: 0, maximum: 100000, default: 0 }
        - name: If-None-Match
          in: header
          schema: { type: string }
```

The workspace reference must resolve to a required path parameter. Keep the optional header separate from query fields. Check the query bounds against the DTO before generating a client.

**7 · Give the page a success representation and separate cache and permission outcomes.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
      responses:
        '200':
          description: Paginated workspace documents
          headers:
            ETag:
              required: true
              schema: { type: string }
            Cache-Control:
              schema: { type: string }
          content:
            application/json:
              schema:
                type: object
                required: [data, pagination]
                properties:
                  data:
                    type: array
                    items: { $ref: '#/components/schemas/Document' }
                  pagination:
                    type: object
                    required: [limit, offset, total]
                    properties:
                      limit: { type: integer }
                      offset: { type: integer }
                      total: { type: integer }
        '304':
          description: Not Modified
        '401':
          $ref: '#/components/responses/ProblemDetailsError'
        '403':
          $ref: '#/components/responses/ProblemDetailsError'
```

A 304 instructs the client to reuse its representation. No list should be decoded in this branch. Compare the response media type of an authorization error with a normal list.

**8 · Describe document creation on the same collection path.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
    post:
      operationId: createDocument
      summary: Create a document metadata record in PENDING_UPLOAD state
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
        - name: Idempotency-Key
          in: header
          description: Client-generated UUID making POST retries safe
          schema: { type: string, minLength: 8, maxLength: 128 }
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              additionalProperties: false
              required: [title, mimeType]
              properties:
                title: { type: string, minLength: 1, maxLength: 200 }
                mimeType:
                  type: string
                  enum: [application/pdf, text/plain]
      responses:
        '201':
          description: Document created
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Document' }
        '400':
          $ref: '#/components/responses/ProblemDetailsError'
        '409':
          $ref: '#/components/responses/ProblemDetailsError'
```

Idempotency belongs in request headers and document metadata belongs in the body. Compare a repeated request with a conflicting payload using the same key. Only one should represent a replay.

**9 · Identify one resource by both path variables.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
  /api/v1/workspaces/{workspaceId}/documents/{documentId}:
    get:
      operationId: getDocument
      summary: Fetch a single workspace document
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
        - $ref: '#/components/parameters/DocumentId'
      responses:
        '200':
          description: Document record
          headers:
            ETag:
              required: true
              schema: { type: string }
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Document' }
        '304':
          description: Not Modified
        '404':
          $ref: '#/components/responses/ProblemDetailsError'
```

A route template requires a parameter for each placeholder. Test with a valid ID in another workspace and verify the API does not return that resource. The specification itself cannot enforce tenant isolation.

**10 · Request temporary permission to write the object.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
  /api/v1/workspaces/{workspaceId}/documents/{documentId}/upload-url:
    post:
      operationId: createPresignedUploadUrl
      summary: Issue a short-lived S3 presigned PUT URL for direct file upload
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
        - $ref: '#/components/parameters/DocumentId'
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              additionalProperties: false
              required: [byteSize, contentSha256]
              properties:
                byteSize: { type: integer, minimum: 1, maximum: 10485760 }
                contentSha256: { type: string, pattern: '^[0-9a-f]{64}$' }
      responses:
        '200':
          description: Presigned upload URL issued
          content:
            application/json:
              schema:
                type: object
                required: [uploadUrl, objectKey, expiresInSeconds]
                properties:
                  uploadUrl: { type: string, format: uri }
                  objectKey: { type: string }
                  expiresInSeconds: { type: integer }
        '409':
          $ref: '#/components/responses/ProblemDetailsError'
```

The JSON exchange issues a grant. The file bytes take another route to storage. Trace where byte count and digest enter the contract and check that a state conflict cannot masquerade as a new grant.

**11 · Declare the transition from stored bytes to accepted work.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
  /api/v1/workspaces/{workspaceId}/documents/{documentId}/complete:
    post:
      operationId: completeDocumentUpload
      summary: Verify S3 object bytes, magic header, SHA-256, and workspace quota, then queue ingestion
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
        - $ref: '#/components/parameters/DocumentId'
      responses:
        '202':
          description: Upload verified and queued for background text extraction
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Document' }
        '400':
          $ref: '#/components/responses/ProblemDetailsError'
        '409':
          $ref: '#/components/responses/ProblemDetailsError'
```

A successful 202 says that work is pending. A client must wait for a terminal result before assuming search visibility. Compare this response with an invalid upload and a conflicting document state.

**12 · Describe the short-lived read capability separately from object bytes.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
  /api/v1/workspaces/{workspaceId}/documents/{documentId}/download-url:
    get:
      operationId: createPresignedDownloadUrl
      summary: Issue a 60-second S3 presigned GET URL with Content-Disposition attachment
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
        - $ref: '#/components/parameters/DocumentId'
      responses:
        '200':
          description: Presigned download URL
          content:
            application/json:
              schema:
                type: object
                required: [downloadUrl, expiresInSeconds]
                properties:
                  downloadUrl: { type: string, format: uri }
                  expiresInSeconds: { type: integer }
        '404':
          $ref: '#/components/responses/ProblemDetailsError'
```

A successful JSON reply contains a URL. The subsequent storage response contains the file. Inspect the lifetime and avoid logging the URL because possession may grant access until expiry.

**13 · Represent an open event stream as a distinct media type.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
  /api/v1/workspaces/{workspaceId}/documents/{documentId}/events:
    get:
      operationId: streamDocumentEvents
      summary: Stream live document processing status via Server-Sent Events
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
        - $ref: '#/components/parameters/DocumentId'
      responses:
        '200':
          description: Live SSE stream of document status updates
          content:
            text/event-stream:
              schema:
                type: string
                description: SSE frames whose JSON data payload matches StatusEventPayload
        '401':
          $ref: '#/components/responses/ProblemDetailsError'
```

A JSON client that waits for a complete body could hang here. Check Content-Type before reading events. A 401 must follow the ordinary error path instead of entering the event loop.

**14 · Bind a search phrase to the current workspace and bound result count.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
  /api/v1/workspaces/{workspaceId}/search:
    get:
      operationId: searchDocuments
      summary: Full-text search indexed documents within a workspace
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
        - name: q
          in: query
          required: true
          schema: { type: string, minLength: 1, maxLength: 200 }
        - name: limit
          in: query
          schema: { type: integer, minimum: 1, maximum: 50, default: 20 }
      responses:
        '200':
          description: Ranked search matches
          content:
            application/json:
              schema:
                type: object
                required: [data]
                properties:
                  data:
                    type: array
                    items:
                      type: object
                      required: [id, title, rank]
                      properties:
                        id: { type: string, format: uuid }
                        title: { type: string }
                        rank: { type: number }
                        snippet: { type: string }
```

The caller supplies text through a query parameter. Check that q is encoded once and compare the result identifier with a known fixture. A successful status with no matching ID is insufficient evidence.

**15 · Document counts as an aggregate read.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
  /api/v1/workspaces/{workspaceId}/counts:
    get:
      operationId: getWorkspaceCounts
      summary: Retrieve document counts grouped by status (Redis-cached with fail-open DB fallback)
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
      responses:
        '200':
          description: Status counts and data source indicator
          content:
            application/json:
              schema:
                type: object
                required: [source, counts]
                properties:
                  source: { type: string, enum: [cache, database] }
                  counts:
                    type: array
                    items:
                      type: object
                      required: [status, total]
                      properties:
                        status: { $ref: '#/components/schemas/DocumentStatus' }
                        total: { type: integer }
```

Compare the keys returned by two requests. A cache hit can change diagnostic fields while counts remain equal. Concurrent writes can also change the counts, so use an idle fixture when testing equality.

**16 · Describe webhook subscriptions visible to a workspace.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
  /api/v1/workspaces/{workspaceId}/webhooks:
    get:
      operationId: listWebhookEndpoints
      summary: List workspace webhook endpoints (signing secrets omitted)
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
      responses:
        '200':
          description: Webhook endpoints list
          content:
            application/json:
              schema:
                type: object
                required: [data]
                properties:
                  data:
                    type: array
                    items: { $ref: '#/components/schemas/WebhookEndpoint' }
```

Look through the response for a signing secret. A read endpoint should expose enough information to manage subscriptions without redistributing credentials.

**17 · Add the admin operation for registering a receiver.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
    post:
      operationId: createWebhookEndpoint
      summary: Register an HTTPS webhook endpoint (admin role required)
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              additionalProperties: false
              required: [url]
              properties:
                url: { type: string, format: uri }
      responses:
        '201':
          description: Endpoint created (includes one-time signingSecret)
          content:
            application/json:
              schema:
                allOf:
                  - $ref: '#/components/schemas/WebhookEndpoint'
                  - type: object
                    required: [signingSecret]
                    properties:
                      signingSecret: { type: string }
        '400':
          $ref: '#/components/responses/ProblemDetailsError'
        '403':
          $ref: '#/components/responses/ProblemDetailsError'
```

Check that the registration result differs from the list representation. Invalid receiver addresses and insufficient permissions need distinct tests. Declaring a URL format alone cannot guarantee a safe outbound connection.

**18 · Return to column one and describe the outbound request from the receiver’s viewpoint.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
webhooks:
  documentTerminalState:
    post:
      operationId: onDocumentTerminalState
      summary: Outbound signed webhook delivered when a document reaches INDEXED or FAILED
      parameters:
        - name: X-DocuFlow-Event-Id
          in: header
          required: true
          schema: { type: string, format: uuid }
        - name: X-DocuFlow-Event-Type
          in: header
          required: true
          schema: { type: string, enum: [document.indexed, document.failed] }
        - name: X-DocuFlow-Signature
          in: header
          required: true
          description: 'HMAC-SHA256 signature formatted as t=<unix_seconds>,v1=<hex_digest>'
          schema: { type: string }
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [id, type, workspaceId, documentId, data]
              properties:
                id: { type: string, format: uuid }
                type: { type: string, enum: [document.indexed, document.failed] }
                workspaceId: { type: string }
                documentId: { type: string, format: uuid }
                data: { type: object }
      responses:
        '200':
          description: Receiver acknowledges delivery (any 2xx marks delivery complete)
```

The receiver uses event identity for deduplication and the signature to authenticate the body. Verify the receiver can acknowledge a duplicate without applying it twice. This operation does not register an inbound API route.

**19 · Resolve the shared bearer scheme and path parameters referenced earlier.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
components:
  securitySchemes:
    bearerAuth:
      type: http
      scheme: bearer
      description: Opaque 32-byte random session token issued by POST /api/v1/sessions

  parameters:
    WorkspaceId:
      name: workspaceId
      in: path
      required: true
      schema: { type: string, minLength: 1, maxLength: 64 }
    DocumentId:
      name: documentId
      in: path
      required: true
      schema: { type: string, format: uuid }
```

Parameter names are case sensitive. Compare workspaceId and documentId exactly with the templates. Both path parameters must be required even though they are declared only once.

**20 · Define the common document lifecycle and response fields.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
  schemas:
    DocumentStatus:
      type: string
      enum: [PENDING_UPLOAD, QUEUED, PROCESSING, INDEXED, FAILED]

    Document:
      type: object
      additionalProperties: false
      required: [id, workspaceId, title, mimeType, status, byteSize, pageCount, createdAt, updatedAt]
      properties:
        id: { type: string, format: uuid }
        workspaceId: { type: string }
        title: { type: string, minLength: 1, maxLength: 200 }
        mimeType: { type: string, enum: [application/pdf, text/plain] }
        status: { $ref: '#/components/schemas/DocumentStatus' }
        byteSize: { type: [integer, 'null'] }
        pageCount: { type: [integer, 'null'] }
        lastError: { type: [string, 'null'] }
        createdAt: { type: string, format: date-time }
        updatedAt: { type: string, format: date-time }
```

A required property and a nullable value answer different questions. Compare an unprocessed document with one that has a page count. A null page count does not imply a missing document.

**21 · Close the contract with the public endpoint shape and a reusable problem response.**

```yaml part=build-docuflow-openapi-integration-journey-docs-openapi-yaml
    WebhookEndpoint:
      type: object
      additionalProperties: false
      required: [id, workspaceId, url, active, createdAt]
      properties:
        id: { type: string, format: uuid }
        workspaceId: { type: string }
        url: { type: string, format: uri }
        active: { type: boolean }
        createdAt: { type: string, format: date-time }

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
      description: RFC 9457 Problem Details error envelope
      content:
        application/problem+json:
          schema: { $ref: '#/components/schemas/ProblemDetails' }
```

Follow one error reference from paths through responses to schemas. Check that the final media type carries the problem fields. A misspelled reference can parse as YAML and still leave a broken contract.

::::complete-implementation{id="build-docuflow-openapi-integration-journey-docs-openapi-yaml" file="docs/openapi.yaml" title="openapi.yaml" assembled="true"}
```yaml
openapi: 3.1.0
info:
  title: DocuFlow API
  version: 1.0.0
  description: >
    Multi-tenant document intake, private S3 storage, background PDF/text
    extraction, PostgreSQL full-text search, Redis-cached counts, SSE status
    streaming, and HMAC-signed transactional-outbox webhooks.
servers:
  - url: http://127.0.0.1:3000
    description: Local development instance
security:
  - bearerAuth: []
paths:
  /health/live:
    get:
      operationId: getLiveness
      summary: Process liveness probe
      security: []
      responses:
        '200':
          description: Event loop and HTTP listener are alive
          content:
            application/json:
              schema:
                type: object
                required: [status]
                properties:
                  status: { type: string, const: ok }
  /health/ready:
    get:
      operationId: getReadiness
      summary: Dependency readiness probe (PostgreSQL connectivity)
      security: []
      responses:
        '200':
          description: Service is ready to receive traffic
          content:
            application/json:
              schema:
                type: object
                required: [status, checks]
                properties:
                  status: { type: string, enum: [ready, degraded] }
                  checks:
                    type: object
                    required: [postgres, redis]
                    properties:
                      postgres: { type: string, enum: [up, down] }
                      redis: { type: string, enum: [up, down, disabled] }
        '503':
          $ref: '#/components/responses/ProblemDetailsError'
  /api/v1/sessions:
    post:
      operationId: createSession
      summary: Authenticate with email and password to mint an opaque Bearer session token
      security: []
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              additionalProperties: false
              required: [email, password]
              properties:
                email: { type: string, format: email }
                password: { type: string, minLength: 8, maxLength: 128 }
      responses:
        '201':
          description: Session created
          content:
            application/json:
              schema:
                type: object
                required: [token, expiresAt]
                properties:
                  token: { type: string }
                  expiresAt: { type: string, format: date-time }
        '401':
          $ref: '#/components/responses/ProblemDetailsError'
        '429':
          $ref: '#/components/responses/ProblemDetailsError'
    delete:
      operationId: revokeCurrentSession
      summary: Immediately revoke the caller's active Bearer session token
      responses:
        '204':
          description: Session revoked
  /api/v1/workspaces/{workspaceId}/documents:
    get:
      operationId: listDocuments
      summary: List workspace documents with optional status filter and ETag revalidation
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
        - name: status
          in: query
          schema:
            $ref: '#/components/schemas/DocumentStatus'
        - name: limit
          in: query
          schema: { type: integer, minimum: 1, maximum: 100, default: 20 }
        - name: offset
          in: query
          schema: { type: integer, minimum: 0, maximum: 100000, default: 0 }
        - name: If-None-Match
          in: header
          schema: { type: string }
      responses:
        '200':
          description: Paginated workspace documents
          headers:
            ETag:
              required: true
              schema: { type: string }
            Cache-Control:
              schema: { type: string }
          content:
            application/json:
              schema:
                type: object
                required: [data, pagination]
                properties:
                  data:
                    type: array
                    items: { $ref: '#/components/schemas/Document' }
                  pagination:
                    type: object
                    required: [limit, offset, total]
                    properties:
                      limit: { type: integer }
                      offset: { type: integer }
                      total: { type: integer }
        '304':
          description: Not Modified
        '401':
          $ref: '#/components/responses/ProblemDetailsError'
        '403':
          $ref: '#/components/responses/ProblemDetailsError'
    post:
      operationId: createDocument
      summary: Create a document metadata record in PENDING_UPLOAD state
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
        - name: Idempotency-Key
          in: header
          description: Client-generated UUID making POST retries safe
          schema: { type: string, minLength: 8, maxLength: 128 }
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              additionalProperties: false
              required: [title, mimeType]
              properties:
                title: { type: string, minLength: 1, maxLength: 200 }
                mimeType:
                  type: string
                  enum: [application/pdf, text/plain]
      responses:
        '201':
          description: Document created
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Document' }
        '400':
          $ref: '#/components/responses/ProblemDetailsError'
        '409':
          $ref: '#/components/responses/ProblemDetailsError'
  /api/v1/workspaces/{workspaceId}/documents/{documentId}:
    get:
      operationId: getDocument
      summary: Fetch a single workspace document
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
        - $ref: '#/components/parameters/DocumentId'
      responses:
        '200':
          description: Document record
          headers:
            ETag:
              required: true
              schema: { type: string }
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Document' }
        '304':
          description: Not Modified
        '404':
          $ref: '#/components/responses/ProblemDetailsError'
  /api/v1/workspaces/{workspaceId}/documents/{documentId}/upload-url:
    post:
      operationId: createPresignedUploadUrl
      summary: Issue a short-lived S3 presigned PUT URL for direct file upload
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
        - $ref: '#/components/parameters/DocumentId'
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              additionalProperties: false
              required: [byteSize, contentSha256]
              properties:
                byteSize: { type: integer, minimum: 1, maximum: 10485760 }
                contentSha256: { type: string, pattern: '^[0-9a-f]{64}$' }
      responses:
        '200':
          description: Presigned upload URL issued
          content:
            application/json:
              schema:
                type: object
                required: [uploadUrl, objectKey, expiresInSeconds]
                properties:
                  uploadUrl: { type: string, format: uri }
                  objectKey: { type: string }
                  expiresInSeconds: { type: integer }
        '409':
          $ref: '#/components/responses/ProblemDetailsError'
  /api/v1/workspaces/{workspaceId}/documents/{documentId}/complete:
    post:
      operationId: completeDocumentUpload
      summary: Verify S3 object bytes, magic header, SHA-256, and workspace quota, then queue ingestion
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
        - $ref: '#/components/parameters/DocumentId'
      responses:
        '202':
          description: Upload verified and queued for background text extraction
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Document' }
        '400':
          $ref: '#/components/responses/ProblemDetailsError'
        '409':
          $ref: '#/components/responses/ProblemDetailsError'
  /api/v1/workspaces/{workspaceId}/documents/{documentId}/download-url:
    get:
      operationId: createPresignedDownloadUrl
      summary: Issue a 60-second S3 presigned GET URL with Content-Disposition attachment
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
        - $ref: '#/components/parameters/DocumentId'
      responses:
        '200':
          description: Presigned download URL
          content:
            application/json:
              schema:
                type: object
                required: [downloadUrl, expiresInSeconds]
                properties:
                  downloadUrl: { type: string, format: uri }
                  expiresInSeconds: { type: integer }
        '404':
          $ref: '#/components/responses/ProblemDetailsError'
  /api/v1/workspaces/{workspaceId}/documents/{documentId}/events:
    get:
      operationId: streamDocumentEvents
      summary: Stream live document processing status via Server-Sent Events
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
        - $ref: '#/components/parameters/DocumentId'
      responses:
        '200':
          description: Live SSE stream of document status updates
          content:
            text/event-stream:
              schema:
                type: string
                description: SSE frames whose JSON data payload matches StatusEventPayload
        '401':
          $ref: '#/components/responses/ProblemDetailsError'
  /api/v1/workspaces/{workspaceId}/search:
    get:
      operationId: searchDocuments
      summary: Full-text search indexed documents within a workspace
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
        - name: q
          in: query
          required: true
          schema: { type: string, minLength: 1, maxLength: 200 }
        - name: limit
          in: query
          schema: { type: integer, minimum: 1, maximum: 50, default: 20 }
      responses:
        '200':
          description: Ranked search matches
          content:
            application/json:
              schema:
                type: object
                required: [data]
                properties:
                  data:
                    type: array
                    items:
                      type: object
                      required: [id, title, rank]
                      properties:
                        id: { type: string, format: uuid }
                        title: { type: string }
                        rank: { type: number }
                        snippet: { type: string }
  /api/v1/workspaces/{workspaceId}/counts:
    get:
      operationId: getWorkspaceCounts
      summary: Retrieve document counts grouped by status (Redis-cached with fail-open DB fallback)
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
      responses:
        '200':
          description: Status counts and data source indicator
          content:
            application/json:
              schema:
                type: object
                required: [source, counts]
                properties:
                  source: { type: string, enum: [cache, database] }
                  counts:
                    type: array
                    items:
                      type: object
                      required: [status, total]
                      properties:
                        status: { $ref: '#/components/schemas/DocumentStatus' }
                        total: { type: integer }
  /api/v1/workspaces/{workspaceId}/webhooks:
    get:
      operationId: listWebhookEndpoints
      summary: List workspace webhook endpoints (signing secrets omitted)
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
      responses:
        '200':
          description: Webhook endpoints list
          content:
            application/json:
              schema:
                type: object
                required: [data]
                properties:
                  data:
                    type: array
                    items: { $ref: '#/components/schemas/WebhookEndpoint' }
    post:
      operationId: createWebhookEndpoint
      summary: Register an HTTPS webhook endpoint (admin role required)
      parameters:
        - $ref: '#/components/parameters/WorkspaceId'
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              additionalProperties: false
              required: [url]
              properties:
                url: { type: string, format: uri }
      responses:
        '201':
          description: Endpoint created (includes one-time signingSecret)
          content:
            application/json:
              schema:
                allOf:
                  - $ref: '#/components/schemas/WebhookEndpoint'
                  - type: object
                    required: [signingSecret]
                    properties:
                      signingSecret: { type: string }
        '400':
          $ref: '#/components/responses/ProblemDetailsError'
        '403':
          $ref: '#/components/responses/ProblemDetailsError'
webhooks:
  documentTerminalState:
    post:
      operationId: onDocumentTerminalState
      summary: Outbound signed webhook delivered when a document reaches INDEXED or FAILED
      parameters:
        - name: X-DocuFlow-Event-Id
          in: header
          required: true
          schema: { type: string, format: uuid }
        - name: X-DocuFlow-Event-Type
          in: header
          required: true
          schema: { type: string, enum: [document.indexed, document.failed] }
        - name: X-DocuFlow-Signature
          in: header
          required: true
          description: 'HMAC-SHA256 signature formatted as t=<unix_seconds>,v1=<hex_digest>'
          schema: { type: string }
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [id, type, workspaceId, documentId, data]
              properties:
                id: { type: string, format: uuid }
                type: { type: string, enum: [document.indexed, document.failed] }
                workspaceId: { type: string }
                documentId: { type: string, format: uuid }
                data: { type: object }
      responses:
        '200':
          description: Receiver acknowledges delivery (any 2xx marks delivery complete)
components:
  securitySchemes:
    bearerAuth:
      type: http
      scheme: bearer
      description: Opaque 32-byte random session token issued by POST /api/v1/sessions

  parameters:
    WorkspaceId:
      name: workspaceId
      in: path
      required: true
      schema: { type: string, minLength: 1, maxLength: 64 }
    DocumentId:
      name: documentId
      in: path
      required: true
      schema: { type: string, format: uuid }
  schemas:
    DocumentStatus:
      type: string
      enum: [PENDING_UPLOAD, QUEUED, PROCESSING, INDEXED, FAILED]

    Document:
      type: object
      additionalProperties: false
      required: [id, workspaceId, title, mimeType, status, byteSize, pageCount, createdAt, updatedAt]
      properties:
        id: { type: string, format: uuid }
        workspaceId: { type: string }
        title: { type: string, minLength: 1, maxLength: 200 }
        mimeType: { type: string, enum: [application/pdf, text/plain] }
        status: { $ref: '#/components/schemas/DocumentStatus' }
        byteSize: { type: [integer, 'null'] }
        pageCount: { type: [integer, 'null'] }
        lastError: { type: [string, 'null'] }
        createdAt: { type: string, format: date-time }
        updatedAt: { type: string, format: date-time }
    WebhookEndpoint:
      type: object
      additionalProperties: false
      required: [id, workspaceId, url, active, createdAt]
      properties:
        id: { type: string, format: uuid }
        workspaceId: { type: string }
        url: { type: string, format: uri }
        active: { type: boolean }
        createdAt: { type: string, format: date-time }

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
      description: RFC 9457 Problem Details error envelope
      content:
        application/problem+json:
          schema: { $ref: '#/components/schemas/ProblemDetails' }
```
::::

---

## Step 2: Build the Standalone OpenAPI Validator (`scripts/validate-openapi.mjs`)

Install the lightweight `yaml` parser as a devDependency (`npm install -D yaml`) so we can both lint `docs/openapi.yaml` and export a JSON copy (`docs/openapi.json`) for tooling that prefers JSON.

Create `scripts/validate-openapi.mjs`:

**Assembly guide for `scripts/validate-openapi.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Load the contract relative to the project root and establish minimum structural checks.**

```js part=build-docuflow-openapi-integration-journey-scripts-validate-openapi-mjs
// scripts/validate-openapi.mjs
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';

const yamlPath = path.resolve('docs/openapi.yaml');
const jsonPath = path.resolve('docs/openapi.json');

const raw = await readFile(yamlPath, 'utf8');
const doc = YAML.parse(raw);

const errors = [];
if (doc?.openapi !== '3.1.0') errors.push(`Expected openapi: 3.1.0, got ${doc?.openapi}`);
if (!doc?.info?.title || !doc?.info?.version) errors.push('Missing info.title or info.version');
if (!doc?.paths || Object.keys(doc.paths).length === 0) errors.push('No paths defined');
```

A YAML parser catches broken indentation and duplicate keys before semantic checks run. A parsed object can still lack operations. Run from the project root to keep input and output paths predictable.

::::exercise{id="build-docuflow-openapi-integration-journey-scripts-validate-openapi-mjs-2" type="your-turn" title="Resolve the local references used in this contract"}

Continue `scripts/validate-openapi.mjs` at the current insertion point. Define seenOpIds as a Set and implement resolvePointer(root, ref). Handle paths starting with #/ and simple unescaped keys only. Return a missing result for an absent segment or external reference.

:::hint
Strip the two-character prefix and split the remaining path at slashes.
:::

:::hint
Reduce from root, descending only through objects. Never fetch an external URL.
:::

:::solution
```js part=build-docuflow-openapi-integration-journey-scripts-validate-openapi-mjs
// Verify every operation has an operationId and every $ref resolves inside the document
const seenOpIds = new Set();

function resolvePointer(root, ref) {
  if (!ref.startsWith('#/')) return null;
  return ref
    .slice(2)
    .split('/')
    .reduce((cur, key) => (cur && typeof cur === 'object' ? cur[key] : undefined), root);
}
```

Try #/components/schemas/Document and repeat with a misspelled final segment. One resolves to an object and the other to undefined. This helper covers the simple component names used here. General JSON Pointer handling would also decode escaped keys.
:::
::::

**3 · Traverse arrays and mappings, retaining the location of each reference.**

```js part=build-docuflow-openapi-integration-journey-scripts-validate-openapi-mjs
function walk(node, loc) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((item, i) => walk(item, `${loc}[${i}]`));
    return;
  }
  if (typeof node.$ref === 'string') {
    if (!resolvePointer(doc, node.$ref)) {
      errors.push(`Broken $ref at ${loc}: ${node.$ref}`);
    }
  }
  for (const [k, v] of Object.entries(node)) {
    walk(v, `${loc}.${k}`);
  }
}
```

Walking the original structure avoids following circular reference graphs. Change one response reference to Missing and check that the error identifies its location. Restore the valid name before export.

**4 · Check each supported operation for a unique name and a response.**

```js part=build-docuflow-openapi-integration-journey-scripts-validate-openapi-mjs
for (const [route, methods] of Object.entries(doc.paths ?? {})) {
  for (const [method, op] of Object.entries(methods)) {
    if (!['get', 'post', 'put', 'patch', 'delete', 'head'].includes(method)) continue;
    if (!op.operationId) {
      errors.push(`Missing operationId on ${method.toUpperCase()} ${route}`);
    } else if (seenOpIds.has(op.operationId)) {
      errors.push(`Duplicate operationId: ${op.operationId}`);
    } else {
      seenOpIds.add(op.operationId);
    }
    if (!op.responses || Object.keys(op.responses).length === 0) {
      errors.push(`No responses defined on ${method.toUpperCase()} ${route}`);
    }
  }
}
```

A Set detects reuse across paths. Skip non-method keys such as path parameters. This project check covers the listed verbs under paths. It does not validate webhook operation IDs or every OpenAPI rule.

**5 · Fail the command before writing output when diagnostics exist.**

```js part=build-docuflow-openapi-integration-journey-scripts-validate-openapi-mjs
walk(doc, '$');

if (errors.length > 0) {
  console.error('OpenAPI validation FAILED:');
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

await writeFile(jsonPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
console.log(
  `OpenAPI project checks passed (${Object.keys(doc.paths).length} paths, ${seenOpIds.size} operations). Exported docs/openapi.json.`,
);
```

A nonzero exit code stops a chained build. Delete one operationId temporarily and confirm the old JSON is left untouched. Restore it, then rerun so tools consume the current export.

::::complete-implementation{id="build-docuflow-openapi-integration-journey-scripts-validate-openapi-mjs" file="scripts/validate-openapi.mjs" title="validate-openapi.mjs" assembled="true"}
```js
// scripts/validate-openapi.mjs
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';

const yamlPath = path.resolve('docs/openapi.yaml');
const jsonPath = path.resolve('docs/openapi.json');

const raw = await readFile(yamlPath, 'utf8');
const doc = YAML.parse(raw);

const errors = [];
if (doc?.openapi !== '3.1.0') errors.push(`Expected openapi: 3.1.0, got ${doc?.openapi}`);
if (!doc?.info?.title || !doc?.info?.version) errors.push('Missing info.title or info.version');
if (!doc?.paths || Object.keys(doc.paths).length === 0) errors.push('No paths defined');
// Verify every operation has an operationId and every $ref resolves inside the document
const seenOpIds = new Set();

function resolvePointer(root, ref) {
  if (!ref.startsWith('#/')) return null;
  return ref
    .slice(2)
    .split('/')
    .reduce((cur, key) => (cur && typeof cur === 'object' ? cur[key] : undefined), root);
}
function walk(node, loc) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((item, i) => walk(item, `${loc}[${i}]`));
    return;
  }
  if (typeof node.$ref === 'string') {
    if (!resolvePointer(doc, node.$ref)) {
      errors.push(`Broken $ref at ${loc}: ${node.$ref}`);
    }
  }
  for (const [k, v] of Object.entries(node)) {
    walk(v, `${loc}.${k}`);
  }
}
for (const [route, methods] of Object.entries(doc.paths ?? {})) {
  for (const [method, op] of Object.entries(methods)) {
    if (!['get', 'post', 'put', 'patch', 'delete', 'head'].includes(method)) continue;
    if (!op.operationId) {
      errors.push(`Missing operationId on ${method.toUpperCase()} ${route}`);
    } else if (seenOpIds.has(op.operationId)) {
      errors.push(`Duplicate operationId: ${op.operationId}`);
    } else {
      seenOpIds.add(op.operationId);
    }
    if (!op.responses || Object.keys(op.responses).length === 0) {
      errors.push(`No responses defined on ${method.toUpperCase()} ${route}`);
    }
  }
}
walk(doc, '$');

if (errors.length > 0) {
  console.error('OpenAPI validation FAILED:');
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

await writeFile(jsonPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
console.log(
  `OpenAPI project checks passed (${Object.keys(doc.paths).length} paths, ${seenOpIds.size} operations). Exported docs/openapi.json.`,
);
```
::::

---

## Step 3: Build the End-to-End Intake Journey Client (`scripts/verify-intake-journey.mjs`)

Now create `scripts/verify-intake-journey.mjs`—a completely independent black-box verification script using only Node.js 24 built-ins (`fetch`, `node:crypto`, `node:assert`). It constructs a minimal valid 1-page PDF in memory containing a unique search token (`JOURNEY_<hex>`), uploads it via presigned S3 PUT, listens to the real SSE stream until `INDEXED`, searches for that unique token, verifies the downloaded bytes match the exact SHA-256 digest, checks `/counts`, and checks session revocation. Verify outbound deliveries separately with the receiver in the preceding lesson.

**Assembly guide for `scripts/verify-intake-journey.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Choose a disposable local tenant and supply the test identity through the environment.**

```js part=build-docuflow-openapi-integration-journey-scripts-verify-intake-journey-mjs
// scripts/verify-intake-journey.mjs
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

const BASE_URL = process.env.DOCUFLOW_BASE_URL ?? 'http://127.0.0.1:3000';
const WORKSPACE_ID = process.env.DOCUFLOW_WORKSPACE_ID ?? 'acme';
const EMAIL = process.env.DOCUFLOW_EMAIL ?? 'admin@acme.example';
const PASSWORD = process.env.DOCUFLOW_PASSWORD ?? 'Str0ng!LocalPassword';
```

Use a seeded development account only. This journey creates durable records and consumes quota. Check the printed target before running and avoid printing the password or token.

**2 · Generate a small PDF containing a marker known only to this run.**

```js part=build-docuflow-openapi-integration-journey-scripts-verify-intake-journey-mjs
/**
 * Generates a syntactically valid minimal 1-page PDF containing the given ASCII text.
 */
function buildMinimalPdf(text) {
  const escaped = text.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)');
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj',
    `4 0 obj << /Length ${Buffer.byteLength(stream, 'ascii')} >> stream\n${stream}\nendstream endobj`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'ascii'));
    pdf += obj + '\n';
  }
  const xrefPos = Buffer.byteLength(pdf, 'ascii');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'ascii');
}
```

The cross-reference table points at object byte offsets. This fixture uses simple ASCII text. Arbitrary text would require PDF escaping and careful byte accounting. Check that the first bytes spell %PDF-.

**3 · Keep JSON request construction separate from status assertions.**

```js part=build-docuflow-openapi-integration-journey-scripts-verify-intake-journey-mjs
async function apiJson(path, { method = 'GET', token, headers = {}, body } = {}) {
  const reqHeaders = { ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined) reqHeaders['Content-Type'] = 'application/json';

  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: reqHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  return { status: res.status, headers: res.headers, data };
}
```

The helper omits an absent body and tolerates empty responses. This matters for DELETE. A timeout limits the wait, while a 401 remains observable by the test instead of becoming an opaque exception.

**4 · Negotiate a stream and retain decoder state across transport chunks.**

```js part=build-docuflow-openapi-integration-journey-scripts-verify-intake-journey-mjs
async function waitForIndexedSse(workspaceId, documentId, token) {
  const res = await fetch(
    `${BASE_URL}/api/v1/workspaces/${workspaceId}/documents/${documentId}/events`,
    {
      headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20000),
    },
  );
  assert.equal(res.status, 200, `Expected SSE 200, got ${res.status}`);
  assert.ok(res.headers.get('content-type')?.includes('text/event-stream'));

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const observedStatuses = [];

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
```

Check status and media type first. A streaming decoder preserves partial UTF-8 characters. Keep a suffix in buffer until a complete event appears. The deadline bounds a silent worker.

**5 · Extract complete events and release the reader on every terminal outcome.**

```js part=build-docuflow-openapi-integration-journey-scripts-verify-intake-journey-mjs
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const dataLine = block.split('\n').find((l) => l.startsWith('data:'));
        if (!dataLine) continue;
        const payload = JSON.parse(dataLine.slice(5).trim());
        observedStatuses.push(payload.status);
        if (payload.status === 'INDEXED' || payload.status === 'FAILED') {
          return { finalEvent: payload, observedStatuses };
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  throw new Error(`SSE stream closed before terminal state (saw: ${observedStatuses.join(', ')})`);
}
```

This parser assumes the server emits LF separators and one data line per event. It skips heartbeats. A closed connection alone proves nothing about extraction, so premature EOF throws. A general SSE parser must support additional line endings and multiline data.

**6 · Verify readiness before obtaining a session.**

```js part=build-docuflow-openapi-integration-journey-scripts-verify-intake-journey-mjs
// --- Execute Complete End-to-End Journey ---

console.log(`Target DocuFlow API: ${BASE_URL} (workspace=${WORKSPACE_ID})`);

// 1. Health check
const ready = await apiJson('/health/ready');
assert.equal(ready.status, 200, 'API must be ready before running journey');
console.log('1. /health/ready -> 200 OK', ready.data);

// 2. Login
const login = await apiJson('/api/v1/sessions', {
  method: 'POST',
  body: { email: EMAIL, password: PASSWORD },
});
assert.equal(login.status, 201, `Login failed: ${JSON.stringify(login.data)}`);
const token = login.data.token;
console.log('2. POST /api/v1/sessions -> 201 (token issued)');
```

A failed readiness probe points to startup or dependencies. A failed login after readiness instead calls for checking the fixture account and throttling. Pass only the issued token to authenticated calls.

**7 · Create a uniquely identifiable document with its own retry key.**

```js part=build-docuflow-openapi-integration-journey-scripts-verify-intake-journey-mjs
// 3. Create document (with Idempotency-Key)
const uniqueMarker = `JOURNEY_${randomBytes(4).toString('hex').toUpperCase()}`;
const title = `Intake Verification ${uniqueMarker}.pdf`;
const idempotencyKey = randomUUID();

const created = await apiJson(`/api/v1/workspaces/${WORKSPACE_ID}/documents`, {
  method: 'POST',
  token,
  headers: { 'Idempotency-Key': idempotencyKey },
  body: { title, mimeType: 'application/pdf' },
});
assert.equal(created.status, 201, `Create failed: ${JSON.stringify(created.data)}`);
const docId = created.data.id;
console.log(`3. POST .../documents -> 201 (id=${docId}, status=${created.data.status})`);
```

The marker distinguishes different runs. Reuse the same idempotency key for retries of this one creation. Check the returned ID because all later steps depend on it.

**8 · Bind the grant to the exact generated bytes.**

```js part=build-docuflow-openapi-integration-journey-scripts-verify-intake-journey-mjs
// 4. Generate valid PDF & request presigned S3 upload URL
const pdfBytes = buildMinimalPdf(`Quarterly audit memo token ${uniqueMarker}`);
const pdfSha256 = createHash('sha256').update(pdfBytes).digest('hex');

const uploadGrant = await apiJson(
  `/api/v1/workspaces/${WORKSPACE_ID}/documents/${docId}/upload-url`,
  {
    method: 'POST',
    token,
    body: { byteSize: pdfBytes.length, contentSha256: pdfSha256 },
  },
);
assert.equal(uploadGrant.status, 200, `Upload URL failed: ${JSON.stringify(uploadGrant.data)}`);
console.log(`4. POST .../upload-url -> 200 (objectKey=${uploadGrant.data.objectKey})`);
```

Compute the digest before upload. A different PDF produced on retry could invalidate the size or checksum. Keep the original Buffer for both upload and later comparison.

**9 · Transfer bytes directly, then ask the application to finalize the upload.**

```js part=build-docuflow-openapi-integration-journey-scripts-verify-intake-journey-mjs
// 5. Upload PDF bytes directly to S3
const s3Put = await fetch(uploadGrant.data.uploadUrl, {
  method: 'PUT',
  headers: { 'Content-Type': 'application/pdf' },
  body: pdfBytes,
  signal: AbortSignal.timeout(10000),
});
assert.ok(s3Put.ok, `Direct S3 PUT failed with HTTP ${s3Put.status}`);
console.log(`5. Direct S3 PUT -> ${s3Put.status} (${pdfBytes.length} bytes)`);

// 6. Finalize upload (triggers SHA-256 + magic-byte check + QUEUED)
const completed = await apiJson(
  `/api/v1/workspaces/${WORKSPACE_ID}/documents/${docId}/complete`,
  { method: 'POST', token },
);
assert.equal(completed.status, 202, `Complete failed: ${JSON.stringify(completed.data)}`);
console.log(`6. POST .../complete -> 202 (status=${completed.data.status})`);
```

A storage success and an API acceptance are separate facts. Verify both before opening the event stream. A 202 cannot establish that the worker has already extracted the marker.

**10 · Correlate the terminal event with a search result and read the counts twice.**

```js part=build-docuflow-openapi-integration-journey-scripts-verify-intake-journey-mjs
// 7. Stream SSE until background worker marks document INDEXED
const { finalEvent, observedStatuses } = await waitForIndexedSse(WORKSPACE_ID, docId, token);
assert.equal(finalEvent.status, 'INDEXED', `Document failed ingestion: ${finalEvent.lastError}`);
console.log(`7. SSE .../events -> terminal INDEXED (transitions: ${observedStatuses.join(' -> ')})`);

// 8. Full-text search for our unique extracted PDF marker
const search = await apiJson(
  `/api/v1/workspaces/${WORKSPACE_ID}/search?q=${encodeURIComponent(uniqueMarker)}`,
  { token },
);
assert.equal(search.status, 200);
assert.ok(
  search.data.data.some((hit) => hit.id === docId),
  `Document ${docId} not found in search results for ${uniqueMarker}`,
);
console.log(`8. GET .../search?q=${uniqueMarker} -> found document ${docId}`);

// 9. Counts endpoint (first read + second cached read)
const counts1 = await apiJson(`/api/v1/workspaces/${WORKSPACE_ID}/counts`, { token });
const counts2 = await apiJson(`/api/v1/workspaces/${WORKSPACE_ID}/counts`, { token });
assert.equal(counts1.status, 200);
assert.equal(counts2.status, 200);
console.log(`9. GET .../counts -> sources: [${counts1.data.source}, ${counts2.data.source}]`);
```

A FAILED event is terminal too, so explicitly require INDEXED. Search must return this document. Two successful count reads demonstrate availability. Inspect the source fields separately before claiming a cache hit.

::::exercise{id="build-docuflow-openapi-integration-journey-scripts-verify-intake-journey-mjs-11" type="testing-challenge" title="Verify that a signed download preserves content"}

Continue `scripts/verify-intake-journey.mjs` at the current insertion point. Fetch the download-url grant for this workspace and docId using token. Require status 200 on both exchanges, set a ten-second download deadline and compare the downloaded SHA-256 hex string to pdfSha256.

:::hint
Keep the bearer on the API request only. The signed URL authorizes storage access.
:::

:::hint
Use arrayBuffer and Buffer.from to retain binary bytes. Avoid a text round trip.
:::

:::solution
```js part=build-docuflow-openapi-integration-journey-scripts-verify-intake-journey-mjs
// 10. Signed download URL + end-to-end SHA-256 integrity check
const dlGrant = await apiJson(
  `/api/v1/workspaces/${WORKSPACE_ID}/documents/${docId}/download-url`,
  { token },
);
assert.equal(dlGrant.status, 200);
const dlRes = await fetch(dlGrant.data.downloadUrl, { signal: AbortSignal.timeout(10000) });
assert.equal(dlRes.status, 200);
const downloadedBytes = Buffer.from(await dlRes.arrayBuffer());
const downloadedSha = createHash('sha256').update(downloadedBytes).digest('hex');
assert.equal(downloadedSha, pdfSha256, 'Downloaded PDF SHA-256 mismatch!');
console.log(`10. Signed S3 download -> 200 OK (SHA-256 verified: ${downloadedSha.slice(0, 16)}...)`);
```

A wrong object can have the expected length and a successful status. Temporarily alter one downloaded byte before hashing and expect an assertion failure. Buffering is appropriate for this tiny controlled fixture. Large files call for a streaming comparison.
:::
::::

**12 · Prove revocation on a protected operation.**

```js part=build-docuflow-openapi-integration-journey-scripts-verify-intake-journey-mjs
// 11. Logout & confirm token is revoked
const logout = await apiJson('/api/v1/sessions', { method: 'DELETE', token });
assert.equal(logout.status, 204);
const afterLogout = await apiJson(`/api/v1/workspaces/${WORKSPACE_ID}/counts`, { token });
assert.equal(afterLogout.status, 401, 'Revoked session token must be rejected with 401');
console.log('11. DELETE /api/v1/sessions -> 204 (post-logout request rejected with 401)');

console.log('\nALL 11 END-TO-END INTAKE JOURNEY CHECKS PASSED.');
```

A successful DELETE alone could hide a no-op. Reusing the very same bearer for counts must now yield 401. A cached 200 would indicate authorization happens too late or the session remains active.

::::complete-implementation{id="build-docuflow-openapi-integration-journey-scripts-verify-intake-journey-mjs" file="scripts/verify-intake-journey.mjs" title="verify-intake-journey.mjs" assembled="true"}
```js
// scripts/verify-intake-journey.mjs
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

const BASE_URL = process.env.DOCUFLOW_BASE_URL ?? 'http://127.0.0.1:3000';
const WORKSPACE_ID = process.env.DOCUFLOW_WORKSPACE_ID ?? 'acme';
const EMAIL = process.env.DOCUFLOW_EMAIL ?? 'admin@acme.example';
const PASSWORD = process.env.DOCUFLOW_PASSWORD ?? 'Str0ng!LocalPassword';
/**
 * Generates a syntactically valid minimal 1-page PDF containing the given ASCII text.
 */
function buildMinimalPdf(text) {
  const escaped = text.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)');
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj',
    `4 0 obj << /Length ${Buffer.byteLength(stream, 'ascii')} >> stream\n${stream}\nendstream endobj`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'ascii'));
    pdf += obj + '\n';
  }
  const xrefPos = Buffer.byteLength(pdf, 'ascii');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'ascii');
}
async function apiJson(path, { method = 'GET', token, headers = {}, body } = {}) {
  const reqHeaders = { ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined) reqHeaders['Content-Type'] = 'application/json';

  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: reqHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  return { status: res.status, headers: res.headers, data };
}
async function waitForIndexedSse(workspaceId, documentId, token) {
  const res = await fetch(
    `${BASE_URL}/api/v1/workspaces/${workspaceId}/documents/${documentId}/events`,
    {
      headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20000),
    },
  );
  assert.equal(res.status, 200, `Expected SSE 200, got ${res.status}`);
  assert.ok(res.headers.get('content-type')?.includes('text/event-stream'));

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const observedStatuses = [];

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const dataLine = block.split('\n').find((l) => l.startsWith('data:'));
        if (!dataLine) continue;
        const payload = JSON.parse(dataLine.slice(5).trim());
        observedStatuses.push(payload.status);
        if (payload.status === 'INDEXED' || payload.status === 'FAILED') {
          return { finalEvent: payload, observedStatuses };
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  throw new Error(`SSE stream closed before terminal state (saw: ${observedStatuses.join(', ')})`);
}
// --- Execute Complete End-to-End Journey ---

console.log(`Target DocuFlow API: ${BASE_URL} (workspace=${WORKSPACE_ID})`);

// 1. Health check
const ready = await apiJson('/health/ready');
assert.equal(ready.status, 200, 'API must be ready before running journey');
console.log('1. /health/ready -> 200 OK', ready.data);

// 2. Login
const login = await apiJson('/api/v1/sessions', {
  method: 'POST',
  body: { email: EMAIL, password: PASSWORD },
});
assert.equal(login.status, 201, `Login failed: ${JSON.stringify(login.data)}`);
const token = login.data.token;
console.log('2. POST /api/v1/sessions -> 201 (token issued)');
// 3. Create document (with Idempotency-Key)
const uniqueMarker = `JOURNEY_${randomBytes(4).toString('hex').toUpperCase()}`;
const title = `Intake Verification ${uniqueMarker}.pdf`;
const idempotencyKey = randomUUID();

const created = await apiJson(`/api/v1/workspaces/${WORKSPACE_ID}/documents`, {
  method: 'POST',
  token,
  headers: { 'Idempotency-Key': idempotencyKey },
  body: { title, mimeType: 'application/pdf' },
});
assert.equal(created.status, 201, `Create failed: ${JSON.stringify(created.data)}`);
const docId = created.data.id;
console.log(`3. POST .../documents -> 201 (id=${docId}, status=${created.data.status})`);
// 4. Generate valid PDF & request presigned S3 upload URL
const pdfBytes = buildMinimalPdf(`Quarterly audit memo token ${uniqueMarker}`);
const pdfSha256 = createHash('sha256').update(pdfBytes).digest('hex');

const uploadGrant = await apiJson(
  `/api/v1/workspaces/${WORKSPACE_ID}/documents/${docId}/upload-url`,
  {
    method: 'POST',
    token,
    body: { byteSize: pdfBytes.length, contentSha256: pdfSha256 },
  },
);
assert.equal(uploadGrant.status, 200, `Upload URL failed: ${JSON.stringify(uploadGrant.data)}`);
console.log(`4. POST .../upload-url -> 200 (objectKey=${uploadGrant.data.objectKey})`);
// 5. Upload PDF bytes directly to S3
const s3Put = await fetch(uploadGrant.data.uploadUrl, {
  method: 'PUT',
  headers: { 'Content-Type': 'application/pdf' },
  body: pdfBytes,
  signal: AbortSignal.timeout(10000),
});
assert.ok(s3Put.ok, `Direct S3 PUT failed with HTTP ${s3Put.status}`);
console.log(`5. Direct S3 PUT -> ${s3Put.status} (${pdfBytes.length} bytes)`);

// 6. Finalize upload (triggers SHA-256 + magic-byte check + QUEUED)
const completed = await apiJson(
  `/api/v1/workspaces/${WORKSPACE_ID}/documents/${docId}/complete`,
  { method: 'POST', token },
);
assert.equal(completed.status, 202, `Complete failed: ${JSON.stringify(completed.data)}`);
console.log(`6. POST .../complete -> 202 (status=${completed.data.status})`);
// 7. Stream SSE until background worker marks document INDEXED
const { finalEvent, observedStatuses } = await waitForIndexedSse(WORKSPACE_ID, docId, token);
assert.equal(finalEvent.status, 'INDEXED', `Document failed ingestion: ${finalEvent.lastError}`);
console.log(`7. SSE .../events -> terminal INDEXED (transitions: ${observedStatuses.join(' -> ')})`);

// 8. Full-text search for our unique extracted PDF marker
const search = await apiJson(
  `/api/v1/workspaces/${WORKSPACE_ID}/search?q=${encodeURIComponent(uniqueMarker)}`,
  { token },
);
assert.equal(search.status, 200);
assert.ok(
  search.data.data.some((hit) => hit.id === docId),
  `Document ${docId} not found in search results for ${uniqueMarker}`,
);
console.log(`8. GET .../search?q=${uniqueMarker} -> found document ${docId}`);

// 9. Counts endpoint (first read + second cached read)
const counts1 = await apiJson(`/api/v1/workspaces/${WORKSPACE_ID}/counts`, { token });
const counts2 = await apiJson(`/api/v1/workspaces/${WORKSPACE_ID}/counts`, { token });
assert.equal(counts1.status, 200);
assert.equal(counts2.status, 200);
console.log(`9. GET .../counts -> sources: [${counts1.data.source}, ${counts2.data.source}]`);
// 10. Signed download URL + end-to-end SHA-256 integrity check
const dlGrant = await apiJson(
  `/api/v1/workspaces/${WORKSPACE_ID}/documents/${docId}/download-url`,
  { token },
);
assert.equal(dlGrant.status, 200);
const dlRes = await fetch(dlGrant.data.downloadUrl, { signal: AbortSignal.timeout(10000) });
assert.equal(dlRes.status, 200);
const downloadedBytes = Buffer.from(await dlRes.arrayBuffer());
const downloadedSha = createHash('sha256').update(downloadedBytes).digest('hex');
assert.equal(downloadedSha, pdfSha256, 'Downloaded PDF SHA-256 mismatch!');
console.log(`10. Signed S3 download -> 200 OK (SHA-256 verified: ${downloadedSha.slice(0, 16)}...)`);
// 11. Logout & confirm token is revoked
const logout = await apiJson('/api/v1/sessions', { method: 'DELETE', token });
assert.equal(logout.status, 204);
const afterLogout = await apiJson(`/api/v1/workspaces/${WORKSPACE_ID}/counts`, { token });
assert.equal(afterLogout.status, 401, 'Revoked session token must be rejected with 401');
console.log('11. DELETE /api/v1/sessions -> 204 (post-logout request rejected with 401)');

console.log('\nALL 11 END-TO-END INTAKE JOURNEY CHECKS PASSED.');
```
::::

Merge these two entries into the existing scripts object in `package.json`. Keep the build, start and test scripts. This is a partial configuration.

```json
{
  "scripts": {
    "verify:openapi": "node scripts/validate-openapi.mjs",
    "verify:journey": "node scripts/verify-intake-journey.mjs"
  }
}
```

---

## Running and Verifying

With Docker Compose services (PostgreSQL 17, Redis 7, Moto S3) and DocuFlow running locally (`npm run start:dev`):

```bash
npm run verify:openapi
npm run verify:journey
```

Expected output:

```text
OpenAPI project checks passed (12 paths, 15 operations). Exported docs/openapi.json.

Target DocuFlow API: http://127.0.0.1:3000 (workspace=acme)
1. /health/ready -> 200 OK { status: 'ready', checks: { postgres: 'up', redis: 'up' } }
2. POST /api/v1/sessions -> 201 (token issued)
3. POST .../documents -> 201 (id=..., status=PENDING_UPLOAD)
4. POST .../upload-url -> 200 (objectKey=workspaces/acme/documents/...)
5. Direct S3 PUT -> 200 (589 bytes)
6. POST .../complete -> 202 (status=QUEUED)
7. SSE .../events -> terminal INDEXED (transitions: QUEUED -> PROCESSING -> INDEXED)
8. GET .../search?q=JOURNEY_... -> found document ...
9. GET .../counts -> sources: [database, cache]
10. Signed S3 download -> 200 OK (SHA-256 verified: ...)
11. DELETE /api/v1/sessions -> 204 (post-logout request rejected with 401)

ALL 11 END-TO-END INTAKE JOURNEY CHECKS PASSED.
```

---

## Troubleshooting and Debugging Guide

- **Step 5 (`Direct S3 PUT`) fails with `ECONNREFUSED`**: Verify Moto S3 is running on `127.0.0.1:59000` (`docker compose ps`) and that your presigned URL uses the reachable host `http://127.0.0.1:59000`, not an internal Docker service hostname like `http://s3:59000` when the script runs on the host machine.
- **Step 7 (`SSE`) times out waiting for `INDEXED`**: Check worker logs—ensure your background ingestion worker is started in the running process and that `pdf-parse` successfully extracts text from the minimal PDF stream.
- **Step 9 (`counts`) returns `[database, database]`**: Check whether Redis is running on `127.0.0.1:56379` and `REDIS_URL` is exported; remember DocuFlow fails open to PostgreSQL when Redis is unreachable.

---

## Acceptance Criteria Checklist

- [ ] `docs/openapi.yaml` documents all DocuFlow v1 endpoints, parameters, schemas, security schemes, RFC 9457 error responses, SSE stream content type, and outbound webhook payloads in valid OpenAPI 3.1.0.
- [ ] `npm run verify:openapi` validates zero broken `$ref` pointers or duplicate `operationId`s and emits `docs/openapi.json`.
- [ ] `npm run verify:journey` completes all 11 end-to-end steps against the live local stack with zero imports from `src/`.
- [ ] Every step asserts exact status codes, extracted PDF searchability, byte-for-byte SHA-256 download fidelity, and post-logout session revocation.

---

## References and Further Reading

- [OpenAPI 3.1.0 Specification](https://spec.openapis.org/oas/latest.html)
- [OpenAPI `webhooks` Object Reference](https://spec.openapis.org/oas/v3.1.0#oasWebhooks)
- [Node.js Built-in `fetch` and Streams](https://nodejs.org/en/learn/getting-started/fetch)
