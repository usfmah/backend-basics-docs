## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed [Memory, Persistence, and How File Systems Work](/lesson/memory-persistence-filesystems), [Controllers, Services, Repositories, and Exception Handling](/lesson/layered-architecture-errors), and [DocuFlow Milestone 2: Pagination, Filtering, ETags, and Idempotency](/lesson/docuflow-pagination-etags-tests).

By the end of this lesson, you will be able to:

- Explain concretely why in-memory data structures and ad-hoc JSON or CSV flat files break down under process restarts, crashes, and concurrent writers.
- Map real-world backend entities to the formal **relational model**: relations (tables), tuples (rows), attributes (columns), domains (types), primary keys, and foreign keys.
- Write and trace core SQL statements (`SELECT`, `INSERT`, `UPDATE`, `DELETE`, `JOIN`, `GROUP BY`, `HAVING`, and Common Table Expressions with `WITH`).
- Explain the logical evaluation order of a SQL `SELECT` query (and why `WHERE` cannot reference aliases defined in `SELECT`).
- Distinguish **parameterized queries** (`$1`, `$2`) from string interpolation, trace how SQL injection exploits string concatenation at the parser boundary, and demonstrate both in a runnable Node.js experiment.

---

## The Motivating Engineering Problem: Why Files and Maps Are Not Enough

At the end of Module 3, DocuFlow stores every document inside a JavaScript `Map<string, DocumentRecord>` held in the Node.js process heap. That design let us focus purely on HTTP semantics, DTO validation, pagination, and ETags. Now imagine deploying that exact process to production for real teams.

Four catastrophic failures appear immediately:

1. **Volatility (Restart = Total Data Loss).** Every time you deploy a new version of DocuFlow, restart the container, or hit an uncaught memory error, the operating system reclaims the process's virtual address space. Every document created since startup vanishes.
2. **No Shared State Across Processes.** Suppose one Node.js process saturates a single CPU core and you run two instances behind a load balancer (as discussed in [Reverse Proxies, API Gateways, and Load Balancers](/lesson/proxies-load-balancers)). A `POST` handled by Instance A inserts a document into Instance A's heap; the client's next `GET` lands on Instance B and gets `404 Not Found`.
3. **Flat-File Corruption Under Concurrency and Crashes.** A common first instinct is to replace the `Map` with `fs.readFile('documents.json')` followed by `fs.writeFile('documents.json', JSON.stringify(allDocs))`. That fails in two ways:
   - **Lost Updates (Read-Modify-Write Race):** Request 1 reads `documents.json` containing `[A]`. Before Request 1 finishes writing `[A, B]`, Request 2 reads `[A]` and writes `[A, C]`. Request 1's write either gets overwritten by Request 2 or overwrites Request 2. One user's document silently disappears.
   - **Torn Writes (Crash Halfway Through):** If the machine loses power after writing 4 KB of a 12 KB JSON file, the file on disk is truncated mid-object. On restart, `JSON.parse` throws `SyntaxError`, and the entire application refuses to boot.
4. **O(N) Queries and Unenforced Invariants.** Even if you wrap file writes in a lock and use atomic rename (`write temp -> fsync -> rename`), listing the 20 most recently updated `INDEXED` documents in workspace `ws_acme` requires reading and parsing the entire multi-gigabyte file into RAM on every request. Enforcing "titles must be unique case-insensitively per workspace" requires scanning every record in memory before every write.

A **Relational Database Management System (RDBMS)** such as **PostgreSQL** exists specifically to solve all four problems at once: durable crash-safe storage, multi-client concurrent access with mathematical isolation guarantees, declarative integrity constraints enforced on every write, and indexed sub-millisecond query execution over datasets far larger than RAM.

```mermaid
flowchart LR
    App1["DocuFlow Process 1"] --> Pool1["Connection Pool"]
    App2["DocuFlow Process 2"] --> Pool2["Connection Pool"]
    Pool1 --> PG["PostgreSQL Server (Shared Durable State)"]
    Pool2 --> PG
    PG --> Mem["Buffer Pool (RAM Cache)"]
    PG --> WAL["Write-Ahead Log (Crash Durability)"]
    PG --> Disk["Heap and Index Files (Disk Storage)"]
```

