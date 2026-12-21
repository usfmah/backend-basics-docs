## Prerequisites and Learning Objectives

Before starting this lesson, you should have completed [Building a Minimal HTTP Server Without a Framework](/lesson/minimal-http-server) and already know at least one general-purpose programming language (such as Java, C++, Python, or C#) along with object-oriented fundamentals: classes, objects, constructors, interfaces, and encapsulation.

By the end of this lesson, you will be able to:

- Explain the architectural boundary between JavaScript's dynamic runtime and TypeScript's static compile-time type checker.
- Contrast structural typing in TypeScript with nominal typing in Java, C#, and C++, and predict when two distinct types are assignment-compatible.
- Trace lexical closures, prototype-based method dispatch, and `this` binding loss when passing object methods as callbacks.
- Distinguish `undefined` from `null`, `===` from `==`, and `unknown` from `any` when handling external data.
- Configure a strict `tsconfig.json` and explain why TypeScript interfaces disappear completely after compilation (type erasure).

## Why Experienced Programmers Hit Subtle Bugs in JavaScript and TypeScript

Developers arriving from Java, C#, C++, or Python rarely struggle with JavaScript's basic syntax: `if`, `for`, `class`, and `try/catch` look immediately familiar. The bugs that cause real production outages come from **false cognates**—constructs that share names with features in other languages but obey fundamentally different rules at runtime.

Consider three classic failure modes that routinely surprise backend engineers during their first month with Node.js and TypeScript:

1. **Trusting a TypeScript type annotation at an HTTP boundary.** A Java developer expects a parameter typed as `CreateDocumentRequest` to be verified by the runtime. In TypeScript, writing `const body = JSON.parse(raw) as CreateDocumentRequest` performs zero runtime checks. If a client sends `{ "title": 42 }`, the JavaScript runtime happily passes the number `42` into code expecting a string, crashing deep inside business logic with `TypeError: title.trim is not a function`.
2. **Detaching a method and losing `this`.** In Python, `obj.method` produces a bound method object that remembers `self`. In JavaScript, `const fn = service.handle` extracts only the bare function reference. When an HTTP router or timer invokes `fn()`, `this` becomes `undefined` in strict mode, throwing a `TypeError` when accessing `this.repository`.
3. **Assuming `interface` creates a runtime class token.** In Java and C#, interfaces exist in bytecode and reflection metadata, so dependency injection containers can look up implementations by interface type at runtime. In TypeScript, interfaces exist strictly in the compiler's memory and emit **zero bytes** of JavaScript.

Understanding JavaScript's runtime semantics alongside TypeScript's compile-time model eliminates this entire class of surprises before we build asynchronous servers in [Node.js Internals, V8, libuv, and the Event Loop](/lesson/nodejs-runtime-event-loop) and NestJS services in [Dependency Injection, Inversion of Control, and Providers](/lesson/di-ioc-providers).

## Mental Model: Compile-Time Erasure vs. Runtime Execution

TypeScript is not a separate virtual machine or runtime. It is a statically typed superset of JavaScript whose compiler (`tsc`) analyzes your program, reports type errors, and then **erases** all type annotations, interfaces, and type aliases to emit ordinary JavaScript executed by Node.js (V8).

```mermaid
flowchart LR
    TS["TypeScript Source (.ts)"] --> TSC["TypeScript Compiler (tsc)"]
    TSC -->|"Type errors found"| FAIL["Build Fails (No safe contract)"]
    TSC -->|"Types valid: erase types"| JS["JavaScript Output (.js)"]
    JS --> V8["Node.js / V8 Engine (Dynamic Runtime)"]
    HTTP["Untrusted JSON from Network"] --> V8
    V8 -->|"No TS interfaces exist here"| EXEC["Runtime Values (typeof, instanceof, checks)"]
```

Every backend design decision in TypeScript rests on this split:

- **Inside your codebase (internal boundaries):** TypeScript's compiler guarantees that callers and callees agree on shapes, parameter counts, and nullability before a single line of code runs.
- **At process boundaries (HTTP bodies, query strings, environment variables, database rows, files):** Data arrives at runtime after TypeScript has vanished. You must treat incoming data as `unknown` and validate it explicitly with runtime JavaScript code.

## Core Language Semantics for Programmers

### Dynamic Runtime Values, `const`/`let`, and Reference Semantics

JavaScript variables do not have fixed types; **values** have types. The language defines seven primitive types (`string`, `number`, `boolean`, `bigint`, `symbol`, `undefined`, `null`) and one reference category (`object`, which includes plain objects, arrays, `Map`, `Set`, `Date`, `RegExp`, and functions).

- **Primitives are immutable and copied by value.** Note that JavaScript's `number` is always an IEEE-754 double-precision 64-bit floating-point number (safe integers up to $2^{53} - 1 = 9,007,199,254,740,991$). For arbitrary-precision integers (such as 64-bit database IDs or financial atomic units exceeding 53 bits), use `bigint` (`100n`) or strings.
- **Objects are mutable and passed by reference (specifically, copy-of-reference, just like Java and Python).**
- **Always use `const` by default and `let` only when a variable must be reassigned.** Never use `var`; `var` is function-scoped and hoisted, whereas `const` and `let` are block-scoped (`{ ... }`) with a temporal dead zone that catches use-before-declaration bugs. Note that `const` prevents reassigning the binding, not mutating an object's properties.

### `undefined` vs. `null` and Strict Equality

Unlike Python (`None`), Java (`null`), or C++ (`nullptr`), JavaScript has **two** distinct absence values:

| Value | Meaning | Typical Origin | `typeof` Result |
| :--- | :--- | :--- | :--- |
| `undefined` | A value has not been assigned or a property does not exist | Uninitialized variables, omitted function arguments, missing object keys, functions with no `return` | `"undefined"` |
| `null` | An intentional, explicit absence of a value | Explicitly set by code or returned from JSON/SQL `NULL` | `"object"` (a historic 1995 spec quirk) |

In backend APIs, distinguishing these matters: during a `PATCH` update, `{ "title": undefined }` (field omitted from JSON) means "leave the existing title untouched," whereas `{ "archivedAt": null }` means "explicitly clear this field to `NULL`."

Always use strict equality (`===` and `!==`), which checks both type and value without coercion. Loose equality (`==`) applies surprising implicit conversions (`"" == 0` is `true`, `null == undefined` is `true`). Two operators make handling `null`/`undefined` ergonomic without losing precision:

- **Optional chaining (`?.`)**: `user?.profile?.email` short-circuits to `undefined` if `user` or `profile` is `null` or `undefined`.
- **Nullish coalescing (`??`)**: `port ?? 3000` falls back to `3000` **only** when `port` is `null` or `undefined`. Unlike logical OR (`||`), `??` does not accidentally overwrite valid falsy values like `0`, `""`, or `false`.

### Structural Typing vs. Nominal Typing

In Java, C#, and C++, type compatibility is **nominal** (name-based): a class `PostgresRepo` satisfies `DocumentRepository` only if it explicitly declares `implements DocumentRepository`.

TypeScript uses **structural typing** (shape-based, often called compile-time duck typing): a value satisfies a type if it has at least the required properties and methods with compatible types, regardless of what the class or object is named.

- **File:** `structural-typing-example.ts` (**Create** — standalone illustrative TypeScript excerpt)
- **Architectural layer:** Domain / service contract boundary
- **Responsibility:** Demonstrate how a class and an inline object literal satisfy an interface purely by shape, without an explicit `implements` declaration
- **Dependencies / imports:** None (pure TypeScript)

```ts
interface Logger {
  info(message: string): void;
}

class ConsoleLogger {
  // Notice: no "implements Logger" clause required!
  info(message: string): void {
    console.log(message);
  }
  debug(message: string): void {
    console.debug(message);
  }
}

function boot(logger: Logger): void {
  logger.info('Server starting');
}

// Valid because ConsoleLogger has a matching info(message: string): void method
boot(new ConsoleLogger());

// Also valid: an inline object literal with the matching shape
boot({ info: (msg) => console.log(`[inline] ${msg}`) });
```

**How it works and why it matters:** TypeScript compares the member list of `ConsoleLogger` against `Logger` and sees `info(message: string): void` on both. Extra members like `debug` are permitted on class instances and variables because subtypes can carry additional capabilities. Structural typing makes test doubles dramatically lighter than in nominal languages because unit tests can pass inline object literals instead of subclassing production classes.

**Invariants and trade-offs:** Because compatibility depends strictly on shape, two distinct `string` aliases such as `type WorkspaceId = string` and `type DocumentId = string` are completely interchangeable unless wrapped or branded. Furthermore, TypeScript applies **excess property checking** specifically to *fresh* object literals passed directly to a typed parameter, catching property-name typos like `{ titl: 'Spec' }` at compile time. You can verify this behavior locally by running `npx tsc --noEmit structural-typing-example.ts`.

::::exercise{id="ex-m02-structural-excess-props" type="predict-output" title="Predict TypeScript Structural vs. Excess Property Checking"}
Consider the following TypeScript snippet under `"strict": true`:

```ts
// Exercise snippet (conceptual TypeScript check)
interface Readable {
  read(): string;
}

class FileBuffer {
  read(): string {
    return 'ok';
  }
  close(): void {}
}

function consume(source: Readable): string {
  return source.read();
}

const inlineObj = { read: () => 'ok', close: () => {} };

consume(new FileBuffer());                           // Call A
consume(inlineObj);                                  // Call B
consume({ read: () => 'ok', close: () => {} });      // Call C
```

Predict which of **Call A**, **Call B**, and **Call C** compile cleanly and which fail type-checking. Explain *why* TypeScript treats Call B and Call C differently even though their runtime values have the exact same shape.

:::hint{title="Check structural compatibility first"}
All three arguments possess `read(): string`. Under pure structural subtyping, extra properties (`close`) do not violate the `Readable` contract.
:::

:::hint{title="Remember excess property checking on fresh object literals"}
TypeScript triggers an extra check *only* when an object literal is written directly in a typed position (not first assigned to an intermediate variable). That heuristic exists to catch typos in configuration objects and DTOs.
:::

:::solution
- **Call A (`new FileBuffer()`)**: **Compiles.** `FileBuffer` is a class instance whose shape includes `read(): string`. Structural typing does not require `implements Readable`.
- **Call B (`inlineObj`)**: **Compiles.** Once assigned to `const inlineObj`, the literal is no longer "fresh"; TypeScript checks only structural compatibility (`Readable` is a subset of `typeof inlineObj`).
- **Call C (`{ read: () => 'ok', close: () => {} }`)**: **Compile error (`TS2353`)!** Object literal may only specify known properties, and `'close'` does not exist in type `'Readable'`.

**Why this design trade-off exists:** Passing an unexpected key directly inside an inline literal (for example, `createServer({ timout: 5000 })` instead of `timeout`) is almost always a typo. Rejecting fresh excess properties catches that class of bugs without breaking structural polymorphism for variables and class instances.

**Verification:** Paste the snippet into a `.ts` file and run `npx tsc --noEmit` to observe `TS2353` on Call C alone.
:::
::::

### Union Types, Discriminated Unions, and Narrowing

Instead of modeling every variation with class inheritance hierarchies, idiomatic TypeScript uses **union types** (`A | B`) and **discriminated unions** (tagged unions, similar to Rust `enum` or algebraic data types).

- **File:** `discriminated-union-example.ts` (**Create** — standalone illustrative TypeScript excerpt)
- **Architectural layer:** Domain result / error modeling
- **Responsibility:** Model mutually exclusive success and failure shapes with a literal discriminant property (`ok`) so control-flow analysis narrows fields safely
- **Dependencies / imports:** None

```ts
type DocumentParseResult =
  | { ok: true; text: string; pageCount: number }
  | { ok: false; code: 'CORRUPT_PDF' | 'TOO_LARGE'; reason: string };

function summarize(result: DocumentParseResult): string {
  if (result.ok) {
    // TypeScript narrows `result` here to the `{ ok: true; ... }` branch
    return `Extracted ${result.pageCount} pages (${result.text.length} chars)`;
  }
  // TypeScript narrows `result` here to the `{ ok: false; ... }` branch
  return `Failed with ${result.code}: ${result.reason}`;
}
```

**How it works and invariants:** Every member of `DocumentParseResult` carries the literal discriminant `ok: true` or `ok: false`. When `if (result.ok)` executes, TypeScript's control-flow analyzer eliminates the impossible branch, making `result.pageCount` and `result.text` safe inside the `if` and `result.code` / `result.reason` safe after it. Accessing `result.pageCount` before checking `result.ok` is a compile-time error. Combine discriminated unions with the `never` type in a `default` branch so that adding a new variant in the future causes a compile error everywhere it was forgotten.

::::exercise{id="ex-m02-exhaustive-union" type="your-turn" title="Enforce Compile-Time Exhaustiveness with never"}
**Target file:** `storage-error.ts` (standalone TypeScript exercise)

Write `toHttpStatus(err: StorageError): number` that maps every variant of `StorageError` to the right HTTP status code (`404`, `413`, `504`) and uses a `never` exhaustiveness check so that adding a fourth variant `{ kind: 'FORBIDDEN'; actorId: string }` later immediately fails compilation.

**Constraints:**
- Use `switch (err.kind)` — do not use `as` type assertions.
- Include a `default` branch assigning `err` to `const exhaustive: never = err;` and throwing an error if reached at runtime.

```ts
// Exercise starter (storage-error.ts)
export type StorageError =
  | { kind: 'NOT_FOUND'; key: string }
  | { kind: 'QUOTA_EXCEEDED'; limit: number }
  | { kind: 'TIMEOUT'; ms: number };

export function toHttpStatus(err: StorageError): number {
  // Implement exhaustive switch mapping
}
```

:::hint{title="Match each discriminant literal"}
Check `case 'NOT_FOUND': return 404;`, `case 'QUOTA_EXCEEDED': return 413;` (Payload Too Large), and `case 'TIMEOUT': return 504;` (Gateway Timeout).
:::

:::hint{title="How the never guard fails compilation"}
If every union variant is handled in a `case` branch, TypeScript narrows `err` in `default` to `never`. Assigning `const exhaustive: never = err;` compiles only when no unhandled variant remains; if a fourth variant is added later, `err` in `default` has that new type, which is not assignable to `never`.
:::

:::solution
```ts
export type StorageError =
  | { kind: 'NOT_FOUND'; key: string }
  | { kind: 'QUOTA_EXCEEDED'; limit: number }
  | { kind: 'TIMEOUT'; ms: number };

export function toHttpStatus(err: StorageError): number {
  switch (err.kind) {
    case 'NOT_FOUND':
      return 404;
    case 'QUOTA_EXCEEDED':
      return 413;
    case 'TIMEOUT':
      return 504;
    default: {
      const exhaustive: never = err;
      throw new Error(`Unhandled storage error: ${JSON.stringify(exhaustive)}`);
    }
  }
}
```

**Why this works:** TypeScript's control-flow narrowing eliminates `'NOT_FOUND'`, `'QUOTA_EXCEEDED'`, and `'TIMEOUT'` one by one. At `default`, the remaining type is `never`, so `const exhaustive: never = err` succeeds. If another engineer later appends `| { kind: 'FORBIDDEN'; actorId: string }` to `StorageError` without updating `toHttpStatus`, `tsc` immediately fails with `Type '{ kind: "FORBIDDEN"; actorId: string; }' is not assignable to type 'never'`. Throwing inside `default` also guards the runtime in case malformed untrusted data ever bypasses TypeScript.

**Verification:** Temporarily add `| { kind: 'FORBIDDEN'; actorId: string }` to `StorageError` and run `npx tsc --noEmit storage-error.ts` to confirm the compiler catches the missing case.
:::
::::

### `unknown` vs. `any`

TypeScript provides two top types, and choosing the wrong one destroys type safety:

- **`any` disables the type checker completely.** Any property access or function call on an `any` value compiles silently, and `any` propagates virally through return types. Avoid `any` in application code.
- **`unknown` is the type-safe top type.** You can assign any runtime value to `unknown`, but TypeScript forbids calling methods or reading properties on it until you narrow its type at runtime.

- **File:** `unknown-narrowing-example.ts` (**Create** — standalone illustrative TypeScript excerpt)
- **Architectural layer:** Boundary input parser
- **Responsibility:** Safely validate untrusted `unknown` data before accessing nested properties
- **Dependencies / imports:** None

```ts
function extractTitle(payload: unknown): string {
  if (
    typeof payload === 'object' &&
    payload !== null &&
    'title' in payload &&
    typeof payload.title === 'string'
  ) {
    return payload.title.trim();
  }
  throw new Error('Invalid payload: expected object with string title');
}
```

**How it works and failure behavior:** Because `typeof null === 'object'` is a historical JavaScript quirk, checking `payload !== null` is mandatory before using the `'title' in payload` operator (which throws a `TypeError` on primitives or `null`). Only after all four runtime guards pass does TypeScript narrow `payload.title` to `string`. On malformed input, the function fails fast at the boundary with a clear error instead of returning `undefined` or crashing downstream.

### Prototypes, Classes, Closures, and `this` Binding

Under the hood, JavaScript objects do not copy methods onto every instance. Every object has an internal `[[Prototype]]` link pointing to another object. When you access `doc.toSummary()`, V8 checks `doc` first, then walks the prototype chain until it finds the method or hits `null`. The `class` syntax introduced in ES2015 is clean, standardized syntax over this prototype mechanism: methods defined inside a `class` live on `ClassName.prototype`.

Closures work lexically: an inner function retains a live reference to the variables in the outer scope where it was **defined**, even after the outer function has returned. Backend engineers use closures constantly for middleware factories, rate limiters, and encapsulating private state.

By contrast, `this` in a regular `function` or class method is determined dynamically by **how the function is called**, not where it was defined:

- **Method call (`obj.fn()`):** `this` is `obj`.
- **Bare function call (`const f = obj.fn; f()`):** In strict mode (which ES modules and classes always enable), `this` is `undefined`.
- **Arrow functions (`() => {}`):** Arrow functions do **not** have their own `this`; they capture `this` lexically from the enclosing scope, just like any closed-over variable.

- **File:** `document-counter-example.mjs` (**Create** — standalone illustrative JavaScript excerpt)
- **Architectural layer:** Stateful in-memory utility class
- **Responsibility:** Contrast shared prototype methods against per-instance arrow class fields
- **Dependencies / imports:** None

```js
class DocumentCounter {
  constructor(prefix) {
    this.prefix = prefix;
    this.count = 0;
  }

  incrementMethod() {
    this.count += 1;
    return `${this.prefix}:${this.count}`;
  }

  // Arrow class field binds `this` to the instance upon construction
  incrementBound = () => {
    this.count += 1;
    return `${this.prefix}:${this.count}`;
  };
}
```

**Engineering trade-off:** `incrementMethod` lives once on `DocumentCounter.prototype` and is shared across every instance (lower memory footprint and easy to spy on or mock on the prototype), whereas `incrementBound` allocates a fresh closure per constructed instance (`Object.hasOwn(counter, 'incrementBound') === true`, while `Object.hasOwn(counter, 'incrementMethod') === false`). When passing prototype methods as callbacks, prefer wrapping them (`() => counter.incrementMethod()`) or binding once (`counter.incrementMethod.bind(counter)`).

## Strict `tsconfig.json` and Type Erasure Mechanics

A permissive TypeScript configuration hides half the bugs TypeScript exists to prevent. For modern Node.js backend engineering (and throughout our DocuFlow project), always enable strict mode.

- **File:** `tsconfig.json` (**Create** — baseline Node.js ESM TypeScript configuration excerpt)
- **Architectural layer:** Build and compiler toolchain
- **Responsibility:** Configure `tsc` for strict null safety, safe index access, independent file transpilation, and Node.js native ESM resolution
- **Dependencies / imports:** TypeScript (`tsc`)

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "isolatedModules": true,
    "outDir": "./dist",
    "rootDir": "./src"
  }
}
```

**Why each strict flag matters:**

- **`strict: true`** enables a bundle of essential checks, including `noImplicitAny` (forbids untyped parameters silently becoming `any`), `strictNullChecks` (`string` cannot hold `null` or `undefined` unless explicitly typed `string | null`), and `strictBindCallApply`.
- **`noUncheckedIndexedAccess: true`** types array lookups `items[0]` and dictionary lookups `record[key]` as `T | undefined`, forcing you to check bounds before dereferencing—a major safety upgrade over default TypeScript where `items[999]` pretends to be `T`.
- **`isolatedModules: true`** ensures every file can be transpiled independently without whole-program type information, preventing subtle issues with type-only re-exports (`export type { Foo }`).

### Inspecting Type Erasure Directly

- **File:** `src/format-header.ts` (**Create** — illustrative TypeScript input before compilation)
- **Architectural layer:** Pure formatting helper
- **Responsibility:** Show how a TypeScript `interface` exists at compile time and disappears after `tsc` emit
- **Dependencies / imports:** None

```ts
export interface DocumentMeta {
  id: string;
  title: string;
}

