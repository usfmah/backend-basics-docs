## Where DocuFlow Stands and What We Are Building

At the end of [DocuFlow Milestone 9: Comprehensive Security, Concurrency, and Failure Tests](/lesson/docuflow-production-tests-hardening), your DocuFlow codebase passes an end-to-end production-readiness verification suite covering multi-tenant isolation, concurrent races, worker lease recovery, Redis fail-open behavior, rate limiting, and OpenAPI conformance.

In **Milestone 9 (Part 2)**, we package DocuFlow into a reproducible, hardened, shippable production artifact and lock down your repository with automated CI release gates:

1. A strict **`.dockerignore`** keeping secrets, `.git`, and host `node_modules` out of image layers.
2. A production **multi-stage, non-root `Dockerfile`** built on `node:24-bookworm-slim` that compiles TypeScript in stage 1 and ships only pruned production dependencies, `dist/`, `migrations/`, `migrate.mjs`, and `openapi.json` in stage 2.
3. A hardened **`compose.prod.yaml`** + **`Caddyfile.local`** orchestrating PostgreSQL 17, Redis 7, S3 storage, a one-shot migration runner, the DocuFlow API container (`init: true`, memory/CPU limits, healthchecks), and a Caddy reverse proxy on an isolated internal network.
4. A complete **`.github/workflows/ci.yml`** pipeline running typecheck, lint/build, security audit, real-service migrations (twice for idempotency), full Vitest integration & production-readiness tests, Docker image build, and a live container `/health/ready` smoke test.

---

## Conceptual Prerequisites and Architecture

This milestone directly applies:

- [Linux Server Operations, Processes, Signals, Systemd, and Ports](/lesson/linux-processes-signals-networking)
- [Containers, Docker Layers, Multi-Stage Builds, and Container Networking](/lesson/containers-docker-multistage)
- [Continuous Integration, Release Gates, and GitHub Actions](/lesson/cicd-github-actions-gates)
- [Reverse Proxies, DNS, TLS Automation, and Production Configuration](/lesson/reverse-proxies-dns-tls-production)

```mermaid
flowchart LR
    EXT["External Client (HTTPS :443 / Local :8080)"] --> CADDY["caddy (Reverse Proxy + SSE Flush + Security Headers)"]

    subgraph INTERNAL["Private Docker Bridge Network (docuflow_net)"]
        CADDY -->|"http://api:3000"| API["api (node:24-bookworm-slim, UID 1000, init: true, 512M cap)"]
        MIG["migrate (one-shot: node migrate.mjs)"] -.->|"runs before api starts"| DB
        API -->|"postgres://db:5432"| DB[("db: postgres:17-alpine")]
        API -->|"redis://cache:6379"| REDIS[("cache: redis:7-alpine")]
        API -->|"http://s3:5000"| S3[("s3: motoserver/moto:5.1.15")]
    end
```

Notice the strict network boundary: **only `caddy` publishes host ports.** Neither `api`, `db`, `cache`, nor `s3` exposes any port to the host machine in `compose.prod.yaml` (except when debugging via a dedicated override).

### New and Modified Files

```text
docuflow/
├── .dockerignore                  (new: prevents secret & context bloat)
├── Dockerfile                     (new: multi-stage, non-root node:24-bookworm-slim)
├── migrate.mjs                    (verified: advisory-locked idempotent SQL runner)
├── Caddyfile.local                (new: local prod-like reverse proxy config)
├── compose.prod.yaml              (new: full production-like stack with healthchecks & limits)
├── .env.prod.example              (new: documented template, never commit real .env.prod)
└── .github/
    └── workflows/
        └── ci.yml                 (new: full release-gate GitHub Actions pipeline)
```

---

## Step 1: Create `.dockerignore`

Create `.dockerignore` at the root of `docuflow/` first so `docker build` never transfers local secrets, Git metadata, or stale host build artifacts to the Docker daemon:

```text
.git
.gitignore
.github
node_modules
dist
coverage
test
.env
.env.*
!.env.prod.example
*.log
*.dump
*.enc
*.tar.gz
compose*.yaml
docker-compose*.yml
Caddyfile*
Dockerfile*
README.md
```

---

## Step 2: Harden `migrate.mjs` with Advisory Locking and `lock_timeout`

