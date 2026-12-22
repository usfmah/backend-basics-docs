## Prerequisites and Learning Objectives

::::visualization{id="trace-auth-tenant-boundary" kind="auth" title="A valid session does not grant cross-tenant access"}
::::

Before starting this lesson, make sure you have completed [OAuth 2.0 and OpenID Connect from First Principles](/lesson/oauth2-oidc-fundamentals), [Stateful Sessions, Cookies, and Opaque Bearer Tokens](/lesson/sessions-cookies-bearer-tokens), and [REST Architecture, Routing, and Resource Modeling](/lesson/rest-routing-resources).

By the end of this lesson, you will be able to:

- Contrast **Role-Based Access Control (RBAC)** and **Attribute-Based Access Control (ABAC)** and model clean workspace membership roles (`reader`, `writer`, `admin`).
- Evaluate the three primary **multi-tenancy storage architectures** (shared-table with tenant column, schema-per-tenant, and database-per-tenant) across isolation strength, operational cost, and migration complexity.
- Explain how **PostgreSQL Row-Level Security (RLS)** enforces tenant isolation inside the database engine and understand its subtle pitfalls with connection pooling and superuser roles.
- Diagnose **IDOR / BOLA (Broken Object Level Authorization)** vulnerabilities—the #1 API security flaw in real-world SaaS breaches.
- Decide intentionally when to return **`403 Forbidden`** versus **`404 Not Found`** to avoid resource existence leaks, and enforce **defense-in-depth SQL scoping** (`WHERE workspace_id = $1`).

---

## The Motivating Engineering Problem

Authentication only proves *who* is calling—say, `user_42` (`bob@globex.example`). It tells you **nothing** about which data `user_42` is allowed to read or mutate.

Now consider a real SaaS breach pattern that appears in production APIs every week. DocuFlow hosts documents for both **Acme Corp** (`ws_acme`) and **Globex** (`ws_globex`) in the same PostgreSQL `documents` table. Bob is a legitimate authenticated `writer` in `ws_globex`.

An engineer writes the `GET /api/v1/workspaces/:workspaceId/documents/:documentId` endpoint:
1. The Auth Guard verifies Bob's Bearer token and confirms Bob is a member of `req.params.workspaceId` (`ws_globex`).
2. Inside the repository, the engineer accidentally writes:
   ```sql
   -- CATASTROPHIC TENANT ISOLATION BUG!
   SELECT id, workspace_id, title, status
   FROM documents
   WHERE id = $1;
   ```

Bob simply calls:
```http
GET /api/v1/workspaces/ws_globex/documents/doc_99182_belonging_to_acme
Authorization: Bearer <bob_valid_globex_token>
```

Look at what happened:
- Authentication **passed** (Bob has a valid session).
- Route-level Workspace Authorization **passed** (Bob *is* a member of `ws_globex`!).
- The SQL query **forgot `AND workspace_id = $2`**, so PostgreSQL happily returned Acme Corp's confidential contract to Bob!

This bug is called **BOLA (Broken Object Level Authorization)**—historically known as **IDOR (Insecure Direct Object Reference)**—and it holds the **#1 spot on the OWASP API Security Top 10**. Even if `documentId` is a random UUID, UUIDs are **not** access control: they leak in emails, browser histories, shared links, analytics tools, and logs. Every single database read and write must independently prove that the target resource belongs to an authorized tenant.

---

## RBAC vs. ABAC and Workspace Membership Modeling

Authorization models determine how your backend answers the question: *"Can principal $P$ perform action $A$ on resource $R$?"*

### 1. Role-Based Access Control (RBAC)
In **RBAC**, permissions are grouped into named **roles** (`reader`, `writer`, `admin`), and users are assigned roles **scoped to a specific tenant (workspace)**.

Notice a critical distinction: roles in a multi-tenant SaaS are almost never global on the `users` table! Alice can be an `admin` in `ws_acme`, a `reader` in her client's `ws_partner`, and have zero access to `ws_globex`. Therefore, roles live on a **join table** (`memberships`):

