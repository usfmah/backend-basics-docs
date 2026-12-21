## What We Are Building in This Lesson & Why

**Where We Left Off:** In [Lesson 42 — Practical](/lesson/42-practical), you tuned a single DocuFlow server for speed—eliminating slow queries, indexing PostgreSQL, and caching hot reads in Redis. That makes *one* server very fast, but what happens when traffic doubles or that single server needs to restart for a deploy?

In [Lesson 43 — Concepts](/lesson/43-concepts), Sriniously walked through the four pillars of **horizontal scaling**: keeping servers **stateless**, putting them behind a **load balancer with health checks**, splitting reads onto **PostgreSQL read replicas**, and smoothing out heavy spikes with **background queues**.

Today, we will upgrade DocuFlow so you can run **two (or ten!) DocuFlow API servers side by side** behind a load balancer without anything breaking:

1. **Check for Hidden Server State:** Make sure zero data lives in local RAM or local disk (everything shared goes into PostgreSQL or Redis).
2. **Add Health Probes (`GET /health/live` & `GET /health/ready`):** Let the load balancer automatically stop sending traffic to a server that is broken or shutting down.
3. **Route Reads to a Replica (With a Safety Net):** Send normal `SELECT` queries to a read replica while briefly pinning a user to the primary right after they save something so they never see stale data.
4. **Move Heavy Bulk Deletes to a Queue:** Return `202 Accepted` immediately and let a BullMQ worker clean up thousands of rows in small batches.

> [!IMPORTANT]
> **Stay on Schedule:** Do **not** add S3/MinIO object storage yet (we start that in Lesson 48) and do **not** split DocuFlow into microservices. We are scaling DocuFlow as a clean **stateless modular monolith**—simple to understand, easy to scale!

---

## Plain-English Primer: 4 Scaling Concepts You'll Use Today

If you have never run multiple backend servers or a database replica before, don't worry—here is how each piece works in plain English:

1. **Stateless Server:** Think of stateless servers like identical cashiers at a grocery store. Because all customer records live in a shared computer (PostgreSQL + Redis) instead of on sticky notes at one register, a customer can walk up to *any* cashier on their next visit and get the exact same experience.
2. **Liveness vs. Readiness Probes:**
   - **Liveness (`/health/live`)** asks: *"Is this Node.js process still awake?"* It must **never** query the database or Redis—otherwise a brief database hiccup would make your orchestrator restart all your healthy API servers!
   - **Readiness (`/health/ready`)** asks: *"Can this server actually handle user traffic right now?"* It checks PostgreSQL, Redis, and whether the server is shutting down (`isDraining`). If not ready, it returns `503 Service Unavailable` so the load balancer routes users elsewhere.
3. **Primary + Read Replica (and Read-After-Write Pinning):** Your **primary** (`master`) PostgreSQL server handles all writes (`INSERT`, `UPDATE`, `DELETE`) and streams changes to one or more read-only **replicas** (`slaves`). Because that stream can lag by a few milliseconds, if a user creates a document and refreshes the page 50 ms later, the replica might not have it yet! Our fix is simple: after any write, we set a tiny 3-second flag in Redis (`rw-pin:<workspaceId>:<actorId>`). For those 3 seconds, that user's reads go straight to `'master'`; after 3 seconds, they smoothly return to `'slave'`.
4. **Queue-Based Load Leveling:** Deleting 10,000 documents in one HTTP request would lock database tables and time out the browser. Instead, the API drops a job into BullMQ, answers `202 Accepted` in under 50 ms, and lets a worker delete 500 rows at a time.

