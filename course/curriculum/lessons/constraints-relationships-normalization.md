## Prerequisites and Learning Objectives

Before starting this lesson, complete [Why Databases Exist, the Relational Model, and SQL Foundations](/lesson/why-databases-relational-model).

By the end of this lesson, you will be able to:

- Model **one-to-one (1:1)**, **one-to-many (1:N)**, and **many-to-many (M:N)** relationships cleanly in relational schemas using join tables and foreign keys.
- Choose the exact PostgreSQL integrity constraint for each invariant: `PRIMARY KEY`, `FOREIGN KEY` (with `RESTRICT`, `CASCADE`, `SET NULL`), `NOT NULL`, `CHECK`, `UNIQUE`, and **expression unique indexes** such as `(workspace_id, lower(title))`.
- Explain why enforcing invariants in the database beats enforcing them solely in TypeScript services.
- Normalize schemas through **1NF**, **2NF**, and **3NF** to eliminate insertion, update, and deletion anomalies.
- Identify when **controlled denormalization** (such as DocuFlow's `workspaces.used_bytes` counter) is justified and how to keep it consistent.

---

## The Motivating Engineering Problem: Application-Only Validation Fails Under Concurrency

Imagine your NestJS `DocumentsService` tries to enforce "no two documents in the same workspace may have the same title (case-insensitively)" purely in JavaScript:

```ts
// Conceptual anti-pattern — check-then-act race condition
const existing = await repo.findByLowerTitle(workspaceId, title.toLowerCase());
if (existing) {
  throw new DuplicateDocumentTitleError(title);
}
return repo.insert({ workspaceId, title });
```

Under real traffic, two users (or a double-clicked browser button) send `POST /api/v1/workspaces/ws_acme/documents` with `"Q4 Plan"` and `"q4 plan"` 2 milliseconds apart:

1. Request A runs `findByLowerTitle` -> returns `null`.
2. Request B runs `findByLowerTitle` -> returns `null` (A has not inserted yet!).
3. Request A inserts `"Q4 Plan"` -> succeeds.
4. Request B inserts `"q4 plan"` -> succeeds.

Now your database contains corrupted duplicate data. Worse still, application code is rarely the only writer: background workers, CLI admin scripts, data migrations, and other microservices all touch the same tables. If an invariant lives only inside one NestJS service class, any other writer or any concurrent race breaks it.

A relational database enforces **schema constraints atomically inside the storage engine**, regardless of how many application processes, workers, or scripts write concurrently.

---

## Entity Relationships: 1:1, 1:N, and M:N

Designing a database starts with identifying entities and the cardinality of their relationships.

```mermaid
erDiagram
    WORKSPACES ||--o{ DOCUMENTS : "owns (1:N)"
    USERS ||--o{ MEMBERSHIPS : "holds (1:N)"
    WORKSPACES ||--o{ MEMBERSHIPS : "grants (1:N)"
    USERS ||--o{ SESSIONS : "authenticates (1:N)"
    DOCUMENTS ||--o| DOCUMENT_METADATA : "extends (1:1)"

    WORKSPACES {
        text id PK
        text name
        bigint quota_bytes
        bigint used_bytes
        timestamptz created_at
    }
    DOCUMENTS {
        text id PK
        text workspace_id FK
        text title
        text mime_type
        text status
        timestamptz updated_at
    }
    USERS {
        text id PK
        text email UK
    }
    MEMBERSHIPS {
        text user_id PK_FK
        text workspace_id PK_FK
        text role
    }
    SESSIONS {
        text token_digest PK
        text user_id FK
        timestamptz expires_at
    }
```

### 1. One-to-Many (1:N)

One workspace owns zero, one, or many documents; each document belongs to exactly one workspace.

- **Rule:** Always put the foreign key (`workspace_id`) on the **"many"** side (`documents`), referencing the primary key of the **"one"** side (`workspaces.id`).
- Never store a comma-separated list or array of `document_ids` inside `workspaces`—doing so breaks foreign-key enforcement, makes lookups slow, and violates First Normal Form.

### 2. Many-to-Many (M:N)

In DocuFlow (introduced formally in Module 5), one user can belong to many workspaces, and one workspace can have many users. Relational tables cannot store a direct M:N pointer without repeating rows or embedding arrays.

- **Rule:** Introduce a **junction (join) table** (`memberships`) containing foreign keys to both sides, usually with a **composite primary key** `PRIMARY KEY (user_id, workspace_id)` to guarantee a user cannot hold two conflicting memberships in the same workspace.
- Notice that the junction table is also the natural home for relationship attributes such as `role` (`'reader' | 'writer' | 'admin'`) and `joined_at`.

### 3. One-to-One (1:1)

One document has at most one optional heavy metadata record (or one user has one profile).

- **Rule:** Put the foreign key on the dependent table and add a `UNIQUE` constraint (or make the foreign key itself the `PRIMARY KEY` of the dependent table).
- **When to split 1:1 tables:** Keep attributes in the same table by default. Split into a 1:1 table only when one set of columns is huge and rarely queried (e.g., megabytes of raw OCR diagnostics) or requires stricter security/column-level access.

---

## PostgreSQL Integrity Constraints in Depth

Every constraint is a contract checked by PostgreSQL on every `INSERT` and `UPDATE` (and `DELETE` for foreign keys).

### 1. `PRIMARY KEY`

Uniquely identifies each row and automatically creates a unique B-tree index plus `NOT NULL` on every key column.

- **Natural Keys vs Surrogate Keys:**
  - A *natural key* carries business meaning (like `users.email`). Natural keys are risky as primary keys because business values change—if a user changes their email address, every foreign key pointing to it must cascade.
  - A *surrogate key* has no business meaning and never changes (e.g., prefixed UUIDs like `'doc_' || gen_random_uuid()`, or `bigint GENERATED ALWAYS AS IDENTITY`). DocuFlow uses prefixed random IDs (`ws_...`, `doc_...`, `usr_...`) because they prevent ID-enumeration leaks across tenants, remain opaque in URLs, and immediately reveal the entity type in logs.

### 2. `FOREIGN KEY` and `ON DELETE` Semantics

A foreign key guarantees **referential integrity**: you cannot insert a document whose `workspace_id` does not exist in `workspaces`, nor delete a workspace while leaving orphaned documents behind.

PostgreSQL supports four primary `ON DELETE` behaviors:

| Action | Behavior When Parent Row Is Deleted | When to Use |
| :--- | :--- | :--- |
| **`NO ACTION` / `RESTRICT`** (default) | Aborts the `DELETE` with error `23503` (`foreign_key_violation`) if child rows exist. | Financial records, audit logs, or any entity that must never disappear silently. |
| **`CASCADE`** | Automatically deletes all referencing child rows in the same transaction. | Dependent ownership where children cannot exist without the parent (e.g., deleting a user deletes their active `sessions`; deleting a workspace deletes its `memberships`). |
| **`SET NULL`** | Sets the child's foreign key column to `NULL` (column must allow `NULL`). | Preserving history after removing an actor (e.g., `documents.created_by_user_id` becomes `NULL` if the author's account is deleted). |
| **`SET DEFAULT`** | Resets the child's foreign key to its column default value. | Reassigning orphaned tasks to a system fallback record. |

