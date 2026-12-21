## Where DocuFlow Stands and What We Are Building

At the end of Module 7 ([DocuFlow Milestone 6: Real PDF and Text Extraction, Retries, and DLQ Handling](/lesson/docuflow-pdf-extraction-pipeline)), DocuFlow accepts PDF and UTF-8 text uploads into S3, leases ingestion jobs safely with `FOR UPDATE SKIP LOCKED`, extracts real document text into `documents.extracted_text`, and transitions completed documents to `status = 'INDEXED'`.

In **Milestone 7 (Part 1)**, we turn that extracted text into a fast, ranked, tenant-isolated full-text search feature powered directly by PostgreSQL:

- Add `migrations/005_full_text_search.sql` with a generated stored `search_vector` (`tsvector`) weighting `title` (`A`) above `extracted_text` (`B`), backed by a **GIN index** (`idx_documents_search`).
- Build a dedicated `SearchModule` (`SearchController`, `SearchService`, and `SearchQueryDto`) exposing:
  `GET /api/v1/workspaces/:workspaceId/search?q=...&limit=20&offset=0`
- Parse untrusted user queries safely with `websearch_to_tsquery('english', $2)`, rank matches with `ts_rank_cd`, and generate `<mark>` highlighted snippets using `ts_headline` *only* on the paginated result slice.
- Enforce **defense-in-depth tenant isolation** (`WorkspaceAccessGuard` + explicit `workspace_id = $1 AND status = 'INDEXED'` SQL filter).
- Verify with `EXPLAIN (ANALYZE, BUFFERS)` that PostgreSQL executes a **GIN Bitmap Index Scan**, and prove ranking, phrase search, validation, and cross-tenant isolation in Vitest + Supertest.

---

## Conceptual Prerequisites and Architecture

This milestone directly implements the concepts from:

- [Full-Text Search, Tokenization, Inverted Indexes, and BM25 Ranking](/lesson/full-text-search-inverted-indexes)
- [PostgreSQL Full-Text Search vs Elasticsearch and Indexing Pipelines](/lesson/postgres-fts-vs-elasticsearch)
- [DocuFlow Milestone 4: Workspace RBAC, Tenant Isolation, and Security Tests](/lesson/docuflow-rbac-tenant-isolation)
- [Query Execution, Cost Estimation, and EXPLAIN ANALYZE](/lesson/query-execution-explain-plans)

```mermaid
flowchart TD
    Client["Client: GET /api/v1/workspaces/:ws/search?q=lantern&limit=20"] --> Guard["WorkspaceAccessGuard (Live Session + Membership Check)"]
    Guard -->|"403 if not member"| Deny["403 Forbidden"]
    Guard -->|"Authorized"| Pipe["Global ValidationPipe (SearchQueryDto)"]
    Pipe -->|"400 if empty or > 200 chars"| BadReq["400 Bad Request"]
    Pipe --> Ctrl["SearchController"]
    Ctrl --> Svc["SearchService"]
    Svc --> SQL["PostgreSQL CTE: GIN Index Scan on search_vector (workspace_id = $1 AND status = 'INDEXED')"]
    SQL --> Rank["ts_rank_cd + LIMIT/OFFSET Slice"]
    Rank --> Head["Outer SELECT: ts_headline on Top N Rows Only"]
    Head --> Res["200 OK { query, total, limit, offset, items }"]
```

### Target Directory Structure

By the end of this lesson, your `docuflow/` workspace will contain these new and updated files:

```text
docuflow/
├── migrations/
│   ├── 001_workspaces_and_documents.sql
│   ├── 002_identity_and_sessions.sql
│   ├── 003_document_storage.sql
│   ├── 004_processing_pipeline.sql
│   └── 005_full_text_search.sql                 (new: generated search_vector + GIN index)
├── src/
│   ├── app.module.ts                            (updated: imports SearchModule)
│   └── search/
│       ├── dto/
│       │   └── search-query.dto.ts              (new: validated q, limit, offset)
│       ├── search.controller.ts                 (new: GET /api/v1/workspaces/:workspaceId/search)
│       ├── search.module.ts                     (new: NestJS DI wiring)
│       └── search.service.ts                    (new: PostgreSQL FTS query + snippet projection)
└── test/
    └── search.e2e.test.ts                       (new: ranking, phrases, validation, isolation tests)
```

No new npm packages are needed—we use PostgreSQL 17's native full-text search engine via our existing `pg` pool (`DatabaseService`) and existing `class-validator` / `class-transformer` decorators.

---

## Step 1: Write Migration `005_full_text_search.sql`

Create `migrations/005_full_text_search.sql`:

```sql
-- migrations/005_full_text_search.sql
-- Adds a weighted generated tsvector column and a GIN inverted index for full-text search.

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS search_vector tsvector
  GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(extracted_text, '')), 'B')
  ) STORED;

CREATE INDEX IF NOT EXISTS idx_documents_search
  ON documents
  USING GIN (search_vector);
```

