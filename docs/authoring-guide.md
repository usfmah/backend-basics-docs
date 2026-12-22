# Lesson & Interactive Exercise Authoring Guide

This guide defines the canonical Markdown authoring contract for **Backend Engineering from First Principles**. Both the static React reader (`platform/src/`) and the automated validator (`platform/scripts/validate.mjs`) parse lessons using the same CommonMark + `remark-directive` AST pipeline — no fragile regex parsing and no raw HTML execution.

## 1. Incremental Code Construction Contract

Never present an entire large file as a single unexplained code dump. Instead, construct every substantial implementation progressively:

- **Target instructional block size:** ~5–30 lines per block (hard audit limit: **<= 40 lines** for instructional blocks outside collapsed reference disclosures; never split mid-statement or break a logically atomic construct merely for a line count).
- **Explicit assembly metadata before every code block:**
  - Exact relative file path (e.g., `src/auth/auth.service.ts`)
  - Action: **Create**, **Modify** (with exact class/method/section), or **Replace**
  - Whether snippet is **partial** (assembling a larger file step-by-step), **exercise starter**, **pseudocode**, or **complete executable file**
  - Required imports and newly introduced dependencies
- **Before the code:** Explain what responsibility we are implementing, why it belongs in this architectural layer, what inputs/dependencies/outputs it takes, and which prior concepts it applies.
- **After the code:** Explain how the mechanism works, why each key engineering decision was made, what assumptions/invariants it relies on, what happens on failure, how it integrates with earlier steps, and how to verify it locally.

For files assembled across multiple blocks, add the same `part=<stable-id>` metadata to each fenced snippet in assembly order, for example ```` ```ts part=auth-service-lookup ````. State the destination and whether each block is appended, replaced, or inserted into a named method. The optional complete implementation uses the corresponding `file="..."` path. Validation concatenates the instructional parts in order and compares the result with the disclosed file, so edit both together when a solution changes the assembled source.

## 2. Interactive Exercise Directive Format

Use CommonMark container directives (`::::exercise{...}` enclosing `:::hint{...}` and `:::solution`). Note that outer containers **must use four colons (`::::`)** and inner containers **three colons (`:::`)** so nested fenced code blocks (` ``` `) parse cleanly in the AST.

