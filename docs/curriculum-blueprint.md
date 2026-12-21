# Backend Engineering from First Principles — Master Curriculum Blueprint

This document is the single canonical engineering and pedagogical contract for the entire 11-module, 92-lesson **Backend Engineering from First Principles** curriculum. Every lesson author and validation script must adhere to these conventions.

## 1. Audience & Voice Contract

- **Assumed prior knowledge**: At least one programming language, control flow, arrays/maps/sets, and OOP fundamentals (classes, objects, constructors, interfaces, encapsulation, abstraction).
- **Zero assumed backend knowledge**: Never assume prior familiarity with Node.js, TypeScript, NestJS, HTTP, TCP/IP, Linux operations, SQL, PostgreSQL, Redis, S3, Docker, queues, or distributed systems. Teach every concept from first principles before using it.
- **Self-contained learning**: Never tell the learner "read the official NestJS/PostgreSQL/AWS docs before continuing." Teach the full mental model, mechanics, and usage inside the lesson first. Place official docs and academic links strictly in the final **References and Further Reading** section as optional reading.
- **Voice**: Clear, natural, authoritative technical textbook English. Explain *why* mechanisms exist before showing syntax. Avoid generic filler, motivational fluff, repetitive cookie-cutter phrasing, or unexplained code dumps.
- **Length guideline**: ~1,400–2,800 words per substantial lesson (never a 300-word summary; split complex subjects rather than rushing).
- **Zero version fragmentation**: Never mention "V1", "V2", "archive", "previous curriculum", or instruct the learner to clone `usfmah/Docuflow`. Learners build `docuflow/` locally in their own editor and terminal.

## 2. Lesson Structure Guidelines

### Concept Lessons (`type: "concepts"`)
Cover organically (with clear H2/H3 headings tailored to the topic):
1. Prerequisites & learning objectives (linked to prior lesson slugs via `/lesson/<id>`)
2. The motivating engineering problem (concrete failure or limitation)
3. Mental models and Mermaid diagram(s)
4. Deep technical explanation, internal mechanics, and computer science foundations
5. Multiple concrete examples of increasing complexity
6. Executable local experiment (filename, dependencies, complete runnable code, command, expected output, and explanation)
7. Worked walkthroughs & alternative approaches with engineering trade-offs
8. Common mistakes & production failure scenarios
9. Exercises and knowledge checks (with verifiable outcomes)
10. Optional **References and Further Reading**

### Practical DocuFlow Lessons (`type: "practical"`)
Cover organically:
1. Where DocuFlow currently stands & what milestone feature we are implementing
2. Why this feature is needed and which conceptual prerequisites apply
3. Expected architecture (with Mermaid diagram) and directory structure
4. New or modified files and dependencies (exact versions/packages)
5. Step-by-step implementation with complete, runnable code and line-by-line explanations of non-obvious decisions
6. Execution commands and exact expected outputs
7. Automated tests (Vitest + Supertest or Node test runner) verifying both happy paths and edge/failure cases
8. Troubleshooting and debugging guide
9. Independent implementation challenges & clear acceptance criteria checklist (`- [ ] ...`)
10. Optional **References and Further Reading**

## 3. Technical & Code Validation Rules

- **Mermaid syntax safety**:
  - Use only `flowchart TD`, `flowchart LR`, `sequenceDiagram`, `stateDiagram-v2`, `classDiagram`, or `erDiagram`.
  - Always quote node labels containing parentheses, brackets, colons, or slashes: e.g. `A["Client (Browser / curl)"]`.
  - Never use raw HTML tags inside Mermaid node labels (avoid `<br/>` where plain text or `\n` in quotes works cleanly; in `sequenceDiagram` use plain text lines without HTML).
- **Code fence languages**: Use only standard fenced language tags: `js`, `ts`, `sql`, `bash`, `json`, `yaml`, `http`, `dockerfile`, `caddy`, `text`, `mermaid`.
- **Internal links**: Always use `/lesson/<exact-lesson-id>` (never `.md` paths, never relative paths).
- **Executable vs conceptual code**:
  - Always clearly state filename, required packages (or "Node.js 24 built-ins only"), command to run, and expected output for every runnable local experiment.
  - Clearly label pseudocode or partial diffs when not meant to run standalone.

## 4. Canonical DocuFlow Reference Architecture

Learners build `docuflow/` progressively from scratch across 10 milestones:

- **Runtime**: Node.js 24 LTS, ESM (`"type": "module"`), TypeScript (`module: "nodenext"`, `moduleResolution: "nodenext"`, `.js` import extensions in TS source), NestJS 12 (`@nestjs/core`, `@nestjs/common`, `@nestjs/platform-express`, `reflect-metadata`, `rxjs`), Vitest + Supertest.
- **API Base Prefix**: `/api/v1/workspaces/:workspaceId/...` (plus `/health/live`, `/health/ready`, `/metrics`, `/api/v1/sessions`).
- **Local Services (`compose.yaml`)**:
  - PostgreSQL 17 (`127.0.0.1:56432`, DB `docuflow`, user `postgres`, password `localonly`)
  - Redis 7 (`127.0.0.1:56379`)
  - Moto S3 Emulator (`127.0.0.1:59000`, bucket `docuflow-local`)
- **Database Migrations (`migrations/`)**:
  - `001_workspaces_and_documents.sql`: `workspaces` (`id`, `name`, `quota_bytes`, `used_bytes`, `created_at`) and `documents` (`id`, `workspace_id`, `title`, `mime_type`, `status`, `updated_at`, `created_at`), case-insensitive unique `(workspace_id, lower(title))`, composite feed index `(workspace_id, updated_at DESC, id)`.
  - `002_identity_and_sessions.sql`: `users` (`id`, `email`, `password_salt`, `password_hash`, `created_at`), `memberships` (`user_id`, `workspace_id`, `role` in `'reader'|'writer'|'admin'`), `sessions` (`token_digest`, `user_id`, `expires_at`, `created_at`).
  - `003_document_storage.sql`: adds `object_key`, `byte_size`, `content_sha256`, `uploaded_at` to `documents`; `CHECK (mime_type IN ('application/pdf', 'text/plain'))`, `CHECK (byte_size BETWEEN 1 AND 10485760)`.
  - `004_processing_pipeline.sql`: adds `attempts`, `next_run_at`, `lease_expires_at`, `extracted_text`, `page_count`, `last_error` to `documents`; partial index `idx_documents_runnable`; `dead_letter_jobs` table.
  - `005_full_text_search.sql`: generated `search_vector tsvector` column (`to_tsvector('english', coalesce(title,'') || ' ' || coalesce(extracted_text,''))`) + GIN index `idx_documents_search`.
  - `006_webhook_outbox.sql`: `webhook_endpoints` (`id`, `workspace_id`, `url`, `signing_secret`, `active`), `webhook_deliveries` (`id`, `workspace_id`, `document_id`, `event_type`, `payload`, `attempts`, `next_run_at`, `delivered_at`, `last_status`), plus trigger `trg_document_terminal_outbox` inserting an outbox row atomically when `documents.status` transitions into `INDEXED` or `FAILED`.
- **Supported Document Formats**: Real PDF files (`application/pdf`, validated via `%PDF-` magic bytes and extracted via `pdf-parse` / PDF stream parser) and UTF-8 plain text files (`text/plain`, validated via strict `TextDecoder('utf-8', { fatal: true })` and null-byte rejection).
- **Document State Machine**: `PENDING_UPLOAD` -> `QUEUED` -> `PROCESSING` -> `INDEXED` | `FAILED`.
- **Security Design**:
  - `scrypt` (`N: 131072, r: 8, p: 1`) + 32-byte random salt + `crypto.timingSafeEqual`.
  - Opaque 32-byte random Bearer session tokens stored only as SHA-256 digests (`sessions.token_digest`), revocable immediately on logout.
  - Workspace RBAC guard (`WorkspaceAccessGuard`) checking live session expiry + live workspace membership + HTTP method/role permissions.
  - Every SQL query on documents/search/counts/webhooks includes an explicit `workspace_id = $1` predicate (defense-in-depth tenant isolation).
- **Reliability & Observability**:
  - `X-Request-ID` propagation via `AsyncLocalStorage`, JSON structured logging, RED metrics (`/metrics`), `/health/live` and `/health/ready`, HTTP `requestTimeout`/`headersTimeout`, PostgreSQL `connectionTimeoutMillis`/`statement_timeout`, Redis fail-open (`disableOfflineQueue: true`), graceful `SIGTERM`/`SIGINT` draining.
- **Standalone Comparison Labs** (so conceptual depth is independent of DocuFlow's primary stack choices):
  - TypeORM Entity/Repository comparison alongside `pg` raw SQL (Lesson 35)
  - JWT + Refresh Token rotation & API Key labs (Lesson 38)
  - BullMQ + Redis worker lab comparing broker queues vs PostgreSQL `SKIP LOCKED` (Lesson 59)
  - Elasticsearch indexing & outbox sync lab comparing dedicated search engines vs PostgreSQL GIN FTS (Lesson 66)