Ensure your migration script `migrate.mjs` acquires a PostgreSQL transaction-scoped advisory lock (`pg_advisory_xact_lock`), sets a safe `lock_timeout` (from [Zero-Downtime Migrations, Backups, Rollbacks, and Incident Response](/lesson/migrations-backups-rollbacks-incidents)), and supports TLS when deploying to managed PostgreSQL:

**Build `docuflow-docker-compose-cicd-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 2 · import { Client } from 'pg';.** Add this immediately after the preceding part in `docuflow-docker-compose-cicd-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-docuflow-docker-compose-cicd-0087
// migrate.mjs
import { Client } from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import process from 'node:process';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('Fatal: DATABASE_URL is required to run migrations.');
  process.exit(1);
}

const db = new Client({ connectionString });
await db.connect();

try {
  await db.query('BEGIN');
  await db.query("SET LOCAL lock_timeout = '5s'");
  await db.query("SET LOCAL statement_timeout = '30s'");

  // Serialize concurrent migration containers cleanly across replicas
  await db.query('SELECT pg_advisory_xact_lock(84210)');
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

```

**Check this part.** import { Client } from 'pg'; import { readdir, readFile } from 'node:fs/promises'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-docker-compose-cicd-0087-practice-1" type="testing-challenge" title="Verify the failure boundary in docuflow-docker-compose-cicd-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `docuflow-docker-compose-cicd-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 2 · const files = (await readdir('migrations')).** Add this immediately after the preceding part in `docuflow-docker-compose-cicd-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-docuflow-docker-compose-cicd-0087
  const files = (await readdir('migrations'))
    .filter((name) => name.endsWith('.sql'))
    .sort();

  let appliedCount = 0;
  for (const name of files) {
    const res = await db.query(
      'INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING',
      [name],
    );
    if (res.rowCount === 1) {
      const sql = await readFile(`migrations/${name}`, 'utf8');
      await db.query(sql);
      appliedCount += 1;
      console.log(JSON.stringify({ event: 'migration_applied', file: name }));
    }
  }

  await db.query('COMMIT');
  console.log(
    JSON.stringify({ event: 'migrations_complete', totalFiles: files.length, appliedCount }),
  );
} catch (err) {
  await db.query('ROLLBACK').catch(() => {});
  console.error(JSON.stringify({ event: 'migration_failed', error: err.message }));
  process.exitCode = 1;
} finally {
  await db.end();
}
```

**Check this part.** const files = (await readdir('migrations')) .filter((name) => name.endsWith('.sql')) Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-docker-compose-cicd-0087" file="docuflow-docker-compose-cicd-lab.mjs" title="Complete docuflow-docker-compose-cicd-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// migrate.mjs
import { Client } from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import process from 'node:process';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('Fatal: DATABASE_URL is required to run migrations.');
  process.exit(1);
}

const db = new Client({ connectionString });
await db.connect();

try {
  await db.query('BEGIN');
  await db.query("SET LOCAL lock_timeout = '5s'");
  await db.query("SET LOCAL statement_timeout = '30s'");

  // Serialize concurrent migration containers cleanly across replicas
  await db.query('SELECT pg_advisory_xact_lock(84210)');
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const files = (await readdir('migrations'))
    .filter((name) => name.endsWith('.sql'))
    .sort();

  let appliedCount = 0;
  for (const name of files) {
    const res = await db.query(
      'INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING',
      [name],
    );
    if (res.rowCount === 1) {
      const sql = await readFile(`migrations/${name}`, 'utf8');
      await db.query(sql);
      appliedCount += 1;
      console.log(JSON.stringify({ event: 'migration_applied', file: name }));
    }
  }

  await db.query('COMMIT');
  console.log(
    JSON.stringify({ event: 'migrations_complete', totalFiles: files.length, appliedCount }),
  );
} catch (err) {
  await db.query('ROLLBACK').catch(() => {});
  console.error(JSON.stringify({ event: 'migration_failed', error: err.message }));
  process.exitCode = 1;
} finally {
  await db.end();
}
```
::::
Why `pg_advisory_xact_lock(84210)`? If two deployment pipelines or containers accidentally start `node migrate.mjs` at the same millisecond, the second session blocks politely until the first commits, then sees every migration already recorded in `schema_migrations` and exits `0` with `appliedCount: 0`.

---

## Step 3: Create the Multi-Stage, Non-Root `Dockerfile`

Create `Dockerfile` in the root of `docuflow/`:

```dockerfile
# Stage 1: Build TypeScript and prune devDependencies
FROM node:24-bookworm-slim AS build
WORKDIR /app