```markdown
::::exercise{id="ex-tenant-lookup" type="your-turn" title="Implement a Tenant-Scoped Lookup"}
**Target file:** `src/documents/pg-documents.repository.ts` (modify `PgDocumentsRepository`)

Write `findOne(workspaceId: string, id: string)` so that a document belonging to workspace `globex` can never be retrieved through an `acme` route.

**Constraints:**
- Use parameterized SQL (`$1`, `$2`) — never interpolate variables into the query string.
- Return `null` when no row matches both `workspace_id` and `id`.

```ts
// Exercise starter (partial — inside PgDocumentsRepository)
async findOne(workspaceId: string, id: string): Promise<DocumentRecord | null> {
  // Implement parameterized tenant-scoped SELECT
}
```

:::hint{title="Check the WHERE predicate"}
Filter on **both** `workspace_id = $1` and `id = $2` in the SQL query itself rather than fetching by `id` and checking `workspaceId` in JavaScript.
:::

:::hint{title="Return shape"}
`this.db.pool.query(...)` returns `{ rows }`. Return `rows[0] ?? null` after mapping snake_case columns to `DocumentRecord`.
:::

:::solution
```ts
async findOne(workspaceId: string, id: string): Promise<DocumentRecord | null> {
  const result = await this.db.pool.query<DocumentRecord>(
    `SELECT id, workspace_id AS "workspaceId", title, mime_type AS "mimeType",
            status, updated_at AS "updatedAt"
       FROM documents
      WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, id],
  );
  return result.rows[0] ?? null;
}
```

**Why this works:** Enforcing `workspace_id = $1` inside SQL provides defense-in-depth tenant isolation even if an upstream guard is misconfigured. Returning `null` lets the service throw a uniform `NotFoundException` without leaking whether the document exists in another workspace.

**Verification:** Run `npm test` and confirm that requesting an `acme` document ID under `/api/v1/workspaces/globex/documents/:id` returns `404` (or `403` when blocked by `WorkspaceAccessGuard`).
:::
::::
```

### Supported Exercise `type` Values

| `type` | Displayed Badge | Purpose |
|---|---|---|
| `your-turn` | Your Turn | Focused implementation task in the learner's own editor |
| `predict-output` | Predict the Output | Reason about code, SQL, HTTP, or concurrency behavior before revealing |
| `find-the-bug` | Find the Bug | Diagnose a realistic flawed snippet, explain the failure, and fix it |
| `design-challenge` | Design Challenge | Choose and justify an architecture given explicit constraints |
| `refactoring` | Refactoring Exercise | Improve structure, correctness, boundaries, or testability |
| `testing-challenge` | Testing Challenge | Write a test that reproduces a bug or proves a production invariant |

### Disclosure Guarantees
- Hints and solutions are **always collapsed on initial page load**.
- Learners can reveal hints progressively (**Show Hint** -> **Next Hint**) or reveal the solution immediately (**Show Solution** / **Hide Solution**).
- Exercise disclosure state is strictly scoped to each exercise ID.
- Headings and text inside `:::hint`, `:::solution`, and `::::complete-implementation` are excluded from the Table of Contents and client-side search index so hidden answers are never revealed prematurely.

## 3. Complete Reference Implementation Disclosure

After constructing a substantial file incrementally across multiple small blocks, include an optional collapsed **Complete Implementation** disclosure so learners can compare their assembled file against the final synchronized version:

```markdown
::::complete-implementation{id="impl-pg-documents-repo" file="src/documents/pg-documents.repository.ts" title="Complete PgDocumentsRepository"}
Compare your incrementally assembled repository against this complete reference file.

```ts
// Complete assembled file (synchronized with all incremental steps and exercise solutions)
```
::::
```

## 4. Automated Validation Rules

Run `cd platform && npm run validate` to verify:
- Globally unique `exercise` and `complete-implementation` IDs.
- Valid exercise `type`, non-empty task prompt, at least one `:::hint`, and non-empty `:::solution`.
- Every instructional code block (outside `::::complete-implementation`, `:::solution`, and `mermaid`) stays within the incremental size limit (<= 40 lines).
- Explanatory prose word count is measured separately from code words.
- All internal `/lesson/<id>` links, DAG prerequisites, Mermaid diagrams, reference labs, SQL migrations, OpenAPI schema, and strict TypeScript compilation pass.

## 5. Interactive Technical Traces

Use a visualization when the learner benefits from watching state or data move over time. Keep Mermaid for mostly structural relationships; a trace should explain meaningful operations, state transitions, response direction, and failure behavior.

Author a trace with one empty container directive and a stable, globally unique ID:

```markdown
::::visualization{id="trace-http-request-example" kind="http" title="A request reaches the database and returns"}
::::
```

Supported `kind` values are `backend`, `http`, `network`, `eventloop`, `nest`, `database`, `auth`, `cache`, `queue`, `storage`, `scaling`, `realtime`, and `production`. The technology-neutral `backend` trace is suitable for the first conceptual lessons. The selected reusable state machine provides scenario selection, step navigation, playback, speed, restart, concise operation details, and simulated request/state data. Scenarios are deterministic teaching models, not runtime measurements or an execution environment. Explain simplifications and conditions in nearby prose. The validator rejects unknown kinds, duplicate IDs, and content nested inside a visualization so an author cannot accidentally place hidden answers there.

Place a trace beside the explanation it reinforces. Name what is simulated, distinguish common paths from failure cases, and call out important conditional behavior (for example DNS cache hits and HTTP connection reuse). Keep a textual fallback explanation before or after it; learners should be able to follow the lesson if animation is unavailable. Controls are native buttons and selects, all state is local to the individual block, and reduced-motion preferences are respected.

Avoid creating a new visualization kind for every lesson. Add or refine a declarative scenario in `platform/src/components/TraceVisualization.tsx` only when its state transitions are reusable and technically defensible. Update the visualization kind allowlist and smoke tests when extending the system.

### Learner progression in early lessons

The first conceptual lessons assume programming and OOP, but no backend technologies. Exercises there should emphasize reasoning about trust boundaries, request flow, state ownership, and failures. A local coding experiment can be an optional demonstration only when it teaches the required runtime/tooling in the lesson itself; do not make framework- or database-specific implementation a prerequisite before those technologies are taught. Reserve mandatory project code for the guided implementation sequence after the relevant runtime and framework instruction.

For milestone integration checks, `cd platform && npm run test:guided` assembles the OpenAPI journey and standalone labs in a temporary directory. `npm run test:guided:postgres` additionally builds and tests the guided NestJS milestones against a disposable local PostgreSQL cluster. These scripts use temporary directories and never write to the personal DocuFlow application repository.