---

## The Relational Model from First Principles

In 1970, Edgar F. Codd published *A Relational Model of Data for Large Shared Data Banks*. Prior databases forced programmers to navigate hard-coded pointer chains on disk (hierarchical and network models): if the physical layout changed, every query broke. Codd proposed separating **logical data representation** from **physical storage** using set theory and first-order predicate logic.

Every concept in SQL maps directly to Codd's mathematical terminology:

| Relational Theory Term | SQL / PostgreSQL Term | Concrete DocuFlow Meaning |
| :--- | :--- | :--- |
| **Relation** | Table | `documents` or `workspaces` |
| **Tuple** | Row | One specific document record (`doc_101`, `ws_acme`, `"Q4 Plan"`, ...) |
| **Attribute** | Column | `id`, `workspace_id`, `title`, `status`, `updated_at` |
| **Domain** | Data Type + Constraints | `text`, `timestamptz`, `bigint`, plus `CHECK` rules |
| **Primary Key** | `PRIMARY KEY` | Minimal attribute(s) uniquely identifying every row (`id`) |
| **Foreign Key** | `REFERENCES` | Attribute whose value must match a primary/unique key in another table (`workspace_id`) |

### Key Properties of a Relation

1. **Unordered Rows by Definition.** In mathematics, a relation is a set of tuples; sets have no intrinsic order. In SQL, a table has **no guaranteed display order**. Even if PostgreSQL happens to return rows in insertion order today, an `UPDATE`, a `VACUUM`, or a parallel scan will change that order tomorrow. If your API needs deterministic ordering, you **must** specify an `ORDER BY` clause (including a unique tie-breaker column like `id`).
2. **Three-Valued Logic (`NULL`).** `NULL` is **not** an empty string (`''`), not `0`, and not `false`. `NULL` means *unknown or missing*. In SQL, comparing anything to `NULL` with `=` or `<>` yields `UNKNOWN`, not `TRUE` or `FALSE`:
   - `NULL = NULL` evaluates to `UNKNOWN` (filtered out by `WHERE`).
   - `NULL <> 'INDEXED'` evaluates to `UNKNOWN` (also filtered out!).
   - Always test nullability explicitly with `IS NULL`, `IS NOT NULL`, or `IS DISTINCT FROM`.
3. **Declarative Queries.** When you write SQL, you describe *what* result set you want, not *how* to loop over files or indexes. PostgreSQL's query planner decides whether to read the table sequentially, traverse a B-tree index, or hash-join two tables. You will dissect that planner in [Query Execution, Cost Estimation, and EXPLAIN ANALYZE](/lesson/query-execution-explain-plans).

---

## Core SQL Foundations

SQL is divided into two everyday sub-languages:

- **DDL (Data Definition Language):** Defines and evolves structure (`CREATE TABLE`, `ALTER TABLE`, `CREATE INDEX`, `DROP TABLE`).
- **DML (Data Manipulation Language):** Reads and mutates rows (`SELECT`, `INSERT`, `UPDATE`, `DELETE`).

### Defining Tables and Choosing PostgreSQL Types

Consider a simplified pair of tables for DocuFlow:

```sql
CREATE TABLE workspaces (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  quota_bytes bigint NOT NULL DEFAULT 104857600,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE documents (
  id           text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces(id),
  title        text NOT NULL,
  status       text NOT NULL DEFAULT 'PENDING_UPLOAD',
  byte_size    integer,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
```

Notice two intentional PostgreSQL type choices:
- **`text` over `varchar(n)`:** In PostgreSQL, `text` and `varchar(n)` share the exact same underlying storage engine implementation (`varlena`). Using `text` paired with an explicit `CHECK (length(title) BETWEEN 1 AND 160)` gives identical performance and lets you relax limits later without rewriting the table.
- **`timestamptz` over `timestamp`:** Always use `timestamptz` (`timestamp with time zone`) for instants in time. PostgreSQL stores it internally as UTC microseconds since `2000-01-01 00:00:00Z` and converts unambiguously across time zones. Plain `timestamp` discards time zone context and creates daylight-saving bugs.