export function formatHeader(doc: DocumentMeta): string {
  return `[${doc.id}] ${doc.title}`;
}
```

- **File:** `dist/format-header.js` (**Generated output** — JavaScript emitted by `tsc`)
- **Architectural layer:** Runtime executable artifact
- **Responsibility:** Demonstrate exact runtime JavaScript executed by V8 after type erasure
- **Dependencies / imports:** None

```js
export function formatHeader(doc) {
  return `[${doc.id}] ${doc.title}`;
}
```

**How this shapes backend design:** `DocumentMeta` emits zero bytes. Neither `instanceof DocumentMeta` nor reflection over `DocumentMeta` can exist at runtime. Whenever you need runtime validation (like checking an HTTP JSON body in [Serialization, Deserialization, DTOs, and Runtime Validation](/lesson/serialization-validation-dtos)) or runtime dependency injection tokens (in [Dependency Injection, Inversion of Control, and Providers](/lesson/di-ioc-providers)), you must use a **runtime value** such as a `class`, a `Symbol`, a string token, or a runtime schema validator.

## Guided Lab: Proving Closures, `this` Binding, and Runtime Validation

Rather than dumping a 70-line script all at once, let's build `js-ts-runtime-lab.mjs` incrementally in four focused stages, verifying each runtime guarantee as we add it. This script uses Node.js 24 built-ins only (zero npm packages) and runs via `node js-ts-runtime-lab.mjs`.

### Step 1: Observe Detached `this` Loss vs. `.bind()` vs. Arrow Fields

- **File:** `js-ts-runtime-lab.mjs` (**Create** — partial, Step 1 of 4)
- **Architectural layer:** Standalone Node.js ESM runtime experiment
- **Responsibility:** Prove how ES module strict mode turns a detached prototype method's `this` into `undefined`, while `.bind()` and arrow class fields preserve instance binding
- **Dependencies / imports:** Node.js 24 built-ins only (none required)

```js
// js-ts-runtime-lab.mjs (Step 1 of 4)