# Copy only manifests first to maximize Docker build cache hits
COPY package.json package-lock.json ./
RUN npm ci

# Copy TypeScript config and source, build dist/, then prune dev tools
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# Stage 2: Minimal non-root production runtime
FROM node:24-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000
ENV BIND_HOST=0.0.0.0
ENV TRUST_PROXY=1

# Copy compiled code, pruned node_modules, migrations, and OpenAPI contract
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json migrate.mjs openapi.json ./
COPY --chown=node:node migrations ./migrations

# Drop root privileges before exposing ports or defining runtime commands
USER node
EXPOSE 3000

# Container-native liveness probe using Node.js built-in fetch (no curl needed in image!)
HEALTHCHECK --interval=15s --timeout=3s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/health/ready').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist/main.js"]
```

Examine two deliberate engineering choices in this `Dockerfile`:

1. **Zero `curl` in the runtime image**: Instead of installing `curl` via `apt-get` (which adds packages and CVEs), our `HEALTHCHECK` invokes `node -e "fetch(...)"` using Node.js 24's built-in `fetch`!
2. **All runtime scripts included**: Copying `migrate.mjs`, `migrations/`, and `openapi.json` into the runtime image lets you run `docker compose run --rm api node migrate.mjs` using the **exact same immutable container image** that serves traffic.

---

## Step 4: Create `Caddyfile.local`, `.env.prod.example`, and `compose.prod.yaml`

First, create `.env.prod.example` (commit this template; add `.env.prod` to `.gitignore`):

```text
# .env.prod.example — copy to .env.prod and replace secrets before running compose.prod.yaml
POSTGRES_USER=docuflow
POSTGRES_PASSWORD=change_me_to_32_random_bytes
POSTGRES_DB=docuflow
AWS_REGION=us-east-1
AWS_ACCESS_KEY_ID=local
AWS_SECRET_ACCESS_KEY=local
S3_BUCKET=docuflow-local
S3_ENDPOINT=http://s3:5000
TRUST_PROXY=1
```

Next, create `Caddyfile.local` to verify reverse proxy routing, SSE unbuffered streaming, and security headers locally on `http://127.0.0.1:8080` before deploying real HTTPS in Lesson 91:

```caddy
:8080 {
    header {
        X-Content-Type-Options "nosniff"
        X-Frame-Options "DENY"
        Referrer-Policy "no-referrer"
        -Server
    }

    request_body {
        max_size 2MB
    }

    @sse path /api/v1/workspaces/*/documents/*/events
    reverse_proxy @sse api:3000 {
        flush_interval -1
        transport http {
            read_timeout 0
            dial_timeout 5s
        }
    }

    reverse_proxy api:3000 {
        health_uri /health/ready
        health_interval 10s
        health_timeout 3s
    }

    encode zstd gzip
}
```

Now create `compose.prod.yaml` modeling a full, network-isolated production stack:

**Build `compose.prod.yaml` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 6 · compose.prod.yaml.** Add this immediately after the preceding part in `compose.prod.yaml`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-docuflow-docker-compose-cicd-0255
# compose.prod.yaml
services:
  db:
    image: postgres:17-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: ${POSTGRES_USER:-docuflow}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required}
      POSTGRES_DB: ${POSTGRES_DB:-docuflow}
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER:-docuflow} -d ${POSTGRES_DB:-docuflow}"]
      interval: 5s
      timeout: 3s
      retries: 15
    deploy:
      resources:
        limits:
          cpus: "1.0"
          memory: 512M
    networks:
      - internal

```

**Check this part.** image: postgres:17-alpine POSTGRES_USER: ${POSTGRES_USER:-docuflow} Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-docker-compose-cicd-0255-practice-1" type="testing-challenge" title="Verify the failure boundary in compose.prod.yaml"}
**Your task.** Trace one success and one failure through the unit you just added to `compose.prod.yaml`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 6 · image: redis:7-alpine.** Add this immediately after the preceding part in `compose.prod.yaml`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-docuflow-docker-compose-cicd-0255
  cache:
    image: redis:7-alpine
    restart: unless-stopped
    command: ["redis-server", "--maxmemory", "128mb", "--maxmemory-policy", "allkeys-lru", "--save", ""]
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 3s
      retries: 10
    deploy:
      resources:
        limits:
          cpus: "0.5"
          memory: 192M
    networks:
      - internal

```

