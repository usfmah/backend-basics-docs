## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed [Controllers, Services, Repositories, and Exception Handling](/lesson/layered-architecture-errors), [Concurrency, Parallelism, Horizontal Scaling, Load Balancing, and DB Replication](/lesson/horizontal-scaling-replication), and [Distributed Systems Fundamentals: Clocks, Consistency, CAP, and Consensus](/lesson/distributed-systems-consistency).

By the end of this lesson, you will be able to:

1. Separate **logical modularity** (clean code boundaries and data ownership) from **physical deployment boundaries** (separate processes and network RPCs).
2. Design a **modular monolith** with strict NestJS module interfaces, private repositories, and clear table ownership so code stays maintainable without distributed overhead.
3. Quantify the real engineering and operational costs of **microservices** (RPC latency, partial failures, distributed transactions/sagas, schema evolution, tracing, and deployment complexity).
4. Explain **Conway's Law** and how team structure shapes system architecture.
5. Identify concrete, measurable signals that justify extracting a dedicated service—using DocuFlow's CPU-heavy PDF extraction worker as a worked architectural decision.

---

## The Engineering Problem: Confusing "Spaghetti Code" with "Monolith"

Many engineering teams fall into a costly false dichotomy: they work on a tangled codebase where every controller queries every database table, declare "monoliths don't scale!", and immediately split a 5-engineer product into 14 microservices.

Six months later, a feature that used to take two hours now requires coordinated pull requests across four repositories, two message broker topics, a distributed saga for rollback, and three deployment pipelines—and production latency got *worse* because every user page load triggers nine network hops. What they actually built is the worst architecture in software engineering: a **distributed monolith** (tightly coupled services that must all deploy together, yet communicate over unreliable networks).

The root mistake is conflating two completely independent axes:
- **Modularity** (how cleanly software is organized into cohesive domains with explicit interfaces).
- **Distribution** (how many independent OS processes, databases, and network hops exist at runtime).

You can have a messy monolith *or* a clean **modular monolith**. You can have clean microservices *or* a tangled distributed monolith. **If your team cannot maintain clean module boundaries inside one repository, adding TCP sockets between modules will not fix the coupling—it will multiply the pain.**

---

## Anatomy of a Well-Structured Modular Monolith

A **modular monolith** deploys as a single build artifact (or a small pair of processes sharing one codebase, such as an API process and a background worker process), yet enforces strict architectural walls between business domains inside the codebase.

Look at how DocuFlow's NestJS architecture exemplifies a modular monolith:

```mermaid
flowchart TD
    subgraph Monolith["DocuFlow Modular Monolith (Single Codebase & ACID DB)"]
        ID["IdentityModule (owns: users, memberships, sessions)"]
        DOCS["DocumentsModule (owns: workspaces, documents)"]
        STORE["StorageModule (owns: S3 adapter & presigned URLs)"]
        SEARCH["DiscoveryModule (owns: search & Redis counts)"]
        INT["IntegrationsModule (owns: SSE & webhook_endpoints/deliveries)"]
        DOCS -->|"Public Service Interface"| STORE
        DOCS -->|"Guard Interface"| ID
        INT -->|"Transactional Outbox Contract"| DOCS
        SEARCH -->|"Read-only Query Contract"| DOCS
    end
    Monolith --> PG[("PostgreSQL 17 (Single ACID Transaction Boundary)")]
```

Four rules keep a modular monolith healthy at 100,000+ lines of code:

1. **Private internals, explicit public exports**: In NestJS, a module only puts its public service facades in `exports: [...]`. Internal helper classes, DTO parsers, and repository internals remain unexported.
2. **Table ownership per module**: Only `IdentityModule` executes `INSERT`/`UPDATE`/`DELETE` against `users`, `memberships`, and `sessions`. Only `DocumentsModule` mutates `documents`. Other modules invoke `IdentityService` or read via documented contracts—never reaching into another module's tables to mutate state behind its back.
3. **ACID transactions across modules when needed**: Because all modules share one PostgreSQL cluster, creating a document and incrementing workspace `used_bytes`, or updating `documents.status = 'INDEXED'` and enqueuing `webhook_deliveries`, happens in **one atomic, rollback-safe SQL transaction** in ~1 millisecond—zero sagas required!
4. **Automated boundary linting**: Enforce import rules in CI (for example, ESLint `no-restricted-imports` or `eslint-plugin-boundaries`) so `src/integrations/*` cannot import private files from `src/identity/internal/*`.

