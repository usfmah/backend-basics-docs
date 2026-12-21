## Where DocuFlow Stands and What We Are Building

After completing [DocuFlow Milestone 8A: Graceful Shutdown, Timeouts, and Fail-Fast Configuration](/lesson/docuflow-shutdown-config-resilience), DocuFlow runs with full observability (`X-Request-ID`, structured JSON logs, RED metrics, `/health/live`, `/health/ready`), layered HTTP/DB/Redis timeouts, and clean `SIGTERM` shutdown draining. Users can upload PDFs and plain-text files, have background workers extract text into PostgreSQL full-text search, and query cached dashboard counts.

However, clients still have no push channel to learn when a document transitions to `INDEXED` or `FAILED`: browsers must repeatedly poll `GET /documents/:documentId`, and external partner systems have no way to receive cryptographically signed event notifications.

In **Milestone 8B (Part 1)**, we apply [Webhooks Architecture, HMAC Signatures, Replay Protection, and SSRF Defense](/lesson/webhooks-signatures-outbox) and [Real-Time Backends: Polling, Server-Sent Events, and WebSockets](/lesson/realtime-sse-websockets) to add two production-grade integration surfaces to DocuFlow:

1. **Migration `006_webhook_outbox.sql`**: Creates `webhook_endpoints` and `webhook_deliveries` tables plus the PostgreSQL `AFTER UPDATE` trigger `trg_document_terminal_outbox` that atomically inserts an outbox row for every active workspace endpoint whenever `documents.status` enters `INDEXED` or `FAILED`.
2. **Live-Authorized SSE (`StatusStreamController`)**: Implements `@Sse('documents/:documentId/events')` streaming live status updates while re-verifying the caller's live session (`sessions.expires_at > now()`) and workspace membership on every tick, terminating immediately if the session is revoked or membership is removed.
3. **Hardened Outbox Dispatcher (`WebhookDispatcherService`)**: Claims due deliveries with `FOR UPDATE SKIP LOCKED`, enforces HTTPS + DNS public-IP SSRF defense + `redirect: 'error'` + `AbortSignal.timeout(4000)`, signs payloads with HMAC-SHA256 (`X-DocuFlow-Signature: t=<unix>,v1=<hex>`), and applies exponential backoff on transient failures while keeping the exact same stable `eventId`.
4. **Vitest Integration Suite**: Proves live SSE streaming, live session-revocation termination, HMAC signature verification, SSRF blocking, and retry stability with an identical event ID.

---

## Architecture and Directory Structure

```mermaid
flowchart LR
    Client["Browser / API Client"] -->|"GET .../documents/:id/events (Bearer)"| SSE["StatusStreamController (@Sse)"]
    SSE -->|"Re-verify session + membership each tick"| PG[("PostgreSQL 17")]
    Worker["Ingestion Worker"] -->|"UPDATE documents SET status = INDEXED or FAILED"| PG
    PG -->|"trg_document_terminal_outbox"| Outbox["webhook_deliveries"]
    Dispatcher["WebhookDispatcherService"] -->|"FOR UPDATE SKIP LOCKED"| Outbox
    Dispatcher -->|"SSRF + HTTPS + DNS Guard"| Guard["validateOutboundWebhookUrl()"]
    Guard -->|"POST + X-DocuFlow-Signature + redirect: error + 4s timeout"| Partner["External Webhook Receiver"]
```

### Files Added or Modified

```text
docuflow/
├── migrations/
│   └── 006_webhook_outbox.sql                (new: webhook_endpoints, webhook_deliveries, trigger)
├── src/
│   ├── integrations/
│   │   ├── integrations.module.ts            (new: NestJS module registering SSE + webhook components)
│   │   ├── status-stream.controller.ts       (new: @Sse live-authorized document status stream)
│   │   ├── webhook-ssrf.guard.ts             (new: HTTPS, port, DNS, IPv4/IPv6 CIDR SSRF validator)
│   │   ├── webhook-endpoints.controller.ts   (new: admin CRUD for workspace webhook endpoints)
│   │   └── webhook-dispatcher.service.ts     (new: SKIP LOCKED outbox poller + HMAC-SHA256 sender)
│   └── app.module.ts                         (updated: imports IntegrationsModule)
└── test/
    └── sse-webhooks.e2e.test.ts              (new: Vitest SSE, revocation, SSRF, and retry tests)
```

No new npm packages are required—NestJS 12 already includes `@Sse` and `rxjs`, and all cryptography (`createHmac`, `createHash`, `randomBytes`), DNS resolution (`node:dns/promises`), and IP checks (`node:net`) come from Node.js 24 built-ins.

---

## Step 1: Add Migration `006_webhook_outbox.sql`

Create `migrations/006_webhook_outbox.sql`. Notice two deliberate design choices:

1. `webhook_deliveries` enforces `UNIQUE (endpoint_id, document_id, event_type)` so even if a manual operator runs an idempotent status replay, duplicate outbox rows are suppressed cleanly via `ON CONFLICT DO NOTHING`.
2. The trigger `trg_document_terminal_outbox` fires on `AFTER UPDATE OF status ON documents` whenever `NEW.status IN ('INDEXED', 'FAILED')` and `OLD.status IS DISTINCT FROM NEW.status`, snapshotting the event payload into JSONB inside the exact same transaction as the worker's `UPDATE`.

**Build `migrations/006_webhook_outbox.sql` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 4 · migrations/006_webhook_outbox.sql.** Add this immediately after the preceding part in `migrations/006_webhook_outbox.sql`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```sql part=guided-docuflow-sse-webhooks-0058
-- migrations/006_webhook_outbox.sql

CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  url            text NOT NULL CHECK (url ~ '^https://'),
  signing_secret text NOT NULL CHECK (char_length(signing_secret) >= 32),
  active         boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_workspace_active
  ON webhook_endpoints (workspace_id)
  WHERE active = true;

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  endpoint_id   uuid NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
  document_id   uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  event_type    text NOT NULL CHECK (event_type IN ('document.indexed', 'document.failed')),
  payload       jsonb NOT NULL,
  attempts      integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_run_at   timestamptz NOT NULL DEFAULT now(),
  delivered_at  timestamptz,
  last_status   integer,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (endpoint_id, document_id, event_type)
);

```