// 1. Demonstrating detached `this` vs bound method vs arrow field
class WorkspaceQuota {
  constructor(limitBytes) {
    this.limitBytes = limitBytes;
    this.usedBytes = 0;
  }

  recordUpload(bytes) {
    this.usedBytes += bytes;
    return `${this.usedBytes}/${this.limitBytes}`;
  }

  recordUploadArrow = (bytes) => {
    this.usedBytes += bytes;
    return `${this.usedBytes}/${this.limitBytes}`;
  };
}

const quota = new WorkspaceQuota(1024);
const detached = quota.recordUpload;

try {
  detached(100);
} catch (err) {
  console.log('1. Detached method error:', err.name, '-', err.message);
}

const bound = quota.recordUpload.bind(quota);
console.log('2. Bound method call:', bound(100));
const detachedArrow = quota.recordUploadArrow;
console.log('3. Detached arrow call:', detachedArrow(250));
```

**How it works:** Because `.mjs` files run as ES modules, JavaScript strict mode is automatically active. Assigning `const detached = quota.recordUpload` extracts the prototype function without its receiver object, so calling `detached(100)` binds `this` to `undefined` and throws `TypeError: Cannot read properties of undefined (reading 'usedBytes')` instead of silently mutating globals. Both `bind(quota)` and `recordUploadArrow` lock `this` to `quota`, accumulating `usedBytes` from `0` to `100` and then to `350`.

**Verify Step 1:** Run `node js-ts-runtime-lab.mjs` and confirm lines `1`–`3` print the `TypeError`, `100/1024`, and `350/1024`.

### Step 2: Encapsulate Private Counter State with Lexical Closures

Next, append a closure-based request-ID generator that maintains private monotonic sequence state without exposing `seq` as a mutable object property.

- **File:** `js-ts-runtime-lab.mjs` (**Modify** — append Step 2 of 4)
- **Architectural layer:** Standalone runtime experiment (state encapsulation)
- **Responsibility:** Demonstrate how an inner arrow function retains live access to `seq` and `prefix` after the factory function returns
- **Dependencies / imports:** None

```js
// 2. Demonstrating lexical closure encapsulating private counter state
function createRequestIdGenerator(prefix) {
  let seq = 0;
  return () => {
    seq += 1;
    return `${prefix}-${String(seq).padStart(4, '0')}`;
  };
}

