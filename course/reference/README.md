# Backend Engineering from First Principles — Reference Materials

This directory contains validated teaching artifacts for the **Backend Engineering from First Principles** curriculum.

> **For learners:** Do not clone finished application code to skip ahead. Build your own `docuflow/` project step by step in your editor as you work through the practical lessons. Use this directory to run standalone conceptual labs, inspect canonical schemas and operational scripts, and compare your work against the curriculum reference contract.

## Directory Layout

### 1. [`labs/`](./labs/) — Zero-Dependency Executable Teaching Labs

Six standalone Node.js 24 (`.mjs`) modules paired with automated `node:test` suites. They require **no `npm install` and no external packages**—only Node.js 24 built-in modules (`node:http`, `node:crypto`, `node:stream`, `node:async_hooks`, `node:test`, `node:assert/strict`).

| Lab | Concept Focus | Run Tests |
| :--- | :--- | :--- |
| `01-minimal-http-server.mjs` | Raw `node:http` routing, `/health`, `/items` CRUD, 16 KiB body cap, `400`/`404`/`405`/`413`/`415` handling | `node --test labs/01-minimal-http-server.test.mjs` |
| `02-mini-di-container.mjs` | Inversion of Control container, constructor injection, singleton vs. transient scopes, cycle detection, test double overrides | `node --test labs/02-mini-di-container.test.mjs` |
| `03-auth-crypto-ratelimit.mjs` | `scrypt` password hashing with random salt & `timingSafeEqual`, SHA-256 opaque session digests, HMAC-SHA256 webhooks with replay window, Token Bucket rate limiter | `node --test labs/03-auth-crypto-ratelimit.test.mjs` |
| `04-binary-streams-validation.mjs` | Streaming SHA-256 + byte-limit `Transform`, `%PDF-` magic-byte header validation, strict UTF-8 & null-byte rejection | `node --test labs/04-binary-streams-validation.test.mjs` |
| `05-inverted-index-singleflight.mjs` | Tokenization, stop-words, BM25 inverted index ranking, and singleflight request coalescing against cache stampedes | `node --test labs/05-inverted-index-singleflight.test.mjs` |
| `06-circuit-breaker-context.mjs` | Three-state Circuit Breaker (`CLOSED`/`OPEN`/`HALF_OPEN`), exponential backoff with jitter, `AsyncLocalStorage` request-ID propagation | `node --test labs/06-circuit-breaker-context.test.mjs` |

Run the entire lab suite from `course/reference/`:

```bash
node --test labs/*.test.mjs
```

### 2. [`docuflow/`](./docuflow/) — Canonical DocuFlow Reference Artifacts

Schema, API contract, local infrastructure, containerization, and operational reference files matching the master curriculum blueprint (intentionally free of `node_modules`; the NestJS TypeScript application modules are implemented progressively across the practical lessons):

- `migrations/001_workspaces_and_documents.sql` through `006_webhook_outbox.sql` — PostgreSQL 17 DDL for multi-tenant workspaces, documents, identity/sessions, object storage metadata, `SKIP LOCKED` job pipeline & dead-letter queue, generated `tsvector` + GIN full-text search, and transactional webhook outbox trigger.
- `compose.yaml` — Local PostgreSQL 17 (`127.0.0.1:56432`), Redis 7 (`127.0.0.1:56379`), and Moto S3 emulator (`127.0.0.1:59000`) with healthchecks.
- `Dockerfile` and `.dockerignore` — Multi-stage non-root `node:24-bookworm-slim` container build.
- `Caddyfile` — HTTPS reverse proxy with security headers and unbuffered SSE streaming (`flush_interval -1`).
- `openapi.json` — OpenAPI 3.1 contract for DocuFlow's HTTP endpoints.
- `scripts/migrate.mjs` — Advisory-locked transactional SQL migration runner.
- `scripts/provision-user.mjs` — Safe CLI user/workspace provisioning using `scrypt` and environment-supplied passwords.
- `scripts/backup.sh` and `scripts/restore-drill.sh` — Verified PostgreSQL custom-format backup and automated restore-drill scripts.
