## What We Are Building in This Lesson & Why

**Where We Left Off:** In Lesson 28, your BullMQ background worker began extracting document text asynchronously and saving it into PostgreSQL. Now imagine Acme Legal has 50,000 uploaded contracts and a lawyer searches for `"indemnity clause"`—or accidentally mistypes `"indemnty"`. If we ran SQL `ILIKE '%indemnty%'` in PostgreSQL, the database would have to scan every single row character by character, completely miss the typo, and return results in no particular relevance order!

In [Lesson 29 — Concepts](/lesson/29-concepts), Sriniously introduced **inverted indexes**, **Apache Lucene**, **Elasticsearch**, **BM25 relevance scoring**, **field boosting**, **`text` vs. `keyword` mappings**, and **typo-tolerant search**.

Today, you will add **Elasticsearch** to DocuFlow for the very first time and connect it directly to your Lesson 28 BullMQ worker! Don't worry if you have never installed or queried Elasticsearch before—we will explain every concept in plain English and verify it live with `curl`:

1. Boot a single-node **Elasticsearch 8** container in Docker Compose.
2. Create an explicit `docuflow-documents` index mapping that separates **`text`** fields (`title`, `extractedText`) from **`keyword`** fields (`workspaceId`, `status`, `mimeType`).
3. Index documents automatically inside your **BullMQ `DocumentIngestionProcessor`** (and keep deletions in sync).
4. Build a tenant-scoped, typo-tolerant, BM25-ranked search endpoint (`GET /api/v1/workspaces/:workspaceId/documents/search?q=...`) with **title boosting (`title^3`)** and **`<mark>` highlights**.

> [!IMPORTANT]
> **Stay on Schedule:** PostgreSQL remains DocuFlow's **System of Record**. Never delete columns from PostgreSQL or query Elasticsearch for normal CRUD lookups like `GET /documents/:id`!

---

## Plain-English Primer: Elasticsearch, Inverted Indexes & `text` vs. `keyword`

If you have never used **Elasticsearch** before, here is the simplest way to understand how it works:

1. **Elasticsearch (Port `9200`) = A Back-of-the-Book Index Server:** Imagine a 1,000-page textbook. Instead of reading every page from start to finish to find the word `"indemnity"`, you flip to the **index at the back of the book**, which immediately lists `"indemnity -> pages 12, 87, 304"`. Elasticsearch (built on Apache Lucene) builds that exact **inverted index** for all of DocuFlow's documents—and you talk to it over plain HTTP JSON!
2. **Index & Mapping:** An Elasticsearch **Index** (ours is `docuflow-documents`) is roughly like a table, and its **Mapping** is its schema. The #1 rule for beginners is choosing the right field type:
   - **`text`:** Split into lowercase words (tokens) for full-text search, relevance ranking, and typo tolerance. Use for `title` and `extractedText`.
   - **`keyword`:** Kept as one exact, unbroken value for strict filtering. Use for `workspaceId`, `status`, and `mimeType`.
