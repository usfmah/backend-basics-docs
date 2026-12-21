## Close the gap between saving and scheduling

A producer submits work. A consumer claims and processes it. A broker can hold messages between them. Imagine saving an upload and then asking a broker to index it. A crash between the calls leaves a valid file nobody will process. Reversing the calls lets a fast worker see an uncommitted file.

For one job per document we can make the row itself the work order. The same update records the key and QUEUED state. Other consumers see both after commit. For many outgoing events, a **transactional outbox** inserts separate event rows in the same transaction as the business change. A dispatcher sends those events later. We use that variant for webhooks.

## Claim one item without waiting

In `docuflow-lab` run `docker compose exec db psql -U postgres -d flow` with the existing database. Use this temporary table in that session.

```sql
CREATE TEMP TABLE jobs(id int PRIMARY KEY, state text);
INSERT INTO jobs VALUES (1,'ready'),(2,'ready');
UPDATE jobs SET state='busy'
WHERE id=(SELECT id FROM jobs WHERE state='ready'
          ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
RETURNING id;
```

Expect ID 1. Repeat only the update to get 2, then zero rows. FOR UPDATE locks the candidate until the transaction ends. SKIP LOCKED permits another consumer to bypass a locked row. It improves throughput at the cost of strict order. Temporary rows disappear when the session closes.

## Plan for a crash

Draw the state transitions PENDING_UPLOAD to QUEUED to PROCESSING to INDEXED. Add FAILED and a path from an expired PROCESSING lease back to processing. A lease reserves work for a time. An attempt number distinguishes a new holder from a late result.

Why avoid holding the SQL lock through the S3 read? The connection and lock would remain occupied while another service responds. Commit the claim first. BullMQ can supply delayed scheduling and separate worker management when polling becomes expensive. It would still require a reliable handoff from PostgreSQL. Measure queue age before introducing another broker.
