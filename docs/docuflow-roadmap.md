# DocuFlow — MVP Scope & Progressive 31-Lesson Roadmap

**DocuFlow** is a **Multi-Tenant Document Intelligence & Automated Intake Platform** built progressively in **NestJS + TypeScript** alongside Sriniously's 31-lesson *Backend from First Principles* playlist.

Every capability is introduced **only when its corresponding lesson arrives**—no premature infrastructure, no boilerplate CRUD, and clear separation between the instructor's original concepts and DocuFlow's NestJS implementation.

---

## 1. Realistic MVP Scope (Essential Features Only)

By the end of the 31 lessons, DocuFlow will support one cohesive, production-oriented workflow:

1. **Multi-Tenant Workspaces & Access Control:** Organizations (workspaces) with RBAC roles (`owner`, `editor`, `viewer`), JWT/session user auth, and scoped API keys for automated intake.
2. **Document Intake & Lifecycle Management:** Ingesting structured metadata and document files (PDFs, contracts, invoices, CSV/JSON packets) through explicit states (`PENDING_UPLOAD` -> `QUEUED` -> `PROCESSING` -> `INDEXED` | `FAILED`).
3. **Direct-to-Object-Storage File Pipeline:** Pre-signed POST policies and multipart resumable uploads to S3-compatible storage (MinIO locally), two-phase `HEAD Object` verification, and HTTP Range `206` partial previews.
4. **Async Extraction & Indexing Workers:** Broker-backed background jobs (Redis + BullMQ) for parsing, checksum/metadata extraction, full-text indexing, retries, and dead-letter handling.
5. **Full-Text Document Search:** Typo-tolerant, tenant-scoped BM25 search with highlights powered by Elasticsearch.
6. **Live Ingestion Progress (SSE):** Server-Sent Events streaming real-time ingestion stages to clients, backed by Redis Pub/Sub for multi-instance fan-out.
7. **Outbound Customer Webhooks:** Tenant-configured webhook endpoints with HMAC-SHA256 raw-body signatures, replay protection, exponential backoff retries, and idempotency keys.
8. **Production Operability:** Fail-fast typed config, structured logs/metrics/tracing, graceful HTTP + worker shutdown, OpenAPI contract generation, layered automated tests, Twelve-Factor compliance, and Docker/CI deployment.

---

## 2. Progressive Curriculum-to-Project Map

Technologies enter **strictly on schedule**:

| Milestone | Lessons | Instructor Core Concepts | DocuFlow Evolution (NestJS) | New Tech Introduced |
|---|---|---|---|---|
| **M1 (Current)** | **L01–L07** | Backend topology, HTTP semantics (methods, status codes, headers, CORS, ETag/304), routing (static/dynamic/query/versioning), JSON serialization/deserialization | Minimal NestJS server, `/health`, versioned `/api/v1/workspaces/:workspaceId/documents` intake & listing endpoints, `ETag`/`304`, clean JSON response models, in-memory store | NestJS + TypeScript (core HTTP only) |
| **M2** | **L08–L10** | AuthN/AuthZ (sessions, JWT, API keys, RBAC), syntactic/semantic validation & transformation, layered architecture (Controller/Service/Repository, Middleware, Request Context, `X-Request-ID`) | Workspace auth + API keys + RBAC guards, DTO validation/transformation pipes, clean Controller -> Service -> Repository split, request-ID middleware & tenant context | JWT, `class-validator`, `class-transformer` |
| **M3** | **L11–L12** | Complete REST API design (pagination, filtering, idempotency keys), PostgreSQL relational modeling, constraints, migrations, indexes, transactions | Full RESTful Document Intake API + PostgreSQL persistence via TypeORM, migrations, tenant-scoped composite indexes, transactional state transitions | PostgreSQL + TypeORM |
| **M4** | **L13–L15** | Multi-layer caching & invalidation, async task queues & DLQs, Elasticsearch full-text search (analyzers, BM25) | Redis metadata/quota caching, async document extraction & indexing queue (BullMQ), Elasticsearch tenant-scoped full-text search | Redis, BullMQ, Elasticsearch |
| **M5** | **L16–L20** | Error taxonomy & fault tolerance, fail-fast config, structured logging/metrics/tracing, graceful shutdown, OWASP backend security & rate limiting | Global exception filters & retry/circuit-breaker boundaries, validated env config, structured JSON logs + metrics/traces, `SIGTERM` HTTP+worker draining, rate limiting & upload/SSRF/injection hardening | Config schema, Pino/OTel, Throttler |
| **M6** | **L21–L23** | Latency percentiles, N+1 & PgBouncer, stateless horizontal scaling, read replicas, I/O-bound vs CPU-bound concurrency & race conditions | Load-testable hot paths, query optimization, optimistic/pessimistic locking on document state & quotas, isolated CPU-bound parsing worker | Profiling, PgBouncer/pool tuning, worker isolation |
| **M7** | **L24–L25** | S3 internals, streaming vs buffering, pre-signed POST policies, two-phase DB+`HEAD Object`, multipart uploads, lifecycle cleanup, Range `206` | Direct-to-S3/MinIO pre-signed & multipart document uploads, two-phase verification, orphan cleanup job, Range `206` partial document preview | MinIO / S3 SDK |
| **M8** | **L26** | Short/long polling, SSE, WebSockets, Redis Pub/Sub horizontal fan-out | Live SSE ingestion progress stream (`/documents/:id/events`) backed by Redis Pub/Sub across instances | SSE + Redis Pub/Sub |
| **M9** | **L27–L31** | Unit/integration/E2E testing & TDD, Twelve-Factor App, OpenAPI contracts, HMAC outbound webhooks, Docker/CI/CD/Kubernetes/SRE | Functional-core unit + Postgres integration tests, Twelve-Factor audit, OpenAPI spec & typed client, outbound webhook dispatcher (HMAC + retries + DLQ), Dockerfile & CI pipeline | Jest/Supertest, `@nestjs/swagger`, Docker/CI |

---

## 3. Milestone 1 Scope (Lessons 01–07 — Building Now)

**What we implement now:**
- Minimal NestJS + TypeScript application in `docuflow/`.
- **HTTP Fundamentals (L03, L05):** Proper status codes (`200`, `201`, `204`, `304`, `400`, `404`), CORS headers, `ETag` + `If-None-Match` conditional caching on document reads, `HEAD` support, and `GET /health`.
- **Routing (L06):** Versioned multi-tenant routes under `/api/v1/workspaces/:workspaceId/documents` (list with `?status=&limit=&offset=` pagination metadata, create, get by ID, delete) + clean JSON 404 catch-all.
- **Serialization & Deserialization (L07):** Explicit JSON request parsing, clean response serializer stripping internal fields, ISO-8601 timestamps, and clear `400 Bad Request` handling on malformed JSON.

**Intentionally deferred (not built in M1):**
- No PostgreSQL/TypeORM yet (in-memory repository clearly marked for L12 swap).
- No Auth/RBAC yet (L08).
- No `class-validator` / transformation pipes yet (L09).
- No Redis, BullMQ, Elasticsearch, S3, SSE, OpenAPI, or Webhooks yet.