3. **BM25 Relevance & Field Boosting (`title^3`):** BM25 is the scoring formula Elasticsearch uses to put the best matches at the top. Writing `title^3` tells Elasticsearch: *"A match in a document's title is **3× more important** than a match buried in the body text."*
4. **`bool.filter` vs. `bool.must`:** Putting `workspaceId` inside `bool.filter` guarantees **strict multi-tenant isolation** (Acme Legal never sees Globex Finance's hits) and lets Elasticsearch cache the filter without distorting BM25 scores.

> [!TIP]
> **Read the Official Docs (5–10 minutes):** Bookmark and skim these official guides before you start coding:
> - [Elasticsearch Reference Guide](https://www.elastic.co/guide/en/elasticsearch/reference/current/index.html) — Official overview of indices, REST APIs, and cluster basics.
> - [Elasticsearch Mapping (`text` vs. `keyword`)](https://www.elastic.co/guide/en/elasticsearch/reference/current/mapping-types.html) — Why IDs/enums use `keyword` and searchable prose uses `text`.
> - [Elasticsearch Query DSL (`bool`, `multi_match`, `highlight`)](https://www.elastic.co/guide/en/elasticsearch/reference/current/query-dsl.html) — Official syntax for filtering, boosting, fuzziness, and snippets.
> - [Official `@elastic/elasticsearch` Node.js Client](https://www.elastic.co/guide/en/elasticsearch/client/javascript-api/current/index.html) & [NestJS Lifecycle Events (`OnModuleInit`)](https://docs.nestjs.com/fundamentals/lifecycle-events).

---

## Requirements & Expected Behavior

Your Elasticsearch integration in `docuflow/` must satisfy all five requirements:

| Requirement | Expected Behavior |
|---|---|
| **Explicit Mapping on Boot** | On NestJS startup (`OnModuleInit`), `SearchService` ensures `docuflow-documents` exists with `text` (`title`, `extractedText`) and `keyword` (`workspaceId`, `status`, `mimeType`) mappings. |
| **Async Indexing from BullMQ** | After `DocumentIngestionProcessor` commits `INDEXED` in PostgreSQL, it indexes the document into Elasticsearch using the Postgres UUID as `_id` (making re-indexing **idempotent**). |
| **Strict Tenant Isolation** | `GET /api/v1/workspaces/:workspaceId/documents/search?q=...` **always** filters by `{ term: { workspaceId } }` inside `bool.filter`. |
| **BM25 + Typos + Highlights** | Uses `multi_match` on `['title^3', 'extractedText']` with `fuzziness: 'AUTO'` and returns `<mark>...</mark>` highlight snippets + `_score`. |
| **Delete Sync** | Deleting a document via `DELETE .../documents/:id` removes it from both PostgreSQL and Elasticsearch (safely ignoring `404` if it was never indexed). |

---

## Step-by-Step Implementation Guidance

### Step 1 — Start Elasticsearch 8 Locally & Verify with `curl`

Add a single-node Elasticsearch 8 service (with security disabled for local dev only) to your `docker-compose.yml`:

```yaml
  elasticsearch:
    image: docker.elastic.co/elasticsearch/elasticsearch:8.15.0
    container_name: docuflow-es
    environment:
      - discovery.type=single-node
      - xpack.security.enabled=false
      - "ES_JAVA_OPTS=-Xms512m -Xmx512m"
    ports:
      - "9200:9200"
```

Start Elasticsearch and install the official TypeScript client:

```bash
docker compose up -d elasticsearch
npm install @elastic/elasticsearch
```

Give it ~15 seconds to boot, then ping it directly with `curl`:

```bash
curl http://localhost:9200
# Expected: JSON showing cluster_name and version.number: "8.15.0"
```

### Step 2 — Worked Example (Line-by-Line): Build `SearchService`

Create `src/search/search.service.ts` (and export it from `src/search/search.module.ts`):

```typescript
import { Client } from '@elastic/elasticsearch';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';

export const DOCUMENTS_INDEX = 'docuflow-documents';

export interface IndexedDocument {
  workspaceId: string;
  title: string;
  extractedText: string;
  mimeType: string;
  status: string;
  createdAt: string;
}

@Injectable()
export class SearchService implements OnModuleInit {
  private readonly logger = new Logger(SearchService.name);
  private readonly client: Client;

  constructor() {
    this.client = new Client({
      node: process.env.ELASTICSEARCH_URL ?? 'http://localhost:9200',
    });
  }

  async onModuleInit(): Promise<void> {
    await this.ensureDocumentsIndex();
  }

  private async ensureDocumentsIndex(): Promise<void> {
    const exists = await this.client.indices.exists({ index: DOCUMENTS_INDEX });
    if (exists) return;

    await this.client.indices.create({
      index: DOCUMENTS_INDEX,
      mappings: {
        properties: {
          workspaceId: { type: 'keyword' },
          status: { type: 'keyword' },
          mimeType: { type: 'keyword' },
          title: { type: 'text' },
          extractedText: { type: 'text' },
          createdAt: { type: 'date' },
        },
      },
    });
    this.logger.log(`Created Elasticsearch index "${DOCUMENTS_INDEX}"`);
  }

  async indexDocument(documentId: string, doc: IndexedDocument): Promise<void> {
    await this.client.index({
      index: DOCUMENTS_INDEX,
      id: documentId, // Using the Postgres UUID makes re-indexing idempotent!
      document: doc,
    });
  }

  async deleteDocument(documentId: string): Promise<void> {
    await this.client.delete(
      { index: DOCUMENTS_INDEX, id: documentId },
      { ignore: [404] },
    );
  }

  async searchDocuments(workspaceId: string, query: string, limit = 20, offset = 0) {
    const response = await this.client.search<IndexedDocument>({
      index: DOCUMENTS_INDEX,
      from: offset,
      size: limit,
      query: {
        bool: {
          filter: [{ term: { workspaceId } }],
          must: [
            {
              multi_match: {
                query,
                fields: ['title^3', 'extractedText'],
                fuzziness: 'AUTO',
              },
            },
          ],
        },
      },
      highlight: {
        pre_tags: ['<mark>'],
        post_tags: ['</mark>'],
        fields: {
          title: {},
          extractedText: { fragment_size: 160, number_of_fragments: 2 },
        },
      },
    });

    return {
      total:
        typeof response.hits.total === 'number'
          ? response.hits.total
          : (response.hits.total?.value ?? 0),
      hits: response.hits.hits.map((hit) => ({
        id: hit._id,
        score: hit._score,
        title: hit._source?.title,
        mimeType: hit._source?.mimeType,
        status: hit._source?.status,
        highlights: hit.highlight ?? {},
      })),
    };
  }
}
```

**What each piece does (line by line):**
- `implements OnModuleInit`: Runs `ensureDocumentsIndex()` automatically when NestJS boots so the mapping is always ready before the first search arrives.
- `workspaceId: { type: 'keyword' }` vs `title: { type: 'text' }`: Keeps UUIDs exact for filtering while tokenizing titles and extracted text for full-text search.
- `id: documentId`: Using the PostgreSQL UUID as Elasticsearch's `_id` means if a BullMQ job retries, Elasticsearch overwrites the same entry cleanly instead of creating duplicates!
- `bool.filter: [{ term: { workspaceId } }]`: Hard-locks every search to a single tenant's workspace.
- `fields: ['title^3', 'extractedText']` + `fuzziness: 'AUTO'`: Boosts title matches 3× and forgives 1–2 character typos automatically.
- `highlight`: Wraps matching words in `<mark>...</mark>` so a frontend can highlight them right away.
- `{ ignore: [404] }` in `deleteDocument`: Prevents an error if a user deletes a document that was never indexed yet.

### Step 3 — Now Your Turn: Wire `SearchService` into BullMQ, `DELETE`, and Your Search Route

1. **In `DocumentIngestionProcessor` (from Lesson 28):** Inject `SearchService`. Right after your PostgreSQL transaction commits `INDEXED`, call `await this.searchService.indexDocument(doc.id, { workspaceId: doc.workspaceId, title: doc.title, extractedText, mimeType: doc.mimeType, status: DocumentStatus.INDEXED, createdAt: doc.createdAt.toISOString() })`.
   - *Bonus:* Because this runs inside BullMQ, if Elasticsearch has a temporary hiccup, BullMQ automatically retries it with exponential backoff!
2. **In `DocumentsService.remove()`:** After deleting the document from PostgreSQL, call `await this.searchService.deleteDocument(documentId)`.
3. **In `DocumentsController`:** Add `@Get('search')` accepting validated query params `q` (required non-empty string), `limit` (default `20`, max `100`), and `offset` (default `0`).
   - *Remember Lesson 12's routing rule:* Place `@Get('search')` **above** `@Get(':documentId')` so NestJS doesn't mistake `"search"` for a document UUID!

---

## Exercises & Independent Challenges

### Exercise 1 — Add Optional `mimeType` Facet Filtering
Extend `searchDocuments()` to accept an optional `mimeType` query param (e.g., `?q=contract&mimeType=application/pdf`). When provided, push `{ term: { mimeType } }` into `bool.filter`—using our `keyword` mapping without changing BM25 scores.

### Exercise 2 — Build a Bulk Re-Index Script
Because Elasticsearch is a derived search index (and PostgreSQL is the source of truth), teams sometimes need to rebuild the search index from scratch. Write `scripts/reindex-elasticsearch.ts` that reads all `INDEXED` documents from PostgreSQL in batches of 500 and bulk-loads them into Elasticsearch with `client.helpers.bulk(...)`.

---

## Testing & Verification Instructions

Run these commands to prove your search index, ranking, typo tolerance, and tenant isolation all work:

```bash
# 1. Verify your explicit mapping directly in Elasticsearch
curl -s http://localhost:9200/docuflow-documents/_mapping | jq
# Expected: workspaceId/status/mimeType are "keyword"; title/extractedText are "text".

# 2. Create and enqueue 3 documents:
#    - Workspace A, Doc 1: title "Master Service Agreement & Indemnity Clause"
#    - Workspace A, Doc 2: title "Quarterly Notes" (with "indemnity" in body text)
#    - Workspace B, Doc 3: title "Indemnity Policy"
#    Wait ~1–2 seconds for BullMQ + Elasticsearch refresh.

# 3. Search Workspace A with an intentional typo ("indemnty"):
curl -s "http://localhost:3000/api/v1/workspaces/<ws-A-uuid>/documents/search?q=indemnty" | jq
# Expected:
# - Doc 1 ranks HIGHER than Doc 2 (higher "score" because of title^3).
# - Workspace B's Doc 3 is NEVER returned (strict tenant isolation!).
# - "highlights" contains <mark>-wrapped snippets.

# 4. Delete Doc 1 and search again (after ~1s):
curl -i -X DELETE http://localhost:3000/api/v1/workspaces/<ws-A-uuid>/documents/<doc-1-uuid>
curl -s "http://localhost:3000/api/v1/workspaces/<ws-A-uuid>/documents/search?q=indemnty" | jq
# Expected: Doc 1 is gone from both PostgreSQL and Elasticsearch!
```

---

## Acceptance Criteria

- [ ] Elasticsearch 8 runs via Docker Compose and `docuflow-documents` is created on boot with explicit `text` (`title`, `extractedText`) and `keyword` (`workspaceId`, `status`, `mimeType`) mappings.
- [ ] `DocumentIngestionProcessor` indexes documents asynchronously into Elasticsearch using the PostgreSQL UUID as `_id`.
- [ ] `GET /api/v1/workspaces/:workspaceId/documents/search?q=...` is placed above `@Get(':documentId')`, filters by `workspaceId` in `bool.filter`, ranks via BM25 (`title^3`), tolerates typos (`fuzziness: 'AUTO'`), and returns `<mark>` highlights.
- [ ] Deleting a document removes it from both PostgreSQL and Elasticsearch.
- [ ] Cross-tenant test confirms Workspace A queries never return Workspace B documents.
- [ ] I skimmed the [Elasticsearch Mapping](https://www.elastic.co/guide/en/elasticsearch/reference/current/mapping-types.html) and [Query DSL](https://www.elastic.co/guide/en/elasticsearch/reference/current/query-dsl.html) docs, and committed my work.
