## What We Are Building in This Lesson & Why

**Where We Left Off:** In [Lesson 56 — Practical Application](/lesson/56-practical), you audited DocuFlow against all Twelve Factors and cleanly separated your `web`, `worker`, and `admin` processes so DocuFlow is cloud-ready.

Now think about all the REST endpoints you built for DocuFlow across Lessons 12–52 (`POST /documents`, `GET /documents`, search, health checks, and more). In [Lesson 57 — Concepts](/lesson/57-concepts), Sriniously explained a painful real-world bug called **API contract drift**: TypeScript protects your backend inside its own repo, and protects a React/mobile frontend inside *its* repo—but neither compiler checks the JSON crossing the HTTP wire between them! If you rename `title` to `documentTitle` in DocuFlow, the frontend silently breaks at runtime.

Today, we will eliminate contract drift by formalizing DocuFlow's REST contracts with **OpenAPI 3.1** using **`@nestjs/swagger`** and auto-generating a strictly typed TypeScript client SDK—even if you have **never** used Swagger, OpenAPI, or code generation before:

1. **Annotate DocuFlow's DTOs & Controllers (`@nestjs/swagger`):** Describe every route, parameter, auth scheme, request body, and error status (`400`, `401`, `403`, `404`, `409`).
2. **Mount Interactive Docs at `/docs`:** Give developers a live Swagger UI page to explore and test endpoints right in the browser.
3. **Export a Deterministic Spec (`openapi/docuflow-openapi.json`):** Write an `npm run openapi:export` script so your contract can be reviewed in Git and checked in CI.
4. **Generate a Typed TypeScript Client (`openapi-typescript` + `openapi-fetch`):** Prove that renaming a backend field triggers an immediate **compile-time TypeScript error** in client code!

---

## Plain-English Primer: How `@nestjs/swagger` & OpenAPI Work

If you have never used `@nestjs/swagger` before, here is the simple mental model:

1. **What is an OpenAPI Spec?**
   - Think of `openapi/docuflow-openapi.json` as a **machine-readable restaurant menu** for your API. It lists every URL path, HTTP method, required header, request body shape, and response shape in a universal JSON format that any language or tool can read.
2. **Why do we need `@ApiProperty()` decorators if we already use TypeScript?**
   - TypeScript `interface` and `type` definitions are **erased** when TypeScript compiles to JavaScript. At runtime, Node.js cannot see them!
   - **`@nestjs/swagger`** solves this with **decorators** (`@ApiProperty()`, `@ApiOperation()`, `@ApiResponse()`) attached to your DTO **classes** and controller methods. When your app boots, `SwaggerModule.createDocument(app, config)` walks every controller, reads those decorators, and builds the complete OpenAPI JSON automatically.
3. **Swagger UI (`/docs`):**
   - `SwaggerModule.setup('docs', app, document)` serves an interactive webpage at `http://localhost:3000/docs` (and raw JSON at `/docs-json`) where anyone can click "Try it out" to send real HTTP requests.
4. **`openapi-typescript` + `openapi-fetch`:**
   - Instead of hand-writing duplicate TypeScript interfaces for your frontend or SDK, `openapi-typescript` reads `openapi/docuflow-openapi.json` and auto-generates `sdk/generated/schema.d.ts`. Then `openapi-fetch` wraps the standard `fetch()` API with those generated types so you get full autocomplete and compile-time checks for free!