**Check this part.** migrations/006_webhook_outbox.sql CREATE TABLE IF NOT EXISTS webhook_endpoints ( Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-sse-webhooks-0058-practice-1" type="testing-challenge" title="Verify the failure boundary in 006_webhook_outbox.sql"}
**Your task.** Trace one success and one failure through the unit you just added to `migrations/006_webhook_outbox.sql`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 4 · Partial index keeps dispatcher polling O(log N) over only pending deliveries.** Add this immediately after the preceding part in `migrations/006_webhook_outbox.sql`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```sql part=guided-docuflow-sse-webhooks-0058
-- Partial index keeps dispatcher polling O(log N) over only pending deliveries
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due
  ON webhook_deliveries (next_run_at ASC)
  WHERE delivered_at IS NULL AND attempts < 5;

CREATE OR REPLACE FUNCTION enqueue_document_terminal_webhook()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_event_type text;
  v_payload jsonb;
BEGIN
  IF NEW.status = 'INDEXED' THEN
    v_event_type := 'document.indexed';
  ELSIF NEW.status = 'FAILED' THEN
    v_event_type := 'document.failed';
  ELSE
    RETURN NEW;
  END IF;

```

**Check this part.** Partial index keeps dispatcher polling O(log N) over only pending deliveries CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 4 · v_payload := jsonb_build_object(.** Add this immediately after the preceding part in `migrations/006_webhook_outbox.sql`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```sql part=guided-docuflow-sse-webhooks-0058
  v_payload := jsonb_build_object(
    'workspaceId', NEW.workspace_id,
    'documentId', NEW.id,
    'title', NEW.title,
    'mimeType', NEW.mime_type,
    'status', NEW.status,
    'pageCount', NEW.page_count,
    'lastError', NEW.last_error,
    'occurredAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );

  INSERT INTO webhook_deliveries (
    workspace_id,
    endpoint_id,
    document_id,
    event_type,
    payload
  )
  SELECT
    NEW.workspace_id,
    e.id,
    NEW.id,
    v_event_type,
    v_payload
  FROM webhook_endpoints e
  WHERE e.workspace_id = NEW.workspace_id
    AND e.active = true
  ON CONFLICT (endpoint_id, document_id, event_type) DO NOTHING;

```

**Check this part.** v_payload := jsonb_build_object( 'workspaceId', NEW.workspace_id, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 4 · DROP TRIGGER IF EXISTS trg_document_terminal_outbox ON documents;.** Add this immediately after the preceding part in `migrations/006_webhook_outbox.sql`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```sql part=guided-docuflow-sse-webhooks-0058
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_document_terminal_outbox ON documents;

CREATE TRIGGER trg_document_terminal_outbox
  AFTER UPDATE OF status ON documents
  FOR EACH ROW
  WHEN (
    NEW.status IN ('INDEXED', 'FAILED')
    AND OLD.status IS DISTINCT FROM NEW.status
  )
  EXECUTE FUNCTION enqueue_document_terminal_webhook();
```

**Check this part.** DROP TRIGGER IF EXISTS trg_document_terminal_outbox ON documents; CREATE TRIGGER trg_document_terminal_outbox Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-sse-webhooks-0058" file="migrations/006_webhook_outbox.sql" title="Complete 006_webhook_outbox.sql reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```sql
-- migrations/006_webhook_outbox.sql

CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  url            text NOT NULL CHECK (url ~ '^https://'),
  signing_secret text NOT NULL CHECK (char_length(signing_secret) >= 32),
  active         boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_workspace_active
  ON webhook_endpoints (workspace_id)
  WHERE active = true;

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  endpoint_id   uuid NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
  document_id   uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  event_type    text NOT NULL CHECK (event_type IN ('document.indexed', 'document.failed')),
  payload       jsonb NOT NULL,
  attempts      integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_run_at   timestamptz NOT NULL DEFAULT now(),
  delivered_at  timestamptz,
  last_status   integer,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (endpoint_id, document_id, event_type)
);

-- Partial index keeps dispatcher polling O(log N) over only pending deliveries
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due
  ON webhook_deliveries (next_run_at ASC)
  WHERE delivered_at IS NULL AND attempts < 5;

CREATE OR REPLACE FUNCTION enqueue_document_terminal_webhook()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_event_type text;
  v_payload jsonb;
BEGIN
  IF NEW.status = 'INDEXED' THEN
    v_event_type := 'document.indexed';
  ELSIF NEW.status = 'FAILED' THEN
    v_event_type := 'document.failed';
  ELSE
    RETURN NEW;
  END IF;

  v_payload := jsonb_build_object(
    'workspaceId', NEW.workspace_id,
    'documentId', NEW.id,
    'title', NEW.title,
    'mimeType', NEW.mime_type,
    'status', NEW.status,
    'pageCount', NEW.page_count,
    'lastError', NEW.last_error,
    'occurredAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );

  INSERT INTO webhook_deliveries (
    workspace_id,
    endpoint_id,
    document_id,
    event_type,
    payload
  )
  SELECT
    NEW.workspace_id,
    e.id,
    NEW.id,
    v_event_type,
    v_payload
  FROM webhook_endpoints e
  WHERE e.workspace_id = NEW.workspace_id
    AND e.active = true
  ON CONFLICT (endpoint_id, document_id, event_type) DO NOTHING;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_document_terminal_outbox ON documents;

CREATE TRIGGER trg_document_terminal_outbox
  AFTER UPDATE OF status ON documents
  FOR EACH ROW
  WHEN (
    NEW.status IN ('INDEXED', 'FAILED')
    AND OLD.status IS DISTINCT FROM NEW.status
  )
  EXECUTE FUNCTION enqueue_document_terminal_webhook();
```
::::
Run your migration runner to verify it applies cleanly and idempotently:

```bash
npm run migrate
```

---

## Step 2: Implement Live-Authorized SSE (`StatusStreamController`)

NestJS provides the `@Sse()` route decorator, which accepts an RxJS `Observable<MessageEvent>` and automatically writes `Content-Type: text/event-stream`, flushes each emitted `{ id, type, data }` object as an SSE block, and unsubscribes the Observable the instant the client closes the TCP socket.

Notice how `StatusStreamController` protects against **zombie sessions** and **overlapping DB queries**:
- `WorkspaceAccessGuard` checks auth on initial connection.
- On every 1-second tick (`timer(0, 1000)`—emitting immediately at `t = 0` so clients don't wait 1 second for the initial status!), `exhaustMap` runs the SQL query **only if the previous query has already finished** (preventing query pile-ups under DB latency spikes).
- The SQL query joins `documents`, `memberships`, and `sessions` with `s.token_digest = $3 AND s.expires_at > now()`. If the user logs out (`DELETE FROM sessions`) or an admin revokes their workspace membership, `rows[0]` becomes `undefined`, and `takeWhile(Boolean)` completes and closes the HTTP stream immediately.
- `take(60)` bounds each connection to 60 seconds so clients periodically reconnect through the full HTTP middleware and guard stack, and `takeWhile(..., true)` emits the terminal `INDEXED`/`FAILED` frame once and then cleanly closes the stream.

Create `src/integrations/status-stream.controller.ts`:

**Build `src/integrations/status-stream.controller.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 4 · src/integrations/status-stream.controller.ts.** Add this immediately after the preceding part in `src/integrations/status-stream.controller.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0175
// src/integrations/status-stream.controller.ts
import {
  Controller,
  Headers,
  Inject,
  MessageEvent,
  Param,
  Res,
  Sse,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { Observable, distinctUntilChanged, exhaustMap, map, take, takeWhile, timer } from 'rxjs';
import { PG_POOL } from '../database/database.tokens.js';
import { WorkspaceAccessGuard } from '../identity/workspace-access.guard.js';

interface StatusTickRow {
  id: string;
  status: 'PENDING_UPLOAD' | 'QUEUED' | 'PROCESSING' | 'INDEXED' | 'FAILED';
  page_count: number | null;
  last_error: string | null;
  updated_at: string;
}

```

**Check this part.** src/integrations/status-stream.controller.ts import type { Response } from 'express'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-sse-webhooks-0175-practice-1" type="testing-challenge" title="Verify the failure boundary in status-stream.controller.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `src/integrations/status-stream.controller.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 4 · @Controller('api/v1/workspaces/:workspaceId').** Add this immediately after the preceding part in `src/integrations/status-stream.controller.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0175
@Controller('api/v1/workspaces/:workspaceId')
@UseGuards(WorkspaceAccessGuard)
export class StatusStreamController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  @Sse('documents/:documentId/events')
  streamDocumentStatus(
    @Param('workspaceId') workspaceId: string,
    @Param('documentId') documentId: string,
    @Headers('authorization') authorization: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Observable<MessageEvent> {
    if (!authorization?.startsWith('Bearer ')) {
      throw new UnauthorizedException('Bearer token required');
    }

    const tokenDigest = createHash('sha256')
      .update(authorization.slice(7).trim())
      .digest('hex');

    // Disable proxy buffering so reverse proxies flush each SSE frame immediately
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');

    let sequence = 0;

```

**Check this part.** @Controller('api/v1/workspaces/:workspaceId') @UseGuards(WorkspaceAccessGuard) Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 4 · return timer(0, 1000).pipe(.** Add this immediately after the preceding part in `src/integrations/status-stream.controller.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0175
    return timer(0, 1000).pipe(
      take(60),
      exhaustMap(async () => {
        const result = await this.pool.query<StatusTickRow>(
          `SELECT d.id, d.status, d.page_count, d.last_error, d.updated_at
           FROM documents d
           JOIN memberships m ON m.workspace_id = d.workspace_id
           JOIN sessions s ON s.user_id = m.user_id
           WHERE d.workspace_id = $1
             AND d.id = $2
             AND s.token_digest = $3
             AND s.expires_at > now()
           LIMIT 1`,
          [workspaceId, documentId, tokenDigest],
        );
        return result.rows[0] ?? null;
      }),
      // Immediately close stream if session expired, revoked, membership removed, or document deleted
      takeWhile((row): row is StatusTickRow => row !== null),
      // Only push a frame when status or updated_at actually changed (reduces wire chatter)
      distinctUntilChanged(
        (prev, curr) => prev.status === curr.status && String(prev.updated_at) === String(curr.updated_at),
      ),
      // Emit terminal state once, then close the stream cleanly
      takeWhile((row) => row.status !== 'INDEXED' && row.status !== 'FAILED', true),
      map((row): MessageEvent => ({
        id: String(++sequence),
        type: 'status',
        retry: 3000,
        data: {
          documentId: row.id,
```

**Check this part.** return timer(0, 1000).pipe( const result = await this.pool.query<StatusTickRow>( Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 4 · status: row.status,.** Add this immediately after the preceding part in `src/integrations/status-stream.controller.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0175
          workspaceId,
          status: row.status,
          pageCount: row.page_count,
          lastError: row.last_error,
          updatedAt: row.updated_at,
        },
      })),
    );
  }
}
```

**Check this part.** pageCount: row.page_count, lastError: row.last_error, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-sse-webhooks-0175" file="src/integrations/status-stream.controller.ts" title="Complete status-stream.controller.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// src/integrations/status-stream.controller.ts
import {
  Controller,
  Headers,
  Inject,
  MessageEvent,
  Param,
  Res,
  Sse,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { Observable, distinctUntilChanged, exhaustMap, map, take, takeWhile, timer } from 'rxjs';
import { PG_POOL } from '../database/database.tokens.js';
import { WorkspaceAccessGuard } from '../identity/workspace-access.guard.js';

interface StatusTickRow {
  id: string;
  status: 'PENDING_UPLOAD' | 'QUEUED' | 'PROCESSING' | 'INDEXED' | 'FAILED';
  page_count: number | null;
  last_error: string | null;
  updated_at: string;
}

@Controller('api/v1/workspaces/:workspaceId')
@UseGuards(WorkspaceAccessGuard)
export class StatusStreamController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  @Sse('documents/:documentId/events')
  streamDocumentStatus(
    @Param('workspaceId') workspaceId: string,
    @Param('documentId') documentId: string,
    @Headers('authorization') authorization: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Observable<MessageEvent> {
    if (!authorization?.startsWith('Bearer ')) {
      throw new UnauthorizedException('Bearer token required');
    }

    const tokenDigest = createHash('sha256')
      .update(authorization.slice(7).trim())
      .digest('hex');

    // Disable proxy buffering so reverse proxies flush each SSE frame immediately
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');

    let sequence = 0;

    return timer(0, 1000).pipe(
      take(60),
      exhaustMap(async () => {
        const result = await this.pool.query<StatusTickRow>(
          `SELECT d.id, d.status, d.page_count, d.last_error, d.updated_at
           FROM documents d
           JOIN memberships m ON m.workspace_id = d.workspace_id
           JOIN sessions s ON s.user_id = m.user_id
           WHERE d.workspace_id = $1
             AND d.id = $2
             AND s.token_digest = $3
             AND s.expires_at > now()
           LIMIT 1`,
          [workspaceId, documentId, tokenDigest],
        );
        return result.rows[0] ?? null;
      }),
      // Immediately close stream if session expired, revoked, membership removed, or document deleted
      takeWhile((row): row is StatusTickRow => row !== null),
      // Only push a frame when status or updated_at actually changed (reduces wire chatter)
      distinctUntilChanged(
        (prev, curr) => prev.status === curr.status && String(prev.updated_at) === String(curr.updated_at),
      ),
      // Emit terminal state once, then close the stream cleanly
      takeWhile((row) => row.status !== 'INDEXED' && row.status !== 'FAILED', true),
      map((row): MessageEvent => ({
        id: String(++sequence),
        type: 'status',
        retry: 3000,
        data: {
          documentId: row.id,
          workspaceId,
          status: row.status,
          pageCount: row.page_count,
          lastError: row.last_error,
          updatedAt: row.updated_at,
        },
      })),
    );
  }
}
```
::::
---

## Step 3: Build the Outbound SSRF Guard (`webhook-ssrf.guard.ts`)

Create `src/integrations/webhook-ssrf.guard.ts`. We invoke this validator both at **registration time** (when an admin creates a webhook endpoint via `POST /webhooks`) and again at **delivery time** (inside `WebhookDispatcherService` right before sending), defending against post-registration DNS changes.

**Build `src/integrations/webhook-ssrf.guard.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 4 · src/integrations/webhook-ssrf.guard.ts.** Add this immediately after the preceding part in `src/integrations/webhook-ssrf.guard.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0278
// src/integrations/webhook-ssrf.guard.ts
import { lookup } from 'node:dns/promises';
import net from 'node:net';

export type DnsResolver = (
  hostname: string,
  options: { all: true },
) => Promise<Array<{ address: string; family: number }>>;

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase();

```

**Check this part.** src/integrations/webhook-ssrf.guard.ts import { lookup } from 'node:dns/promises'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-sse-webhooks-0278-practice-1" type="testing-challenge" title="Verify the failure boundary in webhook-ssrf.guard.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `src/integrations/webhook-ssrf.guard.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 4 · if (net.isIPv4(ip)) {.** Add this immediately after the preceding part in `src/integrations/webhook-ssrf.guard.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0278
  if (net.isIPv4(ip)) {
    const n = ipv4ToInt(ip);
    const blockedCidrs: Array<[number, number]> = [
      [0x00000000, 0xff000000], // 0.0.0.0/8
      [0x0a000000, 0xff000000], // 10.0.0.0/8 (RFC 1918)
      [0x64400000, 0xffc00000], // 100.64.0.0/10 (CGNAT)
      [0x7f000000, 0xff000000], // 127.0.0.0/8 (loopback)
      [0xa9fe0000, 0xffff0000], // 169.254.0.0/16 (link-local & cloud metadata)
      [0xac100000, 0xfff00000], // 172.16.0.0/12 (RFC 1918)
      [0xc0a80000, 0xffff0000], // 192.168.0.0/16 (RFC 1918)
      [0xe0000000, 0xf0000000], // 224.0.0.0/4 (multicast)
      [0xf0000000, 0xf0000000], // 240.0.0.0/4 (reserved)
    ];
    return blockedCidrs.some(([base, mask]) => ((n & mask) >>> 0) === base);
  }

  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // fc00::/7 ULA
    if (/^fe[89ab]/i.test(ip)) return true; // fe80::/10 link-local
    if (ip.startsWith('ff')) return true; // ff00::/8 multicast
    if (ip.startsWith('::ffff:')) {
      const mappedV4 = ip.slice('::ffff:'.length);
      if (net.isIPv4(mappedV4)) return isBlockedIpAddress(mappedV4);
    }
    return false;
  }

  return true; // Fail closed on unparseable addresses
}

```

**Check this part.** const blockedCidrs: Array<[number, number]> = [ [0x00000000, 0xff000000], // 0.0.0.0/8 Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 4 · export async function validateOutboundWebhookUrl(.** Add this immediately after the preceding part in `src/integrations/webhook-ssrf.guard.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0278
export async function validateOutboundWebhookUrl(
  rawUrl: string,
  resolver: DnsResolver = lookup,
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Webhook URL is not a valid URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Webhook URL must use https://');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Webhook URL must not contain embedded credentials');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error('Webhook URL must use standard HTTPS port 443');
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (isBlockedIpAddress(host)) {
      throw new Error(`Webhook target IP ${host} is blocked by SSRF policy`);
    }
    return parsed;
  }

```

**Check this part.** export async function validateOutboundWebhookUrl( resolver: DnsResolver = lookup, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 4 · const addresses = await resolver(host, { all: true });.** Add this immediately after the preceding part in `src/integrations/webhook-ssrf.guard.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0278
  const addresses = await resolver(host, { all: true });
  if (addresses.length === 0) {
    throw new Error(`Webhook host ${host} resolved to zero IP addresses`);
  }
  for (const entry of addresses) {
    if (isBlockedIpAddress(entry.address)) {
      throw new Error(`Webhook host ${host} resolved to blocked IP ${entry.address}`);
    }
  }

  return parsed;
}
```

**Check this part.** const addresses = await resolver(host, { all: true }); if (addresses.length === 0) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-sse-webhooks-0278" file="src/integrations/webhook-ssrf.guard.ts" title="Complete webhook-ssrf.guard.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// src/integrations/webhook-ssrf.guard.ts
import { lookup } from 'node:dns/promises';
import net from 'node:net';

export type DnsResolver = (
  hostname: string,
  options: { all: true },
) => Promise<Array<{ address: string; family: number }>>;

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase();

  if (net.isIPv4(ip)) {
    const n = ipv4ToInt(ip);
    const blockedCidrs: Array<[number, number]> = [
      [0x00000000, 0xff000000], // 0.0.0.0/8
      [0x0a000000, 0xff000000], // 10.0.0.0/8 (RFC 1918)
      [0x64400000, 0xffc00000], // 100.64.0.0/10 (CGNAT)
      [0x7f000000, 0xff000000], // 127.0.0.0/8 (loopback)
      [0xa9fe0000, 0xffff0000], // 169.254.0.0/16 (link-local & cloud metadata)
      [0xac100000, 0xfff00000], // 172.16.0.0/12 (RFC 1918)
      [0xc0a80000, 0xffff0000], // 192.168.0.0/16 (RFC 1918)
      [0xe0000000, 0xf0000000], // 224.0.0.0/4 (multicast)
      [0xf0000000, 0xf0000000], // 240.0.0.0/4 (reserved)
    ];
    return blockedCidrs.some(([base, mask]) => ((n & mask) >>> 0) === base);
  }

  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // fc00::/7 ULA
    if (/^fe[89ab]/i.test(ip)) return true; // fe80::/10 link-local
    if (ip.startsWith('ff')) return true; // ff00::/8 multicast
    if (ip.startsWith('::ffff:')) {
      const mappedV4 = ip.slice('::ffff:'.length);
      if (net.isIPv4(mappedV4)) return isBlockedIpAddress(mappedV4);
    }
    return false;
  }

  return true; // Fail closed on unparseable addresses
}

export async function validateOutboundWebhookUrl(
  rawUrl: string,
  resolver: DnsResolver = lookup,
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Webhook URL is not a valid URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Webhook URL must use https://');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Webhook URL must not contain embedded credentials');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error('Webhook URL must use standard HTTPS port 443');
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (isBlockedIpAddress(host)) {
      throw new Error(`Webhook target IP ${host} is blocked by SSRF policy`);
    }
    return parsed;
  }

  const addresses = await resolver(host, { all: true });
  if (addresses.length === 0) {
    throw new Error(`Webhook host ${host} resolved to zero IP addresses`);
  }
  for (const entry of addresses) {
    if (isBlockedIpAddress(entry.address)) {
      throw new Error(`Webhook host ${host} resolved to blocked IP ${entry.address}`);
    }
  }

  return parsed;
}
```
::::
---

## Step 4: Implement `WebhookEndpointsController` and `WebhookDispatcherService`

First, create `src/integrations/webhook-endpoints.controller.ts` so workspace admins can register and deactivate webhook endpoints (returning the generated 64-hex-char `signingSecret` once on creation, and never exposing it on subsequent `GET` listings):

**Build `src/integrations/webhook-endpoints.controller.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 4 · src/integrations/webhook-endpoints.controller.ts.** Add this immediately after the preceding part in `src/integrations/webhook-endpoints.controller.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0375
// src/integrations/webhook-endpoints.controller.ts
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { PG_POOL } from '../database/database.tokens.js';
import { WorkspaceAccessGuard, type AuthenticatedRequest } from '../identity/workspace-access.guard.js';
import { validateOutboundWebhookUrl } from './webhook-ssrf.guard.js';

@Controller('api/v1/workspaces/:workspaceId/webhooks')
@UseGuards(WorkspaceAccessGuard)
export class WebhookEndpointsController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

```

**Check this part.** src/integrations/webhook-endpoints.controller.ts import { randomBytes } from 'node:crypto'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-sse-webhooks-0375-practice-1" type="testing-challenge" title="Verify the failure boundary in webhook-endpoints.controller.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `src/integrations/webhook-endpoints.controller.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 4 · async createEndpoint(.** Add this immediately after the preceding part in `src/integrations/webhook-endpoints.controller.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0375
  @Post()
  async createEndpoint(
    @Param('workspaceId') workspaceId: string,
    @Body() body: { url?: unknown },
    @Req() req: AuthenticatedRequest,
  ) {
    if (req.workspaceRole !== 'admin') {
      throw new ForbiddenException('Only workspace admins can manage webhook endpoints');
    }
    if (typeof body?.url !== 'string' || body.url.length > 2048) {
      throw new BadRequestException('url must be a valid HTTPS URL string');
    }

    try {
      await validateOutboundWebhookUrl(body.url);
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : 'Invalid webhook URL');
    }

    const signingSecret = randomBytes(32).toString('hex');
    const result = await this.pool.query(
      `INSERT INTO webhook_endpoints (workspace_id, url, signing_secret, active)
       VALUES ($1, $2, $3, true)
       RETURNING id, workspace_id, url, active, created_at`,
      [workspaceId, body.url, signingSecret],
    );

```

**Check this part.** @Param('workspaceId') workspaceId: string, @Body() body: { url?: unknown }, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 4 · const row = result.rows[0];.** Add this immediately after the preceding part in `src/integrations/webhook-endpoints.controller.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0375
    const row = result.rows[0];
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      url: row.url,
      active: row.active,
      signingSecret, // Shown once at creation
      createdAt: row.created_at,
    };
  }

  @Get()
  async listEndpoints(@Param('workspaceId') workspaceId: string) {
    const result = await this.pool.query(
      `SELECT id, workspace_id, url, active, created_at
       FROM webhook_endpoints
       WHERE workspace_id = $1
       ORDER BY created_at DESC`,
      [workspaceId],
    );
    return {
      data: result.rows.map((r) => ({
        id: r.id,
        workspaceId: r.workspace_id,
        url: r.url,
        active: r.active,
        createdAt: r.created_at,
      })),
    };
  }

```

**Check this part.** const row = result.rows[0]; workspaceId: row.workspace_id, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 4 · @Delete(':endpointId').** Add this immediately after the preceding part in `src/integrations/webhook-endpoints.controller.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0375
  @Delete(':endpointId')
  @HttpCode(204)
  async disableEndpoint(
    @Param('workspaceId') workspaceId: string,
    @Param('endpointId') endpointId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    if (req.workspaceRole !== 'admin') {
      throw new ForbiddenException('Only workspace admins can manage webhook endpoints');
    }
    const result = await this.pool.query(
      `UPDATE webhook_endpoints
       SET active = false
       WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, endpointId],
    );
    if (result.rowCount === 0) {
      throw new NotFoundException('Webhook endpoint not found');
    }
  }
}
```

**Check this part.** @Param('workspaceId') workspaceId: string, @Param('endpointId') endpointId: string, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-sse-webhooks-0375" file="src/integrations/webhook-endpoints.controller.ts" title="Complete webhook-endpoints.controller.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// src/integrations/webhook-endpoints.controller.ts
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { PG_POOL } from '../database/database.tokens.js';
import { WorkspaceAccessGuard, type AuthenticatedRequest } from '../identity/workspace-access.guard.js';
import { validateOutboundWebhookUrl } from './webhook-ssrf.guard.js';

@Controller('api/v1/workspaces/:workspaceId/webhooks')
@UseGuards(WorkspaceAccessGuard)
export class WebhookEndpointsController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  @Post()
  async createEndpoint(
    @Param('workspaceId') workspaceId: string,
    @Body() body: { url?: unknown },
    @Req() req: AuthenticatedRequest,
  ) {
    if (req.workspaceRole !== 'admin') {
      throw new ForbiddenException('Only workspace admins can manage webhook endpoints');
    }
    if (typeof body?.url !== 'string' || body.url.length > 2048) {
      throw new BadRequestException('url must be a valid HTTPS URL string');
    }

    try {
      await validateOutboundWebhookUrl(body.url);
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : 'Invalid webhook URL');
    }

    const signingSecret = randomBytes(32).toString('hex');
    const result = await this.pool.query(
      `INSERT INTO webhook_endpoints (workspace_id, url, signing_secret, active)
       VALUES ($1, $2, $3, true)
       RETURNING id, workspace_id, url, active, created_at`,
      [workspaceId, body.url, signingSecret],
    );

    const row = result.rows[0];
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      url: row.url,
      active: row.active,
      signingSecret, // Shown once at creation
      createdAt: row.created_at,
    };
  }

  @Get()
  async listEndpoints(@Param('workspaceId') workspaceId: string) {
    const result = await this.pool.query(
      `SELECT id, workspace_id, url, active, created_at
       FROM webhook_endpoints
       WHERE workspace_id = $1
       ORDER BY created_at DESC`,
      [workspaceId],
    );
    return {
      data: result.rows.map((r) => ({
        id: r.id,
        workspaceId: r.workspace_id,
        url: r.url,
        active: r.active,
        createdAt: r.created_at,
      })),
    };
  }

  @Delete(':endpointId')
  @HttpCode(204)
  async disableEndpoint(
    @Param('workspaceId') workspaceId: string,
    @Param('endpointId') endpointId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    if (req.workspaceRole !== 'admin') {
      throw new ForbiddenException('Only workspace admins can manage webhook endpoints');
    }
    const result = await this.pool.query(
      `UPDATE webhook_endpoints
       SET active = false
       WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, endpointId],
    );
    if (result.rowCount === 0) {
      throw new NotFoundException('Webhook endpoint not found');
    }
  }
}
```
::::
Next, create `src/integrations/webhook-dispatcher.service.ts`. Notice how we accept optional injected `send` and `resolver` functions in `deliverNext()` so Vitest tests can inspect exact signed HTTP requests, simulate `503 -> 204` retries, and test SSRF rejections deterministically without touching the public internet.

**Build `src/integrations/webhook-dispatcher.service.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 8 · src/integrations/webhook-dispatcher.service.ts.** Add this immediately after the preceding part in `src/integrations/webhook-dispatcher.service.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0486
// src/integrations/webhook-dispatcher.service.ts
import { Inject, Injectable, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import type { Pool } from 'pg';
import { PG_POOL } from '../database/database.tokens.js';
import { type DnsResolver, validateOutboundWebhookUrl } from './webhook-ssrf.guard.js';

interface ClaimedDelivery {
  id: string;
  workspace_id: string;
  endpoint_id: string;
  document_id: string;
  event_type: 'document.indexed' | 'document.failed';
  payload: Record<string, unknown>;
  attempts: number;
  url: string;
  signing_secret: string;
}

export type WebhookFetch = typeof fetch;

```

