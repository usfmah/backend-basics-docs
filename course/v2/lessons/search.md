## How can a search avoid rereading every invoice?

A substring scan can inspect every character of every document. An inverted index reverses the lookup. For each normalized term, store references to matching documents. A query for two required terms intersects their lists. The database may still recheck rows for phrase position and visibility.

## Inspect normalization

In `docuflow-lab` open `docker compose exec db psql -U postgres -d flow`. Run the following in psql.

```sql
SELECT to_tsvector('english','The lanterns were brass');
SELECT to_tsvector('english','The lanterns were brass')
       @@ websearch_to_tsquery('english','brass lantern');
SELECT to_tsvector('english','The lanterns were brass')
       @@ websearch_to_tsquery('english','"brass lantern"');
```

Expect normalized terms including brass and lantern with positions. The unquoted search is true because both words occur. The quoted phrase is false because their order differs. The English configuration removes common words and reduces inflections. It can be a poor fit for part numbers or other languages.

## Put visibility into the query

Plan migration 005 with a GIN index on the same to_tsvector expression. GIN stores many keys for each indexed row. In `src/discovery.ts` pass query text as a bound parameter and require both the requested workspace and INDEXED status before ordering and limiting. Filtering after taking fifty global matches could return no Acme results even when Acme has matches. It could also expose other tenants through counts or snippets.

Test by indexing the same phrase in two workspaces. Check the IDs returned under each identity. Compare the plan before and after adding the index on a realistic dataset. Why might a tiny table still be scanned? Opening an index can cost more than reading the few available pages.

## Decide when to split search

Elasticsearch can justify a separate search cluster for specialized analyzers, relevance tuning or independent capacity. A separate index introduces delayed visibility and deletion propagation. Design a replayable change feed and enforce tenant filtering there too. For the current text corpus PostgreSQL keeps the index and document change in one transaction.