### Writing Data: `INSERT`, `UPDATE`, `DELETE`, and `RETURNING`

PostgreSQL supports a `RETURNING` clause on every write statement so the database can return the exact server-generated timestamps, defaults, or deleted rows in a single network round trip:

```sql
-- Insert a workspace and a document
INSERT INTO workspaces (id, name)
VALUES ('ws_acme', 'Acme Engineering');

INSERT INTO documents (id, workspace_id, title, status, byte_size)
VALUES
  ('doc_1', 'ws_acme', 'Architecture RFC', 'INDEXED', 42000),
  ('doc_2', 'ws_acme', 'Onboarding Guide', 'PENDING_UPLOAD', NULL)
RETURNING id, title, status, updated_at;

-- Update with explicit predicate and updated_at refresh
UPDATE documents
SET status = 'QUEUED', byte_size = 18500, updated_at = now()
WHERE workspace_id = 'ws_acme' AND id = 'doc_2'
RETURNING id, status, updated_at;

-- Delete with explicit tenant scope
DELETE FROM documents
WHERE workspace_id = 'ws_acme' AND id = 'doc_2'
RETURNING id;
```

Always include a `WHERE` clause on `UPDATE` and `DELETE`. Omitting `WHERE` updates or deletes every row in the entire table. In multi-tenant systems like DocuFlow, always include `workspace_id = $1` alongside `id = $2` so a bug in a caller cannot modify another workspace's row.

### Reading Data: The Logical Evaluation Order of `SELECT`

Most SQL confusion disappears the moment you learn that SQL is **written** in one order (`SELECT ... FROM ... WHERE ...`) but **logically evaluated** in a different order:

```mermaid
flowchart LR
    S1["1. FROM and JOIN"] --> S2["2. WHERE (Row Filter)"]
    S2 --> S3["3. GROUP BY (Buckets)"]
    S3 --> S4["4. HAVING (Group Filter)"]
    S4 --> S5["5. SELECT (Projections)"]
    S5 --> S6["6. ORDER BY (Sort)"]
    S6 --> S7["7. LIMIT and OFFSET"]
```

This evaluation order explains three rules that trip up beginners:

1. **`WHERE` runs before `SELECT`**, so you cannot reference a `SELECT` column alias inside `WHERE` (for example, `SELECT byte_size / 1024 AS kb ... WHERE kb > 10` fails with `column "kb" does not exist`).
2. **`WHERE` filters individual rows before grouping**, whereas **`HAVING` filters aggregated groups after `GROUP BY`**. Put row-level predicates (like `workspace_id = 'ws_acme'`) in `WHERE` so PostgreSQL discards irrelevant rows before aggregating.
3. **`ORDER BY` runs after `SELECT`**, so `ORDER BY` *can* reference `SELECT` aliases, and **`LIMIT`/`OFFSET` run last**, slicing the already-sorted result.

### Joining Tables (`INNER JOIN` vs `LEFT JOIN`)

Because data is normalized across `workspaces` and `documents`, you combine them using joins:

```sql
-- INNER JOIN: returns only workspaces that have at least one document
SELECT w.name AS workspace_name, d.title, d.status
FROM workspaces AS w
INNER JOIN documents AS d
  ON d.workspace_id = w.id
WHERE w.id = 'ws_acme'
ORDER BY d.updated_at DESC, d.id ASC;

-- LEFT JOIN: returns ALL workspaces, even those with zero documents (d.id is NULL)
SELECT w.id, w.name, count(d.id) AS document_count, COALESCE(sum(d.byte_size), 0) AS total_bytes
FROM workspaces AS w
LEFT JOIN documents AS d
  ON d.workspace_id = w.id
GROUP BY w.id, w.name
HAVING count(d.id) >= 0
ORDER BY document_count DESC, w.id ASC;
```

