## Prerequisites and Learning Objectives

Before reading this lesson, make sure you are comfortable with [JavaScript and TypeScript Transition Guide for Programmers](/lesson/js-ts-for-programmers), [Middleware, Pipes, Guards, Interceptors, and Exception Filters](/lesson/nestjs-request-lifecycle), and [REST Architecture, Routing, and Resource Modeling](/lesson/rest-routing-resources).

By the end of this lesson, you will be able to:

- Explain how JSON serialization and deserialization work across the network trust boundary, including IEEE-754 precision limits, dropped `undefined` values, and prototype pollution vectors.
- Explain why TypeScript `interface` and `type` annotations disappear at runtime and provide zero security against malformed or malicious HTTP payloads.
- Diagnose and prevent **mass-assignment vulnerabilities** (such as clients injecting `workspaceId`, `status`, or `role` fields).
- Design strict input and output Data Transfer Objects (DTOs) and compare manual boundary guards against NestJS `ValidationPipe` (`class-validator` + `class-transformer` with `whitelist: true` and `forbidNonWhitelisted: true`).

---

## The Motivating Engineering Problem

Suppose a developer writes the following NestJS controller handler for DocuFlow:

```ts
// Conceptual anti-pattern — DO NOT deploy this
interface CreateDocumentBody {
  title: string;
  mimeType: 'application/pdf' | 'text/plain';
}

@Post()
create(
  @Param('workspaceId') workspaceId: string,
  @Body() body: CreateDocumentBody,
) {
  return this.documentsService.create({
    workspaceId,
    status: 'PENDING_UPLOAD',
    ...body, // DANGER: spreads untrusted keys AFTER trusted defaults!
  });
}
```

The code compiles cleanly under TypeScript's strictest settings. Now watch what happens when an attacker sends this HTTP request:

```http
POST /api/v1/workspaces/ws_attacker/documents HTTP/1.1
Content-Type: application/json

{
  "title": "Injected Record",
  "mimeType": "text/plain",
  "workspaceId": "ws_victim",
  "status": "INDEXED",
  "extractedText": "forged search content"
}
```

Two catastrophic things happen at once:

1. **TypeScript never runs in production.** The `CreateDocumentBody` interface was completely erased when `tsc` compiled `.ts` to `.js`. At runtime, `body` is whatever arbitrary JavaScript object `JSON.parse()` produced from the network bytes.
2. **Mass assignment overwrites protected invariants.** Because `...body` is spread after `{ workspaceId, status: 'PENDING_UPLOAD' }`, the attacker's `workspaceId: "ws_victim"` and `status: "INDEXED"` overwrite the server's trusted values. The attacker just inserted a forged, pre-indexed document into another tenant's workspace!

Even worse, if a client sends `{ "title": 12345 }` or `{ "title": ["a", "b"] }` or omits `title` entirely, the unvalidated object flows straight into your service layer and database, causing cryptic runtime crashes (`body.title.trim is not a function`) and `500 Internal Server Error` responses.

---

## JSON Serialization, Deserialization, and Wire Limits

HTTP moves raw bytes over TCP sockets—never JavaScript objects, classes, or TypeScript types. Every JSON API performs two translations:

1. **Deserialization (Inbound)**: Raw UTF-8 bytes from the request stream are parsed via `JSON.parse()` into plain JavaScript values (`object`, `array`, `string`, `number`, `boolean`, `null`).
2. **Serialization (Outbound)**: In-memory domain objects are converted via `JSON.stringify()` into a UTF-8 byte sequence sent in the HTTP response body.

### Wire-Contract Pitfalls Every Backend Engineer Must Understand

JSON's data model is deliberately smaller than JavaScript's and PostgreSQL's:

| Runtime Value | What `JSON.stringify()` Produces | Trap / Solution |
| :--- | :--- | :--- |
| `Date` instance | Calls `date.toJSON()` -> ISO-8601 string `"2026-05-01T12:00:00.000Z"` | `JSON.parse()` returns a `string`, **not** a `Date`. Document ISO-8601 strings explicitly in wire contracts. |
| `undefined` property | Silently omitted from objects; converted to `null` inside arrays | Be explicit when distinguishing "field omitted" (no change in `PATCH`) from `null` (clear field). |
| `BigInt` (`9007199254740993n`) | Throws `TypeError: Do not know how to serialize a BigInt` | Serialize 64-bit IDs or byte counters exceeding $2^{53} - 1$ as strings if needed. |
| `Number` > `9007199254740991` | Precision silently lost during parsing (`9007199254740993` becomes `9007199254740992`) | Never use raw JSON numbers for 64-bit snowflake IDs or exact currency amounts (use strings or integer minor units like cents). |
| `NaN` / `Infinity` | Silently serialized as `null` | Validate numeric calculations before serializing. |
| `Map` / `Set` | Serialized as `{}` (empty object!) | Convert to arrays or plain records before returning from controllers. |
| `__proto__` key in JSON | `JSON.parse('{"__proto__":{"isAdmin":true}}')` creates an **own enumerable property** named `"__proto__"` | Recursive merge helpers (`deepMerge(target, untrusted)`) can pollute `Object.prototype`. Reject unknown keys and forbidden keys (`__proto__`, `constructor`, `prototype`) at the boundary. |

---

## Why TypeScript Types Vanish at Runtime

In Java or C#, types exist as runtime metadata inside the JVM or CLR, so a deserializer automatically rejects a string where an integer is expected. TypeScript is fundamentally different: it is a **compile-time structural type checker** that emits plain JavaScript.

Look at what `tsc` actually emits for a NestJS handler using an interface:

```ts
// Source TypeScript
export interface CreateDocumentDto {
  title: string;
  mimeType: 'application/pdf' | 'text/plain';
}

export function acceptInput(body: CreateDocumentDto) {
  return body.title.trim();
}
```

Compiled JavaScript executed by Node.js:

```js
// Emitted JavaScript (entire interface is gone!)
export function acceptInput(body) {
  return body.title.trim();
}
```

**Rule of thumb**: TypeScript protects *your own code* from misusing data *after* it has been validated. It never protects your server from *untrusted network input*. Every value crossing an HTTP boundary (`req.body`, `req.query`, `req.params`, `req.headers`) must be treated as `unknown` until a runtime validator proves its exact shape and constraints.

---

## Separating Input DTOs, Domain Models, and Output DTOs

A **Data Transfer Object (DTO)** is an explicit contract describing the exact fields allowed to cross a network boundary. Mature backends keep three distinct types instead of reusing one database model everywhere:

1. **Input DTO (`CreateDocumentDto`, `UpdateDocumentDto`)**: Contains *only* the fields the client is allowed to send. It intentionally omits `id`, `workspaceId`, `status`, `createdAt`, `updatedAt`, and `byteSize`.
2. **Domain Model (`DocumentRecord`)**: Represents the internal entity owned by the service and repository layers. It may include internal metadata (storage keys, attempt counts, lease timestamps) that external API consumers should not manipulate directly.
3. **Output / Response DTO (`DocumentResponseDto`)**: Explicitly projects only the public fields the API contract guarantees to return.

```mermaid
flowchart LR
    WireIn["Untrusted JSON Bytes"] --> Parse["JSON.parse (Express body parser)"]
    Parse --> Pipe["Boundary Validator / ValidationPipe"]
    Pipe -->|Invalid or unknown key| Err["400 Bad Request"]
    Pipe -->|Valid| InDTO["Input DTO (title, mimeType)"]
    InDTO --> Service["DocumentsService + Trusted Path Params (workspaceId)"]
    Service --> Domain["Domain Record (id, workspaceId, title, mimeType, status, updatedAt)"]
    Domain --> Mapper["Output DTO Mapper (Explicit Field Projection)"]
    Mapper --> WireOut["JSON.stringify -> HTTP Response"]
```

Why bother with an explicit Output DTO mapper? Imagine six months from now you add an internal `storageBucketPath` or `internalFailureStack` column to the `documents` table—or a `passwordHash` column to a `users` table. If your controller blindly returns the raw repository object, that internal column is instantly leaked to every API consumer on the internet. Explicit projection (`toDocumentResponse(record)`) guarantees that adding internal fields never alters the external API contract by accident.

