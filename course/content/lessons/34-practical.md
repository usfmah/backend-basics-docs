## What We Are Building in This Lesson & Why

**Where We Left Off:** In [Lesson 32 — Practical](/lesson/32-practical), you hardened **DocuFlow** with a clean `GlobalExceptionFilter`, exponential backoff retries, and real `/health/live` and `/health/ready` checks for PostgreSQL, Redis, and Elasticsearch.

Now take a quick look around your codebase from Lessons 24–32. You have PostgreSQL URLs, Redis URLs, Elasticsearch URLs, JWT secrets, and timeouts scattered across files—some hardcoded, some reading `process.env.*` directly with guesswork fallbacks. That works fine on your laptop, until one day a missing `JWT_SECRET`, a typo in `DATABASE_URL`, or a `DEBUG` log level sneaks into production and breaks DocuFlow at 2 AM!

In [Lesson 33 — Concepts](/lesson/33-concepts), Sriniously showed how real teams prevent **configuration chaos**. Today, we will build a **fail-fast, strictly typed Configuration & Secrets Module** in NestJS using `@nestjs/config` and **Zod**—step by step, in plain English:

1. Gather all DocuFlow settings into one clean schema (App, Database, Redis/BullMQ, Elasticsearch, Security, Feature Flags, and Limits).
2. Make DocuFlow **fail fast at startup** with a friendly, itemized list of errors if any required secret or URL is missing or invalid.
3. Set **environment-aware defaults** (`development`, `test`, `staging`, `production`) so you never scatter `if (env === 'production')` checks across your services.
4. Print a **redacted startup config summary** so you can double-check active settings without ever printing a password or secret to the console.

> [!IMPORTANT]
> **Stay on Schedule:** Don't add AWS Parameter Store or HashiCorp Vault SDKs yet! As Sriniously explained in Lesson 33, real cloud setups inject secrets into environment variables *before* Node.js starts. Keeping DocuFlow reading cleanly from validated environment variables works both locally and in production.

---

## Plain-English Primer: 4 Config Building Blocks You'll Use Today

Before writing code, let's demystify the four pieces we're using:

1. **Zod (`zod`):** Think of Zod as a strict bouncer at the front door of your app. You give it a blueprint of every environment variable you expect (`PORT` must be a number from `1` to `65535`; `JWT_SECRET` must be at least 32 characters). If anything is missing or wrong, the bouncer refuses to let the server start and tells you *exactly* which keys failed.
2. **Why `Boolean("false")` is a classic JavaScript trap:** Every environment variable starts as a **string**. In JavaScript, `Boolean("false")` is actually `true` because any non-empty string is truthy! So for feature flags like `FEATURE_SEARCH_HIGHLIGHTS=false`, we write a tiny helper that only accepts `'true'` or `'false'` and converts them accurately.
3. **`@nestjs/config` (`ConfigModule.forRoot`):** NestJS's official config package. It loads your local `.env` file, runs your Zod `validate` function **before any other module boots**, and caches the validated values in memory.
4. **`@Global()` + `forRootAsync(...)`:** Marking our wrapper `AppConfigModule` as `@Global()` lets *any* module inject `AppConfigService` without re-importing it everywhere. And `forRootAsync({ inject: [AppConfigService], useFactory: (cfg) => ... })` tells NestJS: *"Wait until our config is validated, then hand `cfg` to TypeORM, BullMQ, and JWT so they can start with the right URLs and secrets."*

