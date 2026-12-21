## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed [Memory, Persistence, and How File Systems Work](/lesson/memory-persistence-filesystems), [Controllers, Services, Repositories, and Exception Handling](/lesson/layered-architecture-errors), and [DocuFlow Milestone 2: Pagination, Filtering, ETags, and Idempotency](/lesson/docuflow-pagination-etags-tests).

By the end of this lesson, you will be able to:

- Explain concretely why in-memory data structures and ad-hoc JSON or CSV flat files break down under process restarts, crashes, and concurrent writers.
- Map real-world backend entities to the formal **relational model**: relations (tables), tuples (rows), attributes (columns), domains (types), primary keys, and foreign keys.
- Write and trace core SQL statements (`SELECT`, `INSERT`, `UPDATE`, `DELETE`, `JOIN`, `GROUP BY`, `HAVING`, and Common Table Expressions with `WITH`).
- Explain the logical evaluation order of a SQL `SELECT` query (and why `WHERE` cannot reference aliases defined in `SELECT`).
- Distinguish **parameterized queries** (`$1`, `$2`) from string interpolation, trace how SQL injection exploits string concatenation at the parser boundary, and verify both in an incrementally built Node.js experiment.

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

::::exercise{id="ex-m04-three-valued-logic" type="predict-output" title="Predict Three-Valued Logic Behavior on Nullable Columns"}
Suppose DocuFlow's `documents` table contains exactly three rows for workspace `ws_acme` with `byte_size` values: `100`, `200`, and `NULL` (a document whose file has not been uploaded yet).

Predict the exact integer returned by each of the three queries below **before** revealing the solution:

```sql
-- Query A
SELECT count(*) FROM documents WHERE byte_size <> 100;

-- Query B
SELECT count(*) FROM documents WHERE byte_size IS DISTINCT FROM 100;

-- Query C
SELECT count(byte_size), count(*) FROM documents;
```

:::hint{title="Evaluate each row against SQL three-valued logic"}
For Query A, substitute each value (`100`, `200`, `NULL`) into `byte_size <> 100`. Remember that `WHERE` keeps only rows where the predicate evaluates to `TRUE` — both `FALSE` and `UNKNOWN` are discarded.
:::

:::hint{title="Check how IS DISTINCT FROM and count(column) handle NULL"}
`IS DISTINCT FROM` treats `NULL` as a known comparable value (`NULL IS DISTINCT FROM 100` evaluates to `TRUE`). Meanwhile, `count(col)` counts only non-null values of `col`, whereas `count(*)` counts every row regardless of nulls.
:::

:::solution
**Predicted Outputs:**
- **Query A:** `1` (only the `200` row matches; `100 <> 100` is `FALSE`, and `NULL <> 100` is `UNKNOWN`, which `WHERE` discards).
- **Query B:** `2` (both `200` and `NULL` are distinct from `100`).
- **Query C:** `2` and `3` (`count(byte_size)` skips the `NULL` row; `count(*)` counts all 3 rows).

**Why this matters in production:** Writing `WHERE mime_type <> 'application/pdf'` on a nullable column silently hides every row where `mime_type IS NULL`. Whenever a column can be `NULL` and you want `NULL` rows included in an inequality check, use `IS DISTINCT FROM` (or an explicit `OR col IS NULL`).

**Verification:** Once PostgreSQL is running in Lesson 34, execute `SELECT count(*) FROM (VALUES (100), (200), (NULL)) AS t(byte_size) WHERE byte_size <> 100;` in `psql` to confirm it returns `1`.
:::
::::

---

## Core SQL Foundations

SQL is divided into two everyday sub-languages:

- **DDL (Data Definition Language):** Defines and evolves structure (`CREATE TABLE`, `ALTER TABLE`, `CREATE INDEX`, `DROP TABLE`).
- **DML (Data Manipulation Language):** Reads and mutates rows (`SELECT`, `INSERT`, `UPDATE`, `DELETE`).

### Defining Tables and Choosing PostgreSQL Types

