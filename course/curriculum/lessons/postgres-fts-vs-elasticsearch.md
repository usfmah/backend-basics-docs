## Prerequisites and Learning Objectives

Before starting this lesson, review [Full-Text Search, Tokenization, Inverted Indexes, and BM25 Ranking](/lesson/full-text-search-inverted-indexes), [PostgreSQL Job Queues, Leases, Fencing, and Transactional Outbox](/lesson/postgres-queues-transactional-outbox), and [Database Storage Engines, WAL, and B-Tree Indexes](/lesson/storage-pages-wal-btrees).

By the end of this lesson, you will be able to:

- Explain PostgreSQL's built-in full-text search primitives: `tsvector`, `tsquery`, `setweight`, `websearch_to_tsquery`, `ts_rank_cd`, and `ts_headline`.
- Compare **GIN** and **GiST** index internals—including GIN's `fastupdate` pending list—and evaluate their read vs write trade-offs.
- Explain **Elasticsearch / Apache Lucene** internals: immutable inverted-index segments, near-real-time (NRT) refresh intervals, translogs, primary/replica shards, custom analyzers, fuzzy matching, and aggregations.
- Diagnose the **dual-write synchronization problem** between PostgreSQL and an external search engine, and solve it reliably using the **Transactional Outbox** pattern.
- Apply an honest, concrete engineering decision framework to choose between PostgreSQL FTS and Elasticsearch without hype or premature complexity.

---

## The Motivating Engineering Problem: One Engine or Two?

Every backend team building document search eventually hits the same architectural fork in the road:

> *"We already run PostgreSQL for our documents, workspaces, and permissions. Should we use PostgreSQL's built-in Full-Text Search, or should we stand up Elasticsearch?"*

Pick PostgreSQL FTS when you actually need typo-tolerant autocomplete across 200 million products with multi-language synonyms and faceted price histograms, and you will fight PostgreSQL's planner for months. Pick Elasticsearch prematurely for a 200,000-document SaaS app, and a small team suddenly owns a second distributed JVM cluster, shard rebalancing, schema mapping migrations, and a permanent data-synchronization pipeline between two databases.

To make the right call—and to build both cleanly in Lessons 64 and 66—we need to understand the exact internal mechanics of both systems.

---

## Inside PostgreSQL Full-Text Search

PostgreSQL ships with a full inverted-index text search engine directly inside the relational database.

### `tsvector` and `setweight`: The Stored Document Representation

`to_tsvector('english', text)` runs PostgreSQL's built-in text analysis pipeline (tokenizer -> English dictionary -> stop-word filter -> Snowball stemmer) and produces a sorted list of unique lexemes with their token positions and optional **weight labels** (`A`, `B`, `C`, `D`):

```sql
SELECT
  setweight(to_tsvector('english', 'Database Failover Runbook'), 'A') ||
  setweight(to_tsvector('english', 'Trigger failover when primary fails'), 'B');
```

Result:

```text
'databas':1A 'fail':8B 'failov':2A,5B 'primari':7B 'runbook':3A 'trigger':4B
```

Look at what PostgreSQL just computed:
- `'failov':2A,5B` records that the stemmed lexeme `failov` appeared at position `2` with weight `A` (title) and position `5` with weight `B` (body).
- Notice PostgreSQL automatically shifted the body's positions (`4, 5, 7, 8`) past the title's positions (`1, 2, 3`) when concatenating with `||`!
- In PostgreSQL 12+, we store this as a **generated stored column** directly on `documents`:

```sql
ALTER TABLE documents
  ADD COLUMN search_vector tsvector
  GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(extracted_text, '')), 'B')
  ) STORED;
```

Whenever any `INSERT` or `UPDATE` touches `title` or `extracted_text`, PostgreSQL atomically recomputes `search_vector` inside the **same ACID transaction**. Zero drift, zero external workers, zero lag.