> [!TIP]
> **Read the Official Docs (5 minutes):** Skim the *Custom validate function* section of [NestJS Configuration](https://docs.nestjs.com/techniques/configuration) and the *Coercion* (`z.coerce.number()`) section of the [Zod Documentation](https://zod.dev/).

---

## Requirements & Expected Behavior

By the end of this lesson, your `docuflow/` project will satisfy five clear goals:

1. **Zero Scattered `process.env` Reads:** No controller, service, repository, or worker outside `src/config/` reads `process.env` directly. Everything injects `AppConfigService`.
2. **Strict Fail-Fast Validation at Boot:**
   - Missing or invalid `DATABASE_URL`, `REDIS_URL`, `ELASTICSEARCH_URL`, or a `JWT_SECRET` shorter than 32 characters crashes DocuFlow immediately (exit code `1`) with a clear list of every broken key.
   - Numbers stay within safe bounds (`PORT`: `1–65535`, `DB_POOL_MAX`: `1–200`, `HTTP_TIMEOUT_MS`: `>= 1000`).
   - Boolean feature flags (`FEATURE_ASYNC_INDEXING`, `FEATURE_SEARCH_HIGHLIGHTS`) parse `'false'` as `false`—never `true`.
3. **Environment-Aware Defaults:** Defaults adapt automatically by `NODE_ENV`:
   - `LOG_LEVEL`: `debug` in `development`, `info` elsewhere.
   - `DB_POOL_MAX`: `10` in `development`/`test`, `2` in `staging`, `50` in `production`.
4. **Secret Hygiene:** `.env` is ignored by Git; `.env.example` documents every key with safe placeholders; startup logs mask all secrets as `***REDACTED***`.
5. **Typed Injection Everywhere:** TypeORM, Redis/BullMQ, Elasticsearch, JWT auth, and HTTP server timeouts all pull their settings from `AppConfigService`.

---

## Step-by-Step Implementation Guidance

### Step 1 — Install Packages & Create `src/config/`

Run this in your `docuflow/` folder:

```bash
npm install @nestjs/config zod
```

We will organize all config code into one neat folder:

```text
src/config/
├── env.schema.ts         # Zod blueprint + strict booleans/numbers + env-aware defaults
├── app-config.service.ts # Friendly, strongly typed getters + redacted startup summary
└── config.module.ts      # Global NestJS ConfigModule wiring
```

### Step 2 — Worked Example: Build the Zod Schema (`src/config/env.schema.ts`)

Let's walk through `src/config/env.schema.ts` completely so you can see how every line works:

```typescript
import { z } from 'zod';

// Helper: safely turns "true"/"false" strings into real booleans
const strictBoolean = (defaultValue: boolean) =>
  z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .optional()
    .transform((val) => {
      if (val === undefined) return defaultValue;
      return typeof val === 'boolean' ? val : val === 'true';
    });

export const envSchema = z
  .object({
    // 1. Application Settings
    NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).optional(),
    HTTP_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300_000).default(30_000),

    // 2. Database Config
    DATABASE_URL: z.string().url('DATABASE_URL must be a valid PostgreSQL connection URL'),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(200).optional(),
    DB_QUERY_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(10_000),

    // 3. External Services & Infrastructure
    REDIS_URL: z.string().url('REDIS_URL must be a valid Redis URL'),
    ELASTICSEARCH_URL: z.string().url('ELASTICSEARCH_URL must be a valid URL'),

    // 4. Security Config (Mandatory — NEVER give a secret a default!)
    JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
    CORS_ALLOWED_ORIGINS: z.string().default('http://localhost:3000'),

    // 5. Feature Flags
    FEATURE_ASYNC_INDEXING: strictBoolean(true),
    FEATURE_SEARCH_HIGHLIGHTS: strictBoolean(true),

    // 6. Business Rules & Performance Tuning
    MAX_DOCUMENT_SIZE_BYTES: z.coerce.number().int().min(1024).default(52_428_800), // 50 MB
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
  })
  .transform((env) => {
    // Pick smart defaults based on NODE_ENV so services never need `if (env)` checks
    const defaultLogLevel = env.NODE_ENV === 'development' ? 'debug' : 'info';
    const defaultPoolMax =
      env.NODE_ENV === 'production' ? 50 : env.NODE_ENV === 'staging' ? 2 : 10;

    return {
      ...env,
      LOG_LEVEL: env.LOG_LEVEL ?? defaultLogLevel,
      DB_POOL_MAX: env.DB_POOL_MAX ?? defaultPoolMax,
      CORS_ALLOWED_ORIGINS_LIST: env.CORS_ALLOWED_ORIGINS.split(',')
        .map((o) => o.trim())
        .filter(Boolean),
    };
  });

export type AppEnv = z.infer<typeof envSchema>;

export function validateEnv(raw: Record<string, unknown>): AppEnv {
  const parsed = envSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || 'ENV'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid application configuration:\n${details}`);
  }
  return parsed.data;
}
```

**Line-by-Line Walkthrough of What Just Happened:**
- **`strictBoolean(defaultValue)`:** Accepts `'true'`, `'false'`, or an actual boolean; if omitted, uses `defaultValue`. If someone writes `FEATURE_SEARCH_HIGHLIGHTS=yes`, Zod rejects it instead of silently guessing.
- **`z.coerce.number()`:** Converts string env vars like `"3000"` into the real number `3000`, then checks `.int().min(...).max(...)`.
- **No `.default(...)` on `DATABASE_URL`, `REDIS_URL`, `ELASTICSEARCH_URL`, `JWT_SECRET`:** Required secrets must always be provided explicitly.
- **`.transform(...)`:** Computes `LOG_LEVEL`, `DB_POOL_MAX`, and the parsed `CORS_ALLOWED_ORIGINS_LIST` array once at startup.
- **`validateEnv(raw)`:** Runs `safeParse`, formats *all* failing keys into one readable list, and throws before NestJS binds to any port.

### Step 3 — Build `AppConfigService` (`src/config/app-config.service.ts`)

Instead of typing raw string keys like `configService.get('DB_POOL_MAX')` all over your app, wrap them in clean TypeScript getters plus a safe startup summary:

```typescript
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppEnv } from './env.schema';