**Check this part.** command: ["redis-server", "--maxmemory", "128mb", "--maxmemory-policy", "allkeys-lru", "--save", ""] test: ["CMD", "redis-cli", "ping"] Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 6 · image: motoserver/moto:5.1.15.** Add this immediately after the preceding part in `compose.prod.yaml`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-docuflow-docker-compose-cicd-0255
  s3:
    image: motoserver/moto:5.1.15
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:5000/moto-api/')"]
      interval: 5s
      timeout: 3s
      retries: 15
    deploy:
      resources:
        limits:
          cpus: "0.5"
          memory: 256M
    networks:
      - internal

  migrate:
    build:
      context: .
      dockerfile: Dockerfile
    image: docuflow:local
    restart: "no"
    command: ["node", "migrate.mjs"]
    environment:
      DATABASE_URL: postgres://${POSTGRES_USER:-docuflow}:${POSTGRES_PASSWORD}@db:5432/${POSTGRES_DB:-docuflow}
    depends_on:
      db:
        condition: service_healthy
    networks:
      - internal

```

**Check this part.** image: motoserver/moto:5.1.15 test: ["CMD", "python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:5000/moto-api/')"] Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 6 · image: docuflow:local.** Add this immediately after the preceding part in `compose.prod.yaml`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-docuflow-docker-compose-cicd-0255
  api:
    image: docuflow:local
    restart: unless-stopped
    init: true
    read_only: true
    tmpfs:
      - /tmp:size=64M
    security_opt:
      - no-new-privileges:true
    environment:
      NODE_ENV: production
      PORT: "3000"
      BIND_HOST: 0.0.0.0
      TRUST_PROXY: ${TRUST_PROXY:-1}
      DATABASE_URL: postgres://${POSTGRES_USER:-docuflow}:${POSTGRES_PASSWORD}@db:5432/${POSTGRES_DB:-docuflow}
      REDIS_URL: redis://cache:6379
      S3_ENDPOINT: ${S3_ENDPOINT:-http://s3:5000}
      S3_BUCKET: ${S3_BUCKET:-docuflow-local}
      AWS_REGION: ${AWS_REGION:-us-east-1}
      AWS_ACCESS_KEY_ID: ${AWS_ACCESS_KEY_ID:-local}
      AWS_SECRET_ACCESS_KEY: ${AWS_SECRET_ACCESS_KEY:-local}
    depends_on:
      db:
        condition: service_healthy
      cache:
        condition: service_healthy
      s3:
        condition: service_healthy
      migrate:
        condition: service_completed_successfully
    stop_grace_period: 30s
```

**Check this part.** TRUST_PROXY: ${TRUST_PROXY:-1} DATABASE_URL: postgres://${POSTGRES_USER:-docuflow}:${POSTGRES_PASSWORD}@db:5432/${POSTGRES_DB:-docuflow} Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-docker-compose-cicd-0255-practice-2" type="testing-challenge" title="Verify the failure boundary in compose.prod.yaml"}
**Your task.** Review the resource and failure paths assembled so far in `compose.prod.yaml`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 5 of 6 · image: caddy:2.9-alpine.** Add this immediately after the preceding part in `compose.prod.yaml`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-docuflow-docker-compose-cicd-0255
    deploy:
      resources:
        limits:
          cpus: "1.0"
          memory: 512M
    networks:
      - internal

  caddy:
    image: caddy:2.9-alpine
    restart: unless-stopped
    ports:
      - "127.0.0.1:8080:8080"
    volumes:
      - ./Caddyfile.local:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    depends_on:
      api:
        condition: service_healthy
    deploy:
      resources:
        limits:
          cpus: "0.5"
          memory: 128M
    networks:
      - internal

```

**Check this part.** - ./Caddyfile.local:/etc/caddy/Caddyfile:ro condition: service_healthy Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 6 · caddy_config.** Add this immediately after the preceding part in `compose.prod.yaml`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-docuflow-docker-compose-cicd-0255
volumes:
  pgdata:
  caddy_data:
  caddy_config:

networks:
  internal:
    driver: bridge
```