---

## What Microservices Actually Cost

Replacing an in-process TypeScript method call (`await documentsService.getById(id)`) with a network RPC (`await fetch('http://documents-svc/internal/documents/' + id)`) changes almost every property of your system:

| Engineering Dimension | In-Process Module Call (Modular Monolith) | Network RPC (Microservices) |
|---|---|---|
| **Latency** | ~0.0001 ms (nanoseconds, function stack frame) | ~1–15 ms (TCP, TLS, JSON/Protobuf serialization, kernel syscalls) |
| **Failure modes** | Deterministic exceptions (compile-time typed) | Timeouts, partial failures, duplicate retries, DNS errors, circuit breakers |
| **Data consistency** | Single ACID database transaction (`BEGIN ... COMMIT`) | Eventual consistency, Outbox + Kafka/RabbitMQ, **Sagas** & compensating actions |
| **Refactoring** | Single IDE rename + TypeScript compiler checks every caller instantly | Multi-repo expand-and-contract API versioning across deployed releases |
| **Debugging** | One stack trace, one local process in your debugger | Requires OpenTelemetry distributed tracing, correlation IDs across $N$ log streams |
| **Operational tax** | 1 CI pipeline, 1 Docker image, 1 database backup schedule | $N$ CI pipelines, service discovery, secrets per service, independent DB migrations & on-call |

### Distributed Transactions and Sagas

In a monolith, updating `documents` and deducting `workspaces.used_bytes` is a single `BEGIN ... COMMIT` transaction. If both live in separate microservices with separate databases, you cannot use a fast local transaction (and two-phase commit across microservices kills availability and locks rows across network partitions). Instead, you must build a **Saga**:
1. Service A commits Step 1 and publishes an event.
2. Service B consumes the event and commits Step 2.
3. If Service B fails (quota exceeded!), Service B publishes a failure event, and Service A must execute a **compensating transaction** to undo Step 1—while handling intermediate states where users temporarily saw the half-finished resource!

Never pay that complexity tax unless you receive a clear, measurable return.

---

## Conway's Law and Organizational Boundaries

In 1967, Melvin Conway observed:

> Organizations which design systems are constrained to produce designs which are copies of the communication structures of these organizations.

If you have **1 team of 4–12 backend engineers**, a modular monolith lets everyone move at maximum velocity with zero cross-team coordination overhead. When an organization grows to **60+ engineers across 8 autonomous product teams**, deploying a single shared monolith creates real organizational friction: broken builds block 50 other developers, release queues pile up, and teams accidentally step on each other's shared schemas.

At *that* scale, microservices solve an **organizational scaling problem** as much as a technical one: each team owns a bounded context, its own database, its own deployment cadence, and its own on-call SLA.

---

## Concrete Signals That Justify Extracting a Service

Never extract a microservice because "it feels cleaner" or "big tech does it." Extract a separate deployable service only when one or more of these **five concrete engineering signals** are empirically true:

1. **Radically different resource or scaling profiles**: Your HTTP API is lightweight I/O-bound Node.js (needs 256 MB RAM, fast response latency), while PDF text extraction / OCR / video transcoding is **CPU- and memory-intensive** (spikes to 100% CPU and 1 GB RAM per job). Running both in the same OS process causes a single massive PDF to spike HTTP p99 latency for every user!
2. **Fault / blast-radius isolation**: Parsing untrusted user-uploaded PDFs with native C/C++ libraries (`poppler`, `tesseract`, `ghostscript`) carries real crash and security-sandbox risks. Isolating the parser in its own unprivileged container ensures a segfault or OOM kill never drops active user HTTP/SSE connections.
3. **Different language or runtime requirements**: The core API thrives in TypeScript/NestJS, while a machine-learning document classifier genuinely needs Python + PyTorch/GPU nodes.
4. **Independent security or compliance boundary**: PCI-DSS payment card handling or HIPAA-regulated PII vaults must sit inside isolated VPC subnets with restricted IAM roles and audit logs.
5. **Independent team deployment autonomy**: Multiple distinct teams repeatedly block each other's release trains on the same repository despite good CI automation.