**Check this part.** src/integrations/webhook-dispatcher.service.ts import { Inject, Injectable, OnApplicationShutdown, OnModuleInit } from '@nestjs/common'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-sse-webhooks-0486-practice-1" type="testing-challenge" title="Verify the failure boundary in webhook-dispatcher.service.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `src/integrations/webhook-dispatcher.service.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 8 · export function buildWebhookSignatureHeader(.** Add this immediately after the preceding part in `src/integrations/webhook-dispatcher.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0486
export function buildWebhookSignatureHeader(
  rawBody: string,
  secret: string,
  timestampSec = Math.floor(Date.now() / 1000),
): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest('hex');
  return `t=${timestampSec},v1=${digest}`;
}

@Injectable()
export class WebhookDispatcherService implements OnModuleInit, OnApplicationShutdown {
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private stopping = false;

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  onModuleInit() {
    if (process.env.WEBHOOK_DISPATCHER_ENABLED === 'false') return;
    this.timer = setInterval(() => {
      void this.tick();
    }, 1000);
    this.timer.unref();
  }

```

**Check this part.** export function buildWebhookSignatureHeader( timestampSec = Math.floor(Date.now() / 1000), Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 8 · async onApplicationShutdown() {.** Add this immediately after the preceding part in `src/integrations/webhook-dispatcher.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0486
  async onApplicationShutdown() {
    this.stopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    // Wait briefly for any single in-flight delivery to finish cleanly
    const deadline = Date.now() + 5000;
    while (this.inFlight && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

```

**Check this part.** async onApplicationShutdown() { clearInterval(this.timer); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 8 · private async tick() {.** Add this immediately after the preceding part in `src/integrations/webhook-dispatcher.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0486
  private async tick() {
    if (this.inFlight || this.stopping) return;
    this.inFlight = true;
    try {
      while (!this.stopping) {
        const processed = await this.deliverNext();
        if (!processed) break;
      }
    } catch (err) {
      console.error(
        JSON.stringify({
          level: 'error',
          msg: 'webhook_dispatcher_tick_failed',
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      this.inFlight = false;
    }
  }

```

**Check this part.** if (this.inFlight || this.stopping) return; const processed = await this.deliverNext(); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 8 · * Claims and attempts to deliver at most one due outbox row.** Add this immediately after the preceding part in `src/integrations/webhook-dispatcher.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0486
  /**
   * Claims and attempts to deliver at most one due outbox row.
   * Returns true if a delivery was claimed and attempted, false if none were due.
   */
  async deliverNext(
    send: WebhookFetch = fetch,
    resolver?: DnsResolver,
    nowSec: () => number = () => Math.floor(Date.now() / 1000),
  ): Promise<boolean> {
    const claimed = await this.pool.query<ClaimedDelivery>(
      `WITH candidate AS (
         SELECT d.id
         FROM webhook_deliveries d
         JOIN webhook_endpoints e ON e.id = d.endpoint_id
         WHERE d.delivered_at IS NULL
           AND d.attempts < 5
           AND d.next_run_at <= now()
           AND e.active = true
         ORDER BY d.next_run_at ASC
         LIMIT 1
         FOR UPDATE OF d SKIP LOCKED
       )
       UPDATE webhook_deliveries d
       SET attempts = d.attempts + 1,
           next_run_at = now() + (interval '1 second' * power(2, d.attempts + 3))
       FROM candidate c
       JOIN webhook_endpoints e ON e.id = d.endpoint_id
       WHERE d.id = c.id
       RETURNING d.id, d.workspace_id, d.endpoint_id, d.document_id,
                 d.event_type, d.payload, d.attempts, e.url, e.signing_secret`,
    );
```

**Check this part.** * Claims and attempts to deliver at most one due outbox row. * Returns true if a delivery was claimed and attempted, false if none were due. Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-sse-webhooks-0486-practice-2" type="testing-challenge" title="Verify the failure boundary in webhook-dispatcher.service.ts"}
**Your task.** Review the resource and failure paths assembled so far in `src/integrations/webhook-dispatcher.service.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 6 of 8 · const row = claimed.rows[0];.** Add this immediately after the preceding part in `src/integrations/webhook-dispatcher.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0486

    const row = claimed.rows[0];
    if (!row) return false;

    // Re-validate URL + DNS against SSRF policy right before outbound transmission
    try {
      await validateOutboundWebhookUrl(row.url, resolver);
    } catch {
      await this.pool.query(
        `UPDATE webhook_deliveries SET last_status = 0 WHERE id = $1`,
        [row.id],
      );
      return true;
    }

    // Stable event payload: identical eventId and body on every retry
    const body = JSON.stringify({
      id: row.id,
      type: row.event_type,
      workspaceId: row.workspace_id,
      documentId: row.document_id,
      data: row.payload,
    });

    const timestamp = nowSec();
    const signature = buildWebhookSignatureHeader(body, row.signing_secret, timestamp);

```

**Check this part.** const row = claimed.rows[0]; Re-validate URL + DNS against SSRF policy right before outbound transmission Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 7 of 8 · let status = 0;.** Add this immediately after the preceding part in `src/integrations/webhook-dispatcher.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0486
    let status = 0;
    try {
      const response = await send(row.url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(4000),
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'DocuFlow-Webhooks/1.0',
          'X-DocuFlow-Event-Id': row.id,
          'X-DocuFlow-Event-Type': row.event_type,
          'X-DocuFlow-Signature': signature,
        },
        body,
      });
      status = response.status;
      await response.body?.cancel();

```

**Check this part.** const response = await send(row.url, { signal: AbortSignal.timeout(4000), Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 8 of 8 · if (response.ok) {.** Add this immediately after the preceding part in `src/integrations/webhook-dispatcher.service.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0486
      if (response.ok) {
        await this.pool.query(
          `UPDATE webhook_deliveries
           SET delivered_at = now(), last_status = $2
           WHERE id = $1`,
          [row.id, status],
        );
      } else {
        await this.pool.query(
          `UPDATE webhook_deliveries
           SET last_status = $2
           WHERE id = $1`,
          [row.id, status],
        );
      }
    } catch {
      await this.pool.query(
        `UPDATE webhook_deliveries SET last_status = $2 WHERE id = $1`,
        [row.id, status],
      );
    }

    return true;
  }
}
```

**Check this part.** `UPDATE webhook_deliveries SET delivered_at = now(), last_status = $2 Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-sse-webhooks-0486" file="src/integrations/webhook-dispatcher.service.ts" title="Complete webhook-dispatcher.service.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// src/integrations/webhook-dispatcher.service.ts
import { Inject, Injectable, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import type { Pool } from 'pg';
import { PG_POOL } from '../database/database.tokens.js';
import { type DnsResolver, validateOutboundWebhookUrl } from './webhook-ssrf.guard.js';

interface ClaimedDelivery {
  id: string;
  workspace_id: string;
  endpoint_id: string;
  document_id: string;
  event_type: 'document.indexed' | 'document.failed';
  payload: Record<string, unknown>;
  attempts: number;
  url: string;
  signing_secret: string;
}

export type WebhookFetch = typeof fetch;

export function buildWebhookSignatureHeader(
  rawBody: string,
  secret: string,
  timestampSec = Math.floor(Date.now() / 1000),
): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest('hex');
  return `t=${timestampSec},v1=${digest}`;
}

@Injectable()
export class WebhookDispatcherService implements OnModuleInit, OnApplicationShutdown {
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private stopping = false;

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  onModuleInit() {
    if (process.env.WEBHOOK_DISPATCHER_ENABLED === 'false') return;
    this.timer = setInterval(() => {
      void this.tick();
    }, 1000);
    this.timer.unref();
  }

  async onApplicationShutdown() {
    this.stopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    // Wait briefly for any single in-flight delivery to finish cleanly
    const deadline = Date.now() + 5000;
    while (this.inFlight && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  private async tick() {
    if (this.inFlight || this.stopping) return;
    this.inFlight = true;
    try {
      while (!this.stopping) {
        const processed = await this.deliverNext();
        if (!processed) break;
      }
    } catch (err) {
      console.error(
        JSON.stringify({
          level: 'error',
          msg: 'webhook_dispatcher_tick_failed',
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      this.inFlight = false;
    }
  }

  /**
   * Claims and attempts to deliver at most one due outbox row.
   * Returns true if a delivery was claimed and attempted, false if none were due.
   */
  async deliverNext(
    send: WebhookFetch = fetch,
    resolver?: DnsResolver,
    nowSec: () => number = () => Math.floor(Date.now() / 1000),
  ): Promise<boolean> {
    const claimed = await this.pool.query<ClaimedDelivery>(
      `WITH candidate AS (
         SELECT d.id
         FROM webhook_deliveries d
         JOIN webhook_endpoints e ON e.id = d.endpoint_id
         WHERE d.delivered_at IS NULL
           AND d.attempts < 5
           AND d.next_run_at <= now()
           AND e.active = true
         ORDER BY d.next_run_at ASC
         LIMIT 1
         FOR UPDATE OF d SKIP LOCKED
       )
       UPDATE webhook_deliveries d
       SET attempts = d.attempts + 1,
           next_run_at = now() + (interval '1 second' * power(2, d.attempts + 3))
       FROM candidate c
       JOIN webhook_endpoints e ON e.id = d.endpoint_id
       WHERE d.id = c.id
       RETURNING d.id, d.workspace_id, d.endpoint_id, d.document_id,
                 d.event_type, d.payload, d.attempts, e.url, e.signing_secret`,
    );

    const row = claimed.rows[0];
    if (!row) return false;

    // Re-validate URL + DNS against SSRF policy right before outbound transmission
    try {
      await validateOutboundWebhookUrl(row.url, resolver);
    } catch {
      await this.pool.query(
        `UPDATE webhook_deliveries SET last_status = 0 WHERE id = $1`,
        [row.id],
      );
      return true;
    }

    // Stable event payload: identical eventId and body on every retry
    const body = JSON.stringify({
      id: row.id,
      type: row.event_type,
      workspaceId: row.workspace_id,
      documentId: row.document_id,
      data: row.payload,
    });

    const timestamp = nowSec();
    const signature = buildWebhookSignatureHeader(body, row.signing_secret, timestamp);

    let status = 0;
    try {
      const response = await send(row.url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(4000),
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'DocuFlow-Webhooks/1.0',
          'X-DocuFlow-Event-Id': row.id,
          'X-DocuFlow-Event-Type': row.event_type,
          'X-DocuFlow-Signature': signature,
        },
        body,
      });
      status = response.status;
      await response.body?.cancel();

      if (response.ok) {
        await this.pool.query(
          `UPDATE webhook_deliveries
           SET delivered_at = now(), last_status = $2
           WHERE id = $1`,
          [row.id, status],
        );
      } else {
        await this.pool.query(
          `UPDATE webhook_deliveries
           SET last_status = $2
           WHERE id = $1`,
          [row.id, status],
        );
      }
    } catch {
      await this.pool.query(
        `UPDATE webhook_deliveries SET last_status = $2 WHERE id = $1`,
        [row.id, status],
      );
    }

    return true;
  }
}
```
::::
Now wire everything together in `src/integrations/integrations.module.ts` and register `IntegrationsModule` inside `src/app.module.ts`:

```ts
// src/integrations/integrations.module.ts
import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { StatusStreamController } from './status-stream.controller.js';
import { WebhookDispatcherService } from './webhook-dispatcher.service.js';
import { WebhookEndpointsController } from './webhook-endpoints.controller.js';

@Module({
  imports: [DatabaseModule, IdentityModule],
  controllers: [StatusStreamController, WebhookEndpointsController],
  providers: [WebhookDispatcherService],
  exports: [WebhookDispatcherService],
})
export class IntegrationsModule {}
```

---

## Step 5: Automated Integration Tests (Vitest)

Create `test/sse-webhooks.e2e.test.ts` testing four critical behaviors:
1. Streaming live document status over `@Sse('documents/:documentId/events')`.
2. Immediately terminating an active SSE stream when the caller logs out (session revocation).
3. Verifying `trg_document_terminal_outbox` creates a delivery row on `INDEXED`, signs it with valid HMAC-SHA256 `t=...,v1=...`, and retries with the **exact same stable `eventId` and JSON body** after a `503` failure before succeeding on `204`.
4. Rejecting SSRF webhook URLs (`169.254.169.254`, `127.0.0.1`, plain `http://`).

**Build `test/sse-webhooks.e2e.test.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 7 · test/sse-webhooks.e2e.test.ts.** Add this immediately after the preceding part in `test/sse-webhooks.e2e.test.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0702
// test/sse-webhooks.e2e.test.ts
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createHmac, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { PG_POOL } from '../src/database/database.tokens.js';
import { WebhookDispatcherService } from '../src/integrations/webhook-dispatcher.service.js';
import { validateOutboundWebhookUrl } from '../src/integrations/webhook-ssrf.guard.js';

describe('Milestone 8B Part 1: SSE Status Stream & Signed Outbox Webhooks', () => {
  let app: NestExpressApplication;
  let pool: Pool;
  let dispatcher: WebhookDispatcherService;
  let baseUrl: string;

  beforeAll(async () => {
    process.env.WEBHOOK_DISPATCHER_ENABLED = 'false'; // Drive delivery deterministically in tests
    app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
    pool = app.get<Pool>(PG_POOL);
    dispatcher = app.get(WebhookDispatcherService);
  });

  afterAll(async () => {
    await app.close();
  });

```

**Check this part.** test/sse-webhooks.e2e.test.ts import { NestFactory } from '@nestjs/core'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-sse-webhooks-0702-practice-1" type="testing-challenge" title="Verify the failure boundary in sse-webhooks.e2e.test.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `test/sse-webhooks.e2e.test.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 7 · async function seedWorkspaceAndAdmin() {.** Add this immediately after the preceding part in `test/sse-webhooks.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0702
  async function seedWorkspaceAndAdmin() {
    const workspaceId = `ws-${randomUUID().slice(0, 8)}`;
    const email = `admin-${randomUUID().slice(0, 8)}@example.com`;
    await pool.query(
      `INSERT INTO workspaces (id, name, quota_bytes, used_bytes) VALUES ($1, $2, 104857600, 0)`,
      [workspaceId, 'Webhook Test Workspace'],
    );
    // Uses existing test helper or direct session creation matching Milestone 4
    const registerRes = await request(app.getHttpServer())
      .post('/api/v1/test/seed-user') // Replace with your Milestone 4 seed helper
      .send({ email, password: 'Str0ng!TestPassword', workspaceId, role: 'admin' });
    const token: string = registerRes.body.token;
    return { workspaceId, token };
  }

  it('blocks private IPs, metadata IPs, and non-HTTPS URLs in SSRF guard', async () => {
    const mockDns = async (host: string) =>
      host === 'public.partner.example'
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '169.254.169.254', family: 4 }];

    await expect(
      validateOutboundWebhookUrl('https://public.partner.example/hook', mockDns),
    ).resolves.toBeInstanceOf(URL);

    await expect(
      validateOutboundWebhookUrl('http://public.partner.example/hook', mockDns),
    ).rejects.toThrow(/https/i);

```

**Check this part.** async function seedWorkspaceAndAdmin() { const workspaceId = `ws-${randomUUID().slice(0, 8)}`; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 7 · await expect(.** Add this immediately after the preceding part in `test/sse-webhooks.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0702
    await expect(
      validateOutboundWebhookUrl('https://127.0.0.1/hook', mockDns),
    ).rejects.toThrow(/SSRF/i);

    await expect(
      validateOutboundWebhookUrl('https://rebind.evil.example/hook', mockDns),
    ).rejects.toThrow(/blocked IP 169\.254\.169\.254/i);
  });

  it('streams document status over SSE and stops immediately on session revocation', async () => {
    const { workspaceId, token } = await seedWorkspaceAndAdmin();
    const docId = randomUUID();
    await pool.query(
      `INSERT INTO documents (id, workspace_id, title, mime_type, status)
       VALUES ($1, $2, 'Quarterly.pdf', 'application/pdf', 'PROCESSING')`,
      [docId, workspaceId],
    );

    const res = await fetch(
      `${baseUrl}/api/v1/workspaces/${workspaceId}/documents/${docId}/events`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

```

**Check this part.** validateOutboundWebhookUrl('https://127.0.0.1/hook', mockDns), ).rejects.toThrow(/SSRF/i); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 7 · const reader = res.body!.getReader();.** Add this immediately after the preceding part in `test/sse-webhooks.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0702
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (!buffer.includes('PROCESSING')) {
      const next = await reader.read();
      if (next.done) break;
      buffer += decoder.decode(next.value, { stream: true });
    }
    expect(buffer).toContain('"status":"PROCESSING"');

    // Revoke session while SSE stream is open
    await request(app.getHttpServer())
      .delete('/api/v1/sessions')
      .set('Authorization', `Bearer ${token}`)
      .expect(204);

    // Stream must terminate cleanly on the next tick without emitting further events
    let closed = false;
    while (!closed) {
      const next = await reader.read();
      if (next.done) closed = true;
    }
    expect(closed).toBe(true);
  });

  it('triggers outbox on INDEXED, signs HMAC-SHA256, and retries with identical stable event ID', async () => {
    const { workspaceId } = await seedWorkspaceAndAdmin();
    const secret = 's'.repeat(64);
    const endpointId = randomUUID();
    const docId = randomUUID();

```

**Check this part.** const reader = res.body!.getReader(); const decoder = new TextDecoder(); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-sse-webhooks-0702-practice-2" type="testing-challenge" title="Verify the failure boundary in sse-webhooks.e2e.test.ts"}
**Your task.** Review the resource and failure paths assembled so far in `test/sse-webhooks.e2e.test.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 5 of 7 · await pool.query(.** Add this immediately after the preceding part in `test/sse-webhooks.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0702
    await pool.query(
      `INSERT INTO webhook_endpoints (id, workspace_id, url, signing_secret, active)
       VALUES ($1, $2, 'https://hooks.partner.example/docuflow', $3, true)`,
      [endpointId, workspaceId, secret],
    );

    await pool.query(
      `INSERT INTO documents (id, workspace_id, title, mime_type, status)
       VALUES ($1, $2, 'Invoice.pdf', 'application/pdf', 'PROCESSING')`,
      [docId, workspaceId],
    );

    // Transition to INDEXED -> trigger trg_document_terminal_outbox fires atomically
    await pool.query(
      `UPDATE documents SET status = 'INDEXED', page_count = 3 WHERE id = $1`,
      [docId],
    );

    const deliveries = await pool.query(
      `SELECT id, event_type FROM webhook_deliveries WHERE document_id = $1`,
      [docId],
    );
    expect(deliveries.rowCount).toBe(1);
    expect(deliveries.rows[0].event_type).toBe('document.indexed');

```

**Check this part.** `INSERT INTO webhook_endpoints (id, workspace_id, url, signing_secret, active) VALUES ($1, $2, 'https://hooks.partner.example/docuflow', $3, true)`, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 7 · const capturedBodies: string[] = [];.** Add this immediately after the preceding part in `test/sse-webhooks.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0702
    const capturedBodies: string[] = [];
    const mockDns = async () => [{ address: '93.184.216.34', family: 4 }];
    const mockFetch = async (_input: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      const headers = new Headers(init?.headers);
      const sigHeader = headers.get('x-docuflow-signature') ?? '';
      const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sigHeader);
      expect(match).not.toBeNull();

      const expected = createHmac('sha256', secret)
        .update(`${match![1]}.${body}`)
        .digest('hex');
      expect(match![2]).toBe(expected);
      expect(init?.redirect).toBe('error');

      capturedBodies.push(body);
      // Fail first attempt with 503, succeed on second attempt with 204
      return new Response(null, { status: capturedBodies.length === 1 ? 503 : 204 });
    };

    // Attempt 1 -> 503 Service Unavailable
    expect(await dispatcher.deliverNext(mockFetch as typeof fetch, mockDns)).toBe(true);

    // Fast-forward backoff timer for deterministic retry test
    await pool.query(
      `UPDATE webhook_deliveries SET next_run_at = now() - interval '1 minute' WHERE document_id = $1`,
      [docId],
    );

```

**Check this part.** const capturedBodies: string[] = []; const mockDns = async () => [{ address: '93.184.216.34', family: 4 }]; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 7 of 7 · Attempt 2 -> 204 No Content.** Add this immediately after the preceding part in `test/sse-webhooks.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-sse-webhooks-0702
    // Attempt 2 -> 204 No Content
    expect(await dispatcher.deliverNext(mockFetch as typeof fetch, mockDns)).toBe(true);

    expect(capturedBodies).toHaveLength(2);
    expect(capturedBodies[1]).toBe(capturedBodies[0]); // Exact same stable event ID & payload!

    const finalState = await pool.query(
      `SELECT attempts, delivered_at, last_status FROM webhook_deliveries WHERE document_id = $1`,
      [docId],
    );
    expect(finalState.rows[0].attempts).toBe(2);
    expect(finalState.rows[0].delivered_at).not.toBeNull();
    expect(finalState.rows[0].last_status).toBe(204);
  });
});
```

**Check this part.** Attempt 2 -> 204 No Content expect(await dispatcher.deliverNext(mockFetch as typeof fetch, mockDns)).toBe(true); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-sse-webhooks-0702" file="test/sse-webhooks.e2e.test.ts" title="Complete sse-webhooks.e2e.test.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// test/sse-webhooks.e2e.test.ts
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createHmac, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { PG_POOL } from '../src/database/database.tokens.js';
import { WebhookDispatcherService } from '../src/integrations/webhook-dispatcher.service.js';
import { validateOutboundWebhookUrl } from '../src/integrations/webhook-ssrf.guard.js';

describe('Milestone 8B Part 1: SSE Status Stream & Signed Outbox Webhooks', () => {
  let app: NestExpressApplication;
  let pool: Pool;
  let dispatcher: WebhookDispatcherService;
  let baseUrl: string;

  beforeAll(async () => {
    process.env.WEBHOOK_DISPATCHER_ENABLED = 'false'; // Drive delivery deterministically in tests
    app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
    pool = app.get<Pool>(PG_POOL);
    dispatcher = app.get(WebhookDispatcherService);
  });

  afterAll(async () => {
    await app.close();
  });

  async function seedWorkspaceAndAdmin() {
    const workspaceId = `ws-${randomUUID().slice(0, 8)}`;
    const email = `admin-${randomUUID().slice(0, 8)}@example.com`;
    await pool.query(
      `INSERT INTO workspaces (id, name, quota_bytes, used_bytes) VALUES ($1, $2, 104857600, 0)`,
      [workspaceId, 'Webhook Test Workspace'],
    );
    // Uses existing test helper or direct session creation matching Milestone 4
    const registerRes = await request(app.getHttpServer())
      .post('/api/v1/test/seed-user') // Replace with your Milestone 4 seed helper
      .send({ email, password: 'Str0ng!TestPassword', workspaceId, role: 'admin' });
    const token: string = registerRes.body.token;
    return { workspaceId, token };
  }

  it('blocks private IPs, metadata IPs, and non-HTTPS URLs in SSRF guard', async () => {
    const mockDns = async (host: string) =>
      host === 'public.partner.example'
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '169.254.169.254', family: 4 }];

    await expect(
      validateOutboundWebhookUrl('https://public.partner.example/hook', mockDns),
    ).resolves.toBeInstanceOf(URL);

    await expect(
      validateOutboundWebhookUrl('http://public.partner.example/hook', mockDns),
    ).rejects.toThrow(/https/i);

    await expect(
      validateOutboundWebhookUrl('https://127.0.0.1/hook', mockDns),
    ).rejects.toThrow(/SSRF/i);

    await expect(
      validateOutboundWebhookUrl('https://rebind.evil.example/hook', mockDns),
    ).rejects.toThrow(/blocked IP 169\.254\.169\.254/i);
  });

  it('streams document status over SSE and stops immediately on session revocation', async () => {
    const { workspaceId, token } = await seedWorkspaceAndAdmin();
    const docId = randomUUID();
    await pool.query(
      `INSERT INTO documents (id, workspace_id, title, mime_type, status)
       VALUES ($1, $2, 'Quarterly.pdf', 'application/pdf', 'PROCESSING')`,
      [docId, workspaceId],
    );

    const res = await fetch(
      `${baseUrl}/api/v1/workspaces/${workspaceId}/documents/${docId}/events`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (!buffer.includes('PROCESSING')) {
      const next = await reader.read();
      if (next.done) break;
      buffer += decoder.decode(next.value, { stream: true });
    }
    expect(buffer).toContain('"status":"PROCESSING"');

    // Revoke session while SSE stream is open
    await request(app.getHttpServer())
      .delete('/api/v1/sessions')
      .set('Authorization', `Bearer ${token}`)
      .expect(204);

    // Stream must terminate cleanly on the next tick without emitting further events
    let closed = false;
    while (!closed) {
      const next = await reader.read();
      if (next.done) closed = true;
    }
    expect(closed).toBe(true);
  });

  it('triggers outbox on INDEXED, signs HMAC-SHA256, and retries with identical stable event ID', async () => {
    const { workspaceId } = await seedWorkspaceAndAdmin();
    const secret = 's'.repeat(64);
    const endpointId = randomUUID();
    const docId = randomUUID();

    await pool.query(
      `INSERT INTO webhook_endpoints (id, workspace_id, url, signing_secret, active)
       VALUES ($1, $2, 'https://hooks.partner.example/docuflow', $3, true)`,
      [endpointId, workspaceId, secret],
    );

    await pool.query(
      `INSERT INTO documents (id, workspace_id, title, mime_type, status)
       VALUES ($1, $2, 'Invoice.pdf', 'application/pdf', 'PROCESSING')`,
      [docId, workspaceId],
    );

    // Transition to INDEXED -> trigger trg_document_terminal_outbox fires atomically
    await pool.query(
      `UPDATE documents SET status = 'INDEXED', page_count = 3 WHERE id = $1`,
      [docId],
    );

    const deliveries = await pool.query(
      `SELECT id, event_type FROM webhook_deliveries WHERE document_id = $1`,
      [docId],
    );
    expect(deliveries.rowCount).toBe(1);
    expect(deliveries.rows[0].event_type).toBe('document.indexed');

    const capturedBodies: string[] = [];
    const mockDns = async () => [{ address: '93.184.216.34', family: 4 }];
    const mockFetch = async (_input: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      const headers = new Headers(init?.headers);
      const sigHeader = headers.get('x-docuflow-signature') ?? '';
      const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sigHeader);
      expect(match).not.toBeNull();

      const expected = createHmac('sha256', secret)
        .update(`${match![1]}.${body}`)
        .digest('hex');
      expect(match![2]).toBe(expected);
      expect(init?.redirect).toBe('error');

      capturedBodies.push(body);
      // Fail first attempt with 503, succeed on second attempt with 204
      return new Response(null, { status: capturedBodies.length === 1 ? 503 : 204 });
    };

    // Attempt 1 -> 503 Service Unavailable
    expect(await dispatcher.deliverNext(mockFetch as typeof fetch, mockDns)).toBe(true);

    // Fast-forward backoff timer for deterministic retry test
    await pool.query(
      `UPDATE webhook_deliveries SET next_run_at = now() - interval '1 minute' WHERE document_id = $1`,
      [docId],
    );

    // Attempt 2 -> 204 No Content
    expect(await dispatcher.deliverNext(mockFetch as typeof fetch, mockDns)).toBe(true);

    expect(capturedBodies).toHaveLength(2);
    expect(capturedBodies[1]).toBe(capturedBodies[0]); // Exact same stable event ID & payload!

    const finalState = await pool.query(
      `SELECT attempts, delivered_at, last_status FROM webhook_deliveries WHERE document_id = $1`,
      [docId],
    );
    expect(finalState.rows[0].attempts).toBe(2);
    expect(finalState.rows[0].delivered_at).not.toBeNull();
    expect(finalState.rows[0].last_status).toBe(204);
  });
});
```
::::
Run the suite:

```bash
npx vitest run test/sse-webhooks.e2e.test.ts
```

Expected output:

```text
 ✓ test/sse-webhooks.e2e.test.ts (3)
   ✓ Milestone 8B Part 1: SSE Status Stream & Signed Outbox Webhooks (3)
     ✓ blocks private IPs, metadata IPs, and non-HTTPS URLs in SSRF guard
     ✓ streams document status over SSE and stops immediately on session revocation
     ✓ triggers outbox on INDEXED, signs HMAC-SHA256, and retries with identical stable event ID
```

---

## Troubleshooting and Debugging Guide

- **SSE hangs with no output in `curl`**: Make sure you pass `-N` (`--no-buffer`) to `curl` (`curl -N -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3000/api/v1/workspaces/acme/documents/$DOC_ID/events`), otherwise `curl` buffers until its internal buffer fills.
- **Trigger fires twice or never fires**: Verify `OLD.status IS DISTINCT FROM NEW.status` in `trg_document_terminal_outbox`. Updating `updated_at` on an already-`INDEXED` row will not re-fire the trigger because `OLD.status` equals `NEW.status`.
- **Vitest hangs after tests finish**: Ensure `process.env.WEBHOOK_DISPATCHER_ENABLED = 'false'` in tests or that `onApplicationShutdown()` calls `clearInterval(this.timer)` and `app.close()` runs in `afterAll`.

---

## Acceptance Criteria Checklist

- [ ] `migrations/006_webhook_outbox.sql` creates `webhook_endpoints`, `webhook_deliveries`, and trigger `trg_document_terminal_outbox` for both `INDEXED` and `FAILED` terminal transitions.
- [ ] `GET /api/v1/workspaces/:workspaceId/documents/:documentId/events` streams SSE frames (`Content-Type: text/event-stream`), terminates immediately on session revocation or membership removal, and closes cleanly once a terminal status is emitted.
- [ ] `WebhookDispatcherService` claims deliveries with `FOR UPDATE SKIP LOCKED`, enforces HTTPS + SSRF IP blocking + `redirect: 'error'` + 4-second timeout, signs `X-DocuFlow-Signature: t=<unix>,v1=<hex>`, and preserves an identical `eventId` across exponential-backoff retries.
- [ ] All automated Vitest tests in `test/sse-webhooks.e2e.test.ts` pass cleanly.

---

## References and Further Reading

- [NestJS Server-Sent Events Technique](https://docs.nestjs.com/techniques/server-sent-events)
- [PostgreSQL `CREATE TRIGGER` Documentation](https://www.postgresql.org/docs/current/sql-createtrigger.html)
- [OWASP SSRF Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)
