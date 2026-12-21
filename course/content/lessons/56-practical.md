## What We Are Building in This Lesson & Why

**Where We Left Off:** In [Lesson 54 — Practical Application](/lesson/54-practical), you built DocuFlow's three-tier automated test suite (Functional Core unit tests, hermetic PostgreSQL integration tests, and Supertest HTTP E2E tests). Having those tests in place means you can now refactor DocuFlow's architecture safely!

In [Lesson 55 — Concepts](/lesson/55-concepts), Sriniously introduced the **Twelve-Factor App**—the practical checklist that lets any modern cloud platform (Docker, Kubernetes, Fly.io, Cloud Run, Render) run, scale, and restart your backend cleanly without fragile hand-configured servers.

Right now, DocuFlow runs everything inside one process. Before we generate DocuFlow's OpenAPI contract (Lesson 58), add outbound webhooks (Lesson 60), and containerize it for CI/CD (Lesson 62), we need to **audit everything built through Lesson 54 against all 12 factors** and split DocuFlow into clean, independent process types:

1. **Audit DocuFlow (`docs/twelve-factor-audit.md`):** Check every one of the 12 factors (including modern 2024–2026 updates like secret managers and SSE + Redis Pub/Sub statelessness) and fix any gaps.
2. **Split `web`, `worker`, and `admin` Processes:** Run HTTP + SSE in `src/main.ts`, BullMQ background jobs in a headless `src/worker.main.ts`, and one-off admin tasks in `src/cli/reindex-workspace.ts`—all from the **same** compiled build.
3. **Declare a `Procfile`:** Map `release`, `web`, and `worker` commands clearly at the root of the repo.
4. **Verify Swappable Backing Services & Clean `SIGTERM` Shutdown:** Prove you can swap databases with zero code edits and shut down both `web` and `worker` gracefully.

---

## Plain-English Primer: Headless NestJS & Process Types

If you have only ever started NestJS with `NestFactory.create(AppModule)`, you might think NestJS *always* opens an HTTP web server. It doesn't! Here are the 4 simple building blocks you will use today:

1. **Why Split `web` and `worker`?**
   - Imagine 50 customers upload giant 100-page PDFs at the exact same time. If your heavy PDF processing runs inside the same Node.js process as your HTTP API, your API slows to a crawl!
   - Splitting `web` (handles fast HTTP + SSE requests) and `worker` (runs slow BullMQ jobs) lets you scale them independently—say, 2 `web` instances and 5 `worker` instances.
2. **`NestFactory.create()` vs. `NestFactory.createApplicationContext()`:**
   - **`NestFactory.create(AppModule)`** boots your NestJS Dependency Injection container **plus** an HTTP server listening on a port (`web`).
   - **`NestFactory.createApplicationContext(WorkerModule)`** boots the exact same NestJS Dependency Injection container (config validation, PostgreSQL TypeORM pool, Redis, BullMQ) **without opening any HTTP port** (`worker` and one-off `admin` CLI scripts).
3. **`Procfile`:**
   - A tiny plain-text file at the root of your repo that tells any developer or cloud platform: *"Here are the exact commands to run `release` migrations, `web`, and `worker`."*
4. **Graceful Shutdown (`app.enableShutdownHooks()`):**
   - When Docker or Kubernetes stops a container, it sends a polite `SIGTERM` signal first (giving you a few seconds to finish active HTTP requests, close SSE streams, and finish the current BullMQ job). Calling `app.enableShutdownHooks()` tells NestJS to listen for `SIGTERM` and close everything cleanly.

