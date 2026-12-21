## What We Are Building in This Lesson & Why

In [Lesson 07 — Concepts](/lesson/07-concepts), Sriniously explained how first-principles engineers organize projects into clean building blocks and **choose the right tool for each job** instead of guessing or copying random tutorials.

Right now, your `docuflow/` folder only has `AppController` and `HealthController`. Before we start writing DocuFlow's document endpoints in Lesson 10, let's do two quick things senior engineers always do before coding features:

1. **Organize our project folders by feature** (using NestJS Modules—explained simply below!).
2. **Write a short, plain-English tool plan** so you always know *why* we are using an in-memory `Map` today and *when* PostgreSQL, Redis, Elasticsearch, and S3 will enter later.

---

## Plain-English Primer: What Is a NestJS Module?

Think of a **NestJS Module** (`@Module()`) like a folder with a label on it.

Instead of throwing 50 files into `src/` and listing every controller in `AppModule`, NestJS encourages grouping related files together:
- `src/health/` -> `health.controller.ts` + `health.module.ts`
- `src/documents/` -> everything related to documents (starting in Lesson 10!)

Then `AppModule` simply imports `HealthModule`, `DocumentsModule`, etc. That's how senior engineers keep a 50-file backend just as easy to navigate as a 5-file backend.

> [!TIP]
> **Read the Official Docs (4 minutes):** Read the [NestJS Modules](https://docs.nestjs.com/modules) page (just the "Feature modules" section at the top). You will immediately recognize the exact pattern we are about to use!

---

## Requirements & Expected Behavior

1. Refactor `HealthController` into its own clean feature module: `src/health/health.module.ts`.
2. Remove the unused starter `src/app.controller.ts`, `src/app.controller.spec.ts`, and `src/app.service.ts` boilerplate (or keep `AppModule` clean so it only imports feature modules).
3. Create a short, plain-English note (`notes/04-building-blocks.md`) explaining **why** each future DocuFlow tool exists—without installing any of them yet.

---

## Step-by-Step Implementation Guidance

### Step 1 — Create `src/health/health.module.ts` (Lead by Example)

Create a new file `src/health/health.module.ts`:

```typescript
import { Module } from '@nestjs/common';
import { HealthController } from './health.controller';

@Module({
  controllers: [HealthController],
})
export class HealthModule {}
```

Now open `src/app.module.ts` and import `HealthModule` instead of listing `HealthController` directly:

```typescript
import { Module } from '@nestjs/common';
import { HealthModule } from './health/health.module';

@Module({
  imports: [HealthModule],
})
export class AppModule {}
```

Save and test `curl -i http://localhost:3000/health`—it still returns `200 OK`, and your `AppModule` is now super clean!

### Step 2 — Delete Unused Starter Boilerplate

In a real NestJS project, senior engineers delete the default `Hello World` files (`src/app.controller.ts`, `src/app.controller.spec.ts`, `src/app.service.ts`) once the first real feature module works. Delete those three files and verify `npm run build` still passes with zero errors.

### Step 3 — Write Your Plain-English Tool Plan (`notes/04-building-blocks.md`)

In `notes/04-building-blocks.md`, copy this simple table and fill in the **"What breaks without it?"** column in your own words:

| Tool | When We Add It | Plain-English Role in DocuFlow | What breaks without it? |
|---|---|---|---|
| **In-Memory `Map`** | Lesson 10 (Next!) | Temporary storage inside RAM while we learn HTTP & Routing | *(We use this first so we don't get distracted by SQL setup!)* |
| **PostgreSQL** | Lesson 24 | Permanent relational database on disk | *(Your answer: e.g., what happens when the server restarts?)* |
| **Redis** | Lesson 26 & 28 | Super-fast memory cache + background job queue | *(Your answer)* |
| **Elasticsearch** | Lesson 30 | Dedicated full-text search engine | *(Your answer)* |
| **S3 / MinIO** | Lesson 48 | Object storage for large uploaded PDFs/files | *(Your answer)* |

---

## Exercises & Independent Challenges

### Exercise 1 — Practice Module-by-Module Thinking
Look at the folder structure below for DocuFlow:
```text
src/
├── main.ts
├── app.module.ts
├── health/
│   ├── health.module.ts
│   └── health.controller.ts
└── documents/          <-- We will create this in Lesson 10!
```
If you had to add **user login** later (in Lesson 16) and **webhooks** later (in Lesson 60), what two folder names and module names would you create inside `src/`?

### Exercise 2 — Choosing the Right Tool
A friend asks: *"Why don't we just save 200 MB uploaded PDF files inside a PostgreSQL database table?"* Write a 2-sentence plain-English answer explaining why object storage (S3/MinIO) is the better tool for large binary files.

---

## Testing & Verification Instructions

```bash
# 1. Confirm your refactored app compiles cleanly
npm run build

# 2. Start the server and confirm /health still responds 200 OK
npm run start:dev
# In another terminal:
curl -i http://localhost:3000/health
```

---

## Acceptance Criteria

- [ ] `HealthController` lives inside `src/health/health.module.ts` and is imported by `AppModule`.
- [ ] Unused starter `Hello World` files (`app.controller.ts`, `app.service.ts`) are removed and `npm run build` succeeds.
- [ ] `GET /health` still returns `200 OK` with valid JSON.
- [ ] I completed `notes/04-building-blocks.md` in plain English without installing any premature tools.
- [ ] I read the "Feature modules" section of [NestJS Modules](https://docs.nestjs.com/modules).
- [ ] I committed my clean refactor (`refactor: move health endpoint into HealthModule`).