Look closely at `count(d.id)` vs `count(*)` in the `LEFT JOIN` above:
- For a workspace with zero matching documents, `LEFT JOIN` emits **one** row where all `d.*` columns are `NULL`.
- `count(*)` counts rows (returning `1`, which is wrong!).
- `count(d.id)` counts non-null values of `d.id` (returning `0`, which is right!).
- `COALESCE(sum(d.byte_size), 0)` converts `NULL` (the sum of an empty set) into `0`.

### Common Table Expressions (`WITH`)

A **Common Table Expression (CTE)** names an intermediate query block inside a single statement. CTEs make complex queries readable and let multiple subqueries read from the exact same filtered set:

```sql
WITH filtered AS (
  SELECT id, workspace_id, title, status, updated_at
  FROM documents
  WHERE workspace_id = $1
    AND ($2::text IS NULL OR status = $2)
)
SELECT
  (SELECT count(*)::int FROM filtered) AS total,
  COALESCE(
    ARRAY(
      SELECT row_to_json(f)
      FROM filtered AS f
      ORDER BY f.updated_at DESC, f.id ASC
      LIMIT $3 OFFSET $4
    ),
    ARRAY[]::json[]
  ) AS items;
```

That query is the exact pattern DocuFlow will use in Lesson 34. Notice why it is superior to running two separate queries (`SELECT count(*)` followed by `SELECT ... LIMIT ... OFFSET ...`): in a single SQL statement, both the total count and the page items are guaranteed to come from the **exact same database snapshot**, so `total` and `items` can never disagree even when other users insert or delete documents concurrently.

---

## Parameterized Queries vs String Interpolation (SQL Injection from First Principles)

When your Node.js backend talks to PostgreSQL over TCP using the PostgreSQL wire protocol, there are two fundamentally different ways to transmit a query containing user input:

### The Dangerous Way: String Interpolation

```js
// VULNERABLE — NEVER DO THIS
const sql = `SELECT id, title FROM documents WHERE workspace_id = '${workspaceId}' AND title = '${title}'`;
```

Here, your application mixes **SQL code** and **untrusted data** into a single string before PostgreSQL ever sees it. Suppose an attacker sends the following HTTP query parameter as `title`:

```text
' OR '1'='1
```

After JavaScript string interpolation, PostgreSQL receives:

```sql
SELECT id, title FROM documents WHERE workspace_id = 'ws_acme' AND title = '' OR '1'='1'
```

Because `AND` has higher operator precedence than `OR`, PostgreSQL parses this as:
`(workspace_id = 'ws_acme' AND title = '') OR ('1' = '1')`

The second branch is always true, so the database dumps **every document from every workspace in the entire system**—completely bypassing tenant isolation. Even worse, stacked queries or `UNION SELECT` payloads can exfiltrate password hashes or drop tables.

### The Safe Way: Parameterized Queries (`$1`, `$2`)

In PostgreSQL's extended query protocol, the client sends the SQL template and the parameter values in **separate protocol messages**:

1. **Parse message:** Sends `"SELECT id, title FROM documents WHERE workspace_id = $1 AND title = $2"`. PostgreSQL lexes and parses the SQL syntax tree **before** seeing any user data. The slots `$1` and `$2` are strictly value nodes—they can never introduce keywords (`OR`, `UNION`, `;`), quotes, or comments.
2. **Bind message:** Sends the raw parameter array `["ws_acme", "' OR '1'='1"]` typed as data values.
3. **Execute message:** Runs the already-parsed tree against the bound values. PostgreSQL looks literally for a document whose title is the 11-character string `' OR '1'='1`, finds nothing, and returns 0 rows safely.

```mermaid
sequenceDiagram
    participant App as "Node.js Application"
    participant PG as "PostgreSQL Wire Protocol"
    App->>PG: "Parse: SELECT ... WHERE workspace_id = $1 AND title = $2"
    Note over PG: "Builds AST with fixed code structure"
    App->>PG: "Bind: $1 = ws_acme, $2 = literal untrusted string"
    Note over PG: "Treats $2 strictly as scalar data, never SQL syntax"
    App->>PG: "Execute"
    PG-->>App: "0 rows returned (Injection neutralized)"
```