### Case Study: Extracting DocuFlow's PDF Ingestion Worker

Notice how DocuFlow naturally applies this principle cleanly without jumping to full microservices:
- **Phase 1 (Current DocuFlow)**: Modular monolith with clean NestJS modules (`Identity`, `Documents`, `Storage`, `Processing`, `Discovery`, `Integrations`).
- **Phase 2 (First real extraction—Process Split)**: Deploy the exact same codebase with two distinct entrypoints: `node dist/main.js` (**API replicas**, scaled on HTTP RPS/latency) and `node dist/worker.js` (**Ingestion + Webhook Worker replicas**, scaled on `QUEUED` backlog depth). They still share PostgreSQL and S3—zero RPC latency added, zero distributed sagas—yet a CPU-heavy PDF parse can *never* block an HTTP API event loop!
- **Phase 3 (Future standalone service, only if needed)**: If DocuFlow later adds GPU-powered OCR in Python, extract *just* the OCR service consuming jobs over an explicit queue/HTTP contract, while keeping the core domain modular and transactional.

```mermaid
flowchart LR
    LB["Load Balancer"] --> API1["DocuFlow API Replica 1 (I/O-bound, 256MB)"]
    LB --> API2["DocuFlow API Replica 2 (I/O-bound, 256MB)"]
    API1 --> PG[("PostgreSQL 17")]
    API2 --> PG
    W1["DocuFlow Worker 1 (CPU-bound PDF Parse, 1GB)"] -->|"FOR UPDATE SKIP LOCKED"| PG
    W2["DocuFlow Worker 2 (CPU-bound PDF Parse, 1GB)"] -->|"FOR UPDATE SKIP LOCKED"| PG
    W1 --> S3[("S3 Object Storage")]
    W2 --> S3
```

---

## Executable Local Experiment: Boundary Enforcement Linter for a Modular Monolith

A modular monolith only stays modular if module walls are enforced mechanically in CI rather than relying on memory. Here is a runnable Node.js 24 static architecture checker that scans module imports against an explicit dependency matrix and rejects illegal cross-module private imports.

**Filename**: `module-boundary-check.mjs`
**Dependencies**: Node.js 24 built-ins only
**Run command**: `node module-boundary-check.mjs`

**Build `modular-monoliths-vs-microservices-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 4 · module-boundary-check.mjs.** Add this immediately after the preceding part in `modular-monoliths-vs-microservices-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-modular-monoliths-vs-microservices-0135
// module-boundary-check.mjs

// Explicit allowed dependency graph between DocuFlow modules
const ALLOWED_DEPENDENCIES = {
  identity: [],
  storage: [],
  documents: ['identity', 'storage'],
  processing: ['documents', 'storage'],
  discovery: ['identity', 'documents'],
  integrations: ['identity', 'documents'],
};

// Public entry files each module exposes (everything else is private!)
const PUBLIC_ENTRY_SUFFIX = '.public.js';

```

**Check this part.** module-boundary-check.mjs Explicit allowed dependency graph between DocuFlow modules Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-modular-monoliths-vs-microservices-0135-practice-1" type="testing-challenge" title="Verify the failure boundary in modular-monoliths-vs-microservices-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `modular-monoliths-vs-microservices-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

**Constraints.** Use the lesson’s existing test framework. Keep the fixture isolated. Do not invoke external services or change public behavior to make the assertion pass.

**Acceptance criteria.** The test fails when the cleanup or invariant check is removed, passes after it is restored, and closes any handle it opens.