Before defining production tables in a migration file, let's examine a minimal two-table DDL snippet that models DocuFlow's workspace-to-document hierarchy at the database schema layer.

- **File:** `sql-foundations-demo.sql` (conceptual DDL snippet — partial)
- **Action:** Create (interactive reference schema)
- **Layer / Responsibility:** Storage schema layer — declares domain types, defaults, primary keys, and foreign-key ownership.
- **Dependencies:** PostgreSQL 17 SQL dialect (no external extensions required).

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

Notice two intentional PostgreSQL type choices in this schema:

- **`text` over `varchar(n)`:** In PostgreSQL, `text` and `varchar(n)` share the exact same underlying storage engine implementation (`varlena`). Using `text` paired with an explicit `CHECK (length(title) BETWEEN 1 AND 160)` gives identical performance and lets you relax limits later without rewriting the table.
- **`timestamptz` over `timestamp`:** Always use `timestamptz` (`timestamp with time zone`) for instants in time. PostgreSQL stores it internally as UTC microseconds since `2000-01-01 00:00:00Z` and converts unambiguously across time zones. Plain `timestamp` discards time zone context and creates daylight-saving bugs.
- **Failure mode prevented:** Because `documents.workspace_id` declares `REFERENCES workspaces(id)`, PostgreSQL rejects any `INSERT` whose `workspace_id` does not exist in `workspaces`, eliminating orphaned documents at the storage boundary.

### Writing Data: `INSERT`, `UPDATE`, `DELETE`, and `RETURNING`

PostgreSQL supports a `RETURNING` clause on every write statement so the database can return server-generated timestamps, defaults, or deleted identifiers in a single network round trip instead of issuing a follow-up `SELECT`.

- **File:** `sql-foundations-demo.sql` (conceptual DML snippet — partial)
- **Action:** Modify (append write operations after table definitions)
- **Layer / Responsibility:** Data manipulation layer — demonstrates atomic tenant-scoped writes with `RETURNING`.
- **Dependencies:** Requires `workspaces` and `documents` tables defined above.

```sql
-- Insert a workspace and two documents in one statement
INSERT INTO workspaces (id, name)
VALUES ('ws_acme', 'Acme Engineering');

INSERT INTO documents (id, workspace_id, title, status, byte_size)
VALUES
  ('doc_1', 'ws_acme', 'Architecture RFC', 'INDEXED', 42000),
  ('doc_2', 'ws_acme', 'Onboarding Guide', 'PENDING_UPLOAD', NULL)
RETURNING id, title, status, updated_at;

-- Update with explicit tenant predicate and updated_at refresh
UPDATE documents
SET status = 'QUEUED', byte_size = 18500, updated_at = now()
WHERE workspace_id = 'ws_acme' AND id = 'doc_2'
RETURNING id, status, updated_at;

-- Delete with explicit tenant scope
DELETE FROM documents
WHERE workspace_id = 'ws_acme' AND id = 'doc_2'
RETURNING id;
```

**Why this matters:** Always include a `WHERE` clause on `UPDATE` and `DELETE`. Omitting `WHERE` updates or deletes every row in the entire table. In multi-tenant systems like DocuFlow, always include `workspace_id = $1` alongside `id = $2` so a bug in an upstream caller cannot modify or delete another workspace's row. Using `RETURNING` avoids a second network round trip and guarantees you read the exact `updated_at` timestamp committed by PostgreSQL rather than a slightly drifted Node.js clock value.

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

Because data is normalized across `workspaces` and `documents`, you combine them using joins. Compare how `INNER JOIN` excludes empty workspaces while `LEFT JOIN` preserves them for aggregate reporting.

- **File:** `sql-foundations-demo.sql` (conceptual read queries — partial)
- **Action:** Modify (append join and aggregation examples)
- **Layer / Responsibility:** Query/reporting layer — joins normalized entities and aggregates per workspace safely.
- **Dependencies:** Requires `workspaces` and `documents` tables.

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
- `count(*)` counts rows (returning `1`, which is wrong for an empty workspace!).
- `count(d.id)` counts non-null values of `d.id` (returning `0`, which is right!).
- `COALESCE(sum(d.byte_size), 0)` converts `NULL` (the sum of an empty set) into `0`.