> **Important limitation:** Parameters (`$1`, `$2`) can only represent **data values** (column values, `LIMIT`, `OFFSET`). They **cannot** substitute SQL identifiers such as table names, column names, or sort directions (`ORDER BY $1` sorts by the constant string literal, not a column!). When dynamic sorting is needed, validate the input against a strict **allowlist map** (`{ updatedAt: 'updated_at', title: 'title' }`) and interpolate only the hardcoded server-side string.

---

## Executable Local Experiment: Flat-File Race Condition and Parameterized Query Proof

Before standing up PostgreSQL in Lesson 34, you can reproduce the flat-file lost-update bug and verify how parameterized separation defeats SQL injection using nothing but Node.js 24 built-ins.

Create a temporary scratch file named `db-motivation-lab.mjs` (outside `docuflow/`, or inside a scratch directory).

- **Filename:** `db-motivation-lab.mjs`
- **Dependencies:** Node.js 24 built-ins only (`node:fs/promises`, `node:os`, `node:path`)
- **Command:** `node db-motivation-lab.mjs`

```js
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Part 1: Reproduce the flat-file lost-update race condition
async function demonstrateFlatFileRace() {
  const dir = await mkdtemp(join(tmpdir(), 'flatfile-race-'));
  const filePath = join(dir, 'documents.json');
  await writeFile(filePath, JSON.stringify([]), 'utf8');

  async function appendDocumentUnsafely(doc) {
    // Step 1: Read current file contents
    const raw = await readFile(filePath, 'utf8');
    const docs = JSON.parse(raw);

    // Simulate minor async work (e.g., validation or logging) before write
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Step 2: Mutate local copy and overwrite file
    docs.push(doc);
    await writeFile(filePath, JSON.stringify(docs), 'utf8');
  }

  // Launch 20 concurrent "HTTP requests" writing to the same JSON file
  const writes = Array.from({ length: 20 }, (_, i) =>
    appendDocumentUnsafely({ id: `doc_${i + 1}`, title: `Report ${i + 1}` }),
  );
  await Promise.all(writes);

  const finalDocs = JSON.parse(await readFile(filePath, 'utf8'));
  console.log('--- Part 1: Flat-File Concurrency Race ---');
  console.log(`Expected documents: 20`);
  console.log(`Actual persisted documents: ${finalDocs.length}`);
  console.log(`Lost updates: ${20 - finalDocs.length}`);

  await rm(dir, { recursive: true, force: true });
}

// Part 2: Compare vulnerable SQL string interpolation vs parameterized execution
function demonstrateSqlBoundary() {
  const table = [
    { id: 'doc_1', workspace_id: 'ws_acme', title: 'Q4 Financials' },
    { id: 'doc_2', workspace_id: 'ws_beta', title: 'Secret Acquisition Plan' },
  ];

  const attackerWorkspace = 'ws_acme';
  const attackerTitle = "' OR '1'='1";

  // Vulnerable string concatenation produces a broken boolean expression
  const interpolatedSql =
    `SELECT id, title FROM documents ` +
    `WHERE workspace_id = '${attackerWorkspace}' AND title = '${attackerTitle}'`;

  // Parameterized query keeps SQL structure separate from bound values
  const parameterizedTemplate =
    `SELECT id, title FROM documents WHERE workspace_id = $1 AND title = $2`;
  const boundParams = [attackerWorkspace, attackerTitle];

  // Safe execution evaluates equality strictly against bound data
  const safeRows = table.filter(
    (row) => row.workspace_id === boundParams[0] && row.title === boundParams[1],
  );

  console.log('\n--- Part 2: SQL Injection vs Parameterization ---');
  console.log('Interpolated SQL sent to parser:');
  console.log(' ', interpolatedSql);
  console.log('Parameterized template:', parameterizedTemplate);
  console.log('Bound parameters:', JSON.stringify(boundParams));
  console.log('Rows leaked by parameterized query:', safeRows.length);
}

await demonstrateFlatFileRace();
demonstrateSqlBoundary();
```

### Expected Output