const nextId = createRequestIdGenerator('req');
console.log('4. Closure IDs:', nextId(), nextId(), nextId());
```

**How it works and invariants:** Each invocation of `createRequestIdGenerator` allocates a fresh lexical environment containing its own `prefix` and `seq`. No external caller can overwrite `seq` directly—the only mutation path is invoking the returned closure. Creating a second generator `createRequestIdGenerator('doc')` creates an entirely independent counter starting at `doc-0001`.

### Step 3: Compare Falsy `||` Defaults Against Nullish Coalescing `??`

Now append a configuration-parsing check showing why `||` silently corrupts legitimate falsy configuration values (`0` retries or `""` prefixes).

- **File:** `js-ts-runtime-lab.mjs` (**Modify** — append Step 3 of 4)
- **Architectural layer:** Standalone runtime experiment (configuration defaults)
- **Responsibility:** Contrast `||` (coerces `0`, `""`, `false`, `NaN`) against `??` (checks only `null` and `undefined`)
- **Dependencies / imports:** None

```js
// 3. Demonstrating `||` bug vs `??` correctness for 0 / empty string
const rawConfig = { maxRetries: 0, port: undefined, prefix: '' };
console.log('5. Buggy OR fallback for 0 retries:', rawConfig.maxRetries || 3);
console.log('6. Correct ?? fallback for 0 retries:', rawConfig.maxRetries ?? 3);
console.log('7. Correct ?? fallback for undefined port:', rawConfig.port ?? 3000);
```

**Why this engineering decision matters:** In production systems, operators explicitly set `MAX_RETRIES=0` to disable retries during an incident or `PORT=0` to request an ephemeral OS port in tests. Using `||` silently overrides `0` with `3`, creating an invisible config bug that passes code review easily. Always default optional configuration with `??`.

::::exercise{id="ex-m02-closure-this-bug" type="find-the-bug" title="Diagnose Detached this and Falsy Config Fallback Bugs"}
A teammate wrote a small quota helper for an HTTP upload route, but it fails in two subtle ways: (1) passing `tracker.consume` into a callback runner crashes at runtime, and (2) setting `{ maxUploads: 0 }` to lock down a read-only workspace still allows 5 uploads!

```js
// Exercise starter (buggy quota helper)
class UploadTracker {
  constructor(options = {}) {
    this.maxUploads = options.maxUploads || 5;
    this.count = 0;
  }