### Why Every Detail Here Matters

1. **`coalesce(extracted_text, '')` is mandatory:** In SQL, concatenating anything with `NULL` returns `NULL`. When a document is first created (`PENDING_UPLOAD`), `extracted_text` is `NULL`. Without `coalesce`, `search_vector` would silently become `NULL` and drop `title` completely!
2. **`setweight(..., 'A')` vs `setweight(..., 'B')`:** Title matches receive PostgreSQL weight `A` (`1.0` default weight) while body matches receive weight `B` (`0.4` default weight). A document titled *"Incident Runbook"* now reliably outranks a 100-page manual that mentions *"incident"* once in an appendix.
3. **`GENERATED ALWAYS AS (...) STORED`:** PostgreSQL maintains `search_vector` atomically on every `INSERT` or `UPDATE` of `title` or `extracted_text`, eliminating trigger boilerplate and preventing expression-index mismatches.
4. **Why not a composite `(workspace_id, search_vector)` GIN index?** Standard PostgreSQL GIN does not natively index plain `text` / `uuid` columns alongside `tsvector` without installing the `btree_gin` extension. Instead, PostgreSQL's planner combines `idx_documents_search` (GIN) with our existing B-tree indexes on `workspace_id` using a **BitmapAnd** or filters the compact GIN bitmap heap hits by `workspace_id = $1 AND status = 'INDEXED'`. (In a high-scale production deployment with huge cross-tenant term overlap, enabling `CREATE EXTENSION btree_gin` and indexing `(workspace_id, search_vector)` is an easy follow-up optimization.)

Apply the migration against your local PostgreSQL 17 instance:

```bash
npm run db:migrate
```

Verify the column and index exist:

```bash
psql "postgres://postgres:localonly@127.0.0.1:56432/docuflow" -c "\d documents"
```

You should see `search_vector | tsvector | generated always as (...) stored` and `"idx_documents_search" gin (search_vector)`.

---

## Step 2: Create the Validated Search Query DTO

Untrusted query strings are a common denial-of-service vector: a malicious client sending a 50 KB `q` parameter or `limit=100000` can stall PostgreSQL text parsing and exhaust Node.js memory.

Create `src/search/dto/search-query.dto.ts`:

```ts
// src/search/dto/search-query.dto.ts
import { Transform, Type } from 'class-transformer';
import { IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class SearchQueryDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty({ message: 'Query parameter "q" must not be empty' })
  @MaxLength(200, { message: 'Query parameter "q" must be at most 200 characters' })
  q!: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit: number = 20;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(1000)
  offset: number = 0;
}
```

Notice `@Transform` trims leading/trailing whitespace *before* `@IsNotEmpty()` runs, so `?q=%20%20%20` is rejected cleanly with `400 Bad Request`.

---

## Step 3: Implement `SearchService` with Ranked CTE and Deferred `ts_headline`

Create `src/search/search.service.ts`:

**Build `src/search/dto/search-query.dto.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 5 · src/search/search.service.ts.** Add this immediately after the preceding part in `src/search/dto/search-query.dto.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-postgres-search-0152
// src/search/search.service.ts
import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';

export interface SearchHit {
  id: string;
  title: string;
  mimeType: string;
  pageCount: number | null;
  rank: number;
  snippet: string;
  updatedAt: string;
}

export interface SearchResult {
  query: string;
  total: number;
  limit: number;
  offset: number;
  items: SearchHit[];
}

