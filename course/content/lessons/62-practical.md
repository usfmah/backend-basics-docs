## What We Are Building in This Lesson & Why

**Where We Left Off:** In [Lesson 60 — Practical Application](/lesson/60-practical), you finished DocuFlow's final core feature—cryptographically signed outbound customer webhooks with a transactional outbox, SSRF guard, retries, and a dead-letter queue!

Welcome to **Lesson 62**—the **DevOps Capstone** of the entire 62-lesson **Backend Engineering from First Principles** curriculum! Take a moment to appreciate what you have built from a blank folder: HTTP semantics, versioned multi-tenant routing, RBAC & API keys, PostgreSQL + TypeORM migrations, Redis caching, BullMQ async workers, Elasticsearch full-text search, S3/MinIO uploads with Range `206` previews, live SSE progress streams, three-tier automated tests, Twelve-Factor process separation, OpenAPI 3.1 contracts + typed SDK, and signed outbound webhooks.

In [Lesson 61 — Concepts](/lesson/61-concepts), Sriniously showed how **DevOps** turns great application code into a repeatable, boring, resilient production service. Today, we will package and ship the complete DocuFlow platform—even if you have **never** written a multi-stage `Dockerfile`, a production Docker Compose stack, a GitHub Actions pipeline, or an SRE runbook before:

1. **Multi-Stage Non-Root `Dockerfile` + `.dockerignore`:** Package one small, immutable, commit-stamped Docker image that runs both `web` and `worker` safely as a non-root user.
2. **Split `/health/live` & `/health/ready` Endpoints:** Separate process liveness (with `commitSha`) from database readiness so a temporary Postgres hiccup never triggers a cascading restart storm.
3. **Production-Like `docker-compose.prod.yml`:** Boot `migrate`, `web`, `worker`, PostgreSQL, Redis, Elasticsearch, and MinIO from your single built image with explicit CPU and memory limits.
4. **GitHub Actions CI/CD Pipeline (`.github/workflows/ci.yml`):** Automatically run fast checks first (lint, typecheck, unit tests, OpenAPI lint), then Postgres integration tests, then build and Trivy-scan your Docker image.
5. **DocuFlow SRE Runbook & SLOs (`docs/sre-runbook.md`):** Document your SLIs, monthly SLOs, error budgets, mitigate-first rollback steps, and a blameless postmortem template.

---

## Plain-English Primer: Docker, CI/CD & Health Probes

If you have never written a `Dockerfile` or a GitHub Actions workflow before, here are the 4 simple ideas behind everything you'll build today:

1. **Docker Layers & Multi-Stage Builds:**
   - Every line in a `Dockerfile` (`FROM`, `COPY`, `RUN`) creates a cached snapshot layer. If you copy `package.json` + `package-lock.json` and run `npm ci` *before* copying `src/`, Docker reuses your cached `node_modules` layer whenever you edit TypeScript files—making rebuilds super fast!
   - A **multi-stage build** uses two `FROM` sections: Stage 1 (`builder`) compiles TypeScript into `dist/`, and Stage 2 (`runner`) starts fresh and copies *only* `dist/` and production `node_modules`—throwing away compilers and test tools to keep the final image small and secure.
2. **Non-Root Container User (`USER node`):**
   - By default, apps inside Docker run as Linux `root` (`uid=0`). Adding `USER node` drops root privileges so even if an attacker exploited a bug, they couldn't easily modify system files inside the container.
3. **Liveness (`/health/live`) vs. Readiness (`/health/ready`):**
   - **Liveness** asks: *"Is the Node.js process still alive?"* Never query Postgres here—otherwise a 5-second Postgres hiccup will make Kubernetes/Docker kill and restart all your `web` containers at once!
   - **Readiness** asks: *"Can this container serve traffic right now?"* Here we check Postgres (`SELECT 1`) so the load balancer pauses routing traffic until the database is reachable again.
4. **GitHub Actions (`.github/workflows/ci.yml`):**
   - A YAML file that tells GitHub to spin up fresh Linux VMs (`runs-on: ubuntu-latest`) on every push or Pull Request. Using `needs: fast-checks` ensures slow jobs (integration tests, Docker builds) only run if fast checks (lint + unit tests) pass first.