> [!TIP]
> **Read the Official Docs (5–10 minutes):**
> - [TypeORM — Replication (`master` & `slaves`)](https://typeorm.io/data-source-options#postgres--cockroachdb-data-source-options)
> - [PostgreSQL Docs — Streaming Replication Overview](https://www.postgresql.org/docs/current/warm-standby.html)
> - [Nginx Docs — HTTP Load Balancing (`least_conn`)](https://nginx.org/en/docs/http/load_balancing.html)

---

## Requirements & Expected Behavior

| Feature | Endpoint / Config | Expected Behavior |
|---|---|---|
| **Statelessness** | Ports `:3001` & `:3002` behind Nginx | Two DocuFlow instances share Redis (cache, rate limits, auth) and PostgreSQL with zero local-memory drift. |
| **Liveness Probe** | `GET /health/live` | Returns `200 OK` `{ "status": "ok", "instanceId": "..." }` without touching Postgres or Redis. |
| **Readiness Probe** | `GET /health/ready` | Checks Postgres (`SELECT 1`), Redis (`PING`), and `isDraining`; returns `200 OK` when healthy, `503 Service Unavailable` otherwise. |
| **Read-Replica Routing** | TypeORM `replication` + `ReadConsistencyService` | Normal `GET` lists read from `'slave'`; for 3 seconds after a write, that actor's reads pin to `'master'`. |
| **Async Bulk Purge** | `POST /api/v1/workspaces/:workspaceId/documents/purge` | Validates `owner` role, enqueues a BullMQ job, and returns `202 Accepted` in `< 50 ms`. Worker deletes `ingestion_jobs` then `documents` in batches of 500. |

---

## Step-by-Step Implementation Guidance

### Step 1 — Worked Example (Line-by-Line): Build Liveness & Readiness Probes

Let's build `src/health/health.controller.ts` together first so you can see how both probes work. Giving each instance an `instanceId` makes it super easy to watch Nginx alternate between Server 1 and Server 2!

```typescript
// src/health/health.controller.ts
import { Controller, Get, HttpException, HttpStatus } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type Redis from 'ioredis';
import { InjectRedis } from '../redis/redis.constants';
import { ShutdownStateService } from '../lifecycle/shutdown-state.service';

@Controller('health')
export class HealthController {
  // Lets us tell which server instance answered when testing behind Nginx
  private readonly instanceId = process.env.INSTANCE_ID ?? `api-${process.pid}`;

  constructor(
    private readonly dataSource: DataSource,
    @InjectRedis() private readonly redis: Redis,
    private readonly shutdownState: ShutdownStateService,
  ) {}

  @Get('live')
  live() {
    // Fast and dependency-free: proves Node's event loop is alive
    return { status: 'ok', instanceId: this.instanceId };
  }

  @Get('ready')
  async ready() {
    // 1. If we received SIGTERM and are draining active requests, stop new traffic!
    if (this.shutdownState.isDraining()) {
      throw new HttpException(
        { status: 'draining', instanceId: this.instanceId },
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    // 2. Check both critical dependencies in parallel
    try {
      await Promise.all([
        this.dataSource.query('SELECT 1'),
        this.redis.ping(),
      ]);
      return { status: 'ready', instanceId: this.instanceId };
    } catch {
      throw new HttpException(
        { status: 'unready', instanceId: this.instanceId },
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
  }
}
```

**Line-by-line walkthrough of what just happened:**
- **`instanceId`:** Reads `INSTANCE_ID` from the environment (like `api-1` or `api-2`), falling back to the OS process ID (`process.pid`).
- **`@Get('live')`:** Returns immediately with zero I/O. Even if Redis restarts for 2 seconds, `/health/live` stays `200 OK`.
- **`this.shutdownState.isDraining()`:** When you press `Ctrl+C` or deploy a new version (`SIGTERM`), the server flips a flag to draining so `/health/ready` immediately returns `503` while existing requests finish cleanly.
- **`Promise.all([SELECT 1, redis.ping()])`:** Runs both tiny health checks at the same time instead of one after the other. If either throws, we return `503 Service Unavailable`.

Register `HealthController` inside a `HealthModule` and import it in `AppModule`.

### Step 2 — Configure TypeORM Primary + Read-Replica Routing

In your `src/database/typeorm.config.ts`, replace the single `url` with TypeORM's `replication` block. If you don't have a second Postgres container running locally yet, it safely falls back to `DB_PRIMARY_URL` so your local dev setup still boots cleanly:

```typescript
// src/database/typeorm.config.ts
replication: {
  master: { url: config.dbPrimaryUrl },
  slaves: [{ url: config.dbReplicaUrl ?? config.dbPrimaryUrl }],
  selector: 'RR', // Round-robin across replicas when you add more than one
},
```

Next, create `src/database/read-consistency.service.ts` to handle our 3-second read-after-write safety net:

```typescript
// src/database/read-consistency.service.ts
import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type Redis from 'ioredis';
import { InjectRedis } from '../redis/redis.constants';

@Injectable()
export class ReadConsistencyService {
  private readonly PIN_TTL_SECONDS = 3;

  constructor(
    private readonly dataSource: DataSource,
    @InjectRedis() private readonly redis: Redis,
  ) {}

  async markRecentWrite(workspaceId: string, actorId: string): Promise<void> {
    await this.redis.set(
      `rw-pin:${workspaceId}:${actorId}`,
      '1',
      'EX',
      this.PIN_TTL_SECONDS,
    );
  }

  async runRead<T>(
    workspaceId: string,
    actorId: string,
    fn: (manager: DataSource['manager']) => Promise<T>,
  ): Promise<T> {
    const pinned = await this.redis.exists(`rw-pin:${workspaceId}:${actorId}`);
    const mode = pinned ? 'master' : 'slave';

    // Borrow a connection from either the primary or replica pool
    const queryRunner = this.dataSource.createQueryRunner(mode);
    try {
      return await fn(queryRunner.manager);
    } finally {
      // ALWAYS release the QueryRunner so the connection returns to the pool!
      await queryRunner.release();
    }
  }
}
```

> [!WARNING]
> **Beginner Gotcha:** Never forget `await queryRunner.release()` inside a `finally` block! Without it, every `GET` request leaks a database connection until your connection pool freezes up.

### Step 3 — Put Two Instances Behind a Local Nginx Load Balancer

Create `docker/nginx-lb.conf` so you can see real load balancing and automatic failover on your laptop:

```nginx
upstream docuflow_api {
    least_conn;
    server host.docker.internal:3001 max_fails=2 fail_timeout=10s;
    server host.docker.internal:3002 max_fails=2 fail_timeout=10s;
}

server {
    listen 8080;
    location / {
        proxy_pass http://docuflow_api;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_next_upstream error timeout http_502 http_503;
    }
}
```

Here is the full cluster picture you now have running:

```mermaid
flowchart LR
    CLIENT["Client / curl"] --> NGINX["Nginx LB :8080\n(least_conn + failover)"]
    NGINX --> API1["DocuFlow :3001"]
    NGINX --> API2["DocuFlow :3002"]
    API1 & API2 --> REDIS["Redis\n(Cache + RW-Pin + BullMQ)"]
    API1 & API2 -->|"Writes + Pinned Reads"| PRIMARY["Postgres Primary"]
    API1 & API2 -->|"Normal Reads"| REPLICA["Postgres Replica"]
    REDIS --> WORKER["BullMQ Worker\n(Bulk Purge & Ingestion)"]
    WORKER --> PRIMARY
```

### Step 4 — Now Your Turn: Wire Read-After-Write & Add Async Bulk Purge

Using the building blocks above, complete these two integrations yourself:

1. **Wire `ReadConsistencyService` into `DocumentsService`:**
   - Call `await this.readConsistency.markRecentWrite(workspaceId, actorId)` right after any `POST`, `PATCH`, or `DELETE` commits.
   - Wrap `listDocuments` and `getDocumentById` with `this.readConsistency.runRead(workspaceId, actorId, (manager) => ...)`.
2. **Add Queue-Based Bulk Purge (`POST /api/v1/workspaces/:workspaceId/documents/purge`):**
   - Protect the endpoint so only the workspace `owner` role can call it.
   - Enqueue a `workspace.purge_documents` job onto BullMQ with `{ workspaceId, requestedBy }` and immediately return `202 Accepted` with `{ jobId, status: 'QUEUED' }`.
   - In your BullMQ worker, delete child `ingestion_jobs` rows first, then parent `documents` rows in small batches of 500 per transaction so you never hold long table locks on the primary database.

---

## Exercises & Independent Challenges

### Exercise 1 — Watch Live Failover in Action
Start two instances (`INSTANCE_ID=api-1 PORT=3001` and `INSTANCE_ID=api-2 PORT=3002`) behind Nginx on `:8080`.
1. In one terminal, hit `http://localhost:8080/health/ready` every 200 ms.
2. Send `SIGTERM` (or `Ctrl+C`) to `api-1`.
3. Verify `api-1` flips `/health/ready` to `503` while draining, and Nginx automatically fails over to `api-2` with **zero** failed `500` responses!

### Exercise 2 — Observe Read-After-Write Pinning Flip Automatically
Add a small log line inside `ReadConsistencyService.runRead` that prints `{ mode, workspaceId, actorId }`:
1. Call `GET /api/v1/workspaces/:id/documents` -> confirm the log prints `mode: "slave"`.
2. Call `POST /api/v1/workspaces/:id/documents`, then immediately call `GET` within 3 seconds -> confirm it prints `mode: "master"`.
3. Wait 4 seconds and call `GET` again -> confirm it smoothly switches back to `mode: "slave"`.

---

## Testing & Verification Instructions

```bash
# 1. Start two stateless DocuFlow instances in separate terminals
INSTANCE_ID=api-1 PORT=3001 npm run start:dev
INSTANCE_ID=api-2 PORT=3002 npm run start:dev

# 2. Confirm Nginx balances requests across both instances
for i in {1..6}; do
  curl -s http://localhost:8080/health/live
  echo ""
done

# 3. Stop Redis temporarily and verify /health/ready returns 503 (while /health/live stays 200!)
docker compose stop redis
curl -i http://localhost:3001/health/ready
curl -i http://localhost:3001/health/live
docker compose start redis

# 4. Trigger async bulk purge (expect 202 Accepted in < 50 ms)
curl -i -X POST http://localhost:8080/api/v1/workspaces/<ws-id>/documents/purge \
  -H "Authorization: Bearer <owner-jwt>"
```

---

## Acceptance Criteria

- [ ] Running 2+ DocuFlow instances behind Nginx (`least_conn`) works with zero local-memory or local-disk state issues.
- [ ] `GET /health/live` returns `200 OK` without touching Postgres or Redis, and `GET /health/ready` returns `503` when Postgres, Redis, or draining state is unhealthy.
- [ ] TypeORM uses `replication` (`master` + `slaves`), and `ReadConsistencyService` pins an actor's reads to `'master'` for 3 seconds after any write.
- [ ] `POST .../documents/purge` enqueues a BullMQ job returning `202 Accepted` and deletes `ingestion_jobs` before `documents` in batches of 500.
- [ ] I verified live failover by stopping one instance behind Nginx with zero client-visible `500` errors.
- [ ] I read the official [TypeORM Replication](https://typeorm.io/data-source-options#postgres--cockroachdb-data-source-options) and [PostgreSQL Streaming Replication](https://www.postgresql.org/docs/current/warm-standby.html) docs and committed my work.