:::hint{title="Follow the awaited operation"}
Find the first awaited operation in the unit. Make its test double reject after acquisition or before commit, then inspect the cleanup branch.
:::

:::hint{title="Assert state as well as status"}
Query or inspect the fixture after the failure. A response code alone cannot prove that a row or resource was cleaned up.
:::

:::solution
Write the failure test around the existing operation, return a rejected promise from its injected dependency, then assert the domain or HTTP failure expected by the surrounding lesson. In a finally block, close the application or connection. Afterward query the isolated fixture and assert that the uncommitted row is absent or the acquired resource has been released. This solution intentionally leaves the exact method and fixture names to the test framework already introduced in this lesson.

**Why this works.** It proves the postcondition after failure and leaves production behavior unchanged. A mock-only test can prove control flow, while an integration test is needed to prove database rollback or pool cleanup.

**Verification.** Remove the cleanup or rollback temporarily and run only this test. Confirm it fails, restore the code, then run the lesson’s complete test command.
:::
::::

**Part 2 of 4 · Simulated source files and their ES module imports.** Add this immediately after the preceding part in `modular-monoliths-vs-microservices-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-modular-monoliths-vs-microservices-0135
// Simulated source files and their ES module imports
const virtualCodebase = {
  'src/documents/documents.service.ts': [
    '../identity/identity.public.js',
    '../storage/storage.public.js',
    './documents.repository.js', // same-module internal import -> allowed
  ],
  'src/integrations/webhook-dispatcher.service.ts': [
    '../documents/documents.public.js',
    '../identity/sessions.internal.js', // VIOLATION 1: private internal file!
  ],
  'src/identity/sessions.service.ts': [
    '../documents/documents.public.js', // VIOLATION 2: circular/disallowed dependency!
  ],
  'src/processing/pdf.worker.ts': [
    '../storage/storage.public.js',
    '../documents/documents.public.js',
  ],
};

function moduleOf(filePath) {
  const match = /^src\/([^/]+)\//.exec(filePath);
  return match ? match[1] : null;
}

function checkBoundaries(files) {
  const violations = [];

```

