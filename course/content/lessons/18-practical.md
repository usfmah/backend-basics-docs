## What We Are Building in This Lesson & Why

**Where We Left Off:** In [Lesson 16](/lesson/16-practical), you locked down DocuFlow with timing-safe login (`POST /api/v1/auth/login`), dual JWT + API key authentication (`AuthGuard`), and workspace RBAC (`WorkspaceRbacGuard`).

Back in Lessons 12 and 14, we validated inputs by hand (`if (!body.title)` and `Number(limitRaw)`). That works for one endpoint, but once an API has 20 endpoints, hand-writing `if (typeof ...)` everywhere gets repetitive and easy to mess up.

In [Lesson 17 — Concepts](/lesson/17-concepts), Sriniously showed why **validation and transformation** belong together right at the front door of your API—cleaning messy strings, casting query params to numbers, blocking unknown fields, and returning all field errors in one clear `400 Bad Request`. Today, we will upgrade DocuFlow with NestJS's **`ValidationPipe`**, **`class-validator`**, and **`class-transformer`**!

> [!IMPORTANT]
> **Stay on Schedule:** Keep using DocuFlow's in-memory `DocumentsStore` and `DocumentSerializer` from Lesson 14. Do **not** add PostgreSQL or TypeORM yet ([Lesson 24](/lesson/24-practical)).

---

## Plain-English Primer: DTO Classes, `ValidationPipe`, `class-transformer` & `class-validator`

Before writing code, here is how these pieces fit together in NestJS:

1. **Why a `class` instead of a TypeScript `interface`?** TypeScript `interface`s disappear when your code compiles to JavaScript. A `class` still exists at runtime, so decorators like `@IsString()` or `@Min(1)` can attach real validation rules to it.
2. **`class-transformer` (`@Transform`, `@Type`):** Runs *first*. It turns a plain incoming JSON object (or string query params like `{ page: "2" }`) into a real instance of your DTO class, trimming whitespace, lowercasing emails, and casting `"2"` -> `2`.
3. **`class-validator` (`@IsString`, `@IsInt`, `@ValidateIf`):** Runs *second*. It checks every rule on that DTO instance. If anything fails, it collects **all** failing fields and immediately stops the request with `400 Bad Request`—your controller method never runs with bad data.
4. **`ValidationPipe` + Pipeline Order:** You turn this on once globally in `src/main.ts`. Even better: NestJS always runs **Guards** (`AuthGuard`, `WorkspaceRbacGuard`) *before* **Pipes** (`ValidationPipe`), so unauthenticated requests still get `401` before validation even runs!