  consume() {
    if (this.count >= this.maxUploads) {
      throw new Error('Upload limit reached');
    }
    this.count += 1;
    return this.count;
  }
}

function runHook(callback) {
  return callback();
}

const tracker = new UploadTracker({ maxUploads: 0 });
console.log(runHook(tracker.consume)); // Expected: throws "Upload limit reached"
```

Identify **both** bugs, explain the exact runtime failure each causes, and rewrite the fix.

:::hint{title="Check the constructor default expression"}
What does `0 || 5` evaluate to in JavaScript? Which operator falls back *only* on `null` or `undefined`?
:::

:::hint{title="Check how runHook invokes callback"}
When `tracker.consume` is passed as an argument and invoked as `callback()`, what is `this` inside `consume()` in strict mode? How can the caller or class preserve `this`?
:::

:::solution
**Bug 1 (`||` overwrites `0`):** `options.maxUploads || 5` treats `0` as falsy and silently replaces the caller's read-only limit (`0`) with `5`. Fix it with nullish coalescing: `options.maxUploads ?? 5`.

**Bug 2 (Detached `this`):** Passing `tracker.consume` detaches the prototype method from `tracker`. Inside `runHook`, `callback()` executes with `this === undefined`, throwing `TypeError: Cannot read properties of undefined (reading 'count')` instead of enforcing the upload limit. Fix it at the call site with an arrow wrapper `() => tracker.consume()` (or `tracker.consume.bind(tracker)`), keeping `consume` on the prototype.

```js
class UploadTracker {
  constructor(options = {}) {
    this.maxUploads = options.maxUploads ?? 5;
    this.count = 0;
  }