> **Critical PostgreSQL Detail:** PostgreSQL automatically creates an index on the **referenced** (`PRIMARY KEY`) column, but it does **not** automatically create an index on the **referencing** (`FOREIGN KEY`) column! Always index foreign-key columns (like `documents(workspace_id)` or a composite index starting with `workspace_id`), otherwise deleting a parent row triggers a full sequential scan of the child table.

### 3. `NOT NULL` and `CHECK`

- **`NOT NULL`** prevents missing required fields at the storage boundary. Default to `NOT NULL` on every column unless `NULL` has a clear, documented semantic meaning (such as `uploaded_at timestamptz NULL` meaning "file bytes have not arrived yet").
- **`CHECK`** validates arbitrary boolean expressions against the row's columns:

```sql
CREATE TABLE workspaces (
  id          text PRIMARY KEY,
  name        text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  quota_bytes bigint NOT NULL DEFAULT 104857600 CHECK (quota_bytes > 0),
  used_bytes  bigint NOT NULL DEFAULT 0 CHECK (used_bytes >= 0 AND used_bytes <= quota_bytes),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE documents (
  id           text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title        text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 160),
  mime_type    text NOT NULL DEFAULT 'text/plain'
               CHECK (mime_type IN ('application/pdf', 'text/plain')),
  status       text NOT NULL DEFAULT 'PENDING_UPLOAD'
               CHECK (status IN ('PENDING_UPLOAD', 'QUEUED', 'PROCESSING', 'INDEXED', 'FAILED')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
```