> [!TIP]
> **Read the Official Docs (5 minutes):** Skim [NestJS Validation](https://docs.nestjs.com/techniques/validation) and [NestJS Pipes](https://docs.nestjs.com/pipes) to see how `ValidationPipe` wires `class-transformer` and `class-validator` together automatically.

---

## Requirements & Expected Behavior

1. **Global `ValidationPipe` (`src/main.ts`):**
   - Configured with `whitelist: true`, `forbidNonWhitelisted: true` (blocks unknown/attacker fields!), `transform: true`, and `stopAtFirstError: false` (returns *every* field error at once).
   - Formats failures as `{ statusCode: 400, error: "Bad Request", code: "VALIDATION_FAILED", message: "Input validation failed.", errors: [{ field, constraints }] }`.
2. **`CreateDocumentDto` (`POST /documents`):**
   - `title`: trimmed string with ASCII control characters stripped, required, `3–160` characters.
   - `mimeType`: trimmed + lowercased string matching DocuFlow's allowed MIME types (`application/pdf`, `text/plain`, `text/csv`, `application/json`, `application/vnd.openxmlformats-officedocument.wordprocessingml.document`).
   - `sizeBytes`: optional positive integer (`1` to `104_857_600` = 100 MB max).
   - `tags`: optional array of up to `10` trimmed, lowercased, deduplicated strings (`^[a-z0-9-]+$`, `1–32` chars each).
   - `confidential`: optional boolean (defaults to `false`).
   - `retentionDays`: **conditionally required** integer (`1–3650`) *only* when `confidential === true`.
3. **`ListDocumentsQueryDto` (`GET /documents`):**
   - Casts string query params `page` (default `1`, int `1–500`) and `limit` (default `20`, int `1–100`) to numbers, and validates optional `status`.
4. **`LoginDto` (`POST /api/v1/auth/login`):**
   - Trims + lowercases `email`, validates email syntax (`@IsEmail()`), and requires `password` string of length `>= 8`.

---

## Step-by-Step Implementation Guidance

### Step 1 — Install `class-validator` and `class-transformer`

```bash
npm install class-validator class-transformer
```

### Step 2 — Build `CreateDocumentDto` (Lead by Example)

Create `src/documents/dto/create-document.dto.ts`. Let's walk through all 5 kinds of rules—sanitization, syntactic, semantic, array-element, and conditional—in one clear class:

```typescript
// src/documents/dto/create-document.dto.ts
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';

const ALLOWED_MIME_TYPES = [
  'application/pdf',
  'text/plain',
  'text/csv',
  'application/json',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
] as const;

const stripControlChars = (val: string) => val.replace(/[\x00-\x1F\x7F]/g, '').trim();

export class CreateDocumentDto {
  // 1. Sanitize first, then check type & length
  @Transform(({ value }) => (typeof value === 'string' ? stripControlChars(value) : value))
  @IsString()
  @Length(3, 160)
  title!: string;

  // 2. Normalize case, then enforce allowlist
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsString()
  @IsIn(ALLOWED_MIME_TYPES, {
    message: `mimeType must be one of: ${ALLOWED_MIME_TYPES.join(', ')}`,
  })
  mimeType!: string;

  // 3. Optional integer with a 100 MB semantic upper bound
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(104_857_600)
  sizeBytes?: number;

  // 4. Trim, lowercase, deduplicate, and validate EVERY element ({ each: true })
  @IsOptional()
  @Transform(({ value }) =>
    Array.isArray(value)
      ? Array.from(
          new Set(
            value.map((item) => (typeof item === 'string' ? item.trim().toLowerCase() : item)),
          ),
        )
      : value,
  )
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @Length(1, 32, { each: true })
  @Matches(/^[a-z0-9-]+$/, { each: true, message: 'each tag must be lowercase alphanumeric/hyphens' })
  tags?: string[];

  @IsOptional()
  @IsBoolean()
  confidential?: boolean = false;

  // 5. Conditional rule: required ONLY when confidential === true
  @ValidateIf((dto: CreateDocumentDto) => dto.confidential === true)
  @IsInt()
  @Min(1)
  @Max(3650)
  retentionDays?: number;
}
```

### Step 3 — Now Your Turn: Turn On the Global `ValidationPipe`

In `src/main.ts`, register `app.useGlobalPipes(new ValidationPipe({ ... }))` with:
- `whitelist: true` and `forbidNonWhitelisted: true` (rejects unexpected keys like `"status": "INDEXED"` with `400`).
- `transform: true` (auto-converts plain payloads into your DTO classes).
- `stopAtFirstError: false` (reports all failing fields at once).
- A custom `exceptionFactory` that maps `validationErrors` into `{ field: err.property, constraints: Object.values(err.constraints ?? {}) }` and returns a `BadRequestException` with `code: 'VALIDATION_FAILED'`.

### Step 4 — Now Your Turn: Create `ListDocumentsQueryDto` and `LoginDto`

1. Create `src/documents/dto/list-documents-query.dto.ts`:
   - Add `page = 1` (`@IsOptional()`, `@Type(() => Number)`, `@IsInt()`, `@Min(1)`, `@Max(500)`).
   - Add `limit = 20` (`@IsOptional()`, `@Type(() => Number)`, `@IsInt()`, `@Min(1)`, `@Max(100)`).
   - Add `status?: DocumentStatus` (`@IsOptional()`, `@IsIn([...])`).
   - *Remember:* `@Type(() => Number)` is what turns `?page=2` from the string `"2"` into the number `2` before `@IsInt()` checks it!
2. Create `src/auth/dto/login.dto.ts`:
   - `email`: `@Transform` (trim + lowercase) + `@IsEmail()`.
   - `password`: `@IsString()` + `@MinLength(8)`.

### Step 5 — Now Your Turn: Plug DTOs into Your Controllers

1. In `DocumentsController`, switch `@Body()` to `dto: CreateDocumentDto` and `@Query()` to `query: ListDocumentsQueryDto` (converting `page` + `limit` into `offset = (query.page - 1) * query.limit`). Delete your old manual `typeof` and `Number(...)` parsing code!
2. In `AuthController`, switch `@Body()` to `dto: LoginDto`.

---

## Exercises & Independent Challenges

### Exercise 1 — Validate Path Parameters Too (`WorkspaceParamsDto`)
Validate **every** input source—not just bodies and queries! Create a `WorkspaceParamsDto` with `@Matches(/^[a-z0-9-]{3,32}$/)` on `workspaceId` and apply `@Param() params: WorkspaceParamsDto` to your document routes so malformed workspace IDs fail fast with `400 Bad Request`.

### Exercise 2 — Cross-Field Date Range Validation
Add optional `createdAfter` and `createdBefore` query parameters (`@IsISO8601()`) to `ListDocumentsQueryDto`, and add a check (or custom `class-validator` constraint) ensuring that when both are provided, `createdAfter` is strictly earlier than `createdBefore`.

---

## Testing & Verification Instructions

Start DocuFlow (`npm run start:dev`) and run these checks:

```bash
# 1. Normalization + valid creation -> expect 201 Created
#    title trimmed, mimeType lowercased, tags lowercased & deduplicated
curl -i -X POST http://localhost:3000/api/v1/workspaces/acme-legal/documents \
  -H "X-API-Key: df_live_acme_intake_key_001" \
  -H "Content-Type: application/json" \
  -d '{"title":"   Q4 Audit Report   ","mimeType":"Application/PDF","sizeBytes":4096,"tags":["Finance","q4","finance"]}'

# 2. Mass assignment / unknown field -> expect 400 Bad Request (VALIDATION_FAILED)
curl -i -X POST http://localhost:3000/api/v1/workspaces/acme-legal/documents \
  -H "X-API-Key: df_live_acme_intake_key_001" \
  -H "Content-Type: application/json" \
  -d '{"title":"Injected","mimeType":"application/pdf","status":"INDEXED"}'

# 3. Conditional rule (confidential=true without retentionDays) -> expect 400 Bad Request
curl -i -X POST http://localhost:3000/api/v1/workspaces/acme-legal/documents \
  -H "X-API-Key: df_live_acme_intake_key_001" \
  -H "Content-Type: application/json" \
  -d '{"title":"Secret Merger","mimeType":"application/pdf","confidential":true}'

# 4. Query param casting & bounds -> expect 400 Bad Request
curl -i -H "X-API-Key: df_live_acme_intake_key_001" \
  "http://localhost:3000/api/v1/workspaces/acme-legal/documents?page=0&limit=5000"

# 5. Auth still runs BEFORE validation -> unauthenticated bad body returns 401 (not 400!)
curl -i -X POST http://localhost:3000/api/v1/workspaces/acme-legal/documents \
  -H "Content-Type: application/json" \
  -d '{"title":""}'
```

---

## Acceptance Criteria

- [ ] Global `ValidationPipe` is configured with `whitelist: true`, `forbidNonWhitelisted: true`, `transform: true`, and structured `VALIDATION_FAILED` `400` responses.
- [ ] `CreateDocumentDto` enforces syntactic, semantic, array-element (`tags`), and conditional (`confidential -> retentionDays`) rules while trimming/sanitizing and normalizing inputs.
- [ ] Unknown fields (such as `"status": "INDEXED"`) are rejected with `400 Bad Request`.
- [ ] `ListDocumentsQueryDto` casts string query params (`page`, `limit`) to numbers and enforces safe bounds.
- [ ] `LoginDto` normalizes and validates `email` + `password` before `AuthService.login()` runs.
- [ ] Unauthenticated requests with invalid bodies still return `401` (proving Guards run before Pipes).
- [ ] I read [NestJS Validation](https://docs.nestjs.com/techniques/validation) and committed my work.