**Check this part.** Simulated source files and their ES module imports const virtualCodebase = { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 4 · for (const [file, imports] of Object.entries(files)) {.** Add this immediately after the preceding part in `modular-monoliths-vs-microservices-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-modular-monoliths-vs-microservices-0135
  for (const [file, imports] of Object.entries(files)) {
    const owner = moduleOf(file);
    if (!owner) continue;

    for (const spec of imports) {
      if (!spec.startsWith('../')) continue; // Local relative import inside same module
      const targetMatch = /^\.\.\/([^/]+)\/(.+)$/.exec(spec);
      if (!targetMatch) continue;

      const [, targetModule, targetFile] = targetMatch;
      if (targetModule === owner) continue;

      const allowed = ALLOWED_DEPENDENCIES[owner] ?? [];
      if (!allowed.includes(targetModule)) {
        violations.push(
          `[DISALLOWED_DEPENDENCY] ${file}: module "${owner}" may not depend on "${targetModule}" (imported "${spec}")`,
        );
      }

      if (!targetFile.endsWith(PUBLIC_ENTRY_SUFFIX)) {
        violations.push(
          `[PRIVATE_IMPORT] ${file}: cross-module import "${spec}" bypasses public facade (*${PUBLIC_ENTRY_SUFFIX})`,
        );
      }
    }
  }

  return violations;
}

```

**Check this part.** for (const [file, imports] of Object.entries(files)) { const owner = moduleOf(file); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 4 · const violations = checkBoundaries(virtualCodebase);.** Add this immediately after the preceding part in `modular-monoliths-vs-microservices-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-modular-monoliths-vs-microservices-0135
const violations = checkBoundaries(virtualCodebase);
console.log(`Checked ${Object.keys(virtualCodebase).length} files against modular monolith rules.\n`);
if (violations.length === 0) {
  console.log('PASS — all module boundaries respected.');
} else {
  console.log(`FAIL — found ${violations.length} architectural boundary violation(s):`);
  for (const v of violations) console.log(`  - ${v}`);
}
```

**Check this part.** const violations = checkBoundaries(virtualCodebase); console.log(`Checked ${Object.keys(virtualCodebase).length} files against modular monolith rules.\n`); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-modular-monoliths-vs-microservices-0135" file="modular-monoliths-vs-microservices-lab.mjs" title="Complete modular-monoliths-vs-microservices-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// module-boundary-check.mjs

// Explicit allowed dependency graph between DocuFlow modules
const ALLOWED_DEPENDENCIES = {
  identity: [],
  storage: [],
  documents: ['identity', 'storage'],
  processing: ['documents', 'storage'],
  discovery: ['identity', 'documents'],
  integrations: ['identity', 'documents'],
};

// Public entry files each module exposes (everything else is private!)
const PUBLIC_ENTRY_SUFFIX = '.public.js';

// Simulated source files and their ES module imports
const virtualCodebase = {
  'src/documents/documents.service.ts': [
    '../identity/identity.public.js',
    '../storage/storage.public.js',
    './documents.repository.js', // same-module internal import -> allowed
  ],
  'src/integrations/webhook-dispatcher.service.ts': [
    '../documents/documents.public.js',
    '../identity/sessions.internal.js', // VIOLATION 1: private internal file!
  ],
  'src/identity/sessions.service.ts': [
    '../documents/documents.public.js', // VIOLATION 2: circular/disallowed dependency!
  ],
  'src/processing/pdf.worker.ts': [
    '../storage/storage.public.js',
    '../documents/documents.public.js',
  ],
};

function moduleOf(filePath) {
  const match = /^src\/([^/]+)\//.exec(filePath);
  return match ? match[1] : null;
}

function checkBoundaries(files) {
  const violations = [];

  for (const [file, imports] of Object.entries(files)) {
    const owner = moduleOf(file);
    if (!owner) continue;

    for (const spec of imports) {
      if (!spec.startsWith('../')) continue; // Local relative import inside same module
      const targetMatch = /^\.\.\/([^/]+)\/(.+)$/.exec(spec);
      if (!targetMatch) continue;

      const [, targetModule, targetFile] = targetMatch;
      if (targetModule === owner) continue;

      const allowed = ALLOWED_DEPENDENCIES[owner] ?? [];
      if (!allowed.includes(targetModule)) {
        violations.push(
          `[DISALLOWED_DEPENDENCY] ${file}: module "${owner}" may not depend on "${targetModule}" (imported "${spec}")`,
        );
      }

      if (!targetFile.endsWith(PUBLIC_ENTRY_SUFFIX)) {
        violations.push(
          `[PRIVATE_IMPORT] ${file}: cross-module import "${spec}" bypasses public facade (*${PUBLIC_ENTRY_SUFFIX})`,
        );
      }
    }
  }

  return violations;
}

const violations = checkBoundaries(virtualCodebase);
console.log(`Checked ${Object.keys(virtualCodebase).length} files against modular monolith rules.\n`);
if (violations.length === 0) {
  console.log('PASS — all module boundaries respected.');
} else {
  console.log(`FAIL — found ${violations.length} architectural boundary violation(s):`);
  for (const v of violations) console.log(`  - ${v}`);
}
```
::::
**Expected output**:

```text
Checked 4 files against modular monolith rules.

FAIL — found 2 architectural boundary violation(s):
  - [PRIVATE_IMPORT] src/integrations/webhook-dispatcher.service.ts: cross-module import "../identity/sessions.internal.js" bypasses public facade (*.public.js)
  - [DISALLOWED_DEPENDENCY] src/identity/sessions.service.ts: module "identity" may not depend on "documents" (imported "../documents/documents.public.js")
```

Notice how an automated check of 50 lines gives you the exact encapsulation benefit people *hope* microservices will give them—while keeping sub-millisecond in-process calls, full TypeScript compile-time refactoring, and single-database ACID transactions!

---

## Common Mistakes and Production Failure Scenarios

1. **Premature microservices before domain boundaries stabilize**: Early in a product's life, domain concepts shift monthly. Moving a field between two modules in a monolith takes 10 minutes; moving ownership of a field between two microservices with separate databases takes weeks of dual-writing and backfilling.
2. **Shared database across microservices**: Splitting the Node.js code into 5 services while all 5 still read and write the exact same PostgreSQL tables gives you the worst of both worlds—every schema migration still couples all 5 services, plus you now pay network serialization and distributed deployment overhead.
3. **Synchronous RPC chains (`A -> B -> C -> D`)**: If four microservices call each other synchronously with 99.5% availability each, composite availability drops to $0.995^4 = 98.0\%$ (over 14 hours of downtime per month!), and tail latencies multiply. Prefer async event communication or coarse-grained boundaries when services must be split.
4. **Ignoring the "API + Worker" process split**: Keeping a single codebase does *not* mean running CPU-heavy background jobs inside the same OS process as your latency-sensitive HTTP server. Separating API and Worker runtime processes is almost always the highest-leverage scaling step before ever considering microservices.

---

## Exercises and Knowledge Checks

1. **Cycle Detection**: Extend `module-boundary-check.mjs` with a depth-first search cycle detector over `ALLOWED_DEPENDENCIES` itself, verifying that no team accidentally introduces a circular dependency (`A -> B -> C -> A`) into the architecture contract.
2. **Architectural Decision Record (ADR)**: Imagine DocuFlow grows to 200,000 daily PDF uploads and a new 4-person ML team wants to add automatic invoice table extraction using a Python GPU model. Write a brief 3-bullet ADR explaining: (a) why this specific capability *does* justify a separate service, (b) how DocuFlow should communicate with it (sync HTTP vs async queue/outbox), and (c) what should happen if the ML service goes offline for 10 minutes.
3. **Saga Reasoning**: Suppose `Workspaces` and `Documents` were split into two separate services with separate databases. Trace the exact steps and compensating action needed if `DocumentsService` creates a document and uploads to S3, but `WorkspacesService` subsequently rejects the quota reservation with `409 Quota Exceeded`.

---

::::exercise{id="ex-m10-boundary-change" type="design-challenge" title="Given a single team and one deployment today, identify a module boundary for document extraction. Name one concrete measurement or ownership constraint that would justify moving it to a separate service."}
**Your task.** A module boundary should own a stable interface and data rules before a process boundary exists.

**Constraints.** Use only concepts introduced in this lesson. Keep the example isolated and state the assumption behind your answer.

**Acceptance criteria.** Your response includes a reproducible check, the expected result, and one limitation of the chosen approach.

:::hint{title="Start with the invariant"}
Write down which state or behavior must remain true when the request is repeated or a dependency fails.
:::

:::hint{title="Choose one observable check"}
Turn the invariant into an assertion, query result, route status, or measured plan that another learner can reproduce.
:::

:::solution
Keep extraction behind a module interface and run it as a worker process while the same team owns both modules. A separate service is justified when a stable team boundary, independent release cadence, or measured resource isolation requirement outweighs network and operational costs. If one replica cannot meet a measured extraction-latency target under the expected upload load, first scale the worker process independently; that result may still not justify a separate service.

**Trade-off.** The reference answer assumes the scale and failure model stated in the prompt. Different workloads can justify another design if the same invariant is verified.

**Verification.** Complete the task in the lesson’s existing lab or test file, run its stated command, and compare the observed result with the acceptance criteria.
:::
::::

## References and Further Reading

- [Martin Fowler: MonolithFirst](https://martinfowler.com/bliki/MonolithFirst.html)
- [Sam Newman: Building Microservices — When Not to Use Microservices](https://samnewman.io/books/building_microservices_2nd_edition/)
- [Melvin Conway: How Do Committees Invent? (Conway's Law)](https://www.melconway.com/Home/Conways_Law.html)
- [The Architecture of Open Source Applications](https://aosabook.org/)