---

## Runtime Validation Strategies: Manual Guards vs `ValidationPipe` vs Schema Libraries

There are three mainstream ways to enforce runtime boundaries in TypeScript/Node.js backends:

### 1. Manual Type Guards (Zero Dependencies)

You write pure functions that inspect `unknown` input and narrow it to a typed object, rejecting unknown keys via an allowlist:

```ts
const ALLOWED_MIME_TYPES = new Set(['application/pdf', 'text/plain'] as const);
const CREATE_KEYS = new Set(['title', 'mimeType']);

export function parseCreateDocumentInput(raw: unknown): {
  title: string;
  mimeType: 'application/pdf' | 'text/plain';
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Request body must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!CREATE_KEYS.has(key)) {
      throw new Error(`Unknown property "${key}" is not allowed`);
    }
  }
  if (typeof obj.title !== 'string' || obj.title.trim().length === 0 || obj.title.trim().length > 160) {
    throw new Error('title must be a non-empty string up to 160 characters');
  }
  if (obj.mimeType !== 'application/pdf' && obj.mimeType !== 'text/plain') {
    throw new Error('mimeType must be application/pdf or text/plain');
  }
  return { title: obj.title.trim(), mimeType: obj.mimeType };
}
```

- **Pros**: Zero dependencies, zero decorator magic, trivial to trace in a debugger, blazing fast.
- **Cons**: Repetitive for large nested payloads with dozens of optional fields.

### 2. NestJS `ValidationPipe` (`class-validator` + `class-transformer`)

NestJS integrates natively with class-based DTOs because **TypeScript classes survive compilation into JavaScript constructors**, allowing `reflect-metadata` to inspect parameter types at runtime!

```ts
// Conceptual NestJS DTO example
import { Transform } from 'class-transformer';
import { IsIn, IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class CreateDocumentDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  title!: string;

  @IsIn(['application/pdf', 'text/plain'])
  mimeType!: 'application/pdf' | 'text/plain';
}
```

When you register NestJS's global `ValidationPipe`:

```ts
app.useGlobalPipes(
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  }),
);
```

Here is what each option actually does inside the pipe:

- **`transform: true`**: Uses `class-transformer` (`plainToInstance`) to convert the plain `JSON.parse()` object into an actual `CreateDocumentDto` instance and execute `@Transform(...)` decorators (such as trimming whitespace around `title`).
- **`whitelist: true`**: Strips every property from the object that does not have at least one `class-validator` decorator on the DTO class. Without this, unknown keys like `workspaceId` or `status` remain attached to the object!
- **`forbidNonWhitelisted: true`**: Instead of silently stripping unknown properties, immediately rejects the request with `400 Bad Request` (e.g., `property workspaceId should not exist`). Failing loudly is superior to silent stripping because it immediately catches client typos (like sending `mime_type` instead of `mimeType`) and loudly blocks mass-assignment probes.

### 3. Schema-First Validators (e.g., Zod, Valibot, Ajv/JSON Schema)

Schema libraries define a runtime schema object (`z.object({ title: z.string().trim().min(1).max(160), ... }).strict()`) and infer the TypeScript type directly from it (`z.infer<typeof CreateDocumentSchema>`).

| Approach | Runtime Overhead | NestJS Integration | Best Fit |
| :--- | :--- | :--- | :--- |
| Manual guards | Lowest | Custom pipe or helper | Simple payloads, query parsers, zero-dependency modules |
| `ValidationPipe` + `class-validator` | Moderate | Native first-class NestJS support + Swagger/OpenAPI metadata | Standard NestJS REST DTOs (what we will use in DocuFlow Milestone 2) |
| Zod / JSON Schema (Ajv) | Low (Ajv compiles to JS) | Custom `PipeTransform` | Shared schemas across monorepo frontends/backends or strict JSON Schema pipelines |

Notice a subtle trap with `ValidationPipe` + `transform: true` on **query parameters**: enabling `enableImplicitConversion: true` globally uses JavaScript's loose `Number(...)` and `Boolean(...)` coercion, which turns `limit=1.1` into `1.1`, `active=false` into `true` (because `Boolean("false") === true`!), and empty strings into `0`. Always leave `enableImplicitConversion` **off** and parse query parameters explicitly with strict validators, as we will formalize in [API Versioning, Pagination, and Filtering Patterns](/lesson/versioning-pagination-filtering).