::::exercise{id="ex-m04-sql-eval-order" type="find-the-bug" title="Diagnose a Broken Aggregate and LEFT JOIN Query"}
A teammate wrote the reporting query below to list every workspace that has **fewer than 5 documents** (including brand-new workspaces with 0 documents). It fails with a syntax/runtime error — and even after fixing the crash, it contains a subtle logic bug!

Find **both** bugs and write the corrected SQL query.

```sql
-- Buggy reporting query (exercise starter)
SELECT w.id, w.name, count(*) AS doc_count
FROM workspaces AS w
LEFT JOIN documents AS d
  ON d.workspace_id = w.id
WHERE doc_count < 5
GROUP BY w.id, w.name
ORDER BY doc_count ASC, w.id ASC;
```

:::hint{title="Check the logical evaluation order of WHERE vs GROUP BY"}
`WHERE` executes in Step 2, *before* `GROUP BY` (Step 3) and `SELECT` (Step 5). At Step 2, neither the alias `doc_count` nor the aggregated group counts exist yet. Which clause filters groups after `GROUP BY`?
:::

:::hint{title="Check what count(*) returns for a workspace with zero documents"}
A `LEFT JOIN` emits one row with `d.id IS NULL` for a workspace that has zero documents. What does `count(*)` return for that single row versus `count(d.id)`?
:::

:::solution
```sql
SELECT w.id, w.name, count(d.id) AS doc_count
FROM workspaces AS w
LEFT JOIN documents AS d
  ON d.workspace_id = w.id
GROUP BY w.id, w.name
HAVING count(d.id) < 5
ORDER BY doc_count ASC, w.id ASC;
```

**Why both fixes are required:**
1. **Runtime error fixed (`WHERE` -> `HAVING`):** PostgreSQL rejects aggregates and `SELECT` aliases in `WHERE` because `WHERE` filters raw joined rows before grouping. Moving the predicate to `HAVING count(d.id) < 5` evaluates it after `GROUP BY` creates one bucket per workspace. Note that PostgreSQL also disallows `SELECT` aliases inside `HAVING`, so you must repeat the aggregate expression `count(d.id)`.
2. **Logic bug fixed (`count(*)` -> `count(d.id)`):** With `LEFT JOIN`, a workspace with 0 documents produces 1 joined row where all `d.*` columns are `NULL`. `count(*)` counts rows and falsely reports `doc_count = 1`; `count(d.id)` counts only non-null document IDs and accurately reports `0`.

**Trade-off:** Filtering by `HAVING` requires scanning and grouping every workspace first. If you only care about a specific subset of workspaces (e.g., created this month), place `WHERE w.created_at >= ...` *before* `GROUP BY` so PostgreSQL shrinks the input before aggregating.
:::
::::

### Common Table Expressions (`WITH`)

A **Common Table Expression (CTE)** names an intermediate query block inside a single statement. CTEs make complex queries readable and let multiple subqueries read from the exact same filtered set.

- **File:** `src/documents/pg-documents.repository.ts` (preview of Lesson 34 SQL query — partial)
- **Action:** Preview (single-snapshot pagination query)
- **Layer / Responsibility:** Repository query layer — fetches total count and paginated slice atomically in one database round trip.
- **Dependencies:** PostgreSQL parameterized extended query protocol (`$1`..`$4`).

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

That query is the exact pattern DocuFlow will use in [DocuFlow Milestone 3: PostgreSQL Schema, Migrations, and Pooled Repository](/lesson/docuflow-postgres-schema-migrations). Notice why it is superior to running two separate queries (`SELECT count(*)` followed by `SELECT ... LIMIT ... OFFSET ...`): in a single SQL statement, both the total count and the page items are guaranteed to come from the **exact same database snapshot**, so `total` and `items` can never disagree even when other users insert or delete documents concurrently.

---

## Parameterized Queries vs String Interpolation (SQL Injection from First Principles)