  consume() {
    if (this.count >= this.maxUploads) {
      throw new Error('Upload limit reached');
    }
    this.count += 1;
    return this.count;
  }
}

function runHook(callback) {
  return callback();
}

const tracker = new UploadTracker({ maxUploads: 0 });
console.log(runHook(() => tracker.consume())); // Throws Error: Upload limit reached
```

**Trade-off:** Wrapping at the call site (`() => tracker.consume()`) preserves prototype method sharing and avoids allocating an arrow closure on every `UploadTracker` instance unless the method is routinely passed detached.

**Verification:** Run the fixed snippet in `node` and confirm it throws `Error: Upload limit reached` (not `TypeError`) when `maxUploads: 0`, and returns `1` when `maxUploads` is omitted.
:::
::::

### Step 4: Validate Untrusted JSON at the Post-Erasure Runtime Boundary

Finally, append a runtime boundary parser that guards against non-objects, arrays, missing keys, and non-string titles—doing the work TypeScript interfaces cannot do after compilation.

- **File:** `js-ts-runtime-lab.mjs` (**Modify** — append Step 4 of 4)
- **Architectural layer:** Standalone runtime experiment (HTTP/JSON boundary validation)
- **Responsibility:** Parse raw JSON and enforce runtime invariants before returning a clean domain object
- **Dependencies / imports:** None

```js
// 4. Demonstrating runtime validation (simulating post-erasure JSON boundary)
function parseCreateDocument(rawJson) {
  const data = JSON.parse(rawJson);
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new TypeError('Payload must be a JSON object');
  }
  if (typeof data.title !== 'string' || data.title.trim().length === 0) {
    throw new TypeError('Field "title" must be a non-empty string');
  }
  return { title: data.title.trim() };
}