**Check this part.** The declarations and branch order above establish the data flow for the next part. Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-docker-compose-cicd-0255" file="compose.prod.yaml" title="Complete compose.prod.yaml reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```yaml
# compose.prod.yaml
services:
  db:
    image: postgres:17-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: ${POSTGRES_USER:-docuflow}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required}
      POSTGRES_DB: ${POSTGRES_DB:-docuflow}
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER:-docuflow} -d ${POSTGRES_DB:-docuflow}"]
      interval: 5s
      timeout: 3s
      retries: 15
    deploy:
      resources:
        limits:
          cpus: "1.0"
          memory: 512M
    networks:
      - internal

  cache:
    image: redis:7-alpine
    restart: unless-stopped
    command: ["redis-server", "--maxmemory", "128mb", "--maxmemory-policy", "allkeys-lru", "--save", ""]
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 3s
      retries: 10
    deploy:
      resources:
        limits:
          cpus: "0.5"
          memory: 192M
    networks:
      - internal

  s3:
    image: motoserver/moto:5.1.15
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:5000/moto-api/')"]
      interval: 5s
      timeout: 3s
      retries: 15
    deploy:
      resources:
        limits:
          cpus: "0.5"
          memory: 256M
    networks:
      - internal

  migrate:
    build:
      context: .
      dockerfile: Dockerfile
    image: docuflow:local
    restart: "no"
    command: ["node", "migrate.mjs"]
    environment:
      DATABASE_URL: postgres://${POSTGRES_USER:-docuflow}:${POSTGRES_PASSWORD}@db:5432/${POSTGRES_DB:-docuflow}
    depends_on:
      db:
        condition: service_healthy
    networks:
      - internal

  api:
    image: docuflow:local
    restart: unless-stopped
    init: true
    read_only: true
    tmpfs:
      - /tmp:size=64M
    security_opt:
      - no-new-privileges:true
    environment:
      NODE_ENV: production
      PORT: "3000"
      BIND_HOST: 0.0.0.0
      TRUST_PROXY: ${TRUST_PROXY:-1}
      DATABASE_URL: postgres://${POSTGRES_USER:-docuflow}:${POSTGRES_PASSWORD}@db:5432/${POSTGRES_DB:-docuflow}
      REDIS_URL: redis://cache:6379
      S3_ENDPOINT: ${S3_ENDPOINT:-http://s3:5000}
      S3_BUCKET: ${S3_BUCKET:-docuflow-local}
      AWS_REGION: ${AWS_REGION:-us-east-1}
      AWS_ACCESS_KEY_ID: ${AWS_ACCESS_KEY_ID:-local}
      AWS_SECRET_ACCESS_KEY: ${AWS_SECRET_ACCESS_KEY:-local}
    depends_on:
      db:
        condition: service_healthy
      cache:
        condition: service_healthy
      s3:
        condition: service_healthy
      migrate:
        condition: service_completed_successfully
    stop_grace_period: 30s
    deploy:
      resources:
        limits:
          cpus: "1.0"
          memory: 512M
    networks:
      - internal

  caddy:
    image: caddy:2.9-alpine
    restart: unless-stopped
    ports:
      - "127.0.0.1:8080:8080"
    volumes:
      - ./Caddyfile.local:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    depends_on:
      api:
        condition: service_healthy
    deploy:
      resources:
        limits:
          cpus: "0.5"
          memory: 128M
    networks:
      - internal

volumes:
  pgdata:
  caddy_data:
  caddy_config:

networks:
  internal:
    driver: bridge
```
::::
Look at the production hardening baked directly into `compose.prod.yaml`:
- **`migrate` service with `condition: service_completed_successfully`**: The `api` container will not start until PostgreSQL is healthy *and* `node migrate.mjs` exits `0`.
- **`init: true` + `read_only: true` + `no-new-privileges:true`**: Runs `tini` as PID 1, mounts the container root filesystem read-only (with a bounded 64 MB `/tmp` tmpfs), and blocks privilege escalation.
- **Redis `--maxmemory 128mb --maxmemory-policy allkeys-lru --save ""`**: Prevents Redis from growing unboundedly or writing unnecessary RDB snapshots for ephemeral cache counters.
- **`stop_grace_period: 30s`**: Matches DocuFlow's graceful shutdown draining window before Docker escalates from `SIGTERM` to `SIGKILL`.