```mermaid
erDiagram
    USERS ||--o{ MEMBERSHIPS : "has"
    WORKSPACES ||--o{ MEMBERSHIPS : "grants access via"
    WORKSPACES ||--o{ DOCUMENTS : "owns"
    USERS ||--o{ SESSIONS : "authenticates via"

    USERS {
        text id PK
        text email UK
        text password_salt
        bytea password_hash
    }
    WORKSPACES {
        text id PK
        text name
        bigint quota_bytes
        bigint used_bytes
    }
    MEMBERSHIPS {
        text user_id PK,FK
        text workspace_id PK,FK
        text role "reader | writer | admin"
    }
    DOCUMENTS {
        text id PK
        text workspace_id FK
        text title
        text status
    }
```

In DocuFlow, our workspace RBAC matrix is clean, explicit, and easy to audit:

| Role | `GET` / `HEAD` Documents & Search | `POST` / `PATCH` / `DELETE` Documents & Uploads | Workspace Settings, Member Invites, Webhooks |
| :--- | :---: | :---: | :---: |
| **`reader`** | Allowed | Denied (`403`) | Denied (`403`) |
| **`writer`** | Allowed | Allowed | Denied (`403`) |
| **`admin`** | Allowed | Allowed | Allowed |

### 2. Attribute-Based Access Control (ABAC)
Sometimes static roles are not granular enough. Suppose a healthcare platform requires: *"A doctor may view a patient chart ONLY IF `doctor.department === patient.department` AND `timeOfDay` is during their shift AND `document.classification !== 'restricted'`."*

**ABAC** evaluates dynamic policies over arbitrary attributes of the **subject** (user), **resource** (document owner, status, classification), **action**, and **environment** (IP allowlist, time, MFA status).

**Practical engineering guideline:** Start with **tenant-scoped RBAC** as your structural foundation, and layer targeted attribute checks (such as `document.status === 'PENDING_UPLOAD'` or `workspace.used_bytes + file.size <= workspace.quota_bytes`) in your domain services only where business rules require them. Avoid jumping straight to an overly complex policy DSL before your domain demands it.

---

## Multi-Tenancy Architectures Compared

When building a multi-tenant backend, you must decide where to draw the physical storage boundary between tenants:

```mermaid
flowchart TD
    subgraph S1["Model 1: Shared Table (Pool)"]
        DB1["Single PostgreSQL DB"] --> T1["documents (workspace_id = 'ws_acme' | 'ws_globex')"]
    end

    subgraph S2["Model 2: Schema-per-Tenant (Bridge)"]
        DB2["Single PostgreSQL DB"] --> SC1["schema ws_acme.documents"]
        DB2 --> SC2["schema ws_globex.documents"]
    end

    subgraph S3["Model 3: Database-per-Tenant (Silo)"]
        DB3A["DB: docuflow_acme"] --> T3A["documents"]
        DB3B["DB: docuflow_globex"] --> T3B["documents"]
    end
```

