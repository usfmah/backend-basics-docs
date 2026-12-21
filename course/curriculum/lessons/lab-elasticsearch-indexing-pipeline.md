## Where We Stand and Why This Standalone Lab Exists

In [DocuFlow Milestone 7: Tenant-Scoped Full-Text Search and GIN Indexes](/lesson/docuflow-postgres-search) and [DocuFlow Milestone 7: Redis Caching, Invalidation, and Fail-Open Degradation](/lesson/docuflow-redis-caching), you built fast, ACID-consistent full-text search directly inside PostgreSQL.

Now it is time to experience the **other side of the architectural trade-off** hands-on. In this standalone lab (`labs/elasticsearch-sync/`), you will build a complete **PostgreSQL -> Outbox -> Elasticsearch** indexing and search pipeline from scratch—completely independent of DocuFlow's main repository so you never bloat DocuFlow's runtime footprint while still gaining real production fluency with Elasticsearch:

- Run a local single-node **Elasticsearch 8** container alongside PostgreSQL via Docker Compose.
- Define an **explicit strict index mapping** (`workspaceId` as `keyword`, `status` as `keyword`, `title` and `extractedText` analyzed with `english`, `updatedAt` as `date`).
- Create a PostgreSQL **`search_sync_outbox`** table + trigger capturing document `UPSERT` and `DELETE` events transactionally.
- Implement an **idempotent Outbox Sync Worker** that leases events with `FOR UPDATE SKIP LOCKED`, bulk-indexes/deletes documents in Elasticsearch using `_id = documentId` and `external_gte` versioning, and handles crashes and out-of-order deliveries cleanly.
- Implement a **tenant-filtered BM25 Search Client** featuring `title^3` field boosting, `fuzziness: "AUTO"` typo tolerance, highlighted fragments, and live aggregations.
- Document concrete, measured trade-offs comparing this pipeline directly against DocuFlow's PostgreSQL FTS.

---

## Conceptual Prerequisites and Architecture

Before running this lab, review:

- [PostgreSQL Full-Text Search vs Elasticsearch and Indexing Pipelines](/lesson/postgres-fts-vs-elasticsearch)
- [PostgreSQL Job Queues, Leases, Fencing, and Transactional Outbox](/lesson/postgres-queues-transactional-outbox)
- [DocuFlow Milestone 7: Tenant-Scoped Full-Text Search and GIN Indexes](/lesson/docuflow-postgres-search)

```mermaid
flowchart LR
    App["Document Write / Ingestion TX"] -->|"1 Atomic TX: UPDATE documents + Trigger INSERT"| PG["PostgreSQL (documents + search_sync_outbox)"]
    PG -->|"2. Poll batch FOR UPDATE SKIP LOCKED"| Worker["Outbox Sync Worker (src/sync-worker.ts)"]
    Worker -->|"3. Fetch latest row + _bulk upsert/delete (_id = docId)"| ES["Elasticsearch 8 (docuflow_documents_v1)"]
    Search["Search Client (src/search-client.ts)"] -->|"4. bool.filter(workspaceId, status) + multi_match BM25 + fuzziness + highlight + aggs"| ES
```

### Lab Directory Structure

Create a sibling directory `labs/elasticsearch-sync/` outside `docuflow/`:

```text
labs/elasticsearch-sync/
├── compose.yaml                   (Elasticsearch 8.17 + PostgreSQL 17 isolated lab stack)
├── package.json                   (ESM + TypeScript + @elastic/elasticsearch + pg + vitest)
├── tsconfig.json                  (NodeNext strict TypeScript)
├── sql/
│   └── schema.sql                 (documents + search_sync_outbox + trigger)
├── src/
│   ├── config.ts                  (env defaults for PG and ES)
│   ├── index-mapping.ts           (explicit strict ES mapping + idempotent index bootstrap)
│   ├── sync-worker.ts             (SKIP LOCKED outbox poller + idempotent _bulk writer)
│   ├── search-client.ts           (tenant-filtered BM25, fuzzy, highlight, and aggregations)
│   └── demo.ts                    (end-to-end runnable CLI walkthrough)
└── test/
    └── sync-and-search.test.ts    (Vitest integration tests: sync, typo tolerance, isolation, delete)
```

---

## Step 1: Bootstrap the Lab Workspace and Docker Stack

Create `labs/elasticsearch-sync/compose.yaml`:

```yaml
# labs/elasticsearch-sync/compose.yaml
services:
  postgres:
    image: postgres:17-alpine
    environment:
      POSTGRES_DB: es_lab
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: localonly
    ports:
      - "127.0.0.1:56439:5432"
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres -d es_lab"]
      interval: 5s
      timeout: 3s
      retries: 10

  elasticsearch:
    image: docker.elastic.co/elasticsearch/elasticsearch:8.17.0
    environment:
      - discovery.type=single-node
      - xpack.security.enabled=false
      - xpack.security.http.ssl.enabled=false
      - ES_JAVA_OPTS=-Xms512m -Xmx512m
    ports:
      - "127.0.0.1:59200:9200"
    healthcheck:
      test: ["CMD-SHELL", "curl -fsS http://127.0.0.1:9200/_cluster/health || exit 1"]
      interval: 10s
      timeout: 5s
      retries: 15
```

Notice we bind both ports strictly to `127.0.0.1` (`56439` and `59200`) and cap the JVM heap to `512m` so Elasticsearch runs smoothly on a developer laptop.

Create `labs/elasticsearch-sync/package.json`:

```json
{
  "name": "lab-elasticsearch-sync",
  "version": "1.0.0",
  "type": "module",
  "scripts": {
    "demo": "tsx src/demo.ts",
    "test": "vitest run",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "@elastic/elasticsearch": "^8.17.0",
    "pg": "^8.13.0"
  },
  "devDependencies": {
    "@types/node": "^22.0.0",
    "@types/pg": "^8.11.10",
    "tsx": "^4.19.0",
    "typescript": "^5.7.0",
    "vitest": "^3.0.0"
  }
}
```

Create `labs/elasticsearch-sync/tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "noEmit": true
  },
  "include": ["src", "test"]
}
```

Start the lab stack and install dependencies:

```bash
cd labs/elasticsearch-sync
docker compose up -d
npm install
```

Wait until Elasticsearch responds healthy:

```bash
curl -s http://127.0.0.1:59200/_cluster/health | head -c 200
# Expected: {"cluster_name":"docker-cluster","status":"green",...}
```

---

## Step 2: Create the PostgreSQL Schema and Outbox Trigger

Create `labs/elasticsearch-sync/sql/schema.sql`:

**Build `labs/elasticsearch-sync/package.json` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 2 · labs/elasticsearch-sync/sql/schema.sql.** Add this immediately after the preceding part in `labs/elasticsearch-sync/package.json`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```sql part=guided-lab-elasticsearch-indexing-pipeline-0158
-- labs/elasticsearch-sync/sql/schema.sql
CREATE TABLE IF NOT EXISTS documents (
  id uuid PRIMARY KEY,
  workspace_id text NOT NULL,
  title text NOT NULL,
  mime_type text NOT NULL,
  status text NOT NULL CHECK (status IN ('PENDING_UPLOAD', 'QUEUED', 'PROCESSING', 'INDEXED', 'FAILED')),
  extracted_text text,
  version bigint NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS search_sync_outbox (
  id bigserial PRIMARY KEY,
  document_id uuid NOT NULL,
  workspace_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('UPSERT', 'DELETE')),
  doc_version bigint NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_search_outbox_pending
  ON search_sync_outbox (available_at, id)
  WHERE processed_at IS NULL;

```

**Check this part.** labs/elasticsearch-sync/sql/schema.sql CREATE TABLE IF NOT EXISTS documents ( Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-lab-elasticsearch-indexing-pipeline-0158-practice-1" type="testing-challenge" title="Verify the failure boundary in package.json"}
**Your task.** Trace one success and one failure through the unit you just added to `labs/elasticsearch-sync/package.json`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 2 · CREATE OR REPLACE FUNCTION enqueue_search_sync().** Add this immediately after the preceding part in `labs/elasticsearch-sync/package.json`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```sql part=guided-lab-elasticsearch-indexing-pipeline-0158
CREATE OR REPLACE FUNCTION enqueue_search_sync()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO search_sync_outbox (document_id, workspace_id, action, doc_version)
    VALUES (OLD.id, OLD.workspace_id, 'DELETE', OLD.version + 1);
    RETURN OLD;
  END IF;

  IF NEW.status = 'INDEXED' THEN
    INSERT INTO search_sync_outbox (document_id, workspace_id, action, doc_version)
    VALUES (NEW.id, NEW.workspace_id, 'UPSERT', NEW.version);
  ELSIF TG_OP = 'UPDATE' AND OLD.status = 'INDEXED' AND NEW.status <> 'INDEXED' THEN
    -- Document left INDEXED state (e.g. re-queued or failed): remove from search index!
    INSERT INTO search_sync_outbox (document_id, workspace_id, action, doc_version)
    VALUES (NEW.id, NEW.workspace_id, 'DELETE', NEW.version);
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_documents_search_sync ON documents;
CREATE TRIGGER trg_documents_search_sync
AFTER INSERT OR UPDATE OR DELETE ON documents
FOR EACH ROW
EXECUTE FUNCTION enqueue_search_sync();
```

**Check this part.** CREATE OR REPLACE FUNCTION enqueue_search_sync() INSERT INTO search_sync_outbox (document_id, workspace_id, action, doc_version) Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-lab-elasticsearch-indexing-pipeline-0158" file="labs/elasticsearch-sync/package.json" title="Complete package.json reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```sql
-- labs/elasticsearch-sync/sql/schema.sql
CREATE TABLE IF NOT EXISTS documents (
  id uuid PRIMARY KEY,
  workspace_id text NOT NULL,
  title text NOT NULL,
  mime_type text NOT NULL,
  status text NOT NULL CHECK (status IN ('PENDING_UPLOAD', 'QUEUED', 'PROCESSING', 'INDEXED', 'FAILED')),
  extracted_text text,
  version bigint NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS search_sync_outbox (
  id bigserial PRIMARY KEY,
  document_id uuid NOT NULL,
  workspace_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('UPSERT', 'DELETE')),
  doc_version bigint NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_search_outbox_pending
  ON search_sync_outbox (available_at, id)
  WHERE processed_at IS NULL;

CREATE OR REPLACE FUNCTION enqueue_search_sync()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO search_sync_outbox (document_id, workspace_id, action, doc_version)
    VALUES (OLD.id, OLD.workspace_id, 'DELETE', OLD.version + 1);
    RETURN OLD;
  END IF;

  IF NEW.status = 'INDEXED' THEN
    INSERT INTO search_sync_outbox (document_id, workspace_id, action, doc_version)
    VALUES (NEW.id, NEW.workspace_id, 'UPSERT', NEW.version);
  ELSIF TG_OP = 'UPDATE' AND OLD.status = 'INDEXED' AND NEW.status <> 'INDEXED' THEN
    -- Document left INDEXED state (e.g. re-queued or failed): remove from search index!
    INSERT INTO search_sync_outbox (document_id, workspace_id, action, doc_version)
    VALUES (NEW.id, NEW.workspace_id, 'DELETE', NEW.version);
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_documents_search_sync ON documents;
CREATE TRIGGER trg_documents_search_sync
AFTER INSERT OR UPDATE OR DELETE ON documents
FOR EACH ROW
EXECUTE FUNCTION enqueue_search_sync();
```
::::
Notice how clean this trigger is:
- Whenever a document becomes `INDEXED` (or is updated while `INDEXED`), an `UPSERT` event is written atomically inside the same PostgreSQL transaction.
- Whenever an `INDEXED` document is deleted—or transitions out of `INDEXED`—a `DELETE` event is written atomically so stale or deleted records never linger as ghosts in Elasticsearch!

Apply the schema:

```bash
psql "postgres://postgres:localonly@127.0.0.1:56439/es_lab" -f sql/schema.sql
```

---

## Step 3: Define the Explicit Elasticsearch Mapping

Never rely on Elasticsearch's dynamic mapping in production: if a UUID or `workspaceId` gets dynamically mapped as analyzed `text`, exact tenant filters break silently and waste RAM building unnecessary inverted indexes!

Create `labs/elasticsearch-sync/src/config.ts`:

```ts
// labs/elasticsearch-sync/src/config.ts
export const LAB_CONFIG = {
  postgresUrl: process.env.LAB_PG_URL ?? 'postgres://postgres:localonly@127.0.0.1:56439/es_lab',
  elasticsearchUrl: process.env.LAB_ES_URL ?? 'http://127.0.0.1:59200',
  indexName: process.env.LAB_ES_INDEX ?? 'docuflow_documents_v1',
};
```

Create `labs/elasticsearch-sync/src/index-mapping.ts`:

```ts
// labs/elasticsearch-sync/src/index-mapping.ts
import type { Client } from '@elastic/elasticsearch';

export async function ensureDocumentsIndex(
  es: Client,
  indexName: string,
): Promise<void> {
  const exists = await es.indices.exists({ index: indexName });
  if (exists) return;

  await es.indices.create({
    index: indexName,
    settings: {
      number_of_shards: 1,
      number_of_replicas: 0, // Single-node local lab; use >= 1 replica in production
      refresh_interval: '1s',
    },
    mappings: {
      dynamic: 'strict', // Reject unexpected fields instead of silently mutating schema
      properties: {
        workspaceId: { type: 'keyword' },
        status: { type: 'keyword' },
        mimeType: { type: 'keyword' },
        title: {
          type: 'text',
          analyzer: 'english',
          fields: {
            raw: { type: 'keyword', ignore_above: 256 },
          },
        },
        extractedText: {
          type: 'text',
          analyzer: 'english',
        },
        updatedAt: { type: 'date' },
      },
    },
  });
}
```

Why `dynamic: 'strict'`? If a future developer accidentally pushes a nested arbitrary metadata blob into Elasticsearch, strict mapping fails loudly in staging rather than causing a **mapping explosion** (thousands of unwanted fields crashing cluster metadata).

---

## Step 4: Implement the Idempotent Outbox Sync Worker

Create `labs/elasticsearch-sync/src/sync-worker.ts`:

**Build `labs/elasticsearch-sync/src/index-mapping.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 6 · labs/elasticsearch-sync/src/sync-worker.ts.** Add this immediately after the preceding part in `labs/elasticsearch-sync/src/index-mapping.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-elasticsearch-indexing-pipeline-0298
// labs/elasticsearch-sync/src/sync-worker.ts
import type { Client } from '@elastic/elasticsearch';
import type { Pool } from 'pg';

interface OutboxRow {
  id: string;
  document_id: string;
  workspace_id: string;
  action: 'UPSERT' | 'DELETE';
  doc_version: string;
}

interface DocumentRow {
  id: string;
  workspace_id: string;
  title: string;
  mime_type: string;
  status: string;
  extracted_text: string | null;
  version: string;
  updated_at: Date;
}

export interface SyncBatchSummary {
  claimed: number;
  succeeded: number;
  failed: number;
}

```

**Check this part.** labs/elasticsearch-sync/src/sync-worker.ts import type { Client } from '@elastic/elasticsearch'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-lab-elasticsearch-indexing-pipeline-0298-practice-1" type="testing-challenge" title="Verify the failure boundary in index-mapping.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `labs/elasticsearch-sync/src/index-mapping.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 6 · export async function processOutboxBatch(params: {.** Add this immediately after the preceding part in `labs/elasticsearch-sync/src/index-mapping.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-elasticsearch-indexing-pipeline-0298
export async function processOutboxBatch(params: {
  pool: Pool;
  es: Client;
  indexName: string;
  batchSize?: number;
  refresh?: 'wait_for' | false;
}): Promise<SyncBatchSummary> {
  const { pool, es, indexName, batchSize = 50, refresh = false } = params;
  const pgClient = await pool.connect();

  try {
    await pgClient.query('BEGIN');

    // Lease a batch of pending outbox events safely across concurrent workers
    const claimedRes = await pgClient.query<OutboxRow>(
      `SELECT id, document_id, workspace_id, action, doc_version
       FROM search_sync_outbox
       WHERE processed_at IS NULL
         AND available_at <= now()
         AND attempts < 5
       ORDER BY id ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );

    if (claimedRes.rows.length === 0) {
      await pgClient.query('COMMIT');
      return { claimed: 0, succeeded: 0, failed: 0 };
    }

```

**Check this part.** export async function processOutboxBatch(params: { refresh?: 'wait_for' | false; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 6 · Load current authoritative rows from PostgreSQL for all claimed document IDs.** Add this immediately after the preceding part in `labs/elasticsearch-sync/src/index-mapping.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-elasticsearch-indexing-pipeline-0298
    // Load current authoritative rows from PostgreSQL for all claimed document IDs
    const docIds = [...new Set(claimedRes.rows.map((r) => r.document_id))];
    const docsRes = await pgClient.query<DocumentRow>(
      `SELECT id, workspace_id, title, mime_type, status, extracted_text, version, updated_at
       FROM documents
       WHERE id = ANY($1::uuid[])`,
      [docIds],
    );
    const docsById = new Map(docsRes.rows.map((d) => [d.id, d]));

    // Build Elasticsearch _bulk operations
    const operations: Record<string, unknown>[] = [];
    for (const event of claimedRes.rows) {
      const currentDoc = docsById.get(event.document_id);
      const eventVersion = Number(event.doc_version);

```

**Check this part.** Load current authoritative rows from PostgreSQL for all claimed document IDs const docIds = [...new Set(claimedRes.rows.map((r) => r.document_id))]; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 6 · if (event.action === 'DELETE' || !currentDoc || currentDoc.status !== 'INDEXED') {.** Add this immediately after the preceding part in `labs/elasticsearch-sync/src/index-mapping.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-elasticsearch-indexing-pipeline-0298
      if (event.action === 'DELETE' || !currentDoc || currentDoc.status !== 'INDEXED') {
        operations.push({
          delete: {
            _index: indexName,
            _id: event.document_id,
            version: eventVersion,
            version_type: 'external_gte',
          },
        });
      } else {
        operations.push(
          {
            index: {
              _index: indexName,
              _id: currentDoc.id,
              version: Number(currentDoc.version),
              version_type: 'external_gte',
            },
          },
          {
            workspaceId: currentDoc.workspace_id,
            status: currentDoc.status,
            mimeType: currentDoc.mime_type,
            title: currentDoc.title,
            extractedText: currentDoc.extracted_text ?? '',
            updatedAt: currentDoc.updated_at.toISOString(),
          },
        );
      }
    }

```

**Check this part.** if (event.action === 'DELETE' || !currentDoc || currentDoc.status !== 'INDEXED') { version_type: 'external_gte', Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-lab-elasticsearch-indexing-pipeline-0298-practice-2" type="testing-challenge" title="Verify the failure boundary in index-mapping.ts"}
**Your task.** Review the resource and failure paths assembled so far in `labs/elasticsearch-sync/src/index-mapping.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 5 of 6 · const bulkRes = await es.bulk({.** Add this immediately after the preceding part in `labs/elasticsearch-sync/src/index-mapping.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-elasticsearch-indexing-pipeline-0298
    const bulkRes = await es.bulk({
      operations,
      refresh,
    });

    let succeeded = 0;
    let failed = 0;

    for (let i = 0; i < claimedRes.rows.length; i++) {
      const event = claimedRes.rows[i];
      const item = bulkRes.items[i];
      const opResult = item.index ?? item.delete;
      const status = opResult?.status ?? 500;

      // 200/201 = indexed/deleted; 404 on delete = already absent (idempotent!);
      // 409 = newer version already indexed in ES (safe to acknowledge!)
      const isOk =
        status === 200 ||
        status === 201 ||
        (event.action === 'DELETE' && status === 404) ||
        status === 409;

```

**Check this part.** const bulkRes = await es.bulk({ for (let i = 0; i < claimedRes.rows.length; i++) { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 6 · await pgClient.query(.** Add this immediately after the preceding part in `labs/elasticsearch-sync/src/index-mapping.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-elasticsearch-indexing-pipeline-0298
      if (isOk) {
        succeeded++;
        await pgClient.query(
          `UPDATE search_sync_outbox
           SET processed_at = now(), last_error = NULL
           WHERE id = $1`,
          [event.id],
        );
      } else {
        failed++;
        const errMsg = JSON.stringify(opResult?.error ?? { status });
        await pgClient.query(
          `UPDATE search_sync_outbox
           SET attempts = attempts + 1,
               available_at = now() + (interval '1 second' * power(2, attempts + 1)),
               last_error = $2
           WHERE id = $1`,
          [event.id, errMsg],
        );
      }
    }

    await pgClient.query('COMMIT');
    return { claimed: claimedRes.rows.length, succeeded, failed };
  } catch (err) {
    await pgClient.query('ROLLBACK');
    throw err;
  } finally {
    pgClient.release();
  }
}
```

**Check this part.** `UPDATE search_sync_outbox SET processed_at = now(), last_error = NULL Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-lab-elasticsearch-indexing-pipeline-0298" file="labs/elasticsearch-sync/src/index-mapping.ts" title="Complete index-mapping.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// labs/elasticsearch-sync/src/sync-worker.ts
import type { Client } from '@elastic/elasticsearch';
import type { Pool } from 'pg';

interface OutboxRow {
  id: string;
  document_id: string;
  workspace_id: string;
  action: 'UPSERT' | 'DELETE';
  doc_version: string;
}

interface DocumentRow {
  id: string;
  workspace_id: string;
  title: string;
  mime_type: string;
  status: string;
  extracted_text: string | null;
  version: string;
  updated_at: Date;
}

export interface SyncBatchSummary {
  claimed: number;
  succeeded: number;
  failed: number;
}

export async function processOutboxBatch(params: {
  pool: Pool;
  es: Client;
  indexName: string;
  batchSize?: number;
  refresh?: 'wait_for' | false;
}): Promise<SyncBatchSummary> {
  const { pool, es, indexName, batchSize = 50, refresh = false } = params;
  const pgClient = await pool.connect();

  try {
    await pgClient.query('BEGIN');

    // Lease a batch of pending outbox events safely across concurrent workers
    const claimedRes = await pgClient.query<OutboxRow>(
      `SELECT id, document_id, workspace_id, action, doc_version
       FROM search_sync_outbox
       WHERE processed_at IS NULL
         AND available_at <= now()
         AND attempts < 5
       ORDER BY id ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );

    if (claimedRes.rows.length === 0) {
      await pgClient.query('COMMIT');
      return { claimed: 0, succeeded: 0, failed: 0 };
    }

    // Load current authoritative rows from PostgreSQL for all claimed document IDs
    const docIds = [...new Set(claimedRes.rows.map((r) => r.document_id))];
    const docsRes = await pgClient.query<DocumentRow>(
      `SELECT id, workspace_id, title, mime_type, status, extracted_text, version, updated_at
       FROM documents
       WHERE id = ANY($1::uuid[])`,
      [docIds],
    );
    const docsById = new Map(docsRes.rows.map((d) => [d.id, d]));

    // Build Elasticsearch _bulk operations
    const operations: Record<string, unknown>[] = [];
    for (const event of claimedRes.rows) {
      const currentDoc = docsById.get(event.document_id);
      const eventVersion = Number(event.doc_version);

      if (event.action === 'DELETE' || !currentDoc || currentDoc.status !== 'INDEXED') {
        operations.push({
          delete: {
            _index: indexName,
            _id: event.document_id,
            version: eventVersion,
            version_type: 'external_gte',
          },
        });
      } else {
        operations.push(
          {
            index: {
              _index: indexName,
              _id: currentDoc.id,
              version: Number(currentDoc.version),
              version_type: 'external_gte',
            },
          },
          {
            workspaceId: currentDoc.workspace_id,
            status: currentDoc.status,
            mimeType: currentDoc.mime_type,
            title: currentDoc.title,
            extractedText: currentDoc.extracted_text ?? '',
            updatedAt: currentDoc.updated_at.toISOString(),
          },
        );
      }
    }

    const bulkRes = await es.bulk({
      operations,
      refresh,
    });

    let succeeded = 0;
    let failed = 0;

    for (let i = 0; i < claimedRes.rows.length; i++) {
      const event = claimedRes.rows[i];
      const item = bulkRes.items[i];
      const opResult = item.index ?? item.delete;
      const status = opResult?.status ?? 500;

      // 200/201 = indexed/deleted; 404 on delete = already absent (idempotent!);
      // 409 = newer version already indexed in ES (safe to acknowledge!)
      const isOk =
        status === 200 ||
        status === 201 ||
        (event.action === 'DELETE' && status === 404) ||
        status === 409;

      if (isOk) {
        succeeded++;
        await pgClient.query(
          `UPDATE search_sync_outbox
           SET processed_at = now(), last_error = NULL
           WHERE id = $1`,
          [event.id],
        );
      } else {
        failed++;
        const errMsg = JSON.stringify(opResult?.error ?? { status });
        await pgClient.query(
          `UPDATE search_sync_outbox
           SET attempts = attempts + 1,
               available_at = now() + (interval '1 second' * power(2, attempts + 1)),
               last_error = $2
           WHERE id = $1`,
          [event.id, errMsg],
        );
      }
    }

    await pgClient.query('COMMIT');
    return { claimed: claimedRes.rows.length, succeeded, failed };
  } catch (err) {
    await pgClient.query('ROLLBACK');
    throw err;
  } finally {
    pgClient.release();
  }
}
```
::::
Look closely at the **idempotency guarantees** built into `processOutboxBatch`:
1. **`_id: documentId`:** Re-running the same `UPSERT` overwrites the exact same Elasticsearch document rather than creating duplicates.
2. **`version_type: 'external_gte'`:** If an older event (`version = 1`) arrives *after* a newer event (`version = 2`), Elasticsearch rejects the stale write with `409 Conflict` instead of overwriting newer data—and our worker treats `409` as safely superseded!
3. **`404` on `DELETE` treated as success:** Deleting an already-deleted document succeeds idempotently.

---

## Step 5: Build the Tenant-Filtered BM25 + Fuzzy + Highlight Search Client

Create `labs/elasticsearch-sync/src/search-client.ts`:

**Build `labs/elasticsearch-sync/src/search-client.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 5 · labs/elasticsearch-sync/src/search-client.ts.** Add this immediately after the preceding part in `labs/elasticsearch-sync/src/search-client.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-elasticsearch-indexing-pipeline-0472
// labs/elasticsearch-sync/src/search-client.ts
import type { Client } from '@elastic/elasticsearch';

export interface EsSearchHit {
  id: string;
  title: string;
  mimeType: string;
  score: number;
  snippet: string;
}

export interface EsSearchResponse {
  total: number;
  hits: EsSearchHit[];
  mimeTypeFacets: Record<string, number>;
}

interface EsDocSource {
  workspaceId: string;
  title: string;
  mimeType: string;
  status: string;
  extractedText: string;
  updatedAt: string;
}

```

**Check this part.** labs/elasticsearch-sync/src/search-client.ts import type { Client } from '@elastic/elasticsearch'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-lab-elasticsearch-indexing-pipeline-0472-practice-1" type="testing-challenge" title="Verify the failure boundary in search-client.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `labs/elasticsearch-sync/src/search-client.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 5 · export async function searchElasticsearchWorkspace(params: {.** Add this immediately after the preceding part in `labs/elasticsearch-sync/src/search-client.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-elasticsearch-indexing-pipeline-0472
export async function searchElasticsearchWorkspace(params: {
  es: Client;
  indexName: string;
  workspaceId: string;
  query: string;
  limit?: number;
  offset?: number;
  fuzzy?: boolean;
}): Promise<EsSearchResponse> {
  const {
    es,
    indexName,
    workspaceId,
    query,
    limit = 20,
    offset = 0,
    fuzzy = true,
  } = params;

```

**Check this part.** export async function searchElasticsearchWorkspace(params: { }): Promise<EsSearchResponse> { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 5 · const response = await es.search<EsDocSource>({.** Add this immediately after the preceding part in `labs/elasticsearch-sync/src/search-client.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-elasticsearch-indexing-pipeline-0472
  const response = await es.search<EsDocSource>({
    index: indexName,
    from: offset,
    size: limit,
    query: {
      bool: {
        // Mandatory filter context: cached by Lucene bitsets, zero impact on BM25 score
        filter: [
          { term: { workspaceId } },
          { term: { status: 'INDEXED' } },
        ],
        must: [
          {
            multi_match: {
              query,
              fields: ['title^3', 'extractedText'],
              type: 'best_fields',
              ...(fuzzy ? { fuzziness: 'AUTO', prefix_length: 1 } : {}),
            },
          },
        ],
      },
    },
    highlight: {
      pre_tags: ['<mark>'],
      post_tags: ['</mark>'],
      fields: {
        extractedText: { fragment_size: 140, number_of_fragments: 2 },
        title: { number_of_fragments: 0 },
      },
    },
```

**Check this part.** const response = await es.search<EsDocSource>({ Mandatory filter context: cached by Lucene bitsets, zero impact on BM25 score Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-lab-elasticsearch-indexing-pipeline-0472-practice-2" type="testing-challenge" title="Verify the failure boundary in search-client.ts"}
**Your task.** Review the resource and failure paths assembled so far in `labs/elasticsearch-sync/src/search-client.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 4 of 5 · by_mime_type: {.** Add this immediately after the preceding part in `labs/elasticsearch-sync/src/search-client.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-elasticsearch-indexing-pipeline-0472
    aggs: {
      by_mime_type: {
        terms: { field: 'mimeType', size: 10 },
      },
    },
  });

  const totalObj = response.hits.total;
  const total = typeof totalObj === 'number' ? totalObj : (totalObj?.value ?? 0);

  const hits: EsSearchHit[] = response.hits.hits.map((hit) => {
    const src = hit._source!;
    const highlighted =
      hit.highlight?.extractedText?.join(' ... ') ??
      hit.highlight?.title?.[0] ??
      src.title;

    return {
      id: hit._id!,
      title: src.title,
      mimeType: src.mimeType,
      score: Number((hit._score ?? 0).toFixed(4)),
      snippet: highlighted,
    };
  });

```

**Check this part.** terms: { field: 'mimeType', size: 10 }, const totalObj = response.hits.total; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 5 · const buckets =.** Add this immediately after the preceding part in `labs/elasticsearch-sync/src/search-client.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-elasticsearch-indexing-pipeline-0472
  const buckets =
    (response.aggregations?.by_mime_type as { buckets?: Array<{ key: string; doc_count: number }> })
      ?.buckets ?? [];
  const mimeTypeFacets: Record<string, number> = {};
  for (const b of buckets) {
    mimeTypeFacets[b.key] = b.doc_count;
  }

  return { total, hits, mimeTypeFacets };
}
```

**Check this part.** (response.aggregations?.by_mime_type as { buckets?: Array<{ key: string; doc_count: number }> }) const mimeTypeFacets: Record<string, number> = {}; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-lab-elasticsearch-indexing-pipeline-0472" file="labs/elasticsearch-sync/src/search-client.ts" title="Complete search-client.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// labs/elasticsearch-sync/src/search-client.ts
import type { Client } from '@elastic/elasticsearch';

export interface EsSearchHit {
  id: string;
  title: string;
  mimeType: string;
  score: number;
  snippet: string;
}

export interface EsSearchResponse {
  total: number;
  hits: EsSearchHit[];
  mimeTypeFacets: Record<string, number>;
}

interface EsDocSource {
  workspaceId: string;
  title: string;
  mimeType: string;
  status: string;
  extractedText: string;
  updatedAt: string;
}

export async function searchElasticsearchWorkspace(params: {
  es: Client;
  indexName: string;
  workspaceId: string;
  query: string;
  limit?: number;
  offset?: number;
  fuzzy?: boolean;
}): Promise<EsSearchResponse> {
  const {
    es,
    indexName,
    workspaceId,
    query,
    limit = 20,
    offset = 0,
    fuzzy = true,
  } = params;

  const response = await es.search<EsDocSource>({
    index: indexName,
    from: offset,
    size: limit,
    query: {
      bool: {
        // Mandatory filter context: cached by Lucene bitsets, zero impact on BM25 score
        filter: [
          { term: { workspaceId } },
          { term: { status: 'INDEXED' } },
        ],
        must: [
          {
            multi_match: {
              query,
              fields: ['title^3', 'extractedText'],
              type: 'best_fields',
              ...(fuzzy ? { fuzziness: 'AUTO', prefix_length: 1 } : {}),
            },
          },
        ],
      },
    },
    highlight: {
      pre_tags: ['<mark>'],
      post_tags: ['</mark>'],
      fields: {
        extractedText: { fragment_size: 140, number_of_fragments: 2 },
        title: { number_of_fragments: 0 },
      },
    },
    aggs: {
      by_mime_type: {
        terms: { field: 'mimeType', size: 10 },
      },
    },
  });

  const totalObj = response.hits.total;
  const total = typeof totalObj === 'number' ? totalObj : (totalObj?.value ?? 0);

  const hits: EsSearchHit[] = response.hits.hits.map((hit) => {
    const src = hit._source!;
    const highlighted =
      hit.highlight?.extractedText?.join(' ... ') ??
      hit.highlight?.title?.[0] ??
      src.title;

    return {
      id: hit._id!,
      title: src.title,
      mimeType: src.mimeType,
      score: Number((hit._score ?? 0).toFixed(4)),
      snippet: highlighted,
    };
  });

  const buckets =
    (response.aggregations?.by_mime_type as { buckets?: Array<{ key: string; doc_count: number }> })
      ?.buckets ?? [];
  const mimeTypeFacets: Record<string, number> = {};
  for (const b of buckets) {
    mimeTypeFacets[b.key] = b.doc_count;
  }

  return { total, hits, mimeTypeFacets };
}
```
::::
Notice the two-part `bool` query structure—one of the most important Elasticsearch best practices:
- **`filter` clause (`workspaceId`, `status`):** Runs in non-scoring **filter context**. Lucene caches filter bitsets in RAM, skips BM25 scoring on those predicates, and guarantees strict tenant isolation.
- **`must` clause (`multi_match` with `title^3`, `fuzziness: 'AUTO'`):** Runs in scoring **query context**, boosting title matches 3x over body matches while tolerating 1–2 character typos automatically (`"failvoer"` -> `"failover"`).

---

## Step 6: Run the End-to-End Demo and Automated Vitest Suite

Create `labs/elasticsearch-sync/src/demo.ts`:

**Build `labs/elasticsearch-sync/src/demo.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 2 · labs/elasticsearch-sync/src/demo.ts.** Add this immediately after the preceding part in `labs/elasticsearch-sync/src/demo.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-elasticsearch-indexing-pipeline-0597
// labs/elasticsearch-sync/src/demo.ts
import { Client } from '@elastic/elasticsearch';
import { Pool } from 'pg';
import { LAB_CONFIG } from './config.js';
import { ensureDocumentsIndex } from './index-mapping.js';
import { processOutboxBatch } from './sync-worker.js';
import { searchElasticsearchWorkspace } from './search-client.js';

const pool = new Pool({ connectionString: LAB_CONFIG.postgresUrl });
const es = new Client({ node: LAB_CONFIG.elasticsearchUrl });

try {
  await ensureDocumentsIndex(es, LAB_CONFIG.indexName);
  await pool.query('TRUNCATE documents, search_sync_outbox RESTART IDENTITY');

  // 1. Insert documents in PostgreSQL -> trigger populates search_sync_outbox atomically
  await pool.query(
    `INSERT INTO documents (id, workspace_id, title, mime_type, status, extracted_text, version)
     VALUES
       ('11111111-1111-4111-8111-111111111111', 'ws_acme', 'PostgreSQL Failover Runbook', 'application/pdf', 'INDEXED',
        'Promote the standby replica immediately during primary failover and verify replication lag.', 1),
       ('22222222-2222-4222-8222-222222222222', 'ws_acme', 'Office Handbook', 'text/plain', 'INDEXED',
        'General company guidelines mentioning failover tests once per year.', 1),
       ('33333333-3333-4333-8333-333333333333', 'ws_other', 'Secret Failover Credentials', 'application/pdf', 'INDEXED',
        'Private ws_other failover vault keys.', 1)`,
  );

```

**Check this part.** labs/elasticsearch-sync/src/demo.ts import { Client } from '@elastic/elasticsearch'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-lab-elasticsearch-indexing-pipeline-0597-practice-1" type="testing-challenge" title="Verify the failure boundary in demo.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `labs/elasticsearch-sync/src/demo.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 2 · 2. Sync outbox -> Elasticsearch (refresh: 'wait_for' makes NRT segment immediately searchable).** Add this immediately after the preceding part in `labs/elasticsearch-sync/src/demo.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-elasticsearch-indexing-pipeline-0597
  // 2. Sync outbox -> Elasticsearch (refresh: 'wait_for' makes NRT segment immediately searchable)
  const syncSummary = await processOutboxBatch({
    pool,
    es,
    indexName: LAB_CONFIG.indexName,
    refresh: 'wait_for',
  });
  console.log('Sync summary:', syncSummary);

  // 3. Typo-tolerant ("failvoer") BM25 search scoped strictly to ws_acme
  const searchRes = await searchElasticsearchWorkspace({
    es,
    indexName: LAB_CONFIG.indexName,
    workspaceId: 'ws_acme',
    query: 'failvoer',
  });
  console.log('\nFuzzy BM25 Search ("failvoer") in ws_acme:');
  console.log(JSON.stringify(searchRes, null, 2));
} finally {
  await pool.end();
  await es.close();
}
```

**Check this part.** 2. Sync outbox -> Elasticsearch (refresh: 'wait_for' makes NRT segment immediately searchable) const syncSummary = await processOutboxBatch({ Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-lab-elasticsearch-indexing-pipeline-0597" file="labs/elasticsearch-sync/src/demo.ts" title="Complete demo.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// labs/elasticsearch-sync/src/demo.ts
import { Client } from '@elastic/elasticsearch';
import { Pool } from 'pg';
import { LAB_CONFIG } from './config.js';
import { ensureDocumentsIndex } from './index-mapping.js';
import { processOutboxBatch } from './sync-worker.js';
import { searchElasticsearchWorkspace } from './search-client.js';

const pool = new Pool({ connectionString: LAB_CONFIG.postgresUrl });
const es = new Client({ node: LAB_CONFIG.elasticsearchUrl });

try {
  await ensureDocumentsIndex(es, LAB_CONFIG.indexName);
  await pool.query('TRUNCATE documents, search_sync_outbox RESTART IDENTITY');

  // 1. Insert documents in PostgreSQL -> trigger populates search_sync_outbox atomically
  await pool.query(
    `INSERT INTO documents (id, workspace_id, title, mime_type, status, extracted_text, version)
     VALUES
       ('11111111-1111-4111-8111-111111111111', 'ws_acme', 'PostgreSQL Failover Runbook', 'application/pdf', 'INDEXED',
        'Promote the standby replica immediately during primary failover and verify replication lag.', 1),
       ('22222222-2222-4222-8222-222222222222', 'ws_acme', 'Office Handbook', 'text/plain', 'INDEXED',
        'General company guidelines mentioning failover tests once per year.', 1),
       ('33333333-3333-4333-8333-333333333333', 'ws_other', 'Secret Failover Credentials', 'application/pdf', 'INDEXED',
        'Private ws_other failover vault keys.', 1)`,
  );

  // 2. Sync outbox -> Elasticsearch (refresh: 'wait_for' makes NRT segment immediately searchable)
  const syncSummary = await processOutboxBatch({
    pool,
    es,
    indexName: LAB_CONFIG.indexName,
    refresh: 'wait_for',
  });
  console.log('Sync summary:', syncSummary);

  // 3. Typo-tolerant ("failvoer") BM25 search scoped strictly to ws_acme
  const searchRes = await searchElasticsearchWorkspace({
    es,
    indexName: LAB_CONFIG.indexName,
    workspaceId: 'ws_acme',
    query: 'failvoer',
  });
  console.log('\nFuzzy BM25 Search ("failvoer") in ws_acme:');
  console.log(JSON.stringify(searchRes, null, 2));
} finally {
  await pool.end();
  await es.close();
}
```
::::
Run the demo:

```bash
npm run demo
```

### Expected Output

```text
Sync summary: { claimed: 3, succeeded: 3, failed: 0 }

Fuzzy BM25 Search ("failvoer") in ws_acme:
{
  "total": 2,
  "hits": [
    {
      "id": "11111111-1111-4111-8111-111111111111",
      "title": "PostgreSQL Failover Runbook",
      "mimeType": "application/pdf",
      "score": 1.3863,
      "snippet": "Promote the standby replica immediately during primary <mark>failover</mark> and verify replication lag."
    },
    {
      "id": "22222222-2222-4222-8222-222222222222",
      "title": "Office Handbook",
      "mimeType": "text/plain",
      "score": 0.4521,
      "snippet": "General company guidelines mentioning <mark>failover</mark> tests once per year."
    }
  ],
  "mimeTypeFacets": {
    "application/pdf": 1,
    "text/plain": 1
  }
}
```

Now create `labs/elasticsearch-sync/test/sync-and-search.test.ts`:

**Build `labs/elasticsearch-sync/test/sync-and-search.test.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 3 · labs/elasticsearch-sync/test/sync-and-search.test.ts.** Add this immediately after the preceding part in `labs/elasticsearch-sync/test/sync-and-search.test.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-elasticsearch-indexing-pipeline-0688
// labs/elasticsearch-sync/test/sync-and-search.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@elastic/elasticsearch';
import { Pool } from 'pg';
import { LAB_CONFIG } from '../src/config.js';
import { ensureDocumentsIndex } from '../src/index-mapping.js';
import { processOutboxBatch } from '../src/sync-worker.js';
import { searchElasticsearchWorkspace } from '../src/search-client.js';

const TEST_INDEX = 'docuflow_documents_test_v1';

describe('Elasticsearch Outbox Sync and Tenant Search Lab', () => {
  const pool = new Pool({ connectionString: LAB_CONFIG.postgresUrl });
  const es = new Client({ node: LAB_CONFIG.elasticsearchUrl });

  beforeAll(async () => {
    await ensureDocumentsIndex(es, TEST_INDEX);
  });

  afterAll(async () => {
    await es.indices.delete({ index: TEST_INDEX }).catch(() => {});
    await pool.end();
    await es.close();
  });

```

**Check this part.** labs/elasticsearch-sync/test/sync-and-search.test.ts import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-lab-elasticsearch-indexing-pipeline-0688-practice-1" type="testing-challenge" title="Verify the failure boundary in sync-and-search.test.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `labs/elasticsearch-sync/test/sync-and-search.test.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 3 · beforeEach(async () => {.** Add this immediately after the preceding part in `labs/elasticsearch-sync/test/sync-and-search.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-elasticsearch-indexing-pipeline-0688
  beforeEach(async () => {
    await pool.query('TRUNCATE documents, search_sync_outbox RESTART IDENTITY');
    await es.deleteByQuery({
      index: TEST_INDEX,
      refresh: true,
      query: { match_all: {} },
    });
  });

  it('syncs via outbox, matches typos via fuzzy BM25, isolates tenants, and removes deleted docs', async () => {
    const docId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const otherId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    await pool.query(
      `INSERT INTO documents (id, workspace_id, title, mime_type, status, extracted_text, version)
       VALUES
         ($1, 'ws_acme', 'Incident Failover Playbook', 'application/pdf', 'INDEXED',
          'Step-by-step PostgreSQL failover verification.', 1),
         ($2, 'ws_other', 'Other Tenant Failover Plan', 'text/plain', 'INDEXED',
          'Confidential ws_other failover procedures.', 1)`,
      [docId, otherId],
    );

    const firstSync = await processOutboxBatch({
      pool,
      es,
      indexName: TEST_INDEX,
      refresh: 'wait_for',
    });
    expect(firstSync).toEqual({ claimed: 2, succeeded: 2, failed: 0 });

```

**Check this part.** await pool.query('TRUNCATE documents, search_sync_outbox RESTART IDENTITY'); query: { match_all: {} }, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 3 · Typo-tolerant query ("failvoer") in ws_acme finds only ws_acme's document.** Add this immediately after the preceding part in `labs/elasticsearch-sync/test/sync-and-search.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-lab-elasticsearch-indexing-pipeline-0688
    // Typo-tolerant query ("failvoer") in ws_acme finds only ws_acme's document
    const fuzzyRes = await searchElasticsearchWorkspace({
      es,
      indexName: TEST_INDEX,
      workspaceId: 'ws_acme',
      query: 'failvoer',
    });
    expect(fuzzyRes.total).toBe(1);
    expect(fuzzyRes.hits[0].id).toBe(docId);
    expect(fuzzyRes.mimeTypeFacets).toEqual({ 'application/pdf': 1 });

    // Delete docId in PostgreSQL -> trigger emits DELETE outbox event -> removed from ES
    await pool.query('DELETE FROM documents WHERE id = $1', [docId]);

    const deleteSync = await processOutboxBatch({
      pool,
      es,
      indexName: TEST_INDEX,
      refresh: 'wait_for',
    });
    expect(deleteSync).toEqual({ claimed: 1, succeeded: 1, failed: 0 });

    const afterDelete = await searchElasticsearchWorkspace({
      es,
      indexName: TEST_INDEX,
      workspaceId: 'ws_acme',
      query: 'failover',
    });
    expect(afterDelete.total).toBe(0);
  });
});
```

**Check this part.** Typo-tolerant query ("failvoer") in ws_acme finds only ws_acme's document const fuzzyRes = await searchElasticsearchWorkspace({ Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-lab-elasticsearch-indexing-pipeline-0688" file="labs/elasticsearch-sync/test/sync-and-search.test.ts" title="Complete sync-and-search.test.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// labs/elasticsearch-sync/test/sync-and-search.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@elastic/elasticsearch';
import { Pool } from 'pg';
import { LAB_CONFIG } from '../src/config.js';
import { ensureDocumentsIndex } from '../src/index-mapping.js';
import { processOutboxBatch } from '../src/sync-worker.js';
import { searchElasticsearchWorkspace } from '../src/search-client.js';

const TEST_INDEX = 'docuflow_documents_test_v1';

describe('Elasticsearch Outbox Sync and Tenant Search Lab', () => {
  const pool = new Pool({ connectionString: LAB_CONFIG.postgresUrl });
  const es = new Client({ node: LAB_CONFIG.elasticsearchUrl });

  beforeAll(async () => {
    await ensureDocumentsIndex(es, TEST_INDEX);
  });

  afterAll(async () => {
    await es.indices.delete({ index: TEST_INDEX }).catch(() => {});
    await pool.end();
    await es.close();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE documents, search_sync_outbox RESTART IDENTITY');
    await es.deleteByQuery({
      index: TEST_INDEX,
      refresh: true,
      query: { match_all: {} },
    });
  });

  it('syncs via outbox, matches typos via fuzzy BM25, isolates tenants, and removes deleted docs', async () => {
    const docId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const otherId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    await pool.query(
      `INSERT INTO documents (id, workspace_id, title, mime_type, status, extracted_text, version)
       VALUES
         ($1, 'ws_acme', 'Incident Failover Playbook', 'application/pdf', 'INDEXED',
          'Step-by-step PostgreSQL failover verification.', 1),
         ($2, 'ws_other', 'Other Tenant Failover Plan', 'text/plain', 'INDEXED',
          'Confidential ws_other failover procedures.', 1)`,
      [docId, otherId],
    );

    const firstSync = await processOutboxBatch({
      pool,
      es,
      indexName: TEST_INDEX,
      refresh: 'wait_for',
    });
    expect(firstSync).toEqual({ claimed: 2, succeeded: 2, failed: 0 });

    // Typo-tolerant query ("failvoer") in ws_acme finds only ws_acme's document
    const fuzzyRes = await searchElasticsearchWorkspace({
      es,
      indexName: TEST_INDEX,
      workspaceId: 'ws_acme',
      query: 'failvoer',
    });
    expect(fuzzyRes.total).toBe(1);
    expect(fuzzyRes.hits[0].id).toBe(docId);
    expect(fuzzyRes.mimeTypeFacets).toEqual({ 'application/pdf': 1 });

    // Delete docId in PostgreSQL -> trigger emits DELETE outbox event -> removed from ES
    await pool.query('DELETE FROM documents WHERE id = $1', [docId]);

    const deleteSync = await processOutboxBatch({
      pool,
      es,
      indexName: TEST_INDEX,
      refresh: 'wait_for',
    });
    expect(deleteSync).toEqual({ claimed: 1, succeeded: 1, failed: 0 });

    const afterDelete = await searchElasticsearchWorkspace({
      es,
      indexName: TEST_INDEX,
      workspaceId: 'ws_acme',
      query: 'failover',
    });
    expect(afterDelete.total).toBe(0);
  });
});
```
::::
Run the tests:

```bash
npm test
```

---

## Concrete Trade-Off Comparison: DocuFlow PostgreSQL FTS vs This Elasticsearch Lab

Having implemented **both** architectures with real code and real tests, compare what you actually had to build and operate:

| Dimension | **DocuFlow PostgreSQL FTS (Lesson 64)** | **Elasticsearch + Outbox Lab (Lesson 66)** |
| :--- | :--- | :--- |
| **Files & Infrastructure Added** | 1 SQL migration (12 lines) + 1 service + 0 new containers | 1 JVM container (~512 MB+ RAM), outbox table + trigger, mapping bootstrap, bulk sync worker, version conflict logic, search adapter |
| **Consistency Model** | Immediate ACID read-after-write on `COMMIT` | Eventual consistency (outbox poll interval + 1s Lucene NRT refresh) |
| **Typo Tolerance (`"failvoer"`)** | Not out of the box (requires extra `pg_trgm` trigram index + query fallback) | Built-in `fuzziness: "AUTO"` directly inside `multi_match` |
| **Relevance Ranking** | `setweight` A/B + `ts_rank_cd` (no corpus-wide IDF) | True Okapi BM25 with field boosts (`title^3`) and length normalization |
| **Faceted Counts (`mimeTypeFacets`)** | Requires a second `GROUP BY` query | Computed in a single round-trip via `aggs` |
| **Schema / Analyzer Changes** | `ALTER TABLE` / re-index `search_vector` in place | Requires creating `v2` index, full PG->ES backfill, and zero-downtime alias swap |
| **Failure Modes to Monitor** | GIN pending-list flush latency; PG CPU under heavy search | Outbox lag, ES cluster yellow/red state, JVM GC pauses, disk watermark read-only locks, drift between PG and ES |

**Engineering takeaway:** DocuFlow stays on PostgreSQL FTS because its core workload (workspace-scoped PDF/text search with immediate visibility after ingestion and minimal operational surface) fits PostgreSQL's sweet spot cleanly—while this lab equips you with the exact outbox + mapping + tenant-filter blueprint whenever a future product genuinely crosses the threshold into Elasticsearch.

---

## Troubleshooting and Debugging Guide

- **Elasticsearch exits immediately on Linux with `max virtual memory areas vm.max_map_count [65530] is too low`:** Run `sudo sysctl -w vm.max_map_count=262144` on the host machine (standard Linux kernel requirement for Lucene `mmap` segments).
- **Tests fail intermittently with `total: 0` right after `processOutboxBatch`:** Elasticsearch's default NRT `refresh_interval` is 1 second. Always pass `refresh: 'wait_for'` in tests (and leave `refresh: false` in production bulk workers for maximum throughput).
- **`strict_dynamic_mapping_exception` during bulk sync:** You added a field to the bulk payload in `sync-worker.ts` that is not declared in `index-mapping.ts`. Update the mapping (and bump index version in production) rather than switching `dynamic` back to `true`.

---

## Independent Implementation Challenges

1. **Zero-Downtime Alias & Reindex Script:** Create an index alias `docuflow_documents_read` pointing to `docuflow_documents_v1`, write `src/reindex.ts` to create `docuflow_documents_v2` (adding an `edge_ngram` autocomplete subfield on `title`), backfill all `INDEXED` documents from PostgreSQL in batches of 500, and atomically swap the alias via `es.indices.updateAliases`.
2. **Stale-Event Version Conflict Test:** Manually insert an out-of-order outbox row with `doc_version = 1` *after* version `2` has already been synced to Elasticsearch. Verify `processOutboxBatch` receives `409`, leaves version `2` untouched in Elasticsearch, and still marks the stale outbox row as `processed_at = now()`.
3. **Custom Routing by `workspaceId`:** Update the index to `number_of_shards: 3` and pass `routing: workspaceId` on both bulk writes and search queries so every tenant search touches only 1 shard instead of 3.

---

## Acceptance Criteria Checklist

- [ ] `labs/elasticsearch-sync/compose.yaml` boots PostgreSQL 17 and Elasticsearch 8.17 cleanly on loopback ports.
- [ ] `index-mapping.ts` creates `docuflow_documents_v1` with `dynamic: 'strict'`, `keyword` tenant/status fields, and `english`-analyzed text fields.
- [ ] PostgreSQL trigger writes `UPSERT` and `DELETE` outbox events atomically on `documents` mutations.
- [ ] `sync-worker.ts` claims batches with `FOR UPDATE SKIP LOCKED` and applies idempotent `_bulk` upserts/deletes using `_id = documentId` and `external_gte` versioning.
- [ ] `search-client.ts` enforces mandatory `bool.filter` tenant + status scoping, returns BM25 fuzzy matches with `<mark>` highlights and `mimeTypeFacets`.
- [ ] `npm run demo` and `npm test` both pass cleanly.

---

## References and Further Reading

- [Elasticsearch Documentation — Mapping & Strict Dynamic Mapping](https://www.elastic.co/docs/manage-data/data-store/mapping)
- [Elasticsearch Documentation — Bulk API & Optimistic Concurrency (`external_gte`)](https://www.elastic.co/docs/api/doc/elasticsearch/operation/operation-bulk)
- [Elasticsearch Documentation — Query vs Filter Context](https://www.elastic.co/docs/reference/query-languages/query-dsl/query-filter-context)
- [Elasticsearch JavaScript Client (`@elastic/elasticsearch`)](https://www.elastic.co/docs/reference/elasticsearch/clients/javascript)