---

## Step 5: Build and Smoke-Test `compose.prod.yaml` Locally

Copy `.env.prod.example` to `.env.prod`, boot the full containerized stack, and verify live traffic flows through Caddy -> DocuFlow -> PostgreSQL/Redis/S3:

```bash
cp .env.prod.example .env.prod
docker compose --env-file .env.prod -f compose.prod.yaml up -d --build --wait

# Inspect running containers and verify HEALTHY status across the stack
docker compose --env-file .env.prod -f compose.prod.yaml ps

# Verify Caddy -> DocuFlow health probes and security headers
curl -i http://127.0.0.1:8080/health/ready
curl -s http://127.0.0.1:8080/metrics | head -n 10

# Verify non-root execution and image footprint
docker exec "$(docker compose -f compose.prod.yaml ps -q api)" id
docker images docuflow:local --format "table {{.Repository}}:{{.Tag}}\t{{.Size}}"

# Tear down cleanly when finished
docker compose --env-file .env.prod -f compose.prod.yaml down -v
```

### Expected Output

```text
HTTP/1.1 200 OK
Content-Type: application/json; charset=utf-8
Referrer-Policy: no-referrer
X-Content-Type-Options: nosniff
X-Frame-Options: DENY

{"status":"ready","checks":{"postgres":"ok","redis":"ok"}}

uid=1000(node) gid=1000(node) groups=1000(node)
docuflow:local   ~230MB
```

---

## Step 6: Create `.github/workflows/ci.yml`

Now codify every single release gate into `.github/workflows/ci.yml` so GitHub Actions verifies every push and pull request automatically:

**Build `.github/workflows/ci.yml` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 5 · .github/workflows/ci.yml.** Add this immediately after the preceding part in `.github/workflows/ci.yml`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-docuflow-docker-compose-cicd-0449
# .github/workflows/ci.yml
name: DocuFlow CI Release Gates

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

concurrency:
  group: docuflow-ci-${{ github.ref }}
  cancel-in-progress: true

jobs:
  verify-code:
    name: Typecheck, Build, and Production Dependency Audit
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Setup Node.js 24
        uses: actions/setup-node@v4
        with:
          node-version: "24"
          cache: "npm"

```

**Check this part.** name: DocuFlow CI Release Gates group: docuflow-ci-${{ github.ref }} Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-docker-compose-cicd-0449-practice-1" type="testing-challenge" title="Verify the failure boundary in ci.yml"}
**Your task.** Trace one success and one failure through the unit you just added to `.github/workflows/ci.yml`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 5 · - name: Install locked dependencies.** Add this immediately after the preceding part in `.github/workflows/ci.yml`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-docuflow-docker-compose-cicd-0449
      - name: Install locked dependencies
        run: npm ci

      - name: TypeScript typecheck
        run: npx tsc --noEmit

      - name: Compile production bundle
        run: npm run build

      - name: Validate OpenAPI 3.1 JSON syntax
        run: node -e "const s = JSON.parse(require('node:fs').readFileSync('openapi.json','utf8')); if (!/^3\.1\./.test(s.openapi)) process.exit(1);"

      - name: Audit runtime dependencies
        run: npm audit --omit=dev --audit-level=high

```

**Check this part.** - name: Install locked dependencies - name: TypeScript typecheck Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 5 · integration-and-container.** Add this immediately after the preceding part in `.github/workflows/ci.yml`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-docuflow-docker-compose-cicd-0449
  integration-and-container:
    name: Real-Service Tests and Container Smoke Gate
    needs: [verify-code]
    runs-on: ubuntu-latest
    timeout-minutes: 15
    env:
      DATABASE_URL: postgres://postgres:localonly@127.0.0.1:56432/docuflow
      REDIS_URL: redis://127.0.0.1:56379
      S3_ENDPOINT: http://127.0.0.1:59000
      S3_BUCKET: docuflow-local
      AWS_REGION: us-east-1
      AWS_ACCESS_KEY_ID: local
      AWS_SECRET_ACCESS_KEY: local
      TRUST_PROXY: "1"
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Setup Node.js 24
        uses: actions/setup-node@v4
        with:
          node-version: "24"
          cache: "npm"

      - name: Install locked dependencies
        run: npm ci

      - name: Start PostgreSQL 17, Redis 7, and Moto S3
        run: docker compose up -d --wait