@Injectable()
export class AppConfigService {
  constructor(private readonly config: ConfigService<AppEnv, true>) {}

  get nodeEnv() {
    return this.config.get('NODE_ENV', { infer: true });
  }
  get port() {
    return this.config.get('PORT', { infer: true });
  }
  get logLevel() {
    return this.config.get('LOG_LEVEL', { infer: true });
  }
  get httpTimeoutMs() {
    return this.config.get('HTTP_TIMEOUT_MS', { infer: true });
  }
  get database() {
    return {
      url: this.config.get('DATABASE_URL', { infer: true }),
      poolMax: this.config.get('DB_POOL_MAX', { infer: true }),
      queryTimeoutMs: this.config.get('DB_QUERY_TIMEOUT_MS', { infer: true }),
    };
  }
  get redisUrl() {
    return this.config.get('REDIS_URL', { infer: true });
  }
  get elasticsearchUrl() {
    return this.config.get('ELASTICSEARCH_URL', { infer: true });
  }
  get security() {
    return {
      jwtSecret: this.config.get('JWT_SECRET', { infer: true }),
      corsOrigins: this.config.get('CORS_ALLOWED_ORIGINS_LIST', { infer: true }),
    };
  }
  get features() {
    return {
      asyncIndexing: this.config.get('FEATURE_ASYNC_INDEXING', { infer: true }),
      searchHighlights: this.config.get('FEATURE_SEARCH_HIGHLIGHTS', { infer: true }),
    };
  }
  get limits() {
    return {
      maxDocumentSizeBytes: this.config.get('MAX_DOCUMENT_SIZE_BYTES', { infer: true }),
      workerConcurrency: this.config.get('WORKER_CONCURRENCY', { infer: true }),
    };
  }