console.log('8. Valid JSON:', parseCreateDocument('{"title":"  Architecture Spec  "}'));
try {
  parseCreateDocument('{"title": 42}');
} catch (err) {
  console.log('9. Rejected bad JSON:', err.message);
}
```

**How it works and why `Array.isArray(data)` is required:** In JavaScript, `typeof [] === 'object'`, so a JSON array like `["title"]` passes both `typeof data === 'object'` and `data !== null`. Explicitly rejecting arrays guarantees `data` is a plain JSON object before checking `data.title`. Trimming whitespace ensures `"   "` is rejected rather than saved as a blank document title.

**Verify the complete script:** Run `node js-ts-runtime-lab.mjs` and check all nine output lines:

```text
1. Detached method error: TypeError - Cannot read properties of undefined (reading 'usedBytes')
2. Bound method call: 100/1024
3. Detached arrow call: 350/1024
4. Closure IDs: req-0001 req-0002 req-0003
5. Buggy OR fallback for 0 retries: 3
6. Correct ?? fallback for 0 retries: 0
7. Correct ?? fallback for undefined port: 3000
8. Valid JSON: { title: 'Architecture Spec' }
9. Rejected bad JSON: Field "title" must be a non-empty string
```

::::complete-implementation{id="impl-m02-js-ts-runtime-lab" file="js-ts-runtime-lab.mjs" title="Complete js-ts-runtime-lab.mjs"}
Compare your incrementally assembled script against this complete reference implementation.

```js
// js-ts-runtime-lab.mjs

// 1. Demonstrating detached `this` vs bound method vs arrow field
class WorkspaceQuota {
  constructor(limitBytes) {
    this.limitBytes = limitBytes;
    this.usedBytes = 0;
  }

  recordUpload(bytes) {
    this.usedBytes += bytes;
    return `${this.usedBytes}/${this.limitBytes}`;
  }