When your Node.js backend talks to PostgreSQL over TCP using the PostgreSQL wire protocol, there are two fundamentally different ways to transmit a query containing user input:

### The Dangerous Way: String Interpolation

- **File:** `vulnerable-example.js` (anti-pattern pseudocode — do not use)
- **Action:** Illustrate vulnerability
- **Layer / Responsibility:** Repository query construction — shows why concatenating untrusted strings corrupts SQL syntax.
- **Dependencies:** None.

```js
// VULNERABLE — NEVER DO THIS
const sql = `SELECT id, title FROM documents WHERE workspace_id = '${workspaceId}' AND title = '${title}'`;
```

Here, your application mixes **SQL code** and **untrusted data** into a single string before PostgreSQL ever sees it. Suppose an attacker sends `' OR '1'='1` as the HTTP query parameter `title`. After JavaScript string interpolation, PostgreSQL receives:

```sql
SELECT id, title FROM documents WHERE workspace_id = 'ws_acme' AND title = '' OR '1'='1'
```

Because `AND` has higher operator precedence than `OR`, PostgreSQL parses this as:
`(workspace_id = 'ws_acme' AND title = '') OR ('1' = '1')`

The second branch is always true, so the database dumps **every document from every workspace in the entire system** — completely bypassing tenant isolation. Even worse, stacked queries or `UNION SELECT` payloads can exfiltrate password hashes or drop tables.

### The Safe Way: Parameterized Queries (`$1`, `$2`)

In PostgreSQL's extended query protocol, the client sends the SQL template and the parameter values in **separate protocol messages**:

1. **Parse message:** Sends `"SELECT id, title FROM documents WHERE workspace_id = $1 AND title = $2"`. PostgreSQL lexes and parses the SQL syntax tree **before** seeing any user data. The slots `$1` and `$2` are strictly value nodes — they can never introduce keywords (`OR`, `UNION`, `;`), quotes, or comments.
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

::::exercise{id="ex-m04-allowlist-order-by" type="your-turn" title="Build an Injection-Proof Dynamic ORDER BY Helper and Tenant Query"}
**Target file:** `src/documents/query-helpers.ts` (conceptual repository helper)

DocuFlow's list endpoint lets clients pass `?sort=title&dir=asc` or `?sort=updatedAt&dir=desc`. Because PostgreSQL parameters (`$1`) cannot substitute column names or `ASC`/`DESC`, write `buildSafeOrderBy(sortField, direction)` and `buildTenantSearchQuery(workspaceId, titleQuery, sortField, direction)` safely.

**Constraints:**
- Accept only `sortField` values `'updatedAt'` or `'title'` (mapping to SQL columns `updated_at` and `title`), and `direction` values `'asc'` or `'desc'`.
- Throw an explicit `Error` immediately if either argument is outside the allowlist (e.g., `"title; DROP TABLE documents;--"`).
- Always append `, id ASC` as a deterministic tie-breaker.
- Keep `workspaceId` and `titleQuery` strictly in the `params` array (`$1`, `$2`).

```ts
// Exercise starter (partial)
export function buildSafeOrderBy(sortField: string, direction: string): string {
  // Validate against strict allowlists and return e.g. 'updated_at DESC, id ASC'
}

export function buildTenantSearchQuery(
  workspaceId: string,
  titleQuery: string,
  sortField: string,
  direction: string,
): { sql: string; params: [string, string] } {
  // Combine parameterized WHERE predicates with buildSafeOrderBy
}
```

:::hint{title="Use a Record/Map lookup rather than string sanitization"}
Never try to strip quotes or semicolons with a regex — attackers constantly bypass denylists. Instead, define `const ALLOWED_SORT_COLUMNS: Record<string, string> = { updatedAt: 'updated_at', title: 'title' };` and check `Object.hasOwn(ALLOWED_SORT_COLUMNS, sortField)` so prototype keys like `toString` or `constructor` are also rejected!
:::

