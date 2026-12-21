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

Structural typing makes testing and decoupling dramatically lighter than in nominal languages because test doubles do not need heavyweight inheritance hierarchies. However, structural typing also creates an important caveat: two distinct domain identifiers that are both `string` (such as `WorkspaceId` and `DocumentId`) are interchangeable unless you wrap them or use branded types. Furthermore, TypeScript applies **excess property checking** specifically to fresh object literals passed directly to a typed parameter, catching typos like `{ titl: 'Spec' }`.

### Union Types, Discriminated Unions, and Narrowing

Instead of modeling every variation with class inheritance hierarchies, idiomatic TypeScript uses **union types** (`A | B`) and **discriminated unions** (tagged unions, similar to Rust `enum` or algebraic data types).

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

TypeScript's control-flow analysis tracks `if`, `switch`, `typeof`, `instanceof`, `in`, and custom type guards to **narrow** union types automatically. Combine this with the `never` type to enforce exhaustiveness at compile time: if someone adds a new error code to the union later, an unhandled `switch` branch fails to compile.

### `unknown` vs. `any`

TypeScript provides two top types, and choosing the wrong one destroys type safety:

- **`any` disables the type checker completely.** Any property access or function call on an `any` value compiles silently, and `any` propagates virally through return types. Avoid `any` in application code.
- **`unknown` is the type-safe top type.** You can assign any runtime value to `unknown`, but TypeScript forbids calling methods or reading properties on it until you narrow its type at runtime.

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

### Prototypes, Classes, Closures, and `this` Binding

Under the hood, JavaScript objects do not copy methods onto every instance. Every object has an internal `[[Prototype]]` link pointing to another object. When you access `doc.toSummary()`, V8 checks `doc` first, then walks the prototype chain until it finds the method or hits `null`. The `class` syntax introduced in ES2015 is clean, standardized syntax over this prototype mechanism: methods defined inside a `class` live on `ClassName.prototype`.

Closures work lexically: an inner function retains a live reference to the variables in the outer scope where it was **defined**, even after the outer function has returned. Backend engineers use closures constantly for middleware factories, rate limiters, and encapsulating private state.

By contrast, `this` in a regular `function` or class method is determined dynamically by **how the function is called**, not where it was defined:

- **Method call (`obj.fn()`):** `this` is `obj`.
- **Bare function call (`const f = obj.fn; f()`):** In strict mode (which ES modules and classes always enable), `this` is `undefined`.
- **Arrow functions (`() => {}`):** Arrow functions do **not** have their own `this`; they capture `this` lexically from the enclosing scope, just like any closed-over variable.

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

Trade-off: regular prototype methods are shared across all instances (lower memory footprint and easier to mock on prototypes), while arrow fields allocate one closure per instance. Pass prototype methods safely by wrapping them (`() => counter.incrementMethod()`) or binding once (`counter.incrementMethod.bind(counter)`).

## Strict `tsconfig.json` and Type Erasure Mechanics

A permissive TypeScript configuration hides half the bugs TypeScript exists to prevent. For modern Node.js backend engineering (and throughout our DocuFlow project), always enable strict mode:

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

What the key strict flags actually enforce:

- **`strict: true`** enables a bundle of essential checks, including `noImplicitAny` (forbids untyped parameters silently becoming `any`), `strictNullChecks` (`string` cannot hold `null` or `undefined` unless explicitly typed `string | null`), and `strictBindCallApply`.
- **`noUncheckedIndexedAccess: true`** types array lookups `items[0]` and dictionary lookups `record[key]` as `T | undefined`, forcing you to check bounds before dereferencing—a huge win over default TypeScript where `items[999]` pretends to be `T`.
- **`isolatedModules: true`** ensures every file can be transpiled independently without whole-program type information, preventing subtle issues with type-only re-exports (`export type { Foo }`).

### Inspecting Type Erasure Directly

Consider this TypeScript file:

```ts
export interface DocumentMeta {
  id: string;
  title: string;
}

export function formatHeader(doc: DocumentMeta): string {
  return `[${doc.id}] ${doc.title}`;
}
```

After `tsc` compiles it to JavaScript, the output is:

```js
export function formatHeader(doc) {
  return `[${doc.id}] ${doc.title}`;
}
```

`DocumentMeta` is completely gone. Neither `instanceof DocumentMeta` nor reflection over `DocumentMeta` can exist at runtime. Whenever you need runtime validation (like checking an HTTP JSON body in [Serialization, Deserialization, DTOs, and Runtime Validation](/lesson/serialization-validation-dtos)) or runtime dependency injection tokens (in [Dependency Injection, Inversion of Control, and Providers](/lesson/di-ioc-providers)), you must use a **runtime value** such as a `class`, a `symbol`, a string token, or a schema validator.