  recordUploadArrow = (bytes) => {
    this.usedBytes += bytes;
    return `${this.usedBytes}/${this.limitBytes}`;
  };
}

const quota = new WorkspaceQuota(1024);
const detached = quota.recordUpload;

try {
  detached(100);
} catch (err) {
  console.log('1. Detached method error:', err.name, '-', err.message);
}

const bound = quota.recordUpload.bind(quota);
console.log('2. Bound method call:', bound(100));
const detachedArrow = quota.recordUploadArrow;
console.log('3. Detached arrow call:', detachedArrow(250));

// 2. Demonstrating lexical closure encapsulating private counter state
function createRequestIdGenerator(prefix) {
  let seq = 0;
  return () => {
    seq += 1;
    return `${prefix}-${String(seq).padStart(4, '0')}`;
  };
}

const nextId = createRequestIdGenerator('req');
console.log('4. Closure IDs:', nextId(), nextId(), nextId());

// 3. Demonstrating `||` bug vs `??` correctness for 0 / empty string
const rawConfig = { maxRetries: 0, port: undefined, prefix: '' };
console.log('5. Buggy OR fallback for 0 retries:', rawConfig.maxRetries || 3);
console.log('6. Correct ?? fallback for 0 retries:', rawConfig.maxRetries ?? 3);
console.log('7. Correct ?? fallback for undefined port:', rawConfig.port ?? 3000);

// 4. Demonstrating runtime validation (simulating post-erasure JSON boundary)
function parseCreateDocument(rawJson) {
  const data = JSON.parse(rawJson);
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new TypeError('Payload must be a JSON object');
  }
  if (typeof data.title !== 'string' || data.title.trim().length === 0) {
    throw new TypeError('Field "title" must be a non-empty string');
  }
  return { title: data.title.trim() };
}

console.log('8. Valid JSON:', parseCreateDocument('{"title":"  Architecture Spec  "}'));
try {
  parseCreateDocument('{"title": 42}');
} catch (err) {
  console.log('9. Rejected bad JSON:', err.message);
}
```
::::

## Common Mistakes and Production Failure Scenarios

1. **Using type assertions (`as MyType`) instead of runtime checks.** Writing `const cfg = JSON.parse(raw) as AppConfig` silences the compiler without inspecting a single property. Reserve `as` for narrow situations where you already proved the invariant with runtime checks, and never use double casts like `value as unknown as Target` in production code.
2. **Mutating shared objects or arrays unintentionally.** Because objects are passed by reference, sorting an array with `docs.sort(...)` mutates the caller's array in place. Modern Node.js 24 provides non-mutating equivalents: `docs.toSorted(...)`, `docs.toReversed(...)`, and shallow copies via spread (`{ ...doc, status: 'QUEUED' }`).
3. **Iterating object keys carelessly with `for...in`.** `for...in` walks inherited prototype properties too. Use `Object.entries(obj)`, `Object.keys(obj)`, or a `Map` when storing dynamic key-value pairs (a `Map` also avoids prototype-key collisions like `"constructor"` or `"__proto__"`).
4. **Assuming `JSON.stringify` preserves `undefined`, `BigInt`, or `Date`.** `JSON.stringify` silently strips properties whose value is `undefined`, throws a `TypeError` on `BigInt`, and converts `Date` instances into ISO-8601 strings.
5. **Using `enum` when a string literal union suffices.** TypeScript `enum` emits extra runtime lookup objects and behaves differently from standard JavaScript. Prefer `const STATUSES = ['PENDING_UPLOAD', 'QUEUED', 'INDEXED'] as const; type Status = (typeof STATUSES)[number];` so you get both a runtime array for validation and a compile-time union type with zero magic.

## Independent Exploration Prompts

- **Closure isolation check:** In `js-ts-runtime-lab.mjs`, create a second generator `const nextDocId = createRequestIdGenerator('doc')` and verify it starts at `doc-0001` without disturbing `nextId()`.
- **Prototype inspection:** In a Node.js REPL, evaluate `Object.getPrototypeOf(quota) === WorkspaceQuota.prototype`, `Object.hasOwn(quota, 'recordUpload')`, and `Object.hasOwn(quota, 'recordUploadArrow')` to see firsthand where prototype methods versus arrow class fields live in memory.

## References and Further Reading

- [TypeScript Handbook](https://www.typescriptlang.org/docs/) — Official reference covering narrowing, structural typing, generics, and compiler configuration.
- [MDN JavaScript Guide](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide) — Comprehensive guide to closures, prototypes, equality semantics, and modern ECMAScript features.
- [TypeScript TSConfig Reference](https://www.typescriptlang.org/tsconfig/) — Detailed documentation for every compiler flag, including strict mode and `nodenext`.