### `tsquery` and Why `websearch_to_tsquery` Beats `to_tsquery`

To match a `tsvector`, you construct a `tsquery` and test it with the `@@` operator:

| Function | Input Example | Resulting `tsquery` | Safe for Untrusted User Input? |
| :--- | :--- | :--- | :--- |
| `to_tsquery('english', ...)` | `'database & failover'` | `'databas' & 'failov'` | **NO!** Throws SQL syntax error on raw spaces (`'database failover'`) or punctuation (`'c++'`). |
| `plainto_tsquery('english', ...)` | `'database failover'` | `'databas' & 'failov'` | Yes, but cannot express phrases, `OR`, or negation. |
| `phraseto_tsquery('english', ...)` | `'incident response'` | `'incid' <-> 'respons'` | Yes, forces strict adjacency (`<->`) on all terms. |
| **`websearch_to_tsquery('english', ...)`** | `'"incident response" OR failover -draft'` | `'incid' <-> 'respons' | 'failov' & !'draft'` | **YES!** Never throws syntax errors; supports familiar web-search quotes, `OR`, and `-exclude`. |

Always use `websearch_to_tsquery` for user-facing search bars.

### Relevance Ranking (`ts_rank` vs `ts_rank_cd`) and `ts_headline`

- `ts_rank(vector, query)`: Scores matches based on term frequency and weight labels (`{D: 0.1, C: 0.2, B: 0.4, A: 1.0}` by default).
- `ts_rank_cd(vector, query, normalization)`: **Cover Density** ranking—rewards documents where query terms appear **close together** in addition to weight labels. Passing normalization flag `32` divides rank by `rank + 1`, scaling scores cleanly into `[0, 1)`.
- **Important limitation:** Neither `ts_rank` nor `ts_rank_cd` computes corpus-wide **IDF** or true **BM25** natively, because computing `df(t)` per query across MVCC snapshots is expensive in standard PostgreSQL FTS.
- **`ts_headline('english', extracted_text, query, ...)`** generates highlighted snippets (`<b>failover</b>`) around matching terms. **Performance rule:** `ts_headline` must re-parse the raw `extracted_text` (decompressing TOAST). Never compute `ts_headline` across 50,000 matching rows before sorting and slicing—run the ranked query with `LIMIT 20` inside a CTE or subquery, and call `ts_headline` *only* on those 20 returned rows!

### GIN vs GiST Index Internals

PostgreSQL supports two index types for `tsvector` columns:

| Property | **GIN** (Generalized Inverted Index) | **GiST** (Generalized Search Tree) |
| :--- | :--- | :--- |
| **Data Structure** | True inverted index on disk: B-tree over unique lexemes pointing to compressed posting lists (or posting B-trees for very frequent terms). | Lossy fixed-length signature tree (like a hierarchical Bloom filter bitmask per document). |
| **Read Speed** | **~3x faster**; exact matches directly from index (except phrase `<->` recheck). | Slower; false positives force PostgreSQL to fetch and recheck heap tuples. |
| **Write / Update Cost** | **Higher:** Updating one document with 500 unique words touches 500 lexeme entries. | Lower: updates only one fixed-size signature. |
| **Index Size** | Larger (stores every unique lexeme + postings). | Smaller (compact bitmasks), though degrades when documents are very large. |
| **Best For** | Read-heavy document search (DocuFlow's default choice). | Heavily updated small-text columns or nearest-neighbor geometric queries. |

#### GIN's `fastupdate` Pending List
To avoid 500 random index-page writes on every single `INSERT`, PostgreSQL GIN enables `fastupdate = on` by default. New entries are appended sequentially to an unsorted **pending list** (up to `gin_pending_list_limit`, default 4 MB). Reads scan both the main GIN tree and the tiny pending list. When the pending list fills—or during `VACUUM`—PostgreSQL flushes it into the main GIN tree in one batch. Watch out: if one unlucky user write triggers a huge pending-list flush, it can cause an occasional write latency spike; tuning `autovacuum` or setting `gin_pending_list_limit = '2MB'` keeps flushes smooth.

---

## Inside Elasticsearch and Apache Lucene

**Elasticsearch** is a distributed search and analytics engine built on top of **Apache Lucene**, a high-performance Java inverted-index library.

### Immutable Lucene Segments and Near-Real-Time (NRT) Refresh

Updating a massive inverted index in place on disk is hard to lock and fragments storage. Lucene solves this with **immutability** (similar in spirit to LSM-trees):

1. Incoming document writes are appended to an in-memory **indexing buffer** AND an on-disk **translog** (Lucene's WAL for crash durability).
2. Every **refresh interval** (default **1 second**), Lucene converts the in-memory buffer into a brand-new, **immutable segment** written to the OS page cache. The moment a segment is opened, its documents become searchable—which is why Elasticsearch is **Near-Real-Time (NRT)**, not instant read-after-write!
3. Updates mark the old document ID as deleted in a lightweight `.del` bitset and write a new version into a newer segment.
4. Background **segment merges** periodically combine small segments into larger ones, physically purging deleted documents and compacting postings lists.

Because segments never change after creation, Lucene needs zero read locks, compresses postings aggressively, and lets the Linux OS page cache keep hot segments in RAM effortlessly.

### Distributed Architecture: Shards and Replicas

An Elasticsearch **index** (analogous to a logical collection) is partitioned into one or more **primary shards**, where every shard is an independent, self-contained Lucene index.

- **Routing:** By default, `shard = hash(_id) % number_of_primary_shards`. (For multi-tenant SaaS, custom `routing = workspaceId` places all of a tenant's documents on a single shard so queries hit 1 shard instead of fanning out across all shards!)
- **Replicas:** Each primary shard can have 1 or more **replica shards** on different nodes, providing both high availability (automatic failover) and horizontal read scaling.
- **Scatter-Gather Queries:** A coordinating node fans a search query out to one copy of every relevant shard, collects each shard's top-$K$ BM25 matches, merges and re-sorts them, and returns the final page.

### Capabilities Where Elasticsearch Shines

1. **Native Okapi BM25 across fields:** True corpus-wide IDF, length normalization, multi-field boosting (`title^3`, `extractedText`), and function-score decay (boosting newer documents).
2. **Custom Analyzer Chains:** Combine char filters, tokenizers, edge n-grams (instant search-as-you-type autocomplete), synonym dictionaries (`"k8s" => "kubernetes"`), and ICU analyzers for dozens of languages (Japanese, Arabic, German compound-word decompounding).
3. **Fuzzy / Typo-Tolerant Search:** Built-in Levenshtein edit distance (`fuzziness: "AUTO"`) matches `"failvoer"` -> `"failover"` fast using Finite State Automata over the term dictionary.
4. **Real-Time Faceted Aggregations:** Return matching documents *plus* counts grouped by `status`, `mimeType`, date histogram, or custom tags in a single query (`doc_values` columnar storage).

---

## The Synchronization Problem: Keeping Two Engines Consistent

The moment you add Elasticsearch alongside PostgreSQL, **PostgreSQL remains the system of record**, and **Elasticsearch becomes a derived read index**. Keeping them synchronized is one of the trickiest problems in distributed backend engineering.

### Why Naive Dual-Writes Fail

Suppose your ingestion worker finishes extracting a PDF and tries to update both stores sequentially:

```ts
// FRAGILE DUAL-WRITE ANTI-PATTERN
await db.query(`UPDATE documents SET status = 'INDEXED', extracted_text = $2 WHERE id = $1`, [id, text]);
await esClient.index({ index: 'documents', id, document: { workspaceId, title, extractedText: text } });
```

Trace what fails in production:
- **Process crash or Elasticsearch outage between lines 1 and 2:** PostgreSQL committed `INDEXED`, Elasticsearch never got the document. It is now **permanently invisible in search**!
- **Reverse the order (ES first, DB second):** If PostgreSQL rolls back, Elasticsearch now returns **ghost documents** that do not exist in PostgreSQL (and might even violate permissions!).
- **Concurrent out-of-order updates:** Worker 1 updates title to `"v1"` and stalls; Worker 2 updates title to `"v2"` and indexes `"v2"` in ES; Worker 1 resumes and overwrites ES with stale `"v1"`!

### The Reliable Solution: Transactional Outbox + Idempotent Consumer

Use the **Transactional Outbox** pattern you learned in [PostgreSQL Job Queues, Leases, Fencing, and Transactional Outbox](/lesson/postgres-queues-transactional-outbox):

```mermaid
flowchart LR
    subgraph SingleEngine["Option A: PostgreSQL FTS (Single Engine)"]
        W1["Ingestion Worker"] -->|"1 Atomic TX: UPDATE extracted_text (auto-updates search_vector + GIN)"| PG1["PostgreSQL (Authoritative + Search)"]
        API1["Search API"] -->|"websearch_to_tsquery + GIN"| PG1
    end

    subgraph DualEngine["Option B: PostgreSQL + Outbox + Elasticsearch"]
        W2["Ingestion Worker"] -->|"1 Atomic TX: UPDATE documents + INSERT search_outbox"| PG2["PostgreSQL (Authoritative)"]
        PG2 -->|"Poll SKIP LOCKED"| Sync["Outbox Sync Worker"]
        Sync -->|"Idempotent Bulk Upsert/Delete (_id = docId, version)"| ES["Elasticsearch Cluster"]
        API2["Search API"] -->|"Tenant-filtered BM25 + Highlight"| ES
    end
```

How the outbox pipeline guarantees eventual consistency:
1. **Atomic write:** In the exact same PostgreSQL transaction that updates `documents` (or deletes a document), insert a row into `search_outbox(document_id, workspace_id, action, version)` (via application code or a PostgreSQL trigger).
2. **At-least-once consumer:** A background sync worker polls `search_outbox` with `FOR UPDATE SKIP LOCKED`, loads the latest document row from PostgreSQL (never trusting stale payloads from an older outbox event!), and sends a batch to Elasticsearch's `_bulk` API.
3. **Idempotency and ordering:** Set Elasticsearch's document `_id = documentId`. Use `version_type: 'external'` with a monotonically increasing `version` (or `updated_at` epoch microseconds) so an out-of-order older event can never overwrite a newer document version.
4. **Full reindex / backfill job:** Because mapping changes in Elasticsearch (e.g., adding a new analyzer) cannot be applied retroactively in place, every Elasticsearch deployment also needs a **reindex script** that streams all `INDEXED` rows from PostgreSQL into a new versioned index (`documents_v2`), swaps an **index alias** (`documents_read -> documents_v2`), and retires `documents_v1` with zero downtime.

---

## Honest Architectural Decision Framework

Compare the full engineering cost—not just feature checklists—before adopting Elasticsearch:

| Criterion | **PostgreSQL FTS (GIN)** | **Elasticsearch** |
| :--- | :--- | :--- |
| **Consistency** | Strong ACID (immediately searchable on commit) | Eventual (outbox lag + ~1s NRT refresh) |
| **Operational Footprint** | Zero new infrastructure (already running PG) | Separate JVM cluster, heap/GC tuning, shard sizing, snapshots, outbox worker, reindex tooling |
| **Ranking Quality** | Good (`setweight` A/B + `ts_rank_cd`), no native IDF/BM25 | Excellent (true BM25, field boosts, decay functions, LTR) |
| **Typo Tolerance / Fuzzy** | Basic via `pg_trgm` trigram indexes (heavier at scale) | First-class fast Levenshtein fuzziness & phonetic matching |
| **Autocomplete & Synonyms** | Limited / manual | Rich edge n-grams, completion suggesters, custom synonym graphs |
| **Faceted Aggregations** | Slow `GROUP BY` on large result sets | Sub-50 ms aggregations over millions of hits |
| **Scale Sweet Spot** | Thousands to ~5–10 million documents (or larger with partitioning) | Tens of millions to billions of documents, high search QPS |
| **Multi-Tenant Joins** | Trivial—join directly with live `memberships` / `documents` in one SQL query | Requires denormalizing tenant IDs / ACLs into ES documents and syncing permission changes |

### Practical Rule of Thumb

**Start with PostgreSQL FTS** when:
- Your primary store is already PostgreSQL and your corpus is under a few million documents.
- Users need reliable keyword, phrase, prefix, and title-weighted search with strict tenant isolation and immediate read-after-write visibility.
- Your team would rather ship product features than operate a second distributed database.

**Upgrade to Elasticsearch (or OpenSearch)** when you have concrete, measured product requirements that PostgreSQL cannot satisfy cleanly:
- Typo-tolerant e-commerce or knowledge-base search with synonyms and multi-language analyzers.
- Faceted search UIs displaying live bucket counts across millions of documents.
- Search traffic has grown so heavy that isolating search CPU/IO onto dedicated nodes is necessary to protect PostgreSQL's transactional writes.

This is why DocuFlow uses **PostgreSQL FTS with a generated `tsvector` and GIN index** in its core architecture ([DocuFlow Milestone 7: Tenant-Scoped Full-Text Search and GIN Indexes](/lesson/docuflow-postgres-search)), and why we also build a complete standalone **Elasticsearch + Outbox sync lab** in [Standalone Lab: Dedicated Elasticsearch Search and Outbox Sync Pipeline](/lesson/lab-elasticsearch-indexing-pipeline) so you know both tools firsthand.

---

## Common Mistakes and Production Failure Scenarios

1. **Passing raw user input to `to_tsquery`:** Typing `"hello world"` or `"C++"` crashes the query with PostgreSQL error `42601: syntax error in tsquery`. Always use `websearch_to_tsquery`.
2. **Evaluating `ts_headline` before `LIMIT`:** Running `SELECT id, ts_headline(...) FROM documents WHERE ... ORDER BY rank DESC LIMIT 20` causes PostgreSQL to compute headlines for all matching rows before sorting if the planner does not defer projection. Wrap the ranked top-20 query in a CTE first, then apply `ts_headline` in the outer `SELECT`.
3. **Forgetting to match the index expression in `WHERE`:** If you create an expression index `USING gin(to_tsvector('english', extracted_text))`, a query using `to_tsvector('simple', extracted_text)` will **ignore the GIN index** and silently fall back to a sequential scan! Using a stored `search_vector` column eliminates this footgun completely.
4. **Creating 100 shards for a 500 MB Elasticsearch index (oversharding):** Each Lucene shard consumes JVM heap and file descriptors. Oversharding degrades both query latency and cluster stability. For small-to-medium indexes (under ~30–50 GB), 1–3 primary shards is ideal.
5. **Forgetting deletion sync in Elasticsearch:** Updating a document to `FAILED` or hard-deleting it in PostgreSQL without emitting a `DELETE` event to the outbox leaves deleted or sensitive documents searchable forever in Elasticsearch.

---

## Exercises and Knowledge Checks

1. **Query Parsing Trace:** Predict the exact `tsquery` produced by `websearch_to_tsquery('english', '"annual report" OR budget -draft')`. Which PostgreSQL operator connects `annual` and `report`?
2. **GIN Pending List Trade-off:** Explain what happens when `fastupdate = on` vs `fastupdate = off` on a GIN index during (a) a bulk ingestion of 50,000 PDFs, and (b) steady-state read-heavy search traffic.
3. **Outbox Ordering Race:** Suppose Document `doc_9` is updated twice in 5 milliseconds: Event 1 (`version = 1`, title `"Draft"`) and Event 2 (`version = 2`, title `"Final"`). Two parallel sync workers pick up Event 1 and Event 2 concurrently, and Event 2 reaches Elasticsearch first. Explain two distinct mechanisms that prevent Event 1 from overwriting `"Final"` with `"Draft"`.
4. **Architecture Recommendation:** A startup has 150,000 legal contracts in PostgreSQL, 3 backend engineers, strict per-organization permissions that change hourly, and needs phrase search with highlighted snippets. Would you recommend PostgreSQL FTS or Elasticsearch? Justify using at least three criteria from the decision framework.

---

::::exercise{id="ex-m08-search-index-choice" type="design-challenge" title="Choose between PostgreSQL full-text search and Elasticsearch for a tenant-scoped application with moderate traffic, strict transactional consistency, and one language. State the query and operational constraint that would make you revisit the choice."}
**Your task.** Separate requirements for ranking, stemming, faceting, and horizontal index operations.

**Constraints.** Use only concepts introduced in this lesson. Keep the example isolated and state the assumption behind your answer.

**Acceptance criteria.** Your response includes a reproducible check, the expected result, and one limitation of the chosen approach.

:::hint{title="Start with the invariant"}
Write down which state or behavior must remain true when the request is repeated or a dependency fails.
:::

:::hint{title="Choose one observable check"}
Turn the invariant into an assertion, query result, route status, or measured plan that another learner can reproduce.
:::

:::solution
PostgreSQL full-text search avoids a second consistency boundary and provides ranking, stemming, and highlighting for moderate tenant-scoped workloads. Revisit Elasticsearch when measured query volume, cross-source search, or aggregation demands exceed the operational cost of a second index. Measure p95 latency and index update delay with representative ACL-filtered queries before changing the design.

**Trade-off.** The reference answer assumes the scale and failure model stated in the prompt. Different workloads can justify another design if the same invariant is verified.

**Verification.** Complete the task in the lesson’s existing lab or test file, run its stated command, and compare the observed result with the acceptance criteria.
:::
::::

::::exercise{id="ex-m08-outbox-ordering" type="find-the-bug" title="Find the stale indexing race"}
**Your task.** Two workers deliver versions 1 and 2 to Elasticsearch in reverse order. Identify how the older event can overwrite current text and describe two protections.

**Constraints.** Keep PostgreSQL as the source of truth and account for retries.

**Acceptance criteria.** Name one ordering or version check and one idempotency mechanism, then state what happens when version 1 arrives last.

:::hint{title="Compare versions"}
Store a monotonic document version in the index and reject updates older than the indexed version.
:::

:::hint{title="Use the event identity"}
Deduplicate retries by stable outbox event ID, separately from checking the document version.
:::

:::solution
Persist the source version with each indexed document and apply an update only when the incoming version is newer. Give each outbox row a stable event ID and record processed IDs so a retry cannot apply the same transition twice. If version 1 arrives after version 2, the version predicate rejects it. This depends on source versions being monotonic per document.

**Verification.** Deliver event 2, then event 1, and assert the indexed title and version remain at 2. Deliver event 2 again and assert one logical update.
:::
::::

## References and Further Reading

- [PostgreSQL Documentation — Full Text Search](https://www.postgresql.org/docs/current/textsearch.html)
- [PostgreSQL Documentation — GIN Indexes and Fast Update](https://www.postgresql.org/docs/current/gin-implementation.html)
- [Elasticsearch Guide — Near Real-Time Search and Refresh](https://www.elastic.co/docs/manage-data/data-store/index-modules/near-real-time-search)
- [Elasticsearch Guide — Text Analysis and Analyzers](https://www.elastic.co/docs/manage-data/data-store/text-analysis)
- [Designing Data-Intensive Applications — Chapter 3 & Chapter 11 (Derived Data Systems)](https://dataintensive.net/)