```

**Check this part.** integration-and-container: name: Real-Service Tests and Container Smoke Gate Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-docker-compose-cicd-0449-practice-2" type="testing-challenge" title="Verify the failure boundary in ci.yml"}
**Your task.** Review the resource and failure paths assembled so far in `.github/workflows/ci.yml`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 4 of 5 · - name: Apply migrations cleanly and verify idempotency.** Add this immediately after the preceding part in `.github/workflows/ci.yml`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-docuflow-docker-compose-cicd-0449
      - name: Apply migrations cleanly and verify idempotency
        run: |
          node migrate.mjs
          node migrate.mjs

      - name: Run full test suite (including production-readiness gate)
        run: npm test

      - name: Build and smoke-test full containerized production stack
        run: |
          cp .env.prod.example .env.prod
          docker compose --env-file .env.prod -f compose.prod.yaml up -d --build --wait
          curl -fsS http://127.0.0.1:8080/health/live
          echo ""
          curl -fsS http://127.0.0.1:8080/health/ready
          echo ""
          docker compose --env-file .env.prod -f compose.prod.yaml down -v

      - name: Export immutable container artifact on main
        if: github.event_name == 'push' && github.ref == 'refs/heads/main'
        run: |
          docker build -t "docuflow:sha-${GITHUB_SHA::7}" .
          docker save "docuflow:sha-${GITHUB_SHA::7}" | gzip > docuflow-image.tar.gz

```

**Check this part.** - name: Apply migrations cleanly and verify idempotency - name: Run full test suite (including production-readiness gate) Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 5 · - name: Upload immutable image artifact.** Add this immediately after the preceding part in `.github/workflows/ci.yml`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-docuflow-docker-compose-cicd-0449
      - name: Upload immutable image artifact
        if: github.event_name == 'push' && github.ref == 'refs/heads/main'
        uses: actions/upload-artifact@v4
        with:
          name: docuflow-image-${{ github.sha }}
          path: docuflow-image.tar.gz
          retention-days: 14

      - name: Tear down local test services
        if: always()
        run: docker compose down -v
```

**Check this part.** - name: Upload immutable image artifact if: github.event_name == 'push' && github.ref == 'refs/heads/main' Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-docker-compose-cicd-0449" file=".github/workflows/ci.yml" title="Complete ci.yml reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```yaml
# .github/workflows/ci.yml
name: DocuFlow CI Release Gates

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

concurrency:
  group: docuflow-ci-${{ github.ref }}
  cancel-in-progress: true

jobs:
  verify-code:
    name: Typecheck, Build, and Production Dependency Audit
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Setup Node.js 24
        uses: actions/setup-node@v4
        with:
          node-version: "24"
          cache: "npm"

      - name: Install locked dependencies
        run: npm ci

      - name: TypeScript typecheck
        run: npx tsc --noEmit

      - name: Compile production bundle
        run: npm run build

      - name: Validate OpenAPI 3.1 JSON syntax
        run: node -e "const s = JSON.parse(require('node:fs').readFileSync('openapi.json','utf8')); if (!/^3\.1\./.test(s.openapi)) process.exit(1);"

      - name: Audit runtime dependencies
        run: npm audit --omit=dev --audit-level=high

  integration-and-container:
    name: Real-Service Tests and Container Smoke Gate
    needs: [verify-code]
    runs-on: ubuntu-latest
    timeout-minutes: 15
    env:
      DATABASE_URL: postgres://postgres:localonly@127.0.0.1:56432/docuflow
      REDIS_URL: redis://127.0.0.1:56379
      S3_ENDPOINT: http://127.0.0.1:59000
      S3_BUCKET: docuflow-local
      AWS_REGION: us-east-1
      AWS_ACCESS_KEY_ID: local
      AWS_SECRET_ACCESS_KEY: local
      TRUST_PROXY: "1"
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Setup Node.js 24
        uses: actions/setup-node@v4
        with:
          node-version: "24"
          cache: "npm"

      - name: Install locked dependencies
        run: npm ci

      - name: Start PostgreSQL 17, Redis 7, and Moto S3
        run: docker compose up -d --wait

      - name: Apply migrations cleanly and verify idempotency
        run: |
          node migrate.mjs
          node migrate.mjs

      - name: Run full test suite (including production-readiness gate)
        run: npm test

      - name: Build and smoke-test full containerized production stack
        run: |
          cp .env.prod.example .env.prod
          docker compose --env-file .env.prod -f compose.prod.yaml up -d --build --wait
          curl -fsS http://127.0.0.1:8080/health/live
          echo ""
          curl -fsS http://127.0.0.1:8080/health/ready
          echo ""
          docker compose --env-file .env.prod -f compose.prod.yaml down -v

      - name: Export immutable container artifact on main
        if: github.event_name == 'push' && github.ref == 'refs/heads/main'
        run: |
          docker build -t "docuflow:sha-${GITHUB_SHA::7}" .
          docker save "docuflow:sha-${GITHUB_SHA::7}" | gzip > docuflow-image.tar.gz

      - name: Upload immutable image artifact
        if: github.event_name == 'push' && github.ref == 'refs/heads/main'
        uses: actions/upload-artifact@v4
        with:
          name: docuflow-image-${{ github.sha }}
          path: docuflow-image.tar.gz
          retention-days: 14

      - name: Tear down local test services
        if: always()
        run: docker compose down -v