---

## Executable Local Experiment: Mass-Assignment Attack vs Strict Boundary DTOs

Let us run a concrete local experiment showing (1) how a naive spread handler falls victim to mass assignment and prototype-pollution keys, (2) how a strict boundary validator blocks every invalid payload with structured field errors, and (3) how an Output DTO mapper prevents internal fields from leaking.

Save this file as `boundary-validation-lab.mjs` (dependencies: Node.js 24 built-ins only):

**Assembly guide for `boundary-validation-lab.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Reproduce an unsafe create operation locally before designing its replacement.**

```js part=build-serialization-validation-dtos-boundary-validation-lab-mjs
// boundary-validation-lab.mjs — Node.js 24 built-ins only
import assert from 'node:assert/strict';

const ALLOWED_MIMES = new Set(['application/pdf', 'text/plain']);
const CREATE_ALLOWED_KEYS = new Set(['title', 'mimeType']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// 1. Vulnerable handler (mass assignment)
function vulnerableCreate(workspaceId, rawBody) {
  return {
    id: 'doc_1',
    workspaceId,
    status: 'PENDING_UPLOAD',
    internalStorageKey: 's3://internal/secret-path',
    ...rawBody, // BUG: attacker overwrites workspaceId & status!
  };
}
```

The last spread wins for duplicate keys. Trace a body containing workspaceId. Keep this deliberately flawed helper confined to the experiment.

**2 · Reject values that cannot represent a request object, then collect unexpected keys.**

```js part=build-serialization-validation-dtos-boundary-validation-lab-mjs
// 2. Strict runtime boundary validator (mirrors whitelist + forbidNonWhitelisted + trim)
function validateCreateDocumentDto(rawBody) {
  const errors = [];

  if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { ok: false, errors: [{ field: '$', message: 'Body must be a JSON object' }] };
  }

  for (const key of Object.keys(rawBody)) {
    if (FORBIDDEN_KEYS.has(key) || !CREATE_ALLOWED_KEYS.has(key)) {
      errors.push({ field: key, message: `property ${key} should not exist` });
    }
  }
```

Object.keys sees own enumerable keys. Check null before enumeration. Returning immediately for an invalid shape avoids a second failure while collecting diagnostics.

**3 · Validate title and MIME independently and return a narrow success value.**

```js part=build-serialization-validation-dtos-boundary-validation-lab-mjs
  if (typeof rawBody.title !== 'string') {
    errors.push({ field: 'title', message: 'title must be a string' });
  } else {
    const trimmed = rawBody.title.trim();
    if (trimmed.length === 0) {
      errors.push({ field: 'title', message: 'title should not be empty' });
    } else if (trimmed.length > 160) {
      errors.push({ field: 'title', message: 'title must be at most 160 characters' });
    }
  }

  if (typeof rawBody.mimeType !== 'string' || !ALLOWED_MIMES.has(rawBody.mimeType)) {
    errors.push({
      field: 'mimeType',
      message: 'mimeType must be one of: application/pdf, text/plain',
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      title: rawBody.title.trim(),
      mimeType: rawBody.mimeType,
    },
  };
}
```

Trimming changes which titles are empty. Accumulating errors allows one correction round. Verify that the success object cannot carry a status or workspace override.

::::exercise{id="build-serialization-validation-dtos-boundary-validation-lab-mjs-4" type="your-turn" title="Build an outgoing allowlist"}

Continue `boundary-validation-lab.mjs` at the current insertion point. Implement toDocumentResponseDto(domainRecord) with only id, workspaceId, title, mimeType, status and updatedAt. Keep it safe if an internal field is added later.

:::hint
Use an object literal, avoiding a spread of the record.
:::

:::hint
Read each public field by name. Resist removing only known private keys.
:::

:::solution
```js part=build-serialization-validation-dtos-boundary-validation-lab-mjs
// 3. Explicit Output DTO mapper (prevents internal field leaks)
function toDocumentResponseDto(domainRecord) {
  return {
    id: domainRecord.id,
    workspaceId: domainRecord.workspaceId,
    title: domainRecord.title,
    mimeType: domainRecord.mimeType,
    status: domainRecord.status,
    updatedAt: domainRecord.updatedAt,
  };
}
```

The explicit list requires maintenance when public fields change. Add a private flag to the fixture and verify it is absent from the returned keys without editing the mapper.
:::
::::

**5 · Use a parsed JSON fixture to expose the flawed handler’s authority mistake.**

```js part=build-serialization-validation-dtos-boundary-validation-lab-mjs
// --- Run attack & validation scenarios ---
const attackPayload = JSON.parse(
  '{"title":"Invoice","mimeType":"application/pdf","workspaceId":"ws_victim","status":"INDEXED","__proto__":{"admin":true}}',
);

// Demonstrate the bug first
const compromised = vulnerableCreate('ws_attacker', attackPayload);
assert.equal(compromised.workspaceId, 'ws_victim');
assert.equal(compromised.status, 'INDEXED');
console.log('1. Vulnerable handler compromised:', {
  workspaceId: compromised.workspaceId,
  status: compromised.status,
  leakedInternalKey: compromised.internalStorageKey,
});
```

Compare the route workspace with the resulting record. Valid JSON can still express forbidden intent. Check that the compromise is observable before relying on the negative test.

::::exercise{id="build-serialization-validation-dtos-boundary-validation-lab-mjs-6" type="testing-challenge" title="Test both unknown keys and invalid values"}

Continue `boundary-validation-lab.mjs` at the current insertion point. Assert that validateCreateDocumentDto rejects attackPayload with three errors. Also submit a whitespace title and text/html with no unexpected keys. Require failure in both cases.

:::hint
Check ok before reading errors.
:::

:::hint
Use assert.equal on the first error array length and both result flags.
:::

:::solution
```js part=build-serialization-validation-dtos-boundary-validation-lab-mjs
// Now run strict validator against attack payload
const rejectedAttack = validateCreateDocumentDto(attackPayload);
assert.equal(rejectedAttack.ok, false);
assert.equal(rejectedAttack.errors.length, 3);
console.log('2. Strict boundary blocked mass-assignment:', rejectedAttack.errors);

// Reject whitespace-only title and wrong type
const rejectedMalformed = validateCreateDocumentDto({ title: '   ', mimeType: 'text/html' });
assert.equal(rejectedMalformed.ok, false);
console.log('3. Strict boundary blocked bad values:', rejectedMalformed.errors);
```

Removing the key loop should break the first test. Removing the field checks should break the second. Restoring both separates structural permission from value validation.
:::
::::

**7 · Pass an accepted request through the response boundary.**

```js part=build-serialization-validation-dtos-boundary-validation-lab-mjs
// Accept clean payload, normalize whitespace, and project Output DTO
const validResult = validateCreateDocumentDto({
  title: '  Q4 Architecture Spec  ',
  mimeType: 'application/pdf',
});
assert.equal(validResult.ok, true);

const domainRecord = {
  id: 'doc_101',
  workspaceId: 'ws_alpha',
  title: validResult.value.title,
  mimeType: validResult.value.mimeType,
  status: 'PENDING_UPLOAD',
  updatedAt: '2026-05-01T12:00:00.000Z',
  internalStorageKey: 'ws_alpha/doc_101/raw.pdf',
  attempts: 0,
};

const wireResponse = toDocumentResponseDto(domainRecord);
assert.equal(wireResponse.title, 'Q4 Architecture Spec');
assert.equal('internalStorageKey' in wireResponse, false);
assert.equal('attempts' in wireResponse, false);
console.log('4. Safe Output DTO sent on the wire:', wireResponse);
```

The domain object can now include fields required for storage. Inspect the final keys and check that server-owned values come from the domain record. Input validation alone would leave output leaks possible.

::::complete-implementation{id="build-serialization-validation-dtos-boundary-validation-lab-mjs" file="boundary-validation-lab.mjs" title="boundary-validation-lab.mjs" assembled="true"}
```js
// boundary-validation-lab.mjs — Node.js 24 built-ins only
import assert from 'node:assert/strict';

const ALLOWED_MIMES = new Set(['application/pdf', 'text/plain']);
const CREATE_ALLOWED_KEYS = new Set(['title', 'mimeType']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// 1. Vulnerable handler (mass assignment)
function vulnerableCreate(workspaceId, rawBody) {
  return {
    id: 'doc_1',
    workspaceId,
    status: 'PENDING_UPLOAD',
    internalStorageKey: 's3://internal/secret-path',
    ...rawBody, // BUG: attacker overwrites workspaceId & status!
  };
}
// 2. Strict runtime boundary validator (mirrors whitelist + forbidNonWhitelisted + trim)
function validateCreateDocumentDto(rawBody) {
  const errors = [];

  if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { ok: false, errors: [{ field: '$', message: 'Body must be a JSON object' }] };
  }

  for (const key of Object.keys(rawBody)) {
    if (FORBIDDEN_KEYS.has(key) || !CREATE_ALLOWED_KEYS.has(key)) {
      errors.push({ field: key, message: `property ${key} should not exist` });
    }
  }
  if (typeof rawBody.title !== 'string') {
    errors.push({ field: 'title', message: 'title must be a string' });
  } else {
    const trimmed = rawBody.title.trim();
    if (trimmed.length === 0) {
      errors.push({ field: 'title', message: 'title should not be empty' });
    } else if (trimmed.length > 160) {
      errors.push({ field: 'title', message: 'title must be at most 160 characters' });
    }
  }

  if (typeof rawBody.mimeType !== 'string' || !ALLOWED_MIMES.has(rawBody.mimeType)) {
    errors.push({
      field: 'mimeType',
      message: 'mimeType must be one of: application/pdf, text/plain',
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      title: rawBody.title.trim(),
      mimeType: rawBody.mimeType,
    },
  };
}
// 3. Explicit Output DTO mapper (prevents internal field leaks)
function toDocumentResponseDto(domainRecord) {
  return {
    id: domainRecord.id,
    workspaceId: domainRecord.workspaceId,
    title: domainRecord.title,
    mimeType: domainRecord.mimeType,
    status: domainRecord.status,
    updatedAt: domainRecord.updatedAt,
  };
}
// --- Run attack & validation scenarios ---
const attackPayload = JSON.parse(
  '{"title":"Invoice","mimeType":"application/pdf","workspaceId":"ws_victim","status":"INDEXED","__proto__":{"admin":true}}',
);

// Demonstrate the bug first
const compromised = vulnerableCreate('ws_attacker', attackPayload);
assert.equal(compromised.workspaceId, 'ws_victim');
assert.equal(compromised.status, 'INDEXED');
console.log('1. Vulnerable handler compromised:', {
  workspaceId: compromised.workspaceId,
  status: compromised.status,
  leakedInternalKey: compromised.internalStorageKey,
});
// Now run strict validator against attack payload
const rejectedAttack = validateCreateDocumentDto(attackPayload);
assert.equal(rejectedAttack.ok, false);
assert.equal(rejectedAttack.errors.length, 3);
console.log('2. Strict boundary blocked mass-assignment:', rejectedAttack.errors);

// Reject whitespace-only title and wrong type
const rejectedMalformed = validateCreateDocumentDto({ title: '   ', mimeType: 'text/html' });
assert.equal(rejectedMalformed.ok, false);
console.log('3. Strict boundary blocked bad values:', rejectedMalformed.errors);
// Accept clean payload, normalize whitespace, and project Output DTO
const validResult = validateCreateDocumentDto({
  title: '  Q4 Architecture Spec  ',
  mimeType: 'application/pdf',
});
assert.equal(validResult.ok, true);

const domainRecord = {
  id: 'doc_101',
  workspaceId: 'ws_alpha',
  title: validResult.value.title,
  mimeType: validResult.value.mimeType,
  status: 'PENDING_UPLOAD',
  updatedAt: '2026-05-01T12:00:00.000Z',
  internalStorageKey: 'ws_alpha/doc_101/raw.pdf',
  attempts: 0,
};

const wireResponse = toDocumentResponseDto(domainRecord);
assert.equal(wireResponse.title, 'Q4 Architecture Spec');
assert.equal('internalStorageKey' in wireResponse, false);
assert.equal('attempts' in wireResponse, false);
console.log('4. Safe Output DTO sent on the wire:', wireResponse);
```
::::

Run the experiment:

```bash
node boundary-validation-lab.mjs
```

Expected output:

```text
1. Vulnerable handler compromised: {
  workspaceId: 'ws_victim',
  status: 'INDEXED',
  leakedInternalKey: 's3://internal/secret-path'
}
2. Strict boundary blocked mass-assignment: [
  { field: 'workspaceId', message: 'property workspaceId should not exist' },
  { field: 'status', message: 'property status should not exist' },
  { field: '__proto__', message: 'property __proto__ should not exist' }
]
3. Strict boundary blocked bad values: [
  { field: 'title', message: 'title should not be empty' },
  { field: 'mimeType', message: 'mimeType must be one of: application/pdf, text/plain' }
]
4. Safe Output DTO sent on the wire: {
  id: 'doc_101',
  workspaceId: 'ws_alpha',
  title: 'Q4 Architecture Spec',
  mimeType: 'application/pdf',
  status: 'PENDING_UPLOAD',
  updatedAt: '2026-05-01T12:00:00.000Z'
}
```

---

## Common Mistakes and Production Failure Scenarios

1. **Forgetting `@IsOptional()` or decorators on a DTO property when `whitelist: true` is enabled.** With `whitelist: true`, `class-validator` strips every property that has *zero* validation decorators—even if the property is declared on the TypeScript class! Every allowed property on a DTO class must carry at least one validation decorator (`@IsString()`, `@IsIn(...)`, etc.).
2. **Validating before trimming.** If a user sends `{ "title": "     " }`, `@IsNotEmpty()` sees a 5-character string and passes unless you run `@Transform(({ value }) => typeof value === 'string' ? value.trim() : value)` first (or validate against non-whitespace regex). Without trimming first, your database fills up with invisible blank titles.
3. **Allowing unbounded JSON payload sizes.** Express's default JSON body limit is `100kb`, which is reasonable for metadata APIs. Raising it blindly to `50mb` for JSON routes invites memory exhaustion DoS attacks because `JSON.parse` holds both the raw string and the full object graph in V8 heap memory simultaneously. Binary files belong in streaming upload endpoints (Module 6), never base64-encoded inside JSON bodies.
4. **Reusing the exact same class for `Create` and `Update` without enforcing non-empty `PATCH` bodies.** On `PATCH /documents/:documentId`, sending `{}` (zero updatable fields) or `{ "mimeType": "text/plain" }` when only `title` is mutable should be rejected explicitly rather than silently executing a no-op write that bumps `updatedAt` and busts caches.

---

## Exercises and Knowledge Checks

1. **Type Erasure Check**: A colleague insists, "Our NestJS controller declares `@Body() dto: CreateDocumentInput` where `CreateDocumentInput` is a TypeScript `interface`, and `strict: true` is enabled in `tsconfig.json`, so `dto.title` is guaranteed to be a string." Write a 3-sentence refutation explaining what `tsc` actually emits and what happens when a client sends `{ "title": null }`.
2. **DTO Design**: Write a `validateUpdateDocumentDto(rawBody)` function in `boundary-validation-lab.mjs` that only permits `title` (non-empty trimmed string, max 160 chars), rejects `mimeType`, `status`, `workspaceId`, and empty objects `{}`, and prove with `assert` calls that all four invalid cases fail.
3. **Wire Precision Bug**: Run `node -e "console.log(JSON.parse('{\"id\": 9007199254740993}'))"` in your terminal. Explain why the output does not match the input and what data type you should use in JSON contracts for 64-bit database IDs.

---

## References and Further Reading

- [NestJS Validation Documentation](https://docs.nestjs.com/techniques/validation)
- [OWASP Input Validation Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Input_Validation_Cheat_Sheet.html)
- [OWASP API Security Top 10: Mass Assignment / Broken Object Property Level Authorization](https://owasp.org/API-Security/)
