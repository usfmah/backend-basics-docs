# Backend Engineering from First Principles

**Published learning website:** https://usfmah.github.io/backend-basics-docs/

A comprehensive, standalone **11-module, 92-lesson** backend engineering textbook and hands-on course. Designed for programmers who already know at least one programming language and basic OOP, it teaches backend engineering from computer science and networking fundamentals through production deployment while guiding learners to build **DocuFlow** locally in their own editor.

## Curriculum Overview

1. **Module 1 — Backend Engineering Foundations**: Client-server architecture, processes and threads, persistence and filesystems, IP/ports/sockets/DNS, TCP/UDP, HTTP/HTTPS/TLS, reverse proxies, and building a raw HTTP server without a framework.
2. **Module 2 — Node.js, TypeScript, and NestJS**: Focused language transition for existing programmers, V8/libuv and the event loop, async I/O and Promises, ESM and streams, dependency injection and IoC, the NestJS request lifecycle, and **DocuFlow Milestone 1**.
3. **Module 3 — API Engineering**: HTTP semantics, REST and resource modeling, DTO runtime validation, layered architecture and exception filters, versioning/pagination/filtering, idempotency and ETags, and **DocuFlow Milestone 2**.
4. **Module 4 — Database Engineering**: Relational modeling and SQL, constraints and normalization, storage pages/WAL/B-trees, `EXPLAIN ANALYZE`, ACID and MVCC, isolation levels and deadlocks, connection pooling and advisory-locked migrations, raw SQL vs TypeORM, and **DocuFlow Milestone 3**.
5. **Module 5 — Authentication, Authorization, and Security**: `scrypt`/Argon2 password hashing, revocable sessions and cookies, JWTs/refresh rotation/API keys, OAuth 2.0/OIDC, RBAC and multi-tenant isolation, CORS/CSRF/XSS/SQLi, rate limiting and secrets, and **DocuFlow Milestone 4**.
6. **Module 6 — Files and Object Storage**: Binary encodings and magic bytes, streams and backpressure, S3-compatible object storage, presigned and multipart uploads, SHA-256 verification, concurrent quotas, orphan cleanup, and **DocuFlow Milestone 5**.
7. **Module 7 — Background Processing**: Sync vs async workloads, delivery guarantees and DLQs, PostgreSQL `SKIP LOCKED` queues and transactional outbox, Redis/BullMQ internals, PDF text extraction, **DocuFlow Milestone 6**, and a standalone BullMQ comparison lab.
8. **Module 8 — Caching and Search**: Cache-aside/TTL/eviction/invalidation, stampede prevention and Redis internals, inverted indexes and BM25 ranking, PostgreSQL FTS vs Elasticsearch, **DocuFlow Milestone 7**, and a standalone Elasticsearch sync lab.
9. **Module 9 — Reliability and Observability**: Timeouts and retry storms, circuit breakers and graceful degradation, structured JSON logging, `AsyncLocalStorage` request correlation, RED/USE metrics, distributed tracing, health probes, graceful shutdown, SLOs, and **DocuFlow Milestone 8A**.
10. **Module 10 — Integrations and Scaling**: Signed outbox webhooks and SSRF defense, SSE and WebSockets, OpenAPI 3.1 contracts, **DocuFlow Milestone 8B**, profiling and load testing, horizontal scaling and PostgreSQL replication, distributed consistency, modular monoliths vs microservices, and a scaling lab.
11. **Module 11 — Production Engineering**: Linux operations and systemd, containers and multi-stage Docker, GitHub Actions CI/CD, Caddy/Nginx reverse proxies and TLS, zero-downtime migrations, backups/PITR, rollbacks and incident response, and **DocuFlow Milestones 9–10**.

## Local Development and Validation

Requires **Node.js 24** and **npm**.

```bash
cd platform
npm ci
npm run validate
npm run build
npx playwright install chromium
npm run smoke
npm run dev
```

Open `http://localhost:5173/backend-basics-docs/` in your browser. All study progress and theme preferences are stored locally in `localStorage`.

To run the smoke suite against the live GitHub Pages deployment:

```bash
cd platform
npm run smoke -- https://usfmah.github.io/backend-basics-docs/
```

## Repository Layout

- `course/curriculum/course-index.json` — Canonical 11-module, 92-lesson catalog with prerequisites, durations, milestones, related lessons, and optional external references.
- `course/curriculum/lessons/` — Self-contained Markdown textbook chapters and step-by-step practical guides.
- `course/reference/` — Standalone validated Node.js 24 teaching labs (`labs/`) and canonical DocuFlow SQL migrations, Docker/Caddy configs, backup scripts, and OpenAPI contract (`docuflow/`).
- `platform/` — Static React + Vite documentation reader with client-side full-text search, Mermaid diagrams, syntax highlighting, theme toggle, and `localStorage` progress tracking.
- `docs/` — [Curriculum Blueprint](docs/curriculum-blueprint.md), [Authoring Guide](docs/authoring-guide.md), [Code-Dump Audit](docs/code-dump-audit.md), and [Progress Matrix](docs/progress-matrix.md).