> [!TIP]
> **Read the Official Docs (5 minutes):** Skim [NestJS OpenAPI (Swagger) Introduction](https://docs.nestjs.com/openapi/introduction) and [NestJS OpenAPI Types & Parameters](https://docs.nestjs.com/openapi/types-and-parameters) to see `DocumentBuilder`, `SwaggerModule`, and `@ApiProperty()` in action. You can also check [openapi-typescript Docs](https://openapi-ts.dev/) when you reach Step 5.

---

## Requirements & Expected Behavior

By the end of this lesson, your DocuFlow OpenAPI setup will satisfy these requirements:

1. **Complete OpenAPI 3.1 Document (`openapi/docuflow-openapi.json`):**
   - Declares `info` (`title: "DocuFlow API"`, `version: "1.0.0"`), `servers`, `tags` (`Health`, `Documents`, `Search`, `Webhooks`), and `components.securitySchemes` (`bearerAuth` for JWT and `apiKeyAuth` for `X-API-Key`).
   - Every endpoint has a clean, unique, function-style `operationId` (e.g., `createDocument`, `getDocument`, `listDocuments`, `searchDocuments`).
   - All request/response DTOs document types, required fields, enums (`DocumentStatus`), and constraints (`minLength`, `minimum`).
   - Explicitly documents success (`200`/`201`/`204`/`304`) and error (`400`/`401`/`403`/`404`/`409`) responses.
2. **Deterministic Export Script:**
   - `npm run openapi:export` writes `openapi/docuflow-openapi.json` cleanly with `openapi: "3.1.0"` and exits with code `0`.
3. **Generated Typed Client (`sdk/generated/schema.d.ts` + `sdk/docuflow-client.ts`):**
   - Auto-generated from `openapi/docuflow-openapi.json` with zero hand-written duplicate interfaces.
4. **Automated Spec Linting:**
   - `npm run openapi:lint` validates `openapi/docuflow-openapi.json` with Spectral and reports zero errors.

---

## Step-by-Step Implementation Guidance

### Step 1 — Install `@nestjs/swagger` and Client Codegen Tools

```bash
npm install @nestjs/swagger
npm install -D openapi-typescript openapi-fetch @stoplight/spectral-cli
```

### Step 2 — Configure `DocumentBuilder` in a Shared Helper (Lead by Example)

Let's build the core OpenAPI builder together line by line. Create `src/openapi/build-openapi-document.ts` so both your live server (`src/main.ts`) and your export script generate the **exact same** spec:

```typescript
// src/openapi/build-openapi-document.ts
import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, OpenAPIObject, SwaggerModule } from '@nestjs/swagger';

export function buildDocuFlowOpenApiDocument(
  app: INestApplication,
): OpenAPIObject {
  // 1. Define top-level metadata, auth schemes, and endpoint groups (tags)
  const config = new DocumentBuilder()
    .setTitle('DocuFlow API')
    .setDescription(
      'Multi-Tenant Document Intelligence & Automated Intake Platform API contract.',
    )
    .setVersion('1.0.0')
    .addServer('http://localhost:3000', 'Local Development')
    .addBearerAuth(
      { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      'bearerAuth',
    )
    .addApiKey(
      { type: 'apiKey', name: 'X-API-Key', in: 'header' },
      'apiKeyAuth',
    )
    .addTag('Health', 'Service liveness and readiness probes')
    .addTag('Documents', 'Multi-tenant document intake and lifecycle')
    .addTag('Search', 'Full-text document search powered by Elasticsearch')
    .build();

  // 2. Scan all NestJS controllers and generate the OpenAPI JSON object
  return SwaggerModule.createDocument(app, config, {
    // Turn controller method names (e.g. createDocument) into clean operationIds
    operationIdFactory: (_controllerKey: string, methodKey: string) =>
      methodKey,
  });
}
```

**Line-by-line highlights:**
- `.addBearerAuth(..., 'bearerAuth')` adds the **"Authorize" lock button** in Swagger UI so you can paste a JWT once and test protected endpoints.
- `operationIdFactory` keeps operation IDs short and readable (`createDocument` instead of `DocumentsController_createDocument`), matching Sriniously's advice in Lesson 57.

Now mount Swagger UI in `src/main.ts` right before `await app.listen(port)` (gated so you don't accidentally expose interactive docs in production unless intended):

```typescript
// Inside src/main.ts
if (process.env.NODE_ENV !== 'production') {
  const openApiDoc = buildDocuFlowOpenApiDocument(app);
  SwaggerModule.setup('docs', app, openApiDoc);
}
```

### Step 3 — Now Your Turn: Annotate Your DTOs & Controllers

1. **Annotate `CreateDocumentDto` (and `DocumentResponseDto`):**
   Add `@ApiProperty(...)` right above your existing `class-validator` decorators in `src/documents/dto/create-document.dto.ts`:

   ```typescript
   // src/documents/dto/create-document.dto.ts
   import { ApiProperty } from '@nestjs/swagger';
   import {
     IsInt,
     IsMimeType,
     IsString,
     MaxLength,
     Min,
     MinLength,
   } from 'class-validator';

   export class CreateDocumentDto {
     @ApiProperty({
       example: 'Master Services Agreement 2026',
       minLength: 1,
       maxLength: 200,
     })
     @IsString()
     @MinLength(1)
     @MaxLength(200)
     title!: string;

     @ApiProperty({ example: 'application/pdf' })
     @IsMimeType()
     mimeType!: string;

     @ApiProperty({ example: 420000, minimum: 1 })
     @IsInt()
     @Min(1)
     sizeBytes!: number;
   }
   ```

2. **Annotate `DocumentsController` (and your Health & Search controllers):**
   Add `@ApiTags`, `@ApiBearerAuth`, `@ApiOperation`, and explicit `@ApiResponse` decorators for both success and error codes:

   ```typescript
   @ApiTags('Documents')
   @ApiBearerAuth('bearerAuth')
   @Controller('api/v1/workspaces/:workspaceId/documents')
   export class DocumentsController {
     @Post()
     @ApiOperation({
       summary: 'Create a new document intake record (PENDING_UPLOAD)',
     })
     @ApiResponse({
       status: 201,
       type: DocumentResponseDto,
       description: 'Document created',
     })
     @ApiResponse({ status: 400, description: 'Validation failed' })
     @ApiResponse({ status: 401, description: 'Missing or invalid credentials' })
     @ApiResponse({ status: 403, description: 'Insufficient workspace role' })
     createDocument(
       @Param('workspaceId') workspaceId: string,
       @Body() dto: CreateDocumentDto,
     ): Promise<DocumentResponseDto> {
       return this.documentsService.create(workspaceId, dto);
     }
   }
   ```

### Step 4 — Now Your Turn: Export `openapi/docuflow-openapi.json`

Create `src/openapi/export-openapi.ts` to write the OpenAPI JSON file cleanly without leaving a server running:

```typescript
// src/openapi/export-openapi.ts
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module';
import { buildDocuFlowOpenApiDocument } from './build-openapi-document';

async function exportSpec() {
  const app = await NestFactory.create(AppModule, { logger: false });
  const document = buildDocuFlowOpenApiDocument(app);

  // Align header with OpenAPI 3.1.0
  document.openapi = '3.1.0';

  const outDir = join(process.cwd(), 'openapi');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    join(outDir, 'docuflow-openapi.json'),
    JSON.stringify(document, null, 2) + '\n',
    'utf-8',
  );

  await app.close();
  console.log('Exported openapi/docuflow-openapi.json');
}

exportSpec();
```

Add these three scripts to `package.json`:

```json
{
  "scripts": {
    "openapi:export": "ts-node src/openapi/export-openapi.ts",
    "openapi:lint": "spectral lint openapi/docuflow-openapi.json",
    "sdk:generate": "openapi-typescript openapi/docuflow-openapi.json -o sdk/generated/schema.d.ts"
  }
}
```

### Step 5 — Now Your Turn: Generate the Typed Client SDK

Run your export and codegen scripts:

```bash
npm run openapi:export
npm run sdk:generate
```

Now create `sdk/docuflow-client.ts` using `openapi-fetch` and the generated `paths` type:

```typescript
// sdk/docuflow-client.ts
import createClient from 'openapi-fetch';
import type { paths } from './generated/schema';

export function createDocuFlowClient(baseUrl: string, bearerToken: string) {
  return createClient<paths>({
    baseUrl,
    headers: {
      Authorization: `Bearer ${bearerToken}`,
    },
  });
}
```

Try typing `client.POST('/api/v1/workspaces/{workspaceId}/documents', ...)` in your editor—you get instant autocomplete for every URL param, request body field, and typed response!

---

## Exercises & Independent Challenges

### Exercise 1 — Break the Contract on Purpose (See Compile-Time Safety!)
Temporarily rename `title` to `documentTitle` in `CreateDocumentDto`, then run:
```bash
npm run openapi:export && npm run sdk:generate && npx tsc --noEmit
```
Watch TypeScript immediately flag the exact line in your client code that still sends `{ title: ... }`! That is compile-time safety across the HTTP network boundary. Revert the rename afterward.

### Exercise 2 — Lint Your Spec with Spectral
Create a tiny `.spectral.yaml` file at the repo root containing `extends: ["spectral:oas"]` and run `npm run openapi:lint`. Fix any warnings or errors (like missing descriptions or undocumented parameters) until Spectral reports zero errors.

### Exercise 3 — Try Interactive Swagger UI (and Optional Prism Mocking)
Start DocuFlow locally, open `http://localhost:3000/docs` in your browser, click **Authorize** with a test JWT, and run `POST /api/v1/workspaces/{workspaceId}/documents` right from the browser.
- *(Bonus)* Run `npx @stoplight/prism-cli mock openapi/docuflow-openapi.json` to see how a frontend team can call realistic mock endpoints without even booting NestJS or Postgres!

---

## Testing & Verification Instructions

Run the complete contract pipeline from end to end:

```bash
# 1. Export the OpenAPI spec
npm run openapi:export

# 2. Lint the spec with Spectral
npm run openapi:lint

# 3. Regenerate the typed client SDK
npm run sdk:generate

# 4. Type-check both the NestJS backend and SDK consumer
npx tsc --noEmit

# 5. Check for uncommitted contract drift (we'll put this in CI in Lesson 62!)
git diff --exit-code openapi/docuflow-openapi.json
```

Confirm:
1. `openapi/docuflow-openapi.json` has valid `paths`, `components.schemas`, `components.securitySchemes`, and clean `operationId`s.
2. `sdk/generated/schema.d.ts` compiles cleanly with `npx tsc --noEmit` and zero manual edits.
3. Calling DocuFlow using `createDocuFlowClient()` in a test returns properly typed response data.

---

## Acceptance Criteria

- [ ] `@nestjs/swagger` is configured with `DocumentBuilder`, `bearerAuth`, `apiKeyAuth`, and clean function-style `operationId`s.
- [ ] Core DocuFlow DTOs and controllers are annotated with `@ApiProperty`, `@ApiOperation`, and explicit `@ApiResponse` status codes (`200`/`201`/`400`/`401`/`403`/`404`/`409`).
- [ ] `npm run openapi:export` deterministically writes `openapi/docuflow-openapi.json` with `openapi: "3.1.0"`.
- [ ] `npm run openapi:lint` passes with zero Spectral errors.
- [ ] `npm run sdk:generate` produces `sdk/generated/schema.d.ts`, consumed by `sdk/docuflow-client.ts` via `openapi-fetch`.
- [ ] You completed Exercise 1 (renaming a DTO field triggers an immediate TypeScript error in the generated client).
- [ ] I read [NestJS OpenAPI (Swagger) Introduction](https://docs.nestjs.com/openapi/introduction) and committed my work.