:::hint{title="Keep data values strictly in params"}
Interpolate ONLY the hardcoded server-side column and direction strings returned by your allowlist map. Pass `workspaceId` and `titleQuery` as `$1` and `$2` in the returned `params` tuple.
:::

:::solution
```ts
const ALLOWED_SORT_COLUMNS: Record<string, string> = {
  updatedAt: 'updated_at',
  title: 'title',
};

const ALLOWED_DIRECTIONS: Record<string, string> = {
  asc: 'ASC',
  desc: 'DESC',
};

export function buildSafeOrderBy(sortField: string, direction: string): string {
  if (!Object.hasOwn(ALLOWED_SORT_COLUMNS, sortField)) {
    throw new Error(`Invalid sort field: "${sortField}"`);
  }
  const normalizedDir = direction.toLowerCase();
  if (!Object.hasOwn(ALLOWED_DIRECTIONS, normalizedDir)) {
    throw new Error(`Invalid sort direction: "${direction}"`);
  }
  return `${ALLOWED_SORT_COLUMNS[sortField]} ${ALLOWED_DIRECTIONS[normalizedDir]}, id ASC`;
}

export function buildTenantSearchQuery(
  workspaceId: string,
  titleQuery: string,
  sortField: string,
  direction: string,
): { sql: string; params: [string, string] } {
  const orderBy = buildSafeOrderBy(sortField, direction);
  const sql = `SELECT id, workspace_id AS "workspaceId", title, status, updated_at AS "updatedAt"
FROM documents
WHERE workspace_id = $1 AND title = $2
ORDER BY ${orderBy}`;
  return { sql, params: [workspaceId, titleQuery] };
}
```

**Why this works:** Every user-supplied identifier passes through an `Object.hasOwn` allowlist lookup, so no character from user input ever enters the SQL string — only server-authored constants (`updated_at`, `title`, `ASC`, `DESC`) are interpolated. Meanwhile, `workspaceId` and `titleQuery` travel in the separate PostgreSQL `Bind` message. Appending `, id ASC` guarantees stable pagination even when two rows share an identical `updated_at` or `title`.

**Verification:** Call `buildSafeOrderBy('title; DROP TABLE documents;--', 'asc')` and `buildSafeOrderBy('toString', 'asc')` — both throw immediately before touching PostgreSQL. Calling `buildTenantSearchQuery('ws_acme', "' OR '1'='1", 'title', 'asc')` places the payload harmlessly into `params[1]`.
:::
::::

---

## Incremental Local Experiment: Flat-File Race Condition and Parameterized Query Proof

Before standing up PostgreSQL in Lesson 34, let's build a runnable Node.js 24 experiment (`db-motivation-lab.mjs`) in three progressive steps. You will reproduce the flat-file lost-update bug and verify how parameterized separation defeats SQL injection using zero third-party packages.

### Step 1: Set Up the Temp Fixture and Unsafe Read-Modify-Write Writer

First, we create `db-motivation-lab.mjs` with Node.js filesystem built-ins and a helper that mimics a naive JSON-file repository: read the file, parse JSON, wait 10 ms (simulating validation, logging, or event-loop scheduling), push the new document, and overwrite the file.

- **File:** `db-motivation-lab.mjs` (scratch directory outside `docuflow/`)
- **Action:** Create (partial — Step 1 of 3)
- **Layer / Responsibility:** Experiment harness — isolates the read-modify-write race window on a local JSON file.
- **Imports / Dependencies:** Node.js 24 built-ins only (`node:fs/promises`, `node:os`, `node:path`).

```js
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function appendDocumentUnsafely(filePath, doc) {
  // Step 1: Read and parse current file contents
  const raw = await readFile(filePath, 'utf8');
  const docs = JSON.parse(raw);

  // Simulate async work (validation, logging, or OS scheduling delay)
  await new Promise((resolve) => setTimeout(resolve, 10));

  // Step 2: Mutate local array copy and overwrite the entire file
  docs.push(doc);
  await writeFile(filePath, JSON.stringify(docs), 'utf8');
}
```