```text
--- Part 1: Flat-File Concurrency Race ---
Expected documents: 20
Actual persisted documents: 1
Lost updates: 19

--- Part 2: SQL Injection vs Parameterization ---
Interpolated SQL sent to parser:
  SELECT id, title FROM documents WHERE workspace_id = 'ws_acme' AND title = '' OR '1'='1'
Parameterized template: SELECT id, title FROM documents WHERE workspace_id = $1 AND title = $2
Bound parameters: ["ws_acme","' OR '1'='1"]
Rows leaked by parameterized query: 0
```

Notice what happened in Part 1: all 20 concurrent callers read `[]` before any of them wrote back, so 19 out of 20 writes silently vanished! Even without the artificial 10 ms delay, OS scheduling and disk latency create the exact same interleaving window under load.

---

## Common Mistakes and Production Failure Scenarios

1. **Assuming `SELECT` without `ORDER BY` has stable ordering.** A pagination endpoint that omits `ORDER BY updated_at DESC, id ASC` will randomly duplicate or skip rows between page 1 and page 2 whenever PostgreSQL updates a tuple and relocates it to another heap page.
2. **Using `OFFSET` + `LIMIT` without a unique tie-breaker.** If two documents share the exact same `updated_at` timestamp (very common during batch imports or automated tests), `ORDER BY updated_at DESC` alone leaves their relative order undefined. Always append a unique column (`ORDER BY updated_at DESC, id ASC`).
3. **Comparing nullable columns with `= NULL` or `!= 'FAILED'`.** A query `WHERE mime_type != 'application/pdf'` silently skips rows where `mime_type IS NULL`. Use `WHERE mime_type IS DISTINCT FROM 'application/pdf'` when `NULL` values should match.
4. **Building `IN (...)` lists with string interpolation.** Instead of joining user IDs with `ids.map(id => `'${id}'`).join(',')`, pass a JavaScript array as a single PostgreSQL parameter using `WHERE id = ANY($1::text[])` with `[ids]`.
5. **Using `SELECT *` in production queries.** `SELECT *` fetches large columns you do not need (such as multi-megabyte `extracted_text` columns added in later migrations), breaks covering indexes, and couples your application to physical column order. Always name the exact columns you need.

---

## Exercises and Knowledge Checks

1. **Logical Order Trace:** Given the query below, identify the syntax/runtime error without running it, and rewrite it so it executes cleanly:
   ```sql
   SELECT workspace_id, count(*) AS doc_count
   FROM documents
   WHERE doc_count > 5
   GROUP BY workspace_id;
   ```
   *Verifiable outcome:* `WHERE` executes before `GROUP BY` and `SELECT`, so `doc_count` does not exist yet and aggregates are forbidden in `WHERE`. Replace `WHERE doc_count > 5` with `HAVING count(*) > 5` after `GROUP BY workspace_id`.
2. **Three-Valued Logic Check:** Suppose `documents` has 3 rows with `byte_size` values `100`, `200`, and `NULL`. What does `SELECT count(*) FROM documents WHERE byte_size <> 100` return?
   *Verifiable outcome:* It returns `1` (only the `200` row), because `NULL <> 100` evaluates to `UNKNOWN`. Using `WHERE byte_size IS DISTINCT FROM 100` returns `2`.
3. **Allowlist Sorting:** Design a TypeScript helper `buildOrderBy(sortField: string, direction: string): string` that safely accepts only `'updatedAt' | 'title'` and `'asc' | 'desc'`, throwing a domain validation error for anything else. Verify that passing `"title; DROP TABLE documents;--"` throws immediately and never reaches SQL.

---

## References and Further Reading

- [CMU 15-445: Intro to Database Systems (Relational Model & SQL)](https://15445.courses.cs.cmu.edu/)
- [PostgreSQL Documentation: SQL Syntax and Queries](https://www.postgresql.org/docs/current/queries.html)
- [PostgreSQL Wire Protocol: Extended Query Flow](https://www.postgresql.org/docs/current/protocol-flow.html#PROTOCOL-FLOW-EXT-QUERY)
- [E. F. Codd (1970): A Relational Model of Data for Large Shared Data Banks](https://www.seas.upenn.edu/~zives/03f/cis550/codd.pdf)