Notice the multi-column `CHECK (used_bytes >= 0 AND used_bytes <= quota_bytes)` on `workspaces`. No matter how many concurrent uploads race to increment `used_bytes`, PostgreSQL makes it physically impossible for a workspace to exceed its quota or drop below zero.

Why use `text` + `CHECK (status IN (...))` instead of a PostgreSQL `CREATE TYPE ... AS ENUM`? Adding a value to an enum works, but **removing or renaming** an enum value in PostgreSQL is painful and cannot easily be rolled back. A `CHECK` constraint can be dropped and replaced cleanly in a single forward migration.

### 4. `UNIQUE` Constraints and Expression Unique Indexes

A standard `UNIQUE (workspace_id, title)` constraint is **case-sensitive**: it would allow `"Q4 Report"` and `"q4 report"` in the same workspace.

To enforce **case-insensitive uniqueness per workspace**, PostgreSQL lets you build a **unique expression index**:

```sql
CREATE UNIQUE INDEX idx_documents_workspace_lower_title
  ON documents (workspace_id, lower(title));
```

When two concurrent transactions attempt to insert `"Q4 Report"` and `"q4 report"` into `ws_acme`:
1. Both compute the index key `('ws_acme', 'q4 report')`.
2. PostgreSQL serializes conflicting inserts on the same unique B-tree leaf entry.
3. The first transaction to commit wins.
4. The second transaction immediately receives PostgreSQL error code **`23505` (`unique_violation`)**, which DocuFlow's repository translates into `DuplicateDocumentTitleError` -> HTTP `409 Conflict`.

You can also create **partial unique indexes** when uniqueness applies only to a subset of rows—for example, allowing multiple archived documents with the same title while enforcing uniqueness among active documents:

```sql
CREATE UNIQUE INDEX idx_active_webhook_url
  ON webhook_endpoints (workspace_id, url)
  WHERE active = true;
```

---

## Normalization: 1NF, 2NF, and 3NF

**Normalization** is a systematic design discipline for structuring tables to eliminate **data redundancy** and its three associated **modification anomalies**:
- **Insertion anomaly:** You cannot record a new workspace until it has at least one document.
- **Update anomaly:** A workspace's name is copied onto 50,000 document rows; renaming the workspace requires updating 50,000 rows, and missing one leaves conflicting names.
- **Deletion anomaly:** Deleting the last document in a workspace accidentally erases the workspace's quota and name.

Let's walk a flawed denormalized table step by step through the first three Normal Forms.

### Starting Point (Unnormalized)

Suppose someone creates a single spreadsheet-style table:

| `doc_id` | `title` | `workspace_id` | `workspace_name` | `tags` |
| :--- | :--- | :--- | :--- | :--- |
| `doc_1` | `RFC 01` | `ws_acme` | `Acme Corp` | `architecture,backend` |
| `doc_2` | `RFC 02` | `ws_acme` | `Acme Corp` | `backend,sql` |

### First Normal Form (1NF): Atomic Values, No Repeating Groups

- **Rule:** Every cell holds a single atomic value (no comma-separated lists like `'architecture,backend'`), and every row is uniquely identifiable.
- **Fix:** Move tags into a child table `document_tags (doc_id, tag)` with `PRIMARY KEY (doc_id, tag)`.

### Second Normal Form (2NF): No Partial Dependencies on a Composite Key