**How it works and why it fails:** `readFile` and `writeFile` are two completely separate OS syscalls with no mutual exclusion or atomic compare-and-swap between them. While one async call yields at `await` (or even during disk I/O without any `setTimeout`), another caller reads the stale array from disk, appends its own item to that stale snapshot, and overwrites the file. Every concurrent update between the read and the write is silently lost.

### Step 2: Drive 20 Concurrent Writers and Measure Lost Updates

Next, we add `demonstrateFlatFileRace()` to create an isolated temporary directory, initialize `documents.json` to `[]`, fire 20 concurrent calls via `Promise.all`, compare expected vs persisted counts, and clean up the temp directory in `finally`.

- **File:** `db-motivation-lab.mjs`
- **Action:** Modify (append `demonstrateFlatFileRace` — Step 2 of 3)
- **Layer / Responsibility:** Concurrency test driver — proves lost updates quantitatively and guarantees temp-dir cleanup.
- **Imports / Dependencies:** Uses `mkdtemp`, `writeFile`, `readFile`, `rm`, `tmpdir`, `join` imported in Step 1.

```js
async function demonstrateFlatFileRace() {
  const dir = await mkdtemp(join(tmpdir(), 'flatfile-race-'));
  const filePath = join(dir, 'documents.json');
  await writeFile(filePath, JSON.stringify([]), 'utf8');

  try {
    // Launch 20 concurrent "HTTP requests" writing to the same JSON file
    const writes = Array.from({ length: 20 }, (_, i) =>
      appendDocumentUnsafely(filePath, { id: `doc_${i + 1}`, title: `Report ${i + 1}` }),
    );
    await Promise.all(writes);

    const finalDocs = JSON.parse(await readFile(filePath, 'utf8'));
    console.log('--- Part 1: Flat-File Concurrency Race ---');
    console.log('Expected documents: 20');
    console.log(`Actual persisted documents: ${finalDocs.length}`);
    console.log(`Lost updates: ${20 - finalDocs.length}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
```

**Why the `try / finally` cleanup matters:** Even in quick scratch experiments, wrapping `mkdtemp` cleanup in `finally` guarantees you do not leak temporary directories in `/tmp` if an assertion or JSON parse throws mid-run (for example, if two concurrent `writeFile` calls interleave bytes and produce truncated JSON!).

### Step 3: Compare SQL Interpolation vs Parameterized Data Binding

Finally, we add `demonstrateSqlBoundary()` to print the broken boolean expression produced by string interpolation side by side with a parameterized template and bound values, then execute both parts sequentially.

- **File:** `db-motivation-lab.mjs`
- **Action:** Modify (append `demonstrateSqlBoundary` and top-level calls — Step 3 of 3)
- **Layer / Responsibility:** Security verification — contrasts parser-boundary mixing against strict data-only parameter binding.
- **Imports / Dependencies:** None beyond Step 1.

```js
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

  // Safe execution evaluates equality strictly against bound scalar data
  const safeRows = table.filter(
    (row) => row.workspace_id === boundParams[0] && row.title === boundParams[1],
  );

  console.log('\n--- Part 2: SQL Injection vs Parameterization ---');
  console.log('Interpolated SQL sent to parser:\n ', interpolatedSql);
  console.log('Parameterized template:', parameterizedTemplate);
  console.log('Bound parameters:', JSON.stringify(boundParams));
  console.log('Rows leaked by parameterized query:', safeRows.length);
}

await demonstrateFlatFileRace();
demonstrateSqlBoundary();
```

**How to verify locally:** Run `node db-motivation-lab.mjs` in your terminal.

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

Notice what happened in Part 1: all 20 concurrent callers read `[]` before any of them wrote back, so **19 out of 20 writes silently vanished**! Even without the artificial 10 ms delay, OS scheduling and disk latency create the exact same interleaving window under production load.

::::complete-implementation{id="impl-m04-motivation-lab" file="db-motivation-lab.mjs" title="Complete Flat-File Race & SQL Boundary Lab"}
Compare your incrementally assembled script against this synchronized complete file.

```js
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function appendDocumentUnsafely(filePath, doc) {
  // Step 1: Read and parse current file contents
  const raw = await readFile(filePath, 'utf8');
  const docs = JSON.parse(raw);

  // Simulate async work (validation, logging, or OS scheduling delay)
  await new Promise((resolve) => setTimeout(resolve, 10));

  // Step 2: Mutate local array copy and overwrite the entire file
  docs.push(doc);
  await writeFile(filePath, JSON.stringify(docs), 'utf8');
}