> [!TIP]
> **Read the Official Docs (5 minutes):** Skim [The Twelve-Factor App (12factor.net)](https://12factor.net/) for the original 12 rules, plus [NestJS Standalone Applications](https://docs.nestjs.com/standalone-applications) and [NestJS Lifecycle Events (Application Shutdown)](https://docs.nestjs.com/fundamentals/lifecycle-events#application-shutdown) to see how `createApplicationContext()` and `enableShutdownHooks()` work.

---

## Requirements & Expected Behavior

Your Twelve-Factor audit and refactoring in DocuFlow must meet these requirements:

1. **Zero Hardcoded Secrets or Environment-Specific Config Files (Factor III):**
   - No `staging.config.ts` or `production.config.ts` committed in code.
   - All deploy-varying settings (`PORT`, `DATABASE_URL`, `REDIS_URL`, `ELASTICSEARCH_URL`, `S3_ENDPOINT`, `JWT_SECRET`) come from environment variables validated at boot.
   - `.env` is in `.gitignore`; only `.env.example` (with safe dummy placeholders) is tracked in Git.
2. **Swappable Backing Service Handles (Factor IV):**
   - PostgreSQL, Redis, Elasticsearch, and S3/MinIO are configured strictly via URL/credential environment variables so swapping local Docker services for managed cloud services requires **zero code changes**.
3. **Separated Process Formation (Factors VII, VIII, XII):**
   - `src/main.ts` (`web`): binds `process.env.PORT` on `0.0.0.0`, enables shutdown hooks, and does **not** run background BullMQ consumers when `PROCESS_TYPE=web`.
   - `src/worker.main.ts` (`worker`): boots `NestFactory.createApplicationContext(WorkerModule)` with zero HTTP port bound and drains BullMQ jobs on `SIGTERM`.
   - `src/cli/reindex-workspace.ts` (`admin`): runs a one-off workspace re-index using the exact same compiled build and validated config, then calls `await app.close()`.
   - Root `Procfile` declares `release`, `web`, and `worker`.
4. **Stateless Processes, `stdout` Logs & Disposability (Factors VI, IX, XI):**
   - No durable uploads or user sessions stored on local disk or in-process RAM.
   - Structured JSON logs go strictly to `stdout` (no `.log` or `.pid` files created in the repo).
   - `SIGTERM` drains both `web` and `worker` cleanly with exit code `0`.

---

## Step-by-Step Implementation Guidance

### Step 1 — Run the Open-Source Credential & Lockfile Check (Factors I–III)

Before refactoring, run three quick Git commands to verify your lockfile is tracked (Factor II) and no secrets or hardcoded `localhost` URLs leaked into `src/` (Factor III):

```bash
# 1. Confirm package-lock.json IS tracked in Git (Factor II)
git ls-files package-lock.json

# 2. Confirm .env is NOT tracked in Git (Factor III)
git ls-files .env

# 3. Scan src/ for accidental hardcoded secrets or database URLs
git grep -n -E "(postgres://|redis://|SECRET|API_KEY|localhost:5432)" src/
```

If step 3 prints any hardcoded URLs or secrets, move them into your typed `ConfigService` backed by environment variables.

### Step 2 — Create Your First Headless NestJS Worker (`src/worker.main.ts`) (Lead by Example)

Let's build the `worker` entrypoint together line by line. First, create a `WorkerModule` (`src/worker.module.ts`) that imports your config, database, storage, search, and BullMQ processor modules—**without** any HTTP controllers.

Then create `src/worker.main.ts`:

```typescript
// src/worker.main.ts
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { WorkerModule } from './worker.module';

async function bootstrapWorker() {
  // 1. Boot a headless NestJS container — no Express server, no HTTP port bound!
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    bufferLogs: true,
  });

  // 2. Listen for SIGTERM / SIGINT so BullMQ finishes active jobs before exiting
  app.enableShutdownHooks();

  // 3. Log to stdout (Factor XI) so Docker/cloud log collectors capture it
  const logger = new Logger('DocuFlowWorker');
  logger.log('DocuFlow worker process started and listening for BullMQ jobs');
}

bootstrapWorker();
```

**Line-by-line highlights:**
- Notice there is **no `app.listen(port)`**! Because this process only pulls jobs from Redis/BullMQ, it doesn't need an HTTP port at all (Factor VIII).
- `app.enableShutdownHooks()` ensures that when you press `Ctrl+C` or Docker sends `SIGTERM`, NestJS runs `OnApplicationShutdown` hooks to close BullMQ workers and PostgreSQL connections cleanly (Factor IX).

### Step 3 — Now Your Turn: Add a One-Off Admin Script & `Procfile`

1. **Create `src/cli/reindex-workspace.ts` (Factor XII — Admin Processes):**
   Using the exact same `NestFactory.createApplicationContext(WorkerModule)` pattern, build a one-off CLI script that takes a `workspaceId` from `process.argv[2]`, retrieves `SearchIndexingService` via `app.get(SearchIndexingService)`, re-indexes that workspace's documents, logs a JSON summary to `stdout`, and **always** calls `await app.close()` inside a `finally` block so the process exits cleanly:

   ```typescript
   // src/cli/reindex-workspace.ts
   import { NestFactory } from '@nestjs/core';
   import { WorkerModule } from '../worker.module';
   import { SearchIndexingService } from '../search/search-indexing.service';

   async function run() {
     const workspaceId = process.argv[2];
     if (!workspaceId) {
       console.error('Usage: node dist/cli/reindex-workspace.js <workspaceId>');
       process.exit(1);
     }

     const app = await NestFactory.createApplicationContext(WorkerModule);
     try {
       const indexer = app.get(SearchIndexingService);
       const count = await indexer.reindexWorkspace(workspaceId);
       console.log(
         JSON.stringify({ event: 'admin.reindex.complete', workspaceId, count }),
       );
     } finally {
       await app.close();
     }
   }

   run();
   ```

2. **Create `Procfile` at the root of your repository:**
   ```procfile
   release: npm run migration:run
   web: node dist/main.js
   worker: node dist/worker.main.js
   ```
   All three processes run from the **exact same compiled `dist/` build** (Factor V) and the exact same environment variables!

### Step 4 — Now Your Turn: Verify `src/main.ts` (`web`) Hygiene

Open `src/main.ts` and double-check three things:
- It binds to `process.env.PORT ?? 3000` on host `'0.0.0.0'` (so Docker and load balancers can reach it—Factor VII).
- It calls `app.enableShutdownHooks()` so `SIGTERM` cleanly closes open SSE connections, HTTP sockets, and database pools (Factor IX).
- It runs in the foreground and never writes `.pid` or `.log` files to disk.

### Step 5 — Now Your Turn: Write `docs/twelve-factor-audit.md`

Create `docs/twelve-factor-audit.md` with a clean 12-row Markdown table grading DocuFlow on every factor:
- **Factor # & Name** (I through XII)
- **Status** (`PASS`, `PARTIAL`, or `FIXED`)
- **DocuFlow Evidence** (exact file path or command)
- **2024–2026 Modernization Note** (e.g., Factor III secret-manager plan for production; Factor VI SSE + Redis Pub/Sub statelessness; Factor XI structured logs + OpenTelemetry metrics/traces).

---

## Exercises & Independent Challenges

### Exercise 1 — Zero-Code Backing-Service Swap (Factor IV)
Spin up a second PostgreSQL container on port `5433` (for example, `docuflow_staging_db`). Change **only** `DATABASE_URL` in your terminal environment, run `npm run migration:run`, and start `web` and `worker`.
- Verify DocuFlow boots, serves requests, and saves documents to the brand-new database with **zero** code edits.

### Exercise 2 — Crash-Only Disposability Drill (Factor IX)
Start both `web` and `worker`. Enqueue a document ingestion job, then abruptly kill the worker mid-job using `kill -9 <worker_pid>` (simulating an out-of-memory crash).
- Restart `worker` and verify BullMQ's stalled-job recovery picks the job back up cleanly **without** creating duplicate Elasticsearch entries or corrupting the document status. If you spot an idempotency gap, fix it!

### Exercise 3 — Dev/Prod Parity Note (Factor X)
Add a short paragraph to `docs/twelve-factor-audit.md` explaining why DocuFlow runs real **PostgreSQL, Redis, Elasticsearch, and MinIO** in local Docker instead of SQLite and in-memory maps—and note one real difference between MinIO and AWS S3 (like IAM policies or KMS encryption) you should keep in mind for production.

---

## Testing & Verification Instructions

Run these commands to verify your Twelve-Factor build, process separation, and graceful shutdown end-to-end:

```bash
# 1. Build one immutable artifact (Factor V)
npm run build

# 2. Run Factor XII release migration
npm run migration:run

# 3. Boot web and worker as separate foreground processes on an explicit PORT
PORT=4010 node dist/main.js &
WEB_PID=$!
node dist/worker.main.js &
WORKER_PID=$!

# 4. Verify web responds on the bound port
curl -i http://localhost:4010/health

# 5. Run your one-off admin process against the same build & config
node dist/cli/reindex-workspace.js <your-workspace-id>

# 6. Verify graceful SIGTERM shutdown (Factor IX)
kill -TERM $WEB_PID $WORKER_PID
wait
```

Confirm:
1. Both `web` and `worker` print clean shutdown messages to `stdout` and exit with code `0` within 5 seconds.
2. Zero `.log` or `.pid` files were created in your repo directory.
3. `git status` shows no untracked runtime files or `.env`.

---

## Acceptance Criteria

- [ ] `docs/twelve-factor-audit.md` audits DocuFlow across all 12 factors, including 2024–2026 notes on secret managers, SSE/PubSub statelessness, and observability.
- [ ] DocuFlow passes the credential litmus test: zero secrets or named environment config files are committed in Git.
- [ ] PostgreSQL, Redis, Elasticsearch, and S3/MinIO are attached strictly via environment variables and verified with a zero-code backing-service swap.
- [ ] `web` (`src/main.ts`), `worker` (`src/worker.main.ts`), and `admin` (`src/cli/reindex-workspace.ts`) run as separate foreground processes from one build, declared in `Procfile`.
- [ ] `web` binds `process.env.PORT` on `0.0.0.0`, writes structured logs only to `stdout`, and drains cleanly on `SIGTERM`.
- [ ] You tested abrupt worker termination (`kill -9`) and verified idempotent job recovery.
- [ ] I read [The Twelve-Factor App (12factor.net)](https://12factor.net/) and [NestJS Standalone Applications](https://docs.nestjs.com/standalone-applications) and committed my work.