- **Rule:** Must be in 1NF, and every non-key column must depend on the **entire** primary key, not just part of it.
- **Example Violation:** Suppose `document_tags` has composite key `(doc_id, tag)` and also stores `doc_title`. `doc_title` depends only on `doc_id`, not on `tag`. If a document has 5 tags, its title is duplicated 5 times.
- **Fix:** Keep `doc_title` strictly in `documents` (where `doc_id` alone is the primary key). Keep only `(doc_id, tag)` in `document_tags`.

### Third Normal Form (3NF): No Transitive Dependencies

- **Rule:** Must be in 2NF, and non-key columns must depend **only on the primary key**, not on another non-key column. (Mnemonic: *"Every non-key attribute must provide a fact about the key, the whole key, and nothing but the key."*)
- **Example Violation:** In `documents`, `workspace_name` depends on `workspace_id`, which depends on `doc_id` (`doc_id -> workspace_id -> workspace_name`). Renaming `Acme Corp` would require rewriting every document row.
- **Fix:** Move `workspace_name` (and `quota_bytes`) into `workspaces (id, name, quota_bytes)` and store only `workspace_id` as a foreign key in `documents`.

---

## When Controlled Denormalization Is Justified

3NF should be your **default starting point** for transactional (OLTP) backend schemas. However, strict normalization occasionally creates expensive read paths at scale. **Controlled denormalization** intentionally duplicates or pre-aggregates data to trade write-time complexity for read-time speed—*only when measured and guarded by invariants*.

### Example 1: DocuFlow's `workspaces.used_bytes`

To enforce a 100 MB workspace storage quota on every file upload, the strictly normalized approach would run:

```sql
SELECT COALESCE(sum(byte_size), 0) FROM documents WHERE workspace_id = $1;
```

That has two drawbacks:
1. For a workspace with 100,000 documents, summing every row on every upload burns CPU and I/O.
2. Under PostgreSQL's default isolation level, two concurrent uploads can both read `used_bytes = 95 MB`, both decide `95 + 8 <= 100` is fine, and commit `111 MB` total!

Instead, DocuFlow stores a denormalized counter `used_bytes` directly on `workspaces` with `CHECK (used_bytes <= quota_bytes)`. When an upload commits, the transaction executes:

```sql
UPDATE workspaces
SET used_bytes = used_bytes + $2
WHERE id = $1;
```

PostgreSQL automatically locks that single `workspaces` row for the duration of the update, serializing concurrent uploads for the same workspace and rejecting any upload that breaches `quota_bytes` in **O(1) time**.

### Example 2: Historical Snapshots (Invoices and Webhook Payloads)

When DocuFlow emits a webhook delivery row in `webhook_deliveries` (Module 10), it stores a JSON `payload` snapshot of the document's state at the exact moment indexing finished. That duplication is intentional: if the user renames the document five minutes later, retrying the earlier webhook must still deliver the event as it happened, not mutate history.

---

## Executable Local Experiment: Validating Normalization and Constraint Rules

Until we boot PostgreSQL in Lesson 34, let's build a small executable schema-validator experiment in Node.js that simulates PostgreSQL's `PRIMARY KEY`, `FOREIGN KEY (ON DELETE CASCADE / RESTRICT)`, `CHECK`, and expression `UNIQUE (workspace_id, lower(title))` constraints so you can observe exact error codes (`23505`, `23503`, `23514`) and see why constraint enforcement belongs at the storage layer.

- **Filename:** `constraints-sim-lab.mjs`
- **Dependencies:** Node.js 24 built-ins only
- **Command:** `node constraints-sim-lab.mjs`

