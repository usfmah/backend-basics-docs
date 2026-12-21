## Two valid checks can yield an invalid result

Two requests each see an available title. Both proceed before either records its choice. A transaction groups changes so they succeed or fail together. Under ACID, atomicity covers that grouping, consistency concerns preserved invariants, isolation controls interactions between transactions, and durability concerns committed changes surviving failures under the configured storage guarantees.

## Reproduce contention

Open two terminals using `docker exec -it flow-sql psql -U postgres`. Use the tables from [Model a workspace](/lesson/rows). In A run the following and leave it open.

```sql
BEGIN;
INSERT INTO papers VALUES (30001,'a','Reservation');
```

In B run this outside an explicit transaction.

```sql
SELECT count(*) FROM papers WHERE title='Reservation';
INSERT INTO papers VALUES (30002,'a','Reservation');
```

Expect zero visible rows and a waiting insert. Return to A and run `COMMIT;`. B now reports a uniqueness violation. The index had to account for a concurrent uncommitted entry even when the earlier SELECT could not see it. Repeat with new IDs and title, using `ROLLBACK;` in A. B can now succeed.

## Choose the smallest guarantee

At PostgreSQL Read Committed each ordinary statement sees a new snapshot of committed changes. Read Uncommitted behaves like Read Committed here. Repeatable Read keeps a transaction snapshot after its first data statement, yet decisions on different rows can still conflict logically. Serializable checks for incompatible histories and can abort a transaction. Retry the entire decision with bounded attempts on serialization failure.

Use SELECT FOR UPDATE to lock an existing row while changing its balance. It cannot lock a missing title. A unique index is the direct enforcement mechanism for DocuFlow. Acquire multiple locks in consistent order to reduce deadlocks.

## Predict a failure

What happens if A waits for a slow network upload while holding a row lock? Other writers may time out and held connections consume the pool. Keep the upload outside that transaction. Exit psql using `\q` in both windows and run `docker stop flow-sql`.