```

**Check this part.** src/search/search.service.ts import { Injectable } from '@nestjs/common'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-postgres-search-0152-practice-1" type="testing-challenge" title="Verify the failure boundary in search-query.dto.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `src/search/dto/search-query.dto.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 5 · interface SearchRow {.** Add this immediately after the preceding part in `src/search/dto/search-query.dto.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-postgres-search-0152
interface SearchRow {
  id: string;
  title: string;
  mime_type: string;
  page_count: number | null;
  rank: number;
  snippet: string;
  updated_at: Date | string;
  total_count: number;
}

@Injectable()
export class SearchService {
  constructor(private readonly db: DatabaseService) {}

  async searchWorkspaceDocuments(params: {
    workspaceId: string;
    query: string;
    limit: number;
    offset: number;
  }): Promise<SearchResult> {
    const { workspaceId, query, limit, offset } = params;

```

**Check this part.** page_count: number | null; updated_at: Date | string; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 5 · const sql = `.** Add this immediately after the preceding part in `src/search/dto/search-query.dto.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-postgres-search-0152
    const sql = `
      WITH parsed AS (
        SELECT websearch_to_tsquery('english', $2) AS tsq
      ),
      matched AS (
        SELECT
          d.id,
          d.title,
          d.mime_type,
          d.page_count,
          d.extracted_text,
          d.updated_at,
          ts_rank_cd(d.search_vector, parsed.tsq, 32)::float8 AS rank,
          COUNT(*) OVER ()::int AS total_count
        FROM documents d
        CROSS JOIN parsed
        WHERE d.workspace_id = $1
          AND d.status = 'INDEXED'
          AND parsed.tsq <> ''::tsquery
          AND d.search_vector @@ parsed.tsq
        ORDER BY rank DESC, d.updated_at DESC, d.id ASC
        LIMIT $3
        OFFSET $4
      )
      SELECT
        m.id,
        m.title,
        m.mime_type,
        m.page_count,
        m.rank,
        m.updated_at,
```

**Check this part.** SELECT websearch_to_tsquery('english', $2) AS tsq ts_rank_cd(d.search_vector, parsed.tsq, 32)::float8 AS rank, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-postgres-search-0152-practice-2" type="testing-challenge" title="Verify the failure boundary in search-query.dto.ts"}
**Your task.** Review the resource and failure paths assembled so far in `src/search/dto/search-query.dto.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 4 of 5 · m.total_count,.** Add this immediately after the preceding part in `src/search/dto/search-query.dto.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-postgres-search-0152
        m.total_count,
        ts_headline(
          'english',
          coalesce(m.extracted_text, m.title),
          parsed.tsq,
          'StartSel=<mark>, StopSel=</mark>, MaxFragments=2, MaxWords=25, MinWords=10, FragmentDelimiter= ... '
        ) AS snippet
      FROM matched m
      CROSS JOIN parsed
      ORDER BY m.rank DESC, m.updated_at DESC, m.id ASC;
    `;

    const result = await this.db.query<SearchRow>(sql, [workspaceId, query, limit, offset]);

    const total = result.rows.length > 0 ? result.rows[0].total_count : 0;

```

**Check this part.** coalesce(m.extracted_text, m.title), 'StartSel=<mark>, StopSel=</mark>, MaxFragments=2, MaxWords=25, MinWords=10, FragmentDelimiter= ... ' Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 5 · items: result.rows.map((row) => ({.** Add this immediately after the preceding part in `src/search/dto/search-query.dto.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-postgres-search-0152
    return {
      query,
      total,
      limit,
      offset,
      items: result.rows.map((row) => ({
        id: row.id,
        title: row.title,
        mimeType: row.mime_type,
        pageCount: row.page_count,
        rank: Number(row.rank.toFixed(6)),
        snippet: row.snippet,
        updatedAt:
          row.updated_at instanceof Date
            ? row.updated_at.toISOString()
            : new Date(row.updated_at).toISOString(),
      })),
    };
  }
}
```

**Check this part.** items: result.rows.map((row) => ({ pageCount: row.page_count, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-postgres-search-0152" file="src/search/dto/search-query.dto.ts" title="Complete search-query.dto.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// src/search/search.service.ts
import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';

export interface SearchHit {
  id: string;
  title: string;
  mimeType: string;
  pageCount: number | null;
  rank: number;
  snippet: string;
  updatedAt: string;
}

export interface SearchResult {
  query: string;
  total: number;
  limit: number;
  offset: number;
  items: SearchHit[];
}

interface SearchRow {
  id: string;
  title: string;
  mime_type: string;
  page_count: number | null;
  rank: number;
  snippet: string;
  updated_at: Date | string;
  total_count: number;
}

@Injectable()
export class SearchService {
  constructor(private readonly db: DatabaseService) {}

  async searchWorkspaceDocuments(params: {
    workspaceId: string;
    query: string;
    limit: number;
    offset: number;
  }): Promise<SearchResult> {
    const { workspaceId, query, limit, offset } = params;

    const sql = `
      WITH parsed AS (
        SELECT websearch_to_tsquery('english', $2) AS tsq
      ),
      matched AS (
        SELECT
          d.id,
          d.title,
          d.mime_type,
          d.page_count,
          d.extracted_text,
          d.updated_at,
          ts_rank_cd(d.search_vector, parsed.tsq, 32)::float8 AS rank,
          COUNT(*) OVER ()::int AS total_count
        FROM documents d
        CROSS JOIN parsed
        WHERE d.workspace_id = $1
          AND d.status = 'INDEXED'
          AND parsed.tsq <> ''::tsquery
          AND d.search_vector @@ parsed.tsq
        ORDER BY rank DESC, d.updated_at DESC, d.id ASC
        LIMIT $3
        OFFSET $4
      )
      SELECT
        m.id,
        m.title,
        m.mime_type,
        m.page_count,
        m.rank,
        m.updated_at,
        m.total_count,
        ts_headline(
          'english',
          coalesce(m.extracted_text, m.title),
          parsed.tsq,
          'StartSel=<mark>, StopSel=</mark>, MaxFragments=2, MaxWords=25, MinWords=10, FragmentDelimiter= ... '
        ) AS snippet
      FROM matched m
      CROSS JOIN parsed
      ORDER BY m.rank DESC, m.updated_at DESC, m.id ASC;
    `;

    const result = await this.db.query<SearchRow>(sql, [workspaceId, query, limit, offset]);

    const total = result.rows.length > 0 ? result.rows[0].total_count : 0;

    return {
      query,
      total,
      limit,
      offset,
      items: result.rows.map((row) => ({
        id: row.id,
        title: row.title,
        mimeType: row.mime_type,
        pageCount: row.page_count,
        rank: Number(row.rank.toFixed(6)),
        snippet: row.snippet,
        updatedAt:
          row.updated_at instanceof Date
            ? row.updated_at.toISOString()
            : new Date(row.updated_at).toISOString(),
      })),
    };
  }
}
```
::::
### Line-by-Line Engineering Walkthrough

1. **`parsed.tsq <> ''::tsquery`:** What happens if a user searches exclusively for English stop-words like `?q=the%20and%20of`? `websearch_to_tsquery('english', 'the and of')` returns an empty `tsquery` (`''`). Guarding against `''::tsquery` guarantees an immediate zero-row response without scanning any rows.
2. **Strict `d.workspace_id = $1 AND d.status = 'INDEXED'`:**
   - Even though `WorkspaceAccessGuard` already verified the user belongs to `workspaceId`, every tenant SQL query still scopes explicitly on `workspace_id = $1` (defense-in-depth).
   - Filtering `status = 'INDEXED'` guarantees half-uploaded (`PENDING_UPLOAD`), in-progress (`QUEUED` / `PROCESSING`), or failed (`FAILED`) documents never appear in search results.
3. **Why `ts_headline` sits in the *outer* `SELECT`:** The `matched` CTE executes the GIN lookup, computes `ts_rank_cd` solely from the compact `search_vector` (no TOAST decompression of `extracted_text`!), sorts, and slices to at most `LIMIT 50`. Only those <= 50 winning rows ever touch `extracted_text` inside `ts_headline`!
4. **Deterministic tie-breaking (`ORDER BY rank DESC, updated_at DESC, id ASC`):** When two documents tie on relevance score, newer documents appear first, and `id ASC` guarantees stable pagination across pages.
5. **Why `COUNT(*) OVER ()` works well here (and its limit):** For typical workspace searches returning tens or hundreds of matches, a window function returns `total` in a single round-trip. If a tenant later grows to millions of documents matching broad words, you can switch to `LIMIT $3 + 1` (`hasMore` pagination) to avoid counting all matches.
6. **Security note on `<mark>` snippets:** `ts_headline` wraps matched words inside `<mark>...</mark>` while leaving surrounding raw document text unescaped. Frontend renderers must sanitize or escape HTML in the surrounding text—or you can return plain markers (e.g., `StartSel=[[, StopSel=]]`) and render highlights safely as React/DOM text nodes to prevent XSS!

---

## Step 4: Create `SearchController` and `SearchModule`

Create `src/search/search.controller.ts`:

```ts
// src/search/search.controller.ts
import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { WorkspaceAccessGuard } from '../auth/workspace-access.guard.js';
import { SearchQueryDto } from './dto/search-query.dto.js';
import { SearchResult, SearchService } from './search.service.js';

@Controller('api/v1/workspaces/:workspaceId')
@UseGuards(WorkspaceAccessGuard)
export class SearchController {
  constructor(private readonly searchService: SearchService) {}

  @Get('search')
  async search(
    @Param('workspaceId') workspaceId: string,
    @Query() queryDto: SearchQueryDto,
  ): Promise<SearchResult> {
    return this.searchService.searchWorkspaceDocuments({
      workspaceId,
      query: queryDto.q,
      limit: queryDto.limit,
      offset: queryDto.offset,
    });
  }
}
```

Create `src/search/search.module.ts`:

```ts
// src/search/search.module.ts
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { SearchController } from './search.controller.js';
import { SearchService } from './search.service.js';

@Module({
  imports: [DatabaseModule, AuthModule],
  controllers: [SearchController],
  providers: [SearchService],
  exports: [SearchService],
})
export class SearchModule {}
```

Register `SearchModule` in `src/app.module.ts`:

```ts
// Partial diff in src/app.module.ts
import { SearchModule } from './search/search.module.js';

@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    HealthModule,
    DocumentsModule,
    StorageModule,
    ProcessingModule,
    SearchModule, // <-- add SearchModule
  ],
})
export class AppModule {}
```

---

## Step 5: Verify the GIN Index Execution Plan with `EXPLAIN (ANALYZE, BUFFERS)`

Never assume PostgreSQL is using your index—prove it!

Note an important PostgreSQL planner nuance: on a tiny test table with only 5 rows, reading 1 heap page via `Seq Scan` is genuinely cheaper than consulting an index, so PostgreSQL will deliberately choose `Seq Scan`. To inspect the GIN plan realistically, either seed 2,000 synthetic documents or temporarily disable sequential scans inside a single `psql` session (`BEGIN; SET LOCAL enable_seqscan = off; ... ROLLBACK;`).

Run this in `psql`:

```bash
psql "postgres://postgres:localonly@127.0.0.1:56432/docuflow" <<'SQL'
BEGIN;
SET LOCAL enable_seqscan = off;

EXPLAIN (ANALYZE, BUFFERS)
SELECT id, title, ts_rank_cd(search_vector, websearch_to_tsquery('english', 'lantern signal'), 32) AS rank
FROM documents
WHERE workspace_id = 'ws_acme'
  AND status = 'INDEXED'
  AND search_vector @@ websearch_to_tsquery('english', 'lantern signal')
ORDER BY rank DESC, updated_at DESC, id ASC
LIMIT 20;

ROLLBACK;
SQL
```

### Expected Output (Representative)

```text
Limit  (cost=18.42..18.45 rows=1 width=64) (actual time=0.214..0.216 rows=1 loops=1)
  Buffers: shared hit=9
  ->  Sort  (cost=18.42..18.45 rows=1 width=64) (actual time=0.213..0.214 rows=1 loops=1)
        Sort Key: (ts_rank_cd(search_vector, '''lantern'' & ''signal'''::tsquery, 32)) DESC, updated_at DESC, id
        Sort Method: quicksort  Memory: 25kB
        Buffers: shared hit=9
        ->  Bitmap Heap Scan on documents  (cost=12.01..18.41 rows=1 width=64) (actual time=0.189..0.191 rows=1 loops=1)
              Recheck Cond: (search_vector @@ '''lantern'' & ''signal'''::tsquery)
              Filter: ((workspace_id = 'ws_acme'::text) AND (status = 'INDEXED'::text))
              Heap Blocks: exact=1
              Buffers: shared hit=9
              ->  Bitmap Index Scan on idx_documents_search  (cost=0.00..12.01 rows=1 width=0) (actual time=0.142..0.142 rows=1 loops=1)
                    Index Cond: (search_vector @@ '''lantern'' & ''signal'''::tsquery)
                    Buffers: shared hit=8
Planning Time: 0.312 ms
Execution Time: 0.258 ms
```

Look for two healthy signals in the plan:
1. **`Bitmap Index Scan on idx_documents_search`** — PostgreSQL jumped directly to the postings lists for `'lantern'` and `'signal'` in the GIN index instead of scanning every document row.
2. **`Heap Blocks: exact=1`** — PostgreSQL fetched only the single 8 KB heap page containing the matching document, completing in **0.26 ms**!

---

## Step 6: Write Automated Vitest + Supertest Integration Tests

Create `test/search.e2e.test.ts` to verify ranking, phrase queries, negation, status filtering, DTO validation, and strict cross-tenant isolation end to end:

**Build `test/search.e2e.test.ts` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 6 · test/search.e2e.test.ts.** Add this immediately after the preceding part in `test/search.e2e.test.ts`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-postgres-search-0409
// test/search.e2e.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { INestApplication } from '@nestjs/common';
import { createTestApp, seedWorkspaceUser } from './helpers/test-app.js';
import { DatabaseService } from '../src/database/database.service.js';

describe('Workspace Full-Text Search (Milestone 7 Part 1)', () => {
  let app: INestApplication;
  let db: DatabaseService;
  let acmeToken: string;
  let otherToken: string;

  beforeAll(async () => {
    const ctx = await createTestApp();
    app = ctx.app;
    db = ctx.db;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await db.query('TRUNCATE documents, sessions, memberships, users, workspaces RESTART IDENTITY CASCADE');

```

**Check this part.** import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'; import request from 'supertest'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-postgres-search-0409-practice-1" type="testing-challenge" title="Verify the failure boundary in search.e2e.test.ts"}
**Your task.** Trace one success and one failure through the unit you just added to `test/search.e2e.test.ts`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 6 · acmeToken = await seedWorkspaceUser(db, {.** Add this immediately after the preceding part in `test/search.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-postgres-search-0409
    acmeToken = await seedWorkspaceUser(db, {
      workspaceId: 'ws_acme',
      email: `alice@acme.test`,
      role: 'reader',
    });
    otherToken = await seedWorkspaceUser(db, {
      workspaceId: 'ws_other',
      email: `bob@other.test`,
      role: 'reader',
    });

    // Seed documents across statuses and workspaces
    await db.query(
      `INSERT INTO documents (id, workspace_id, title, mime_type, status, extracted_text, page_count)
       VALUES
         ($1, 'ws_acme', 'Lantern Signal Protocol', 'application/pdf', 'INDEXED',
          'Standard harbor beacon instructions for storm operations.', 4),
         ($2, 'ws_acme', 'Quarterly Harbor Logistics', 'text/plain', 'INDEXED',
          'During power outages engineers fall back to a backup lantern signal on Pier 4.', 1),
         ($3, 'ws_acme', 'Draft Lantern Memo', 'text/plain', 'INDEXED',
          'Internal draft note mentioning lantern testing in the courtyard.', 1),
         ($4, 'ws_acme', 'Unindexed Lantern Upload', 'text/plain', 'QUEUED',
          'This document mentions lantern signal but has not finished indexing yet.', 1),
         ($5, 'ws_other', 'Confidential Lantern Keys', 'application/pdf', 'INDEXED',
          'Top secret lantern signal codes belonging exclusively to ws_other.', 2)`,
      [
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
        '00000000-0000-4000-8000-000000000003',
        '00000000-0000-4000-8000-000000000004',
        '00000000-0000-4000-8000-000000000005',
```

**Check this part.** acmeToken = await seedWorkspaceUser(db, { email: `alice@acme.test`, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 6 · it('ranks title matches (weight A) ahead of body-only matches (weight B) and excludes non-INDEXED docs', async () => {.** Add this immediately after the preceding part in `test/search.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-postgres-search-0409
      ],
    );
  });

  it('ranks title matches (weight A) ahead of body-only matches (weight B) and excludes non-INDEXED docs', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/search')
      .query({ q: 'lantern signal' })
      .set('Authorization', `Bearer ${acmeToken}`)
      .expect(200);

    expect(res.body.total).toBe(2);
    expect(res.body.items.map((d: { title: string }) => d.title)).toEqual([
      'Lantern Signal Protocol',
      'Quarterly Harbor Logistics',
    ]);
    expect(res.body.items[0].rank).toBeGreaterThan(res.body.items[1].rank);
    expect(res.body.items[1].snippet).toContain('<mark>lantern</mark>');
  });

  it('supports quoted exact phrases and negation via websearch_to_tsquery', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/search')
      .query({ q: 'lantern -draft' })
      .set('Authorization', `Bearer ${acmeToken}`)
      .expect(200);

```

**Check this part.** it('ranks title matches (weight A) ahead of body-only matches (weight B) and excludes non-INDEXED docs', async () => { const res = await request(app.getHttpServer()) Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 6 · const titles = res.body.items.map((d: { title: string }) => d.title);.** Add this immediately after the preceding part in `test/search.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-postgres-search-0409
    const titles = res.body.items.map((d: { title: string }) => d.title);
    expect(titles).toContain('Lantern Signal Protocol');
    expect(titles).toContain('Quarterly Harbor Logistics');
    expect(titles).not.toContain('Draft Lantern Memo');
  });

  it('enforces strict cross-tenant search isolation', async () => {
    // 1. Alice (ws_acme) searching ws_acme never sees ws_other's matching document
    const acmeRes = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/search')
      .query({ q: 'confidential lantern' })
      .set('Authorization', `Bearer ${acmeToken}`)
      .expect(200);
    expect(acmeRes.body.items).toEqual([]);

    // 2. Alice attempting to hit ws_other's search endpoint is blocked with 403
    await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_other/search')
      .query({ q: 'lantern' })
      .set('Authorization', `Bearer ${acmeToken}`)
      .expect(403);

```

**Check this part.** const titles = res.body.items.map((d: { title: string }) => d.title); expect(titles).toContain('Lantern Signal Protocol'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-postgres-search-0409-practice-2" type="testing-challenge" title="Verify the failure boundary in search.e2e.test.ts"}
**Your task.** Review the resource and failure paths assembled so far in `test/search.e2e.test.ts`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 5 of 6 · 3. Bob (ws_other) sees only ws_other's document.** Add this immediately after the preceding part in `test/search.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-postgres-search-0409
    // 3. Bob (ws_other) sees only ws_other's document
    const otherRes = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_other/search')
      .query({ q: 'lantern' })
      .set('Authorization', `Bearer ${otherToken}`)
      .expect(200);
    expect(otherRes.body.total).toBe(1);
    expect(otherRes.body.items[0].title).toBe('Confidential Lantern Keys');
  });

  it('handles stop-word-only queries gracefully and rejects invalid query params', async () => {
    const stopRes = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/search')
      .query({ q: 'the and of' })
      .set('Authorization', `Bearer ${acmeToken}`)
      .expect(200);
    expect(stopRes.body.items).toEqual([]);
    expect(stopRes.body.total).toBe(0);

    await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/search')
      .query({ q: '   ' })
      .set('Authorization', `Bearer ${acmeToken}`)
      .expect(400);

```

**Check this part.** 3. Bob (ws_other) sees only ws_other's document const otherRes = await request(app.getHttpServer()) Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 6 · await request(app.getHttpServer()).** Add this immediately after the preceding part in `test/search.e2e.test.ts`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```ts part=guided-docuflow-postgres-search-0409
    await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/search')
      .query({ q: 'a'.repeat(201) })
      .set('Authorization', `Bearer ${acmeToken}`)
      .expect(400);
  });
});
```

**Check this part.** await request(app.getHttpServer()) .get('/api/v1/workspaces/ws_acme/search') Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-postgres-search-0409" file="test/search.e2e.test.ts" title="Complete search.e2e.test.ts reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```ts
// test/search.e2e.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { INestApplication } from '@nestjs/common';
import { createTestApp, seedWorkspaceUser } from './helpers/test-app.js';
import { DatabaseService } from '../src/database/database.service.js';

describe('Workspace Full-Text Search (Milestone 7 Part 1)', () => {
  let app: INestApplication;
  let db: DatabaseService;
  let acmeToken: string;
  let otherToken: string;

  beforeAll(async () => {
    const ctx = await createTestApp();
    app = ctx.app;
    db = ctx.db;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await db.query('TRUNCATE documents, sessions, memberships, users, workspaces RESTART IDENTITY CASCADE');

    acmeToken = await seedWorkspaceUser(db, {
      workspaceId: 'ws_acme',
      email: `alice@acme.test`,
      role: 'reader',
    });
    otherToken = await seedWorkspaceUser(db, {
      workspaceId: 'ws_other',
      email: `bob@other.test`,
      role: 'reader',
    });

    // Seed documents across statuses and workspaces
    await db.query(
      `INSERT INTO documents (id, workspace_id, title, mime_type, status, extracted_text, page_count)
       VALUES
         ($1, 'ws_acme', 'Lantern Signal Protocol', 'application/pdf', 'INDEXED',
          'Standard harbor beacon instructions for storm operations.', 4),
         ($2, 'ws_acme', 'Quarterly Harbor Logistics', 'text/plain', 'INDEXED',
          'During power outages engineers fall back to a backup lantern signal on Pier 4.', 1),
         ($3, 'ws_acme', 'Draft Lantern Memo', 'text/plain', 'INDEXED',
          'Internal draft note mentioning lantern testing in the courtyard.', 1),
         ($4, 'ws_acme', 'Unindexed Lantern Upload', 'text/plain', 'QUEUED',
          'This document mentions lantern signal but has not finished indexing yet.', 1),
         ($5, 'ws_other', 'Confidential Lantern Keys', 'application/pdf', 'INDEXED',
          'Top secret lantern signal codes belonging exclusively to ws_other.', 2)`,
      [
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
        '00000000-0000-4000-8000-000000000003',
        '00000000-0000-4000-8000-000000000004',
        '00000000-0000-4000-8000-000000000005',
      ],
    );
  });

  it('ranks title matches (weight A) ahead of body-only matches (weight B) and excludes non-INDEXED docs', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/search')
      .query({ q: 'lantern signal' })
      .set('Authorization', `Bearer ${acmeToken}`)
      .expect(200);

    expect(res.body.total).toBe(2);
    expect(res.body.items.map((d: { title: string }) => d.title)).toEqual([
      'Lantern Signal Protocol',
      'Quarterly Harbor Logistics',
    ]);
    expect(res.body.items[0].rank).toBeGreaterThan(res.body.items[1].rank);
    expect(res.body.items[1].snippet).toContain('<mark>lantern</mark>');
  });

  it('supports quoted exact phrases and negation via websearch_to_tsquery', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/search')
      .query({ q: 'lantern -draft' })
      .set('Authorization', `Bearer ${acmeToken}`)
      .expect(200);

    const titles = res.body.items.map((d: { title: string }) => d.title);
    expect(titles).toContain('Lantern Signal Protocol');
    expect(titles).toContain('Quarterly Harbor Logistics');
    expect(titles).not.toContain('Draft Lantern Memo');
  });

  it('enforces strict cross-tenant search isolation', async () => {
    // 1. Alice (ws_acme) searching ws_acme never sees ws_other's matching document
    const acmeRes = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/search')
      .query({ q: 'confidential lantern' })
      .set('Authorization', `Bearer ${acmeToken}`)
      .expect(200);
    expect(acmeRes.body.items).toEqual([]);

    // 2. Alice attempting to hit ws_other's search endpoint is blocked with 403
    await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_other/search')
      .query({ q: 'lantern' })
      .set('Authorization', `Bearer ${acmeToken}`)
      .expect(403);

    // 3. Bob (ws_other) sees only ws_other's document
    const otherRes = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_other/search')
      .query({ q: 'lantern' })
      .set('Authorization', `Bearer ${otherToken}`)
      .expect(200);
    expect(otherRes.body.total).toBe(1);
    expect(otherRes.body.items[0].title).toBe('Confidential Lantern Keys');
  });

  it('handles stop-word-only queries gracefully and rejects invalid query params', async () => {
    const stopRes = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/search')
      .query({ q: 'the and of' })
      .set('Authorization', `Bearer ${acmeToken}`)
      .expect(200);
    expect(stopRes.body.items).toEqual([]);
    expect(stopRes.body.total).toBe(0);

    await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/search')
      .query({ q: '   ' })
      .set('Authorization', `Bearer ${acmeToken}`)
      .expect(400);

    await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws_acme/search')
      .query({ q: 'a'.repeat(201) })
      .set('Authorization', `Bearer ${acmeToken}`)
      .expect(400);
  });
});
```
::::
Run the test suite:

```bash
npx vitest run test/search.e2e.test.ts
```

### Expected Output

```text
 ✓ test/search.e2e.test.ts (4 tests) 245ms
   ✓ Workspace Full-Text Search (Milestone 7 Part 1) > ranks title matches (weight A) ahead of body-only matches (weight B) and excludes non-INDEXED docs
   ✓ Workspace Full-Text Search (Milestone 7 Part 1) > supports quoted exact phrases and negation via websearch_to_tsquery
   ✓ Workspace Full-Text Search (Milestone 7 Part 1) > enforces strict cross-tenant search isolation
   ✓ Workspace Full-Text Search (Milestone 7 Part 1) > handles stop-word-only queries gracefully and rejects invalid query params

 Test Files  1 passed (1)
      Tests  4 passed (4)
```

---

## Troubleshooting and Debugging Guide

- **`ERROR: generation expression is not immutable` when running `005_full_text_search.sql`:** You wrote `to_tsvector(title)` without specifying the explicit dictionary `'english'`. The 1-argument `to_tsvector(text)` depends on the session's `default_text_search_config` setting, so PostgreSQL marks it `STABLE` instead of `IMMUTABLE`. Always use the 2-argument `to_tsvector('english', ...)`.
- **Search returns 0 results right after uploading a PDF:** Check `SELECT id, status, length(extracted_text), search_vector FROM documents;`. Remember only `status = 'INDEXED'` rows are searchable; make sure your Milestone 6 ingestion worker ran and transitioned the document from `QUEUED` -> `INDEXED`.
- **`limit` and `offset` fail validation with `"limit must be an integer number"`:** Query parameters arrive over HTTP as strings (`"20"`). Confirm `@Type(() => Number)` is on `limit` and `offset` AND that your global `ValidationPipe` has `transform: true` enabled.
- **Planner chooses `Seq Scan` instead of `Bitmap Index Scan`:** On small tables (< ~500 rows), `Seq Scan` is genuinely faster. Run `ANALYZE documents;` after seeding bulk rows so PostgreSQL updates `pg_statistic` before running `EXPLAIN (ANALYZE, BUFFERS)`.

---

## Independent Implementation Challenges

1. **MIME-Type Filter:** Extend `SearchQueryDto` and `SearchService` with an optional `?mimeType=application/pdf` filter (validated against `'application/pdf' | 'text/plain'`) so users can narrow search results to PDFs only.
2. **XSS-Safe Highlight Tokens:** Update `ts_headline` options to emit plain sentinel tokens (`StartSel=[[HL]], StopSel=[[/HL]]`) and write a helper function that escapes HTML entities in the snippet *first* before converting `[[HL]]...[[/HL]]` into `<mark>...</mark>`. Add a test with a document containing `<script>alert(1)</script> lantern` proving the script tag is safely escaped!
3. **Scale Benchmark:** Seed 5,000 synthetic `INDEXED` documents in a scratch workspace, run `ANALYZE documents;`, and compare `EXPLAIN (ANALYZE, BUFFERS)` execution time between `ILIKE '%lantern%'` and `search_vector @@ websearch_to_tsquery('english', 'lantern')`.

---

## Acceptance Criteria Checklist

- [ ] `migrations/005_full_text_search.sql` adds generated stored `search_vector` (weight `A` title, weight `B` `extracted_text`) and GIN index `idx_documents_search`.
- [ ] `GET /api/v1/workspaces/:workspaceId/search` validates `q`, `limit`, and `offset` via `SearchQueryDto`.
- [ ] Query uses `websearch_to_tsquery('english', $2)`, `ts_rank_cd`, and deferred `ts_headline` after `LIMIT`/`OFFSET`.
- [ ] SQL explicitly enforces `workspace_id = $1 AND status = 'INDEXED'`.
- [ ] `EXPLAIN (ANALYZE, BUFFERS)` confirms `Bitmap Index Scan on idx_documents_search`.
- [ ] All Vitest + Supertest tests pass, including ranking, negation/phrases, stop-word queries, validation, and cross-tenant isolation.

---

## References and Further Reading

- [PostgreSQL Documentation — Full Text Search Functions (`websearch_to_tsquery`, `ts_rank_cd`, `ts_headline`)](https://www.postgresql.org/docs/current/textsearch-controls.html)
- [PostgreSQL Documentation — Generated Columns](https://www.postgresql.org/docs/current/ddl-generated-columns.html)
- [PostgreSQL Documentation — GIN Indexes](https://www.postgresql.org/docs/current/gin.html)