```js
class PgError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // Mirrors standard PostgreSQL SQLSTATE codes
  }
}

class RelationalStore {
  constructor() {
    this.workspaces = new Map();
    this.documents = new Map();
    // Expression unique index: `${workspace_id}\0${title.toLowerCase()}` -> doc.id
    this.uniqueTitleIndex = new Map();
  }

  insertWorkspace({ id, name, quota_bytes = 104857600, used_bytes = 0 }) {
    if (!id || !name || name.trim().length < 1 || name.trim().length > 120) {
      throw new PgError('23514', 'CHECK violation: invalid workspace name');
    }
    if (quota_bytes <= 0 || used_bytes < 0 || used_bytes > quota_bytes) {
      throw new PgError('23514', 'CHECK violation: used_bytes exceeds quota_bytes');
    }
    if (this.workspaces.has(id)) {
      throw new PgError('23505', `PRIMARY KEY violation: workspace ${id} exists`);
    }
    this.workspaces.set(id, { id, name, quota_bytes, used_bytes });
  }

  insertDocument({ id, workspace_id, title, status = 'PENDING_UPLOAD' }) {
    const allowedStatuses = new Set([
      'PENDING_UPLOAD',
      'QUEUED',
      'PROCESSING',
      'INDEXED',
      'FAILED',
    ]);
    if (!this.workspaces.has(workspace_id)) {
      throw new PgError('23503', `FOREIGN KEY violation: workspace ${workspace_id} not found`);
    }
    if (!title || title.trim().length < 1 || title.trim().length > 160) {
      throw new PgError('23514', 'CHECK violation: title length must be 1..160');
    }
    if (!allowedStatuses.has(status)) {
      throw new PgError('23514', `CHECK violation: invalid status ${status}`);
    }
    const indexKey = `${workspace_id}\0${title.toLowerCase()}`;
    if (this.uniqueTitleIndex.has(indexKey)) {
      throw new PgError('23505', `UNIQUE violation on (workspace_id, lower(title)): "${title}"`);
    }
    this.documents.set(id, { id, workspace_id, title, status });
    this.uniqueTitleIndex.set(indexKey, id);
  }

  deleteWorkspaceCascade(workspaceId) {
    if (!this.workspaces.delete(workspaceId)) return 0;
    let cascaded = 0;
    for (const [docId, doc] of this.documents.entries()) {
      if (doc.workspace_id === workspaceId) {
        this.documents.delete(docId);
        this.uniqueTitleIndex.delete(`${doc.workspace_id}\0${doc.title.toLowerCase()}`);
        cascaded += 1;
      }
    }
    return cascaded;
  }
}

const store = new RelationalStore();
store.insertWorkspace({ id: 'ws_acme', name: 'Acme Corp', quota_bytes: 1000 });
store.insertDocument({ id: 'doc_1', workspace_id: 'ws_acme', title: 'Q4 Report' });

const cases = [
  ['Case-insensitive duplicate title', () =>
    store.insertDocument({ id: 'doc_2', workspace_id: 'ws_acme', title: 'q4 report' })],
  ['Orphaned foreign key', () =>
    store.insertDocument({ id: 'doc_3', workspace_id: 'ws_missing', title: 'Orphan' })],
  ['Invalid status CHECK', () =>
    store.insertDocument({ id: 'doc_4', workspace_id: 'ws_acme', title: 'Bad Status', status: 'DONE' })],
  ['Quota CHECK breach', () =>
    store.insertWorkspace({ id: 'ws_over', name: 'Over', quota_bytes: 100, used_bytes: 150 })],
];

for (const [label, fn] of cases) {
  try {
    fn();
    console.log(`[UNEXPECTED PASS] ${label}`);
  } catch (err) {
    console.log(`[BLOCKED ${err.code}] ${label} -> ${err.message}`);
  }
}

const removedDocs = store.deleteWorkspaceCascade('ws_acme');
console.log(`ON DELETE CASCADE removed ${removedDocs} child document(s); remaining docs: ${store.documents.size}`);
```

### Expected Output

```text
[BLOCKED 23505] Case-insensitive duplicate title -> UNIQUE violation on (workspace_id, lower(title)): "q4 report"
[BLOCKED 23503] Orphaned foreign key -> FOREIGN KEY violation: workspace ws_missing not found
[BLOCKED 23514] Invalid status CHECK -> CHECK violation: invalid status DONE
[BLOCKED 23514] Quota CHECK breach -> CHECK violation: used_bytes exceeds quota_bytes
ON DELETE CASCADE removed 1 child document(s); remaining docs: 0
```

