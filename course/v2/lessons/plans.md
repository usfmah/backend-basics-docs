## Why a correct query can still be expensive

A sequential scan inspects rows across the table. A B-tree index maintains ordered keys and references to matching rows. It can narrow a search and sometimes supply the requested order. Every write now also maintains the index. For a tiny table scanning everything may be cheaper.

## Ask PostgreSQL what happened

Use the existing flow-sql psql session from [Model a workspace](/lesson/rows). Run this once on the exercise tables.

```sql
INSERT INTO papers
SELECT n,'a','Invoice ' || n FROM generate_series(3,20002) n;
ANALYZE papers;
EXPLAIN (ANALYZE, BUFFERS)
SELECT id FROM papers WHERE lower(title)='invoice 900';
CREATE INDEX normalized_name ON papers(lower(title));
ANALYZE papers;
EXPLAIN (ANALYZE, BUFFERS)
SELECT id FROM papers WHERE lower(title)='invoice 900';
```

The series generates twenty thousand IDs. ANALYZE refreshes statistics. EXPLAIN estimates costs and rows. Its ANALYZE option actually executes the statement, so do this on safe reads. Compare estimated rows with actual rows, the scan type and buffers touched. Expect one match in both plans. The second often uses an index or bitmap scan. Timings vary with cache warmth and machine load. Press q if a pager opens.

## Apply the observation

The existing composite uniqueness index begins with space and stores unmodified titles. It does not directly index lower(title). DocuFlow checks uniqueness in one workspace ignoring case, so its unique index uses workspace and lower(title). A second index orders the feed by workspace, descending modification time and ID.

Change the filter to select all Acme records. Does the planner still prefer an index? Returning nearly all rows can make many index lookups wasteful. Record the plan before proposing another index. Check whether the real list query also counts all rows, since a small LIMIT cannot eliminate that work.