async function demonstrateFlatFileRace() {
  const dir = await mkdtemp(join(tmpdir(), 'flatfile-race-'));
  const filePath = join(dir, 'documents.json');
  await writeFile(filePath, JSON.stringify([]), 'utf8');

  try {
    // Launch 20 concurrent "HTTP requests" writing to the same JSON file
    const writes = Array.from({ length: 20 }, (_, i) =>
      appendDocumentUnsafely(filePath, { id: `doc_${i + 1}`, title: `Report ${i + 1}` }),
    );
    await Promise.all(writes);

    const finalDocs = JSON.parse(await readFile(filePath, 'utf8'));
    console.log('--- Part 1: Flat-File Concurrency Race ---');
    console.log('Expected documents: 20');
    console.log(`Actual persisted documents: ${finalDocs.length}`);
    console.log(`Lost updates: ${20 - finalDocs.length}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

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

  // Safe execution evaluates equality strictly against bound scalar data
  const safeRows = table.filter(
    (row) => row.workspace_id === boundParams[0] && row.title === boundParams[1],
  );

  console.log('\n--- Part 2: SQL Injection vs Parameterization ---');
  console.log('Interpolated SQL sent to parser:\n ', interpolatedSql);
  console.log('Parameterized template:', parameterizedTemplate);
  console.log('Bound parameters:', JSON.stringify(boundParams));
  console.log('Rows leaked by parameterized query:', safeRows.length);
}

await demonstrateFlatFileRace();
demonstrateSqlBoundary();
```
::::

---

## Common Mistakes and Production Failure Scenarios

1. **Assuming `SELECT` without `ORDER BY` has stable ordering.** A pagination endpoint that omits `ORDER BY updated_at DESC, id ASC` will randomly duplicate or skip rows between page 1 and page 2 whenever PostgreSQL updates a tuple and relocates it to another heap page.
2. **Using `OFFSET` + `LIMIT` without a unique tie-breaker.** If two documents share the exact same `updated_at` timestamp (very common during batch imports or automated tests), `ORDER BY updated_at DESC` alone leaves their relative order undefined. Always append a unique column (`ORDER BY updated_at DESC, id ASC`).
3. **Comparing nullable columns with `= NULL` or `!= 'FAILED'`.** A query `WHERE mime_type != 'application/pdf'` silently skips rows where `mime_type IS NULL`. Use `WHERE mime_type IS DISTINCT FROM 'application/pdf'` when `NULL` values should match.
4. **Building `IN (...)` lists with string interpolation.** Instead of joining user IDs with `ids.map(id => `'${id}'`).join(',')`, pass a JavaScript array as a single PostgreSQL parameter using `WHERE id = ANY($1::text[])` with `[ids]`.
5. **Using `SELECT *` in production queries.** `SELECT *` fetches large columns you do not need (such as multi-megabyte `extracted_text` columns added in later migrations), breaks covering indexes, and couples your application to physical column order. Always name the exact columns you need.

---

## References and Further Reading

- [CMU 15-445: Intro to Database Systems (Relational Model & SQL)](https://15445.courses.cs.cmu.edu/)
- [PostgreSQL Documentation: SQL Syntax and Queries](https://www.postgresql.org/docs/current/queries.html)
- [PostgreSQL Wire Protocol: Extended Query Flow](https://www.postgresql.org/docs/current/protocol-flow.html#PROTOCOL-FLOW-EXT-QUERY)
- [E. F. Codd (1970): A Relational Model of Data for Large Shared Data Banks](https://www.seas.upenn.edu/~zives/03f/cis550/codd.pdf)