## Executable Experiment: Proving Closures, `this` Binding, and Runtime Validation

Let's run a self-contained Node.js script that demonstrates detached `this` loss, lexical closure state, `??` vs `||`, and runtime boundary validation on untrusted JSON.

- **Filename:** `js-ts-runtime-lab.mjs`
- **Dependencies:** Node.js 24 built-ins only (zero npm packages)
- **Command:** `node js-ts-runtime-lab.mjs`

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

**Expected output:**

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

Look closely at line 1 and line 5 of the output:
- In line 1, ES modules (`.mjs`) run in strict mode automatically, so invoking `detached(100)` sets `this` to `undefined` rather than silently corrupting the global object.
- In line 5, using `||` to default `maxRetries` silently ignores an operator's explicit configuration of `0` retries. Always use `??` for defaults.

## Common Mistakes and Production Failure Scenarios

1. **Using type assertions (`as MyType`) instead of runtime checks.** Writing `const cfg = JSON.parse(raw) as AppConfig` silences the compiler without inspecting a single property. Reserve `as` for narrow situations where you already proved the invariant with runtime checks, and never use double casts like `value as unknown as Target` in production code.
2. **Mutating shared objects or arrays unintentionally.** Because objects are passed by reference, sorting an array with `docs.sort(...)` mutates the caller's array in place. Modern Node.js 24 provides non-mutating equivalents: `docs.toSorted(...)`, `docs.toReversed(...)`, and shallow copies via spread (`{ ...doc, status: 'QUEUED' }`).
3. **Iterating object keys carelessly with `for...in`.** `for...in` walks inherited prototype properties too. Use `Object.entries(obj)`, `Object.keys(obj)`, or a `Map` when storing dynamic key-value pairs (a `Map` also avoids prototype-key collisions like `"constructor"` or `"__proto__"`).
4. **Assuming `JSON.stringify` preserves `undefined`, `BigInt`, or `Date`.** `JSON.stringify` silently strips properties whose value is `undefined`, throws a `TypeError` on `BigInt`, and converts `Date` instances into ISO-8601 strings.
5. **Using `enum` when a string literal union suffices.** TypeScript `enum` emits extra runtime lookup objects and behaves differently from standard JavaScript. Prefer `const STATUSES = ['PENDING_UPLOAD', 'QUEUED', 'INDEXED'] as const; type Status = (typeof STATUSES)[number];` so you get both a runtime array for validation and a compile-time union type with zero magic.

## Exercises and Knowledge Checks

1. **Structural compatibility check:** Suppose `interface Readable { read(): string }` and `class FileBuffer { read() { return 'ok'; } close() {} }`. Without writing `implements Readable`, can you pass `new FileBuffer()` to a function expecting `Readable`? What happens if you instead pass `{ read: () => 'ok', close: () => {} }` directly as an inline object literal? Explain why TypeScript treats the two cases differently.
2. **Closure isolation:** In `js-ts-runtime-lab.mjs`, create a second generator `const nextDocId = createRequestIdGenerator('doc')`. Verify that calling `nextDocId()` starts at `doc-0001` without affecting `nextId()`'s sequence. Explain why each call to `createRequestIdGenerator` produces independent state.
3. **Discriminated union exhaustiveness:** Write a TypeScript type `type StorageError = { kind: 'NOT_FOUND'; key: string } | { kind: 'QUOTA_EXCEEDED'; limit: number } | { kind: 'TIMEOUT'; ms: number }` and a function `toHttpStatus(err: StorageError): number` using `switch (err.kind)` with a `default: const exhaustive: never = err; return exhaustive;` guard. Verify mentally (or with `tsc`) what happens if you add a fourth variant `{ kind: 'FORBIDDEN' }` without updating the `switch`.
4. **Prototype inspection:** Run `Object.getPrototypeOf(quota) === WorkspaceQuota.prototype` and `Object.hasOwn(quota, 'recordUpload')` versus `Object.hasOwn(quota, 'recordUploadArrow')` in Node.js. Explain why one is `false` and the other is `true`.

## References and Further Reading

- [TypeScript Handbook](https://www.typescriptlang.org/docs/) — Official reference covering narrowing, structural typing, generics, and compiler configuration.
- [MDN JavaScript Guide](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide) — Comprehensive guide to closures, prototypes, equality semantics, and modern ECMAScript features.
- [TypeScript TSConfig Reference](https://www.typescriptlang.org/tsconfig/) — Detailed documentation for every compiler flag, including strict mode and `nodenext`.