  /** Safe snapshot for startup logs — never exposes credentials or secrets. */
  getSafeSummary(): Record<string, unknown> {
    return {
      nodeEnv: this.nodeEnv,
      port: this.port,
      logLevel: this.logLevel,
      httpTimeoutMs: this.httpTimeoutMs,
      dbPoolMax: this.database.poolMax,
      dbQueryTimeoutMs: this.database.queryTimeoutMs,
      databaseUrl: '***REDACTED***',
      redisUrl: '***REDACTED***',
      jwtSecret: '***REDACTED***',
      features: this.features,
      limits: this.limits,
    };
  }
}
```

### Step 4 — Now Your Turn: Wire `AppConfigModule` & Replace Hardcoded URLs

Now put your new config service to work across DocuFlow:

1. **Create `src/config/config.module.ts`:**
   - Decorate `AppConfigModule` with `@Global()` and `@Module(...)`.
   - Import `ConfigModule.forRoot({ isGlobal: true, cache: true, validate: validateEnv })`.
   - Provide and export `AppConfigService`.
   - Import `AppConfigModule` **first** in `AppModule`.
2. **Refactor infrastructure modules from Lessons 24–32 to use `forRootAsync`:**
   - **`TypeOrmModule.forRootAsync`:** Inject `AppConfigService` and pass `url: cfg.database.url` and `extra: { max: cfg.database.poolMax, statement_timeout: cfg.database.queryTimeoutMs }`.
   - **Redis & BullMQ (`BullModule.forRootAsync`):** Inject `AppConfigService` for `cfg.redisUrl` and `cfg.limits.workerConcurrency`.
   - **Elasticsearch & JWT Auth:** Inject `AppConfigService` for `cfg.elasticsearchUrl` and `cfg.security.jwtSecret`.
3. **Clean up `src/main.ts`:**
   - Grab `const cfg = app.get(AppConfigService);`.
   - Pass `cfg.security.corsOrigins` to `app.enableCors(...)`, listen on `cfg.port`, set the HTTP server timeout to `cfg.httpTimeoutMs`, and log `cfg.getSafeSummary()` on startup.
4. **Protect your secrets in Git:**
   - Make sure `.env`, `.env.local`, and `.env.*.local` are in `.gitignore`.
   - Create a well-commented `.env.example` with safe placeholder values for every key in `envSchema`.

---

## Exercises & Independent Challenges

### Exercise 1 — Toggle a Live Feature Flag Without Touching Code
Inject `AppConfigService` into your Elasticsearch search service (from Lesson 30). When `this.config.features.searchHighlights` is `false`, skip requesting Elasticsearch `highlight` fragments and return `highlights: []`.
- Restart DocuFlow with `FEATURE_SEARCH_HIGHLIGHTS=false` and hit your search endpoint with `curl` to prove behavior changes with zero code edits!

### Exercise 2 — Add Production Safety Guardrails (`.superRefine`)
Extend `envSchema` in `src/config/env.schema.ts` with a `.superRefine((env, ctx) => { ... })` check that blocks two dangerous production mistakes:
1. If `NODE_ENV === 'production'`, `CORS_ALLOWED_ORIGINS` must **not** contain `*`.
2. If `NODE_ENV === 'production'`, `LOG_LEVEL` must **not** be `'debug'`.

Test it by running `NODE_ENV=production LOG_LEVEL=debug npm run start:dev` and verifying DocuFlow refuses to boot with a clear error message.

---

## Testing & Verification Instructions

Run these checks in your terminal to prove your config layer is airtight:

```bash
# 1. Confirm zero stray process.env reads remain outside src/config/
grep -rn "process\.env" src/ --exclude-dir=config
# Expected: no output (zero matches)!

# 2. Test fail-fast when required secrets/URLs are broken
JWT_SECRET="" DATABASE_URL="not-a-url" npm run start:dev
# Expected: immediate exit before listening on PORT, printing both errors

# 3. Test strict boolean parsing (must NOT turn "false" into true)
FEATURE_SEARCH_HIGHLIGHTS=false npm run start:dev
# Expected: startup summary prints "searchHighlights": false

# 4. Test environment-aware defaults for staging
NODE_ENV=staging npm run start:dev
# Expected: startup summary prints "dbPoolMax": 2 and "logLevel": "info"
```

Also write unit tests in `src/config/env.schema.spec.ts` verifying:
- A missing or short `JWT_SECRET` (< 32 chars) throws.
- `FEATURE_ASYNC_INDEXING="false"` parses to `false`.
- `NODE_ENV=production` with `CORS_ALLOWED_ORIGINS="*"` fails validation.

---

## Acceptance Criteria

- [ ] `@nestjs/config` and `zod` are wired through a `@Global()` `AppConfigModule` and typed `AppConfigService`.
- [ ] `grep -rn "process.env" src/ --exclude-dir=config` returns zero matches.
- [ ] Missing `DATABASE_URL` or a short `JWT_SECRET` fails fast before binding the HTTP port and lists every invalid key clearly.
- [ ] Environment-aware defaults set `LOG_LEVEL=debug` / `DB_POOL_MAX=10` in `development`, `DB_POOL_MAX=2` in `staging`, and `LOG_LEVEL=info` / `DB_POOL_MAX=50` in `production`.
- [ ] Startup logs print `getSafeSummary()` with credentials masked as `***REDACTED***`, and `.env` is gitignored with `.env.example` committed.
- [ ] Both exercises (feature-flag toggle and `.superRefine` production guardrails) and unit tests in `env.schema.spec.ts` pass.
- [ ] I skimmed [NestJS Configuration](https://docs.nestjs.com/techniques/configuration) and [Zod](https://zod.dev/) and committed my work.