Memorize those three PostgreSQL SQLSTATE codes—you will encounter them throughout your backend career:
- **`23505`**: `unique_violation` (maps to HTTP `409 Conflict`)
- **`23503`**: `foreign_key_violation` (maps to HTTP `404 Not Found` or `409 Conflict`)
- **`23514`**: `check_violation` (maps to HTTP `400 Bad Request` or `422 Unprocessable Entity`)

---

## Common Mistakes and Production Failure Scenarios

1. **`UNIQUE` columns with `NULL` values behave surprisingly.** In standard SQL (and PostgreSQL by default), `NULL` is not considered equal to `NULL`, so a column with `UNIQUE (external_ref)` allows **multiple** rows where `external_ref IS NULL`! If you want at most one `NULL`, PostgreSQL 15+ supports `UNIQUE NULLS NOT DISTINCT (external_ref)`.
2. **Omitting indexes on foreign keys.** If `documents.workspace_id` references `workspaces.id` with `ON DELETE CASCADE`, deleting one workspace forces PostgreSQL to scan all rows in `documents` unless an index starts with `workspace_id`.
3. **Over-using `ON DELETE CASCADE` on audit or billing tables.** Cascading a user deletion straight into `invoices` destroys legally required financial records. Use `RESTRICT` or `SET NULL` on audit/billing foreign keys.
4. **Enforcing invariants only in NestJS DTOs or services.** A migration script or background worker that bypasses the HTTP controller will happily insert invalid statuses or negative byte sizes unless PostgreSQL `CHECK` constraints guard the table.
5. **Using `varchar(255)` blindly everywhere.** `255` is a legacy MySQL/ASCII habit, not a universal engineering truth. Pick meaningful domain bounds (`BETWEEN 1 AND 160` for titles) and enforce them with `CHECK`.

---

## Exercises and Knowledge Checks

1. **Schema Design Challenge:** DocuFlow later needs **Document Tags** where each document can have multiple tags, each tag belongs to a single workspace, and tag names are unique case-insensitively per workspace. Write the `CREATE TABLE` DDL for `tags` and `document_tags` in 3NF, including `PRIMARY KEY`, `FOREIGN KEY` (`ON DELETE CASCADE`), `CHECK`, and expression unique index.
   *Verifiable outcome:* `tags (id, workspace_id, name)` with unique index `(workspace_id, lower(name))`, plus junction table `document_tags (document_id, tag_id)` with `PRIMARY KEY (document_id, tag_id)` and foreign keys to both `documents(id)` and `tags(id)`.
2. **Normal Form Diagnosis:** A table `deliveries (delivery_id, endpoint_id, endpoint_url, workspace_id, payload, status)` stores `endpoint_url` on every delivery row. Which normal form does this violate, what anomaly occurs when a customer rotates their webhook URL, and when might duplicating `endpoint_url` still be defensible?
   *Verifiable outcome:* Violates 3NF (`delivery_id -> endpoint_id -> endpoint_url`). Rotating a URL would leave old rows out of sync if treated as current config; however, keeping `delivered_url` as an immutable audit snapshot of *where* a past delivery was sent is justified controlled denormalization.
3. **Constraint Code Mapping:** In a PostgreSQL error handler, which HTTP status code should `23505`, `23503`, and `23514` map to? Why should you still validate inputs in DTOs even when PostgreSQL has `CHECK` constraints?
   *Verifiable outcome:* `23505` -> `409 Conflict`; `23503` -> `404` or `409`; `23514` -> `400`/`422`. DTO validation gives fast, user-friendly field-level error messages without wasting a database connection, while DB constraints act as the unbreakable last line of defense.

---

## References and Further Reading

- [PostgreSQL Documentation: Constraints](https://www.postgresql.org/docs/current/ddl-constraints.html)
- [PostgreSQL Documentation: Indexes on Expressions](https://www.postgresql.org/docs/current/indexes-expressional.html)
- [PostgreSQL Documentation: Appendix A — Error Codes (Class 23 Integrity Constraint Violation)](https://www.postgresql.org/docs/current/errcodes-appendix.html)
- [CMU 15-445: Database Systems](https://15445.courses.cs.cmu.edu/)