| Dimension | Shared Table (`workspace_id` Column) | Schema-per-Tenant (`ws_acme.documents`) | Database-per-Tenant (Dedicated DB/Cluster) |
| :--- | :--- | :--- | :--- |
| **Tenant Isolation** | Logical (application predicates + optional PostgreSQL RLS). Highest risk if a query omits `workspace_id`. | Logical namespace separation inside one DB; shared buffer pool & WAL. | Strongest physical/logical isolation; separate credentials, backups, and blast radius. |
| **Migration Operations** | **Trivial:** Run `002_identity_and_sessions.sql` once. | **Painful at scale:** Running a migration across 10,000 schemas takes hours and bloats PostgreSQL `pg_catalog`. | **Complex:** Requires automated fleet orchestration and per-tenant connection routing. |
| **Connection Pooling** | Single shared `pg.Pool` works effortlessly for 100,000 tenants. | Single pool, but requires careful `SET search_path` resets between pooled queries. | Dedicated pool per tenant; expensive memory overhead for thousands of small tenants. |
| **Noisy Neighbor Risk** | High unless guarded by indexes, timeouts, and quotas. | Medium-High (still shares one PostgreSQL server's CPU/I/O). | Low (can place large enterprise tenants on dedicated hardware). |
| **Best Fit** | Default for almost all SaaS platforms (including DocuFlow), from 10 to 1,000,000+ workspaces. | Small-to-medium number of tenants (< 500) needing simple schema separation. | Regulated enterprise/healthcare/banking tenants paying for dedicated compliance silos. |

**Why DocuFlow uses Shared Table + Strict Tenant Scoping:** Most SaaS applications host thousands of workspaces that vary wildly in size. A shared schema with mandatory `workspace_id` foreign keys, composite indexes leading with `workspace_id` (like `(workspace_id, updated_at DESC, id)`), and defense-in-depth SQL scoping delivers effortless migrations, efficient connection pooling, and predictable performance—provided we treat missing `workspace_id` predicates as critical P0 bugs.

---

## PostgreSQL Row-Level Security (RLS)

In a shared-table architecture, what if you want the **database engine itself** to act as a safety net even if an application developer forgets `AND workspace_id = $1`?

PostgreSQL provides **Row-Level Security (RLS)** natively:

```sql
-- Enable RLS on documents (and enforce even for table owners with FORCE)
ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE documents FORCE ROW LEVEL SECURITY;

-- Define a policy requiring every row to match the transaction-local tenant setting
CREATE POLICY tenant_isolation_policy ON documents
  USING (workspace_id = current_setting('app.current_workspace_id', true))
  WITH CHECK (workspace_id = current_setting('app.current_workspace_id', true));
```

Inside each request transaction, your backend runs:

```sql
BEGIN;
SELECT set_config('app.current_workspace_id', $1, true); -- true = LOCAL to this transaction!
SELECT id, title, status FROM documents WHERE id = $2;
COMMIT;
```

Even though the `SELECT` omitted `workspace_id`, PostgreSQL automatically rewrites the query plan to include `workspace_id = current_setting('app.current_workspace_id', true)`. Rows belonging to other workspaces become completely invisible, and `INSERT`/`UPDATE` into another workspace fails the `WITH CHECK` policy.

### Three Critical Pitfalls of PostgreSQL RLS
1. **Superusers and `BYPASSRLS` roles silently ignore RLS!** If your application connects as `postgres`, RLS does **nothing**—you must create a dedicated non-superuser application role (`docuflow_app`) without `BYPASSRLS`.
2. **Session-level `SET` leaks across connection pools!** If you run `SET app.current_workspace_id = 'ws_acme'` *outside* a transaction on a pooled `pg` connection, the next HTTP request reusing that connection could inherit `ws_acme`! Always use `SET LOCAL` or `set_config(..., true)` strictly inside an explicit transaction (`BEGIN` ... `COMMIT`), and ensure your pooler runs in transaction mode cleanly.
3. **RLS is a safety net, not an excuse for sloppy SQL.** Keep explicit `WHERE workspace_id = $1` predicates in every application query so both code reviews and query plans remain crystal clear, and add RLS when compliance or team scale warrants an additional database-level guardrail.

---

## Returning `403 Forbidden` vs. `404 Not Found`

When an authenticated user requests a resource they do not have permission to access, should your API return `403 Forbidden` or `404 Not Found`?

This is a deliberate security design decision based on **whether the existence of the resource itself is confidential**:

| Scenario | Recommended Status | Reasoning |
| :--- | :--- | :--- |
| Authenticated user is a **`reader`** in `ws_acme` and tries `POST /workspaces/ws_acme/documents` | **`403 Forbidden`** | The user already knows `ws_acme` exists (they are a member). Telling them "writers only" is clear, honest, and aids debugging. |
| Authenticated user in `ws_globex` calls `GET /workspaces/ws_globex/documents/<acme_doc_id>` | **`404 Not Found`** | Because the SQL query executes `WHERE workspace_id = 'ws_globex' AND id = $2`, it finds 0 rows. Returning `404` reveals **nothing** about whether `<acme_doc_id>` exists in another tenant! |
| Authenticated user with NO membership in `ws_secret_merger` calls `GET /workspaces/ws_secret_merger/documents` | **`403 Forbidden`** (DocuFlow default) or **`404 Not Found`** (stealth mode) | Returning `403` for both "non-existent workspace" and "unauthorized workspace" avoids leaking whether `ws_secret_merger` exists—never return `404` for missing workspaces and `403` for existing unauthorized workspaces, because that difference lets attackers enumerate private workspace names! |

Look closely at that last rule: **consistency defeats enumeration.** If `WorkspaceAccessGuard` runs a single join query checking `(session_token, workspace_id)` and throws `403 Forbidden` whenever no live membership row matches—whether `workspace_id` exists in `workspaces` or not—an attacker cannot tell the difference between a private competitor workspace (`ws_stealth_acquisition`) and a typo (`ws_does_not_exist`).

---

## Defense-in-Depth SQL Scoping

Never rely on a single layer of protection. In DocuFlow, tenant isolation is enforced at **three independent layers**:

1. **Transport & Route Guard (`WorkspaceAccessGuard`):** Authenticates the Bearer session token, checks `sessions.expires_at > now()`, verifies live membership in `memberships` for `:workspaceId`, and checks that `membership.role` permits the requested HTTP method/operation.
2. **Domain Service Signatures:** Every repository and service method requires `workspaceId: string` as its **first explicit parameter** (`findById(workspaceId, documentId)`, `delete(workspaceId, documentId)`, `search(workspaceId, query)`). A method named `findDocumentById(documentId)` without `workspaceId` is forbidden by architectural convention.
3. **Parameterized SQL Predicates:** Every `SELECT`, `UPDATE`, and `DELETE` against tenant-owned tables includes `WHERE workspace_id = $1` (never trusting an unscoped primary key lookup alone).

---

## Executable Local Experiment: Simulating RBAC, Tenant Scoping, and BOLA Prevention

Let's run a standalone Node.js 24 script that demonstrates how a missing `workspace_id` predicate causes a BOLA cross-tenant breach even when a route guard is present, and proves how mandatory role + tenant scoping eliminates it.

**Filename:** `rbac-multitenancy-lab.mjs`
**Dependencies:** Node.js 24 built-ins only (`node:assert/strict`)

**Assembly guide for `rbac-multitenancy-lab.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Model memberships separately from documents and map roles to operations.**

```js part=build-rbac-multitenancy-isolation-rbac-multitenancy-lab-mjs
import assert from 'node:assert/strict';

// Simulated relational tables
const memberships = [
  { userId: 'usr_alice', workspaceId: 'ws_acme', role: 'admin' },
  { userId: 'usr_bob', workspaceId: 'ws_acme', role: 'reader' },
  { userId: 'usr_carol', workspaceId: 'ws_globex', role: 'writer' },
];

const documents = [
  { id: 'doc_101', workspaceId: 'ws_acme', title: 'Acme Q4 Board Deck' },
  { id: 'doc_202', workspaceId: 'ws_globex', title: 'Globex Pricing Draft' },
];

const ROLE_CAPABILITIES = {
  reader: new Set(['documents:read']),
  writer: new Set(['documents:read', 'documents:write']),
  admin: new Set(['documents:read', 'documents:write', 'workspace:admin']),
};
```

Choose one user with access to only one tenant. Trace which operations the role grants before considering any particular document ID.

**2 · Resolve the caller’s workspace permissions before repository access.**

```js part=build-rbac-multitenancy-isolation-rbac-multitenancy-lab-mjs
function authorizeWorkspace(userId, workspaceId, requiredCapability) {
  const membership = memberships.find(
    (m) => m.userId === userId && m.workspaceId === workspaceId
  );
  // Same 403 error whether workspace doesn't exist or user isn't a member (prevents enumeration)
  if (!membership) {
    return { allowed: false, status: 403, reason: 'Forbidden' };
  }
  const caps = ROLE_CAPABILITIES[membership.role];
  if (!caps?.has(requiredCapability)) {
    return { allowed: false, status: 403, reason: 'Insufficient workspace role' };
  }
  return { allowed: true, role: membership.role };
}

// VULNERABLE repository: forgets workspace_id predicate!
function findDocumentVulnerable(documentId) {
  return documents.find((d) => d.id === documentId) ?? null;
}
```

An existing membership must carry the requested capability. Compare a missing membership with a nonexistent workspace. Inspect the intentionally unsafe ID-only lookup below the guard.

::::exercise{id="build-rbac-multitenancy-isolation-rbac-multitenancy-lab-mjs-3" type="your-turn" title="Correct the object lookup"}

Continue `rbac-multitenancy-lab.mjs` at the current insertion point. Implement findDocumentScoped(workspaceId, documentId) over documents. Return the matching record or null. A valid ID in another tenant must be indistinguishable from a missing ID.

:::hint
Passing the guard only establishes access to the route workspace.
:::

:::hint
Use both comparisons in the same find predicate. Coalesce an absent result to null.
:::

:::solution
```js part=build-rbac-multitenancy-isolation-rbac-multitenancy-lab-mjs
// SAFE repository: enforces mandatory workspace_id scoping
function findDocumentScoped(workspaceId, documentId) {
  return documents.find((d) => d.workspaceId === workspaceId && d.id === documentId) ?? null;
}
```

Run the paired requests below. The unsafe branch returns a foreign object. The scoped branch must hide it without a second authorization query. The same condition belongs on updates and deletes.
:::
::::

**4 · Run one request through the unsafe and corrected paths.**

```js part=build-rbac-multitenancy-isolation-rbac-multitenancy-lab-mjs
function handleGetDocument({ userId, workspaceId, documentId, useSafeRepo }) {
  const decision = authorizeWorkspace(userId, workspaceId, 'documents:read');
  if (!decision.allowed) {
    return { status: decision.status, body: { error: decision.reason } };
  }
  const doc = useSafeRepo
    ? findDocumentScoped(workspaceId, documentId)
    : findDocumentVulnerable(documentId);
  if (!doc) {
    return { status: 404, body: { error: 'Document not found' } };
  }
  return { status: 200, body: doc };
}

// 1. Demonstrate BOLA cross-tenant leak when SQL omits workspace_id
const leaked = handleGetDocument({
  userId: 'usr_carol',       // Writer in ws_globex
  workspaceId: 'ws_globex',  // Carol passes her own workspace in URL!
  documentId: 'doc_101',     // Belongs to ws_acme!
  useSafeRepo: false,
});
console.log('Vulnerable repo (BOLA leak!):', leaked.status, leaked.body.title);
assert.equal(leaked.status, 200);

// 2. Same attack against tenant-scoped repository returns 404 (leaks zero info)
const blocked = handleGetDocument({
  userId: 'usr_carol',
  workspaceId: 'ws_globex',
  documentId: 'doc_101',
  useSafeRepo: true,
});
console.log('Tenant-scoped repo (BOLA blocked):', blocked.status, blocked.body);
assert.equal(blocked.status, 404);
```

Hold all three identifiers fixed. Changing only the lookup distinguishes object-level enforcement from the role decision. Inspect which outcome the caller can observe.

**5 · Test permission differences within a single tenant.**

```js part=build-rbac-multitenancy-isolation-rbac-multitenancy-lab-mjs
// 3. Reader cannot mutate documents in their own workspace (403)
const readerWrite = authorizeWorkspace('usr_bob', 'ws_acme', 'documents:write');
assert.equal(readerWrite.allowed, false);
assert.equal(readerWrite.status, 403);
console.log('Reader write denied:', readerWrite);

// 4. Writer cannot access workspace admin settings (403)
const writerAdmin = authorizeWorkspace('usr_carol', 'ws_globex', 'workspace:admin');
assert.equal(writerAdmin.allowed, false);
assert.equal(writerAdmin.status, 403);
console.log('Writer admin action denied:', writerAdmin);

// 5. Admin can perform workspace admin actions
const adminAllowed = authorizeWorkspace('usr_alice', 'ws_acme', 'workspace:admin');
assert.equal(adminAllowed.allowed, true);
console.log('Admin action allowed:', adminAllowed);
```

A reader should fail a mutation while a higher role succeeds only within its authorized scope. Changing the requested operation isolates role logic from object lookup.

::::exercise{id="build-rbac-multitenancy-isolation-rbac-multitenancy-lab-mjs-6" type="testing-challenge" title="Check disclosure through role errors"}

Continue `rbac-multitenancy-lab.mjs` at the current insertion point. Call authorizeWorkspace for usr_carol with documents:read in ws_acme and ws_nonexistent. Assert deep equality of the outcomes and report the result.

:::hint
Use the same caller and operation so only workspace existence changes.
:::

:::hint
Compare the full objects with assert.deepEqual instead of just their status numbers.
:::

:::solution
```js part=build-rbac-multitenancy-isolation-rbac-multitenancy-lab-mjs
// 6. Non-member querying existing vs non-existent workspace gets identical 403
const probeExisting = authorizeWorkspace('usr_carol', 'ws_acme', 'documents:read');
const probeMissing = authorizeWorkspace('usr_carol', 'ws_nonexistent', 'documents:read');
assert.deepEqual(probeExisting, probeMissing);
console.log('Identical 403 for unauthorized and non-existent workspaces:', probeExisting);
```

The two denials should both produce the same 403 details. Different messages could still disclose workspace existence. This assertion covers the returned objects only, leaving timing and transport headers outside its scope.
:::
::::

::::complete-implementation{id="build-rbac-multitenancy-isolation-rbac-multitenancy-lab-mjs" file="rbac-multitenancy-lab.mjs" title="rbac-multitenancy-lab.mjs" assembled="true"}
```js
import assert from 'node:assert/strict';

// Simulated relational tables
const memberships = [
  { userId: 'usr_alice', workspaceId: 'ws_acme', role: 'admin' },
  { userId: 'usr_bob', workspaceId: 'ws_acme', role: 'reader' },
  { userId: 'usr_carol', workspaceId: 'ws_globex', role: 'writer' },
];

const documents = [
  { id: 'doc_101', workspaceId: 'ws_acme', title: 'Acme Q4 Board Deck' },
  { id: 'doc_202', workspaceId: 'ws_globex', title: 'Globex Pricing Draft' },
];

const ROLE_CAPABILITIES = {
  reader: new Set(['documents:read']),
  writer: new Set(['documents:read', 'documents:write']),
  admin: new Set(['documents:read', 'documents:write', 'workspace:admin']),
};
function authorizeWorkspace(userId, workspaceId, requiredCapability) {
  const membership = memberships.find(
    (m) => m.userId === userId && m.workspaceId === workspaceId
  );
  // Same 403 error whether workspace doesn't exist or user isn't a member (prevents enumeration)
  if (!membership) {
    return { allowed: false, status: 403, reason: 'Forbidden' };
  }
  const caps = ROLE_CAPABILITIES[membership.role];
  if (!caps?.has(requiredCapability)) {
    return { allowed: false, status: 403, reason: 'Insufficient workspace role' };
  }
  return { allowed: true, role: membership.role };
}

// VULNERABLE repository: forgets workspace_id predicate!
function findDocumentVulnerable(documentId) {
  return documents.find((d) => d.id === documentId) ?? null;
}
// SAFE repository: enforces mandatory workspace_id scoping
function findDocumentScoped(workspaceId, documentId) {
  return documents.find((d) => d.workspaceId === workspaceId && d.id === documentId) ?? null;
}
function handleGetDocument({ userId, workspaceId, documentId, useSafeRepo }) {
  const decision = authorizeWorkspace(userId, workspaceId, 'documents:read');
  if (!decision.allowed) {
    return { status: decision.status, body: { error: decision.reason } };
  }
  const doc = useSafeRepo
    ? findDocumentScoped(workspaceId, documentId)
    : findDocumentVulnerable(documentId);
  if (!doc) {
    return { status: 404, body: { error: 'Document not found' } };
  }
  return { status: 200, body: doc };
}

// 1. Demonstrate BOLA cross-tenant leak when SQL omits workspace_id
const leaked = handleGetDocument({
  userId: 'usr_carol',       // Writer in ws_globex
  workspaceId: 'ws_globex',  // Carol passes her own workspace in URL!
  documentId: 'doc_101',     // Belongs to ws_acme!
  useSafeRepo: false,
});
console.log('Vulnerable repo (BOLA leak!):', leaked.status, leaked.body.title);
assert.equal(leaked.status, 200);

// 2. Same attack against tenant-scoped repository returns 404 (leaks zero info)
const blocked = handleGetDocument({
  userId: 'usr_carol',
  workspaceId: 'ws_globex',
  documentId: 'doc_101',
  useSafeRepo: true,
});
console.log('Tenant-scoped repo (BOLA blocked):', blocked.status, blocked.body);
assert.equal(blocked.status, 404);
// 3. Reader cannot mutate documents in their own workspace (403)
const readerWrite = authorizeWorkspace('usr_bob', 'ws_acme', 'documents:write');
assert.equal(readerWrite.allowed, false);
assert.equal(readerWrite.status, 403);
console.log('Reader write denied:', readerWrite);

// 4. Writer cannot access workspace admin settings (403)
const writerAdmin = authorizeWorkspace('usr_carol', 'ws_globex', 'workspace:admin');
assert.equal(writerAdmin.allowed, false);
assert.equal(writerAdmin.status, 403);
console.log('Writer admin action denied:', writerAdmin);

// 5. Admin can perform workspace admin actions
const adminAllowed = authorizeWorkspace('usr_alice', 'ws_acme', 'workspace:admin');
assert.equal(adminAllowed.allowed, true);
console.log('Admin action allowed:', adminAllowed);
// 6. Non-member querying existing vs non-existent workspace gets identical 403
const probeExisting = authorizeWorkspace('usr_carol', 'ws_acme', 'documents:read');
const probeMissing = authorizeWorkspace('usr_carol', 'ws_nonexistent', 'documents:read');
assert.deepEqual(probeExisting, probeMissing);
console.log('Identical 403 for unauthorized and non-existent workspaces:', probeExisting);
```
::::

**Command:**

```bash
node rbac-multitenancy-lab.mjs
```

**Expected Output:**

```text
Vulnerable repo (BOLA leak!): 200 Acme Q4 Board Deck
Tenant-scoped repo (BOLA blocked): 404 { error: 'Document not found' }
Reader write denied: { allowed: false, status: 403, reason: 'Insufficient workspace role' }
Writer admin action denied: { allowed: false, status: 403, reason: 'Insufficient workspace role' }
Admin action allowed: { allowed: true, role: 'admin' }
Identical 403 for unauthorized and non-existent workspaces: { allowed: false, status: 403, reason: 'Forbidden' }
```

---

## Common Mistakes and Production Failure Scenarios

1. **Authorizing the workspace in the URL, then updating by `id` alone.** Even `UPDATE documents SET title = $1 WHERE id = $2` lets a writer in `ws_globex` overwrite titles in `ws_acme` if they know a document ID! Always require `WHERE workspace_id = $1 AND id = $2`.
2. **Forgetting tenant scoping on secondary surfaces (search, counts, S3 keys, Redis caches, webhooks).** Teams carefully guard `GET /documents/:id`, then forget `workspace_id` on a Redis cache key (`doc:count` instead of `ws:${workspaceId}:doc:count`) or a full-text search query—leaking snippets across tenants.
3. **Trusting `workspaceId` inside the JSON request body instead of the authenticated route/principal.** Always derive the authoritative `workspaceId` from the guarded route parameter verified against `memberships`, never from an unchecked `req.body.workspaceId` (see [Serialization, Deserialization, DTOs, and Runtime Validation](/lesson/serialization-validation-dtos)).
4. **Checking roles only in the frontend UI.** Hiding the "Delete" button in React for `reader` users is UX, not security. Any `reader` can copy their Bearer token from DevTools and invoke `DELETE` directly with `curl`. Authorization MUST be enforced on the backend for every endpoint.
5. **Caching authorization roles in a long-lived JWT.** If you embed `{"workspaces": {"ws_acme": "admin"}}` inside a 24-hour JWT, removing a disgruntled employee from `memberships` does not stop them for 24 hours! Checking live `memberships` in PostgreSQL (as DocuFlow does) guarantees immediate role revocation.

---

## Exercises and Knowledge Checks

1. **SQL Audit Exercise:** Inspect these three queries and rewrite any that violate multi-tenant isolation:
   - `DELETE FROM documents WHERE id = $1;`
   - `SELECT count(*) FROM documents WHERE status = 'INDEXED';`
   - `UPDATE workspaces SET name = $1 WHERE id = $2;` (What role should be required?)
2. **PostgreSQL RLS Debugging:** A team enables `ENABLE ROW LEVEL SECURITY` on `documents`, runs their test suite connecting as the `postgres` user, and notices all cross-tenant queries still succeed. Give two distinct reasons why this happened.
3. **Status Code Reasoning:** A `writer` in `ws_acme` tries to delete a document in `ws_acme` using a `documentId` that actually belongs to `ws_globex`. Should the API return `403` or `404`, and why?
4. **ABAC Extension:** Extend `rbac-multitenancy-lab.mjs` so that a `writer` can edit a document only if `doc.status !== 'LOCKED'`, whereas an `admin` can edit even `LOCKED` documents.

---

## References and Further Reading

- [OWASP Authorization Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)
- [OWASP API Security Top 10 — API1:2023 Broken Object Level Authorization](https://owasp.org/API-Security/editions/2023/en/0xa1-broken-object-level-authorization/)
- [PostgreSQL Documentation — Row Security Policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)
- [AWS SaaS Lens — Multi-Tenant Storage Isolation Models](https://docs.aws.amazon.com/wellarchitected/latest/saas-lens/silo-pool-and-bridge-models.html)