> [!TIP]
> **Read the Official Docs (5 minutes):** Skim [Docker Getting Started](https://docs.docker.com/get-started/) and [Docker Multi-Stage Builds](https://docs.docker.com/build/building/multi-stage/) to see how images and stages work, plus [GitHub Actions Quickstart](https://docs.github.com/en/actions/writing-workflows/quickstart) and [Google SRE Book — SLOs](https://sre.google/sre-book/service-level-objectives/).

---

## Requirements & Expected Behavior

Your capstone DevOps packaging for DocuFlow must meet these requirements:

1. **Multi-Stage `Dockerfile` & `.dockerignore`:**
   - Pins a specific Node.js LTS tag (e.g., `node:22.12-alpine`, never `:latest`).
   - Copies `package.json` and `package-lock.json` and runs `npm ci` *before* copying `src/`.
   - Final `runner` stage contains only `dist/` and production `node_modules`, runs as `USER node`, accepts `ARG GIT_SHA`, and defines a `HEALTHCHECK`.
   - `.dockerignore` excludes `node_modules`, `dist`, `coverage`, `.git`, and `.env`.
2. **Split Health Probes:**
   - `GET /health/live` returns `200` with `{ status: "ok", commitSha, uptimeSec }` without touching Postgres or Redis.
   - `GET /health/ready` checks PostgreSQL (`SELECT 1`) and returns `200` when healthy or `503` when degraded.
3. **Single-Image Multi-Process Compose Stack (`docker-compose.prod.yml`):**
   - Runs `migrate` (one-off release migrations), `web` (`node dist/main.js`), and `worker` (`node dist/worker.main.js`) from the **exact same built image**, wired with healthchecks and CPU/memory limits.
4. **GitHub Actions CI Pipeline (`.github/workflows/ci.yml`):**
   - Triggers on `push` to `main` and `pull_request`.
   - Runs fast checks (`lint`, `tsc --noEmit`, `test:unit`, `openapi:lint`) before `test:integration`, Docker build, and Trivy vulnerability scan (`HIGH`/`CRITICAL`).
5. **SRE Runbook (`docs/sre-runbook.md`):**
   - Documents at least 3 SLIs/SLOs with monthly error budgets, incident roles, mitigate-first rollback steps, expand-and-contract migration notes, and a blameless postmortem template.

---

## Step-by-Step Implementation Guidance

### Step 1 — Write `.dockerignore` & Your Multi-Stage `Dockerfile` (Lead by Example)

Let's walk through `.dockerignore` and `Dockerfile` line by line so every instruction makes complete sense.

First, create `.dockerignore` at the repository root so Docker doesn't copy your local `node_modules` or `.env` into the build context:

```gitignore
node_modules
dist
coverage
.git
.env
.env.*
!.env.example
*.log
```

Now create `Dockerfile` at the repository root:

```dockerfile
# syntax=docker/dockerfile:1

# ---- Stage 1: Build TypeScript ----
FROM node:22.12-alpine AS builder
WORKDIR /app

# 1. Copy manifests first so Docker caches npm ci when only src/ changes
COPY package.json package-lock.json ./
RUN npm ci

# 2. Copy TypeScript config and source, then compile to dist/
COPY tsconfig*.json nest-cli.json ./
COPY src ./src
RUN npm run build

# 3. Remove devDependencies (Jest, ts-node, etc.) before copying to runner
RUN npm prune --omit=dev

# ---- Stage 2: Minimal Non-Root Production Runtime ----
FROM node:22.12-alpine AS runner
WORKDIR /app

# 4. Stamp the exact Git commit hash into the image at build time
ARG GIT_SHA=unknown
ENV NODE_ENV=production
ENV PORT=3000
ENV APP_COMMIT_SHA=${GIT_SHA}

# 5. Copy ONLY compiled output and production dependencies, owned by node
COPY --from=builder --chown=node:node /app/package.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist ./dist

# 6. Drop root privileges (uid=1000)
USER node
EXPOSE 3000

# 7. Let Docker check process liveness automatically
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health/live || exit 1

CMD ["node", "dist/main.js"]
```

**Line-by-line highlights:**
- `COPY --from=builder --chown=node:node ...` pulls only the finished `dist/` and production `node_modules` from Stage 1 and gives ownership to the non-root `node` user.
- `ARG GIT_SHA=unknown` lets your CI pipeline stamp the exact commit hash into `APP_COMMIT_SHA` so `/health/live` always tells you which version is deployed!

### Step 2 — Now Your Turn: Split `/health/live` and `/health/ready`

Update `src/health/health.controller.ts` so liveness and readiness have separate jobs:

```typescript
// src/health/health.controller.ts
import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { DataSource } from 'typeorm';

@Controller('health')
export class HealthController {
  private readonly commitSha = process.env.APP_COMMIT_SHA ?? 'dev-local';

  constructor(private readonly dataSource: DataSource) {}

  // Liveness: process-only! NEVER query Postgres or Redis here.
  @Get('live')
  liveness() {
    return {
      status: 'ok',
      commitSha: this.commitSha,
      uptimeSec: Math.floor(process.uptime()),
    };
  }

  // Readiness: verifies backing services before traffic is routed here.
  @Get('ready')
  async readiness() {
    try {
      await this.dataSource.query('SELECT 1');
      return { status: 'ready', commitSha: this.commitSha };
    } catch {
      throw new ServiceUnavailableException({ status: 'not_ready' });
    }
  }
}
```

### Step 3 — Now Your Turn: Wire `docker-compose.prod.yml`

Create `docker-compose.prod.yml` running `migrate`, `web`, and `worker` from the **exact same** `docuflow:${GIT_SHA:-local}` image (Factor V + VIII!), alongside your `postgres`, `redis`, `elasticsearch`, and `minio` services with healthchecks:

```yaml
services:
  migrate:
    image: docuflow:${GIT_SHA:-local}
    build:
      context: .
      args:
        GIT_SHA: ${GIT_SHA:-local}
    command: ["npm", "run", "migration:run"]
    env_file: .env
    depends_on:
      postgres:
        condition: service_healthy
    restart: "no"

  web:
    image: docuflow:${GIT_SHA:-local}
    command: ["node", "dist/main.js"]
    ports:
      - "3000:3000"
    env_file: .env
    depends_on:
      migrate:
        condition: service_completed_successfully
      redis:
        condition: service_healthy
    deploy:
      resources:
        limits:
          cpus: "1.0"
          memory: 512M
    restart: unless-stopped

  worker:
    image: docuflow:${GIT_SHA:-local}
    command: ["node", "dist/worker.main.js"]
    env_file: .env
    depends_on:
      migrate:
        condition: service_completed_successfully
      redis:
        condition: service_healthy
    deploy:
      resources:
        limits:
          cpus: "1.0"
          memory: 512M
    restart: unless-stopped
```

*(Include your `postgres`, `redis`, `elasticsearch`, and `minio` service definitions with healthchecks in the same file.)*

### Step 4 — Now Your Turn: Build the GitHub Actions CI Pipeline

Create `.github/workflows/ci.yml` so every Pull Request runs fast checks first, then integration tests, then builds and Trivy-scans your immutable Docker image:

```yaml
name: DocuFlow CI

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

jobs:
  fast-checks:
    name: Lint, Typecheck, Unit & OpenAPI Drift
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22.12"
          cache: "npm"
      - run: npm ci
      - run: npm run lint
      - run: npx tsc --noEmit
      - run: npm run test:unit
      - run: npm run openapi:lint

  integration-tests:
    name: Hermetic Postgres Integration & E2E
    needs: fast-checks
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22.12"
          cache: "npm"
      - run: npm ci
      - run: npm run test:integration

  container-build-and-scan:
    name: Build Immutable Image & Trivy Scan
    needs: integration-tests
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Build OCI image stamped with Git SHA
        run: |
          docker build \
            --build-arg GIT_SHA=${{ github.sha }} \
            -t docuflow:${{ github.sha }} .
      - name: Scan image for HIGH/CRITICAL vulnerabilities
        uses: aquasecurity/trivy-action@0.28.0
        with:
          image-ref: docuflow:${{ github.sha }}
          severity: CRITICAL,HIGH
          exit-code: "1"
```

### Step 5 — Now Your Turn: Write DocuFlow's SRE Runbook (`docs/sre-runbook.md`)

Create `docs/sre-runbook.md` covering three practical sections:
1. **SLIs, Monthly SLOs & Error Budgets:**
   - **API Availability:** `99.9%` of non-4xx HTTP requests succeed (`43.2 min/month` error budget).
   - **Intake Latency:** `95%` of `POST /documents` requests finish in `< 300ms`.
   - **Webhook Delivery:** `99.5%` of valid customer webhooks succeed within 5 retry attempts.
2. **Incident Response Roles & Mitigate-First Rollback:**
   - Define **Incident Commander**, **Fixer**, and **Communicator**.
   - Document how to roll back immediately to the previous `docuflow:<prev-git-sha>` image tag *before* spending time debugging.
3. **Blameless Postmortem Template:**
   - Timeline (UTC), Customer Impact, Root Cause (systemic, never blaming a person), What Went Well, and Action Items with owners.

---

## Exercises & Independent Challenges

### Exercise 1 — Inspect Your Image Size & Non-Root User
Build your image locally and verify both its size and active Linux user:
```bash
docker build --build-arg GIT_SHA=$(git rev-parse --short HEAD) -t docuflow:local .
docker images docuflow:local
docker run --rm docuflow:local id
```
Confirm `id` prints `uid=1000(node)` (never `uid=0(root)`!) and note how slim your multi-stage image is.

### Exercise 2 — Chaos Drill: Kill a Live Worker Container
With `docker compose -f docker-compose.prod.yml up -d` running, simulate an unexpected crash:
```bash
docker kill docuflow-worker-1
```
Watch `docker compose ps` and logs to see Docker automatically restart the worker within seconds and resume processing BullMQ jobs cleanly!

### Exercise 3 — Rolling Version Skew & Expand-and-Contract Migrations
Add a short note to `docs/sre-runbook.md` answering: during a rolling deploy where `v1` and `v2` of DocuFlow `web` run side-by-side for 60 seconds, why would a destructive `ALTER TABLE documents DROP COLUMN title` migration crash `v1` containers—and how does the **expand-and-contract** pattern prevent downtime?

---

## Testing & Verification Instructions

Run the complete local production verification flow:

```bash
# 1. Build your commit-stamped Docker image
GIT_SHA=$(git rev-parse --short HEAD)
docker build --build-arg GIT_SHA=$GIT_SHA -t docuflow:$GIT_SHA .

# 2. Boot the full production-like stack
GIT_SHA=$GIT_SHA docker compose -f docker-compose.prod.yml up -d

# 3. Verify liveness returns your exact Git commit hash
curl -s http://localhost:3000/health/live

# 4. Verify readiness confirms live PostgreSQL connectivity
curl -s http://localhost:3000/health/ready

# 5. Shut everything down cleanly
docker compose -f docker-compose.prod.yml down
```

Confirm:
1. `/health/live` returns your exact `GIT_SHA`.
2. `/health/ready` returns `200` when Postgres is up and `503` if you pause/stop the Postgres container—while `/health/live` **still returns `200`** (preventing cascading restarts!).
3. `.github/workflows/ci.yml` passes on GitHub Actions (or validates cleanly with `actionlint`).

---

## Acceptance Criteria

Congratulations on reaching the finish line of **DocuFlow**! Mark this capstone complete when every box below is checked:

- [ ] `Dockerfile` uses a pinned Node.js LTS base image, multi-stage build with layer-cached `npm ci`, non-root `USER node`, `GIT_SHA` build arg, and `.dockerignore`.
- [ ] `/health/live` reports `commitSha` without touching external databases, while `/health/ready` checks PostgreSQL connectivity.
- [ ] `docker-compose.prod.yml` boots `migrate`, `web`, and `worker` from the single built image with CPU/memory limits and backing-service healthchecks.
- [ ] `.github/workflows/ci.yml` runs fast checks (`lint`, `tsc`, `test:unit`, `openapi:lint`) before `test:integration`, Docker build, and Trivy vulnerability scan.
- [ ] `docs/sre-runbook.md` defines DocuFlow's SLIs, SLOs, error budgets, incident roles, rollback steps, expand-and-contract migration notes, and a blameless postmortem template.
- [ ] You verified `docker run --rm docuflow:local id` runs as non-root `node` and completed the chaos container-kill drill cleanly.
- [ ] I read [Docker Getting Started](https://docs.docker.com/get-started/) and [GitHub Actions Quickstart](https://docs.github.com/en/actions/writing-workflows/quickstart) and committed my final capstone work!