```
::::
---

## Troubleshooting and Debugging Guide

- **`migrate` exits with `ECONNREFUSED 127.0.0.1:5432`**: You passed a local `DATABASE_URL` pointing to `127.0.0.1` instead of the Docker Compose service hostname `db:5432`. Inside Compose, containers communicate via service names (`db`, `cache`, `s3`).
- **`api` fails with `EROFS: read-only file system` when parsing PDFs or writing temp files**: Because `read_only: true` protects the root filesystem, ensure any temporary file writes target `/tmp` (backed by `tmpfs: [/tmp:size=64M]`) rather than `/app`.
- **Container `HEALTHCHECK` stays `unhealthy`**: Inspect the exact health probe output with:
  ```bash
  docker inspect --format='{{json .State.Health}}' "$(docker compose -f compose.prod.yaml ps -q api)"
  ```
  And inspect application startup logs via `docker compose -f compose.prod.yaml logs api`.
- **Docker image exceeds 600 MB**: Run `docker history docuflow:local` to check whether `devDependencies` slipped past `npm prune --omit=dev` or `.dockerignore` failed to exclude `node_modules` / `.git`.

---

## Independent Challenges and Acceptance Criteria

1. **GitHub Container Registry (GHCR) Publish Job**: Add a third job `publish-ghcr` that runs only on `push` to `main`, requests `permissions: { contents: read, packages: write }`, logs into `ghcr.io`, and pushes `ghcr.io/<owner>/docuflow:sha-<shortsha>` so your production server can pull images cleanly with `docker pull`.
2. **Graceful Drain Verification**: While `compose.prod.yaml` is running, execute `time docker compose --env-file .env.prod -f compose.prod.yaml stop api` and confirm the container stops cleanly in under 2 seconds with exit code `0` (not `137`).

### Milestone 9 (Part 2) Acceptance Checklist

- [ ] `.dockerignore` excludes `.env*`, `.git`, `node_modules`, and `dist`.
- [ ] `Dockerfile` uses multi-stage `node:24-bookworm-slim`, runs `npm ci` + `npm prune --omit=dev`, switches to `USER node`, and defines a native `HEALTHCHECK`.
- [ ] `compose.prod.yaml` starts `db`, `cache`, `s3`, `migrate`, `api`, and `caddy` cleanly with `--wait`, exposing only Caddy's port on `127.0.0.1:8080`.
- [ ] `docker exec ... id` confirms `uid=1000(node)` and `read_only: true` prevents writes to `/app`.
- [ ] `.github/workflows/ci.yml` passes all gates on a clean push/PR, including running `node migrate.mjs` twice and smoke-testing `/health/ready` through Caddy.

---

## References and Further Reading

- [Docker Documentation: Multi-Stage Builds & BuildKit](https://docs.docker.com/build/building/multi-stage/)
- [Docker Compose Specification: Healthchecks & `depends_on`](https://docs.docker.com/compose/compose-file/05-services/#depends_on)
- [GitHub Actions Documentation: Workflow Syntax](https://docs.github.com/en/actions/writing-workflows/workflow-syntax-for-github-actions)
- [Caddy Docker Hub Image & Persistent Volume Guide](https://hub.docker.com/_/caddy)
