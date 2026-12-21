## Milestone 4 (Part 1): Where DocuFlow Stands and What We Are Building

At the end of [DocuFlow Milestone 3: Concurrency-Safe Writes, TypeORM Comparison, and Query Tuning](/lesson/docuflow-transactions-typeorm-tuning), DocuFlow is a real PostgreSQL-backed NestJS 12 ESM application:
- PostgreSQL 17 runs locally via Docker Compose (`127.0.0.1:56432`, database `docuflow`, user `postgres`, password `localonly`).
- `migrations/001_workspaces_and_documents.sql` creates `workspaces` and `documents` with tenant-scoped unique title constraints and composite feed indexes, managed by our advisory-locked migration runner.
- `DocumentsModule` persists documents via `PgDocumentsRepository` using parameterized SQL over a shared `pg.Pool`.

There is one glaring gap: **DocuFlow is wide open.** Anyone on the network can call `POST /api/v1/workspaces/ws_acme/documents` with zero authentication.

In **Milestone 4**, we turn DocuFlow into an authenticated, multi-tenant platform in two structured parts:
- **Part 1 (this lesson):** Identity persistence (`users`, `memberships`, `sessions`), memory-hard `scrypt` password hashing with `crypto.timingSafeEqual`, a safe CLI user provisioning script (`scripts/provision-user.mjs`), and revocable session endpoints (`POST /api/v1/sessions` and `DELETE /api/v1/sessions`) protected with rate limiting, `scrypt` concurrency caps, constant-work verification, and `Cache-Control: no-store`.
- **Part 2 ([DocuFlow Milestone 4: Workspace RBAC, Tenant Isolation, and Security Tests](/lesson/docuflow-rbac-tenant-isolation)):** Protecting every workspace route with `WorkspaceAccessGuard`, enforcing `reader`/`writer`/`admin` permissions, auditing all SQL queries for mandatory `workspace_id = $1`, and writing cross-tenant security tests.

This milestone directly applies [Identity, Trust, Password Hashing, and Salts](/lesson/identity-passwords-hashing), [Stateful Sessions, Cookies, and Opaque Bearer Tokens](/lesson/sessions-cookies-bearer-tokens), and [Rate Limiting, Secure Configuration, and Secrets Management](/lesson/rate-limiting-secrets-config).

---

## Architecture and Directory Structure

Let's map out the authentication and session lifecycle we are building inside `docuflow/`:

```mermaid
sequenceDiagram
    participant Client as "Client / CLI / Supertest"
    participant Ctrl as "SessionsController (/api/v1/sessions)"
    participant Auth as "AuthService (Rate & Concurrency Guard)"
    participant Crypto as "src/auth/password.ts (scrypt + SHA-256)"
    participant DB as "PostgreSQL 17 (users, sessions)"

    Client->>Ctrl: "POST /api/v1/sessions { email, password }"
    Ctrl->>Auth: "login(email, password)"
    Auth->>Auth: "Check rate limit (30/min) & active scrypt cap (max 2)"
    Auth->>DB: "SELECT id, email, password_salt, password_hash FROM users WHERE email = $1"
    Auth->>Crypto: "verifyPasswordConstantWork(password, user)"
    Crypto-->>Auth: "boolean (via timingSafeEqual)"
    Auth->>Crypto: "generateOpaqueToken() + sha256Hex(token)"
    Auth->>DB: "INSERT INTO sessions (token_digest, user_id, expires_at)"
    Auth-->>Ctrl: "{ token, expiresAt }"
    Ctrl-->>Client: "201 Created + Cache-Control: no-store"
```

### Files Added or Modified

```text
docuflow/
├── migrations/
│   ├── 001_workspaces_and_documents.sql       (existing)
│   └── 002_identity_and_sessions.sql          (NEW)
├── scripts/
│   └── provision-user.mjs                     (NEW)
├── src/
│   ├── app.module.ts                          (MODIFIED: import AuthModule)
│   ├── db/
│   │   └── db.service.ts                      (existing pooled pg wrapper)
│   └── auth/
│       ├── password.ts                        (NEW: scrypt, timingSafeEqual, token digest)
│       ├── auth.service.ts                    (NEW: provision, login, logout, rate/concurrency guards)
│       ├── sessions.controller.ts             (NEW: POST & DELETE /api/v1/sessions)
│       └── auth.module.ts                     (NEW: exports AuthService)
└── test/
    └── auth-sessions.test.ts                  (NEW: Vitest + Supertest suite)
```

No new npm dependencies are required! Everything uses Node.js 24's built-in `node:crypto` alongside your existing `@nestjs/common`, `pg`, `vitest`, and `supertest` packages.

---

## Step 1: Add Migration `002_identity_and_sessions.sql`

Create `migrations/002_identity_and_sessions.sql`. Notice how every invariant from Lessons 36, 37, and 40 is encoded directly into PostgreSQL constraints:
- `users.email` is stored normalized (lowercase) and enforced `UNIQUE`.
- `users.password_hash` is stored as raw `bytea` (exact 64-byte `scrypt` key) alongside the hex `password_salt`.
- `memberships` uses a composite primary key `(user_id, workspace_id)` and a `CHECK` constraint restricting `role` to `'reader'`, `'writer'`, or `'admin'`.
- `sessions` stores **only** `token_digest` (the SHA-256 hex digest of the opaque token)—never the raw token—with `ON DELETE CASCADE` so deleting a user automatically wipes all their sessions.

```sql
-- migrations/002_identity_and_sessions.sql

CREATE TABLE users (
  id text PRIMARY KEY,
  email text NOT NULL UNIQUE CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 320),
  password_salt text NOT NULL CHECK (length(password_salt) = 64),
  password_hash bytea NOT NULL CHECK (octet_length(password_hash) = 64),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('reader', 'writer', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, workspace_id)
);

CREATE INDEX idx_memberships_workspace_id ON memberships(workspace_id);

CREATE TABLE sessions (
  token_digest text PRIMARY KEY CHECK (length(token_digest) = 64),
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_sessions_user_id ON sessions(user_id);
CREATE INDEX idx_sessions_expires_at ON sessions(expires_at);
```

Run your migration script to apply `002_identity_and_sessions.sql`:

```bash
npm run migrate
```

**Expected Output:**

```text
Applied migration: 002_identity_and_sessions.sql
```

---

## Step 2: Implement Cryptographic Primitives (`src/auth/password.ts`)

Create `src/auth/password.ts` to centralize all password hashing, constant-time verification, opaque token generation, and SHA-256 token digesting in one auditable module.

Key design decisions to note:
- `N: 131072, r: 8, p: 1` requires 128 MiB of RAM per evaluation, so we explicitly pass `maxmem: 160 * 1024 * 1024` (160 MiB) to prevent OpenSSL's 32 MiB default cap from throwing.
- We pre-generate a `DUMMY_SALT` and `DUMMY_HASH` once at module load so missing-user logins perform identical `scrypt` + `timingSafeEqual` work (constant-work defense against email enumeration).
- Remember ESM `moduleResolution: "nodenext"`: all relative imports in `.ts` files use `.js` extensions.

```ts
// src/auth/password.ts
import {
  createHash,
  randomBytes,
  scrypt,
  timingSafeEqual,
  type ScryptOptions,
} from 'node:crypto';

export const PASSWORD_MIN_LENGTH = 15;
export const PASSWORD_MAX_LENGTH = 256;
export const SCRYPT_KEY_LENGTH = 64;

export const SCRYPT_OPTIONS: ScryptOptions = {
  N: 131072, // 2^17 -> ~128 MiB memory footprint
  r: 8,
  p: 1,
  maxmem: 160 * 1024 * 1024, // 160 MiB headroom above 128 MiB
};

const DUMMY_SALT = randomBytes(32).toString('hex');
const DUMMY_HASH = Buffer.alloc(SCRYPT_KEY_LENGTH);

export function generateOpaqueSecret(): string {
  return randomBytes(32).toString('hex'); // 256 bits -> 64 hex chars
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function derivePasswordHash(
  password: string,
  saltHex: string,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, saltHex, SCRYPT_KEY_LENGTH, SCRYPT_OPTIONS, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

export async function hashNewPassword(
  password: string,
): Promise<{ saltHex: string; hashBuffer: Buffer }> {
  if (
    typeof password !== 'string' ||
    password.length < PASSWORD_MIN_LENGTH ||
    password.length > PASSWORD_MAX_LENGTH
  ) {
    throw new Error(
      `Password must be between ${PASSWORD_MIN_LENGTH} and ${PASSWORD_MAX_LENGTH} characters`,
    );
  }
  const saltHex = generateOpaqueSecret();
  const hashBuffer = await derivePasswordHash(password, saltHex);
  return { saltHex, hashBuffer };
}

/**
 * Performs constant-work password verification even when no user row exists,
 * eliminating timing side-channels that reveal registered email addresses.
 */
export async function verifyPasswordConstantWork(
  candidatePassword: string,
  user: { password_salt: string; password_hash: Buffer } | undefined,
): Promise<boolean> {
  const saltToUse = user?.password_salt ?? DUMMY_SALT;
  const derived = await derivePasswordHash(candidatePassword, saltToUse);

  if (!user || user.password_hash.length !== derived.length) {
    // Still execute timingSafeEqual against a dummy buffer to keep branch work uniform
    timingSafeEqual(derived, DUMMY_HASH);
    return false;
  }

  return timingSafeEqual(user.password_hash, derived);
}
```

---

## Step 3: Build `AuthService` (`src/auth/auth.service.ts`)

Create `src/auth/auth.service.ts`. It owns:
1. **`provisionUser`**: Validates inputs, hashes the password via `scrypt`, ensures the workspace exists (or links an existing one), inserts into `users`, and upserts `memberships` atomically inside a single database transaction.
2. **`login`**: Enforces our fixed-window login rate limit (`30` attempts per 60s window) and our `scrypt` concurrency cap (`maxConcurrentScrypt = 2`), rejecting excess traffic with **`429 Too Many Requests`** *before* allocating 128 MiB of RAM. Always decrements `activeScrypt` inside `finally`. On success, generates a 256-bit opaque token and stores only `sha256Hex(token)` in `sessions` with a 1-hour expiry (`now() + interval '1 hour'`).
3. **`logout`**: Extracts the Bearer token if present and executes `DELETE FROM sessions WHERE token_digest = $1`. Idempotent: deleting an already-deleted or malformed token does not leak existence and succeeds quietly.

```ts
// src/auth/auth.service.ts
import {
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DbService } from '../db/db.service.js';
import {
  PASSWORD_MAX_LENGTH,
  generateOpaqueSecret,
  hashNewPassword,
  sha256Hex,
  verifyPasswordConstantWork,
} from './password.js';

export type WorkspaceRole = 'reader' | 'writer' | 'admin';

export interface LoginResult {
  token: string;
  expiresAt: string;
}

const VALID_ROLES = new Set<WorkspaceRole>(['reader', 'writer', 'admin']);
const WORKSPACE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const BEARER_TOKEN_RE = /^Bearer ([a-f0-9]{64})$/;

@Injectable()
export class AuthService {
  private windowCount = 0;
  private windowEndsAt = 0;
  private activeScrypt = 0;

  private readonly maxLoginsPerMinute = 30;
  private readonly maxConcurrentScrypt = 2;

  constructor(private readonly db: DbService) {}

  resetRateLimitsForTest(): void {
    this.windowCount = 0;
    this.windowEndsAt = 0;
  }

  async provisionUser(input: {
    email: string;
    password: string;
    workspaceId: string;
    role: WorkspaceRole;
  }): Promise<{ userId: string; email: string; workspaceId: string; role: WorkspaceRole }> {
    const email = input.email.trim().toLowerCase();
    if (!email || !email.includes('@') || email.length > 320) {
      throw new Error('Invalid email address');
    }
    if (!WORKSPACE_ID_RE.test(input.workspaceId)) {
      throw new Error('Invalid workspaceId format');
    }
    if (!VALID_ROLES.has(input.role)) {
      throw new Error(`Invalid role: must be one of reader, writer, admin`);
    }

    const { saltHex, hashBuffer } = await hashNewPassword(input.password);
    const userId = `usr_${randomUUID()}`;

    const client = await this.db.pool.connect();
    try {
      await client.query('BEGIN');

      // Ensure target workspace exists so CLI provisioning works cleanly on fresh DBs
      await client.query(
        `INSERT INTO workspaces (id, name)
         VALUES ($1, $2)
         ON CONFLICT (id) DO NOTHING`,
        [input.workspaceId, input.workspaceId],
      );

      const userResult = await client.query<{ id: string }>(
        `INSERT INTO users (id, email, password_salt, password_hash)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (email) DO UPDATE
           SET password_salt = EXCLUDED.password_salt,
               password_hash = EXCLUDED.password_hash
         RETURNING id`,
        [userId, email, saltHex, hashBuffer],
      );
      const effectiveUserId = userResult.rows[0].id;

      await client.query(
        `INSERT INTO memberships (user_id, workspace_id, role)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id, workspace_id) DO UPDATE
           SET role = EXCLUDED.role`,
        [effectiveUserId, input.workspaceId, input.role],
      );

      await client.query('COMMIT');
      return {
        userId: effectiveUserId,
        email,
        workspaceId: input.workspaceId,
        role: input.role,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async login(rawEmail: unknown, rawPassword: unknown): Promise<LoginResult> {
    const now = Date.now();
    if (now > this.windowEndsAt) {
      this.windowEndsAt = now + 60_000;
      this.windowCount = 0;
    }

    if (++this.windowCount > this.maxLoginsPerMinute || this.activeScrypt >= this.maxConcurrentScrypt) {
      throw new HttpException(
        'Too many login attempts; please retry shortly',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (
      typeof rawEmail !== 'string' ||
      typeof rawPassword !== 'string' ||
      rawEmail.trim().length === 0 ||
      rawPassword.length === 0 ||
      rawPassword.length > PASSWORD_MAX_LENGTH
    ) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const email = rawEmail.trim().toLowerCase();

    this.activeScrypt++;
    try {
      const userRes = await this.db.pool.query<{
        id: string;
        password_salt: string;
        password_hash: Buffer;
      }>(
        `SELECT id, password_salt, password_hash
         FROM users
         WHERE email = $1`,
        [email],
      );

      const user = userRes.rows[0];
      const isValid = await verifyPasswordConstantWork(rawPassword, user);
      if (!isValid || !user) {
        throw new UnauthorizedException('Invalid email or password');
      }

      const rawToken = generateOpaqueSecret();
      const tokenDigest = sha256Hex(rawToken);

      const sessionRes = await this.db.pool.query<{ expires_at: Date }>(
        `INSERT INTO sessions (token_digest, user_id, expires_at)
         VALUES ($1, $2, now() + interval '1 hour')
         RETURNING expires_at`,
        [tokenDigest, user.id],
      );

      return {
        token: rawToken,
        expiresAt: sessionRes.rows[0].expires_at.toISOString(),
      };
    } finally {
      this.activeScrypt--;
    }
  }

  async logout(authorizationHeader: string | undefined): Promise<void> {
    const match = BEARER_TOKEN_RE.exec(authorizationHeader ?? '');
    if (!match) {
      return;
    }
    const tokenDigest = sha256Hex(match[1]);
    await this.db.pool.query('DELETE FROM sessions WHERE token_digest = $1', [
      tokenDigest,
    ]);
  }
}
```

---

## Step 4: Build `SessionsController` and `AuthModule`

Create `src/auth/sessions.controller.ts`. Notice two critical HTTP details:
1. `@Header('Cache-Control', 'no-store')` on `POST /api/v1/sessions` guarantees no proxy or browser ever caches the issued bearer token.
2. `@HttpCode(HttpStatus.NO_CONTENT)` on `DELETE /api/v1/sessions` returns a clean `204 No Content`.

```ts
// src/auth/sessions.controller.ts
import {
  Body,
  Controller,
  Delete,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
} from '@nestjs/common';
import { AuthService } from './auth.service.js';

@Controller('api/v1/sessions')
export class SessionsController {
  constructor(private readonly authService: AuthService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Header('Cache-Control', 'no-store')
  async createSession(
    @Body() body: { email?: unknown; password?: unknown } | undefined,
  ) {
    return this.authService.login(body?.email, body?.password);
  }

  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteSession(@Headers('authorization') authorization?: string) {
    await this.authService.logout(authorization);
  }
}
```

Now create `src/auth/auth.module.ts` and register it in `src/app.module.ts`:

```ts
// src/auth/auth.module.ts
import { Module } from '@nestjs/common';
import { DbModule } from '../db/db.module.js';
import { AuthService } from './auth.service.js';
import { SessionsController } from './sessions.controller.js';

@Module({
  imports: [DbModule],
  controllers: [SessionsController],
  providers: [AuthService],
  exports: [AuthService],
})
export class AuthModule {}
```

Update `src/app.module.ts` to include `AuthModule` in its `imports` array:

```ts
// src/app.module.ts (excerpt — add AuthModule to imports)
import { Module } from '@nestjs/common';
import { HealthModule } from './health/health.module.js';
import { DbModule } from './db/db.module.js';
import { DocumentsModule } from './documents/documents.module.js';
import { AuthModule } from './auth/auth.module.js';

@Module({
  imports: [DbModule, HealthModule, AuthModule, DocumentsModule],
})
export class AppModule {}
```

---

## Step 5: Build the CLI Provisioning Script (`scripts/provision-user.mjs`)

Why do we provision initial users via a CLI script rather than an unauthenticated `POST /api/v1/register` endpoint? In B2B multi-tenant platforms like DocuFlow, workspaces are invite-only—letting arbitrary strangers self-register into `ws_acme` as an `admin` would be an immediate security catastrophe.

Notice that `scripts/provision-user.mjs` reads `INITIAL_PASSWORD` from the **environment**, never from `process.argv` (so the password never leaks into `ps aux` or shell history):

```js
// scripts/provision-user.mjs
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { hashNewPassword } from '../dist/auth/password.js';

const [emailArg, workspaceId, role = 'writer'] = process.argv.slice(2);
const password = process.env.INITIAL_PASSWORD;
const databaseUrl =
  process.env.DATABASE_URL ??
  'postgres://postgres:localonly@127.0.0.1:56432/docuflow';

if (!emailArg || !workspaceId || !password) {
  console.error(
    'Usage: INITIAL_PASSWORD="<15+ chars>" node scripts/provision-user.mjs <email> <workspaceId> [reader|writer|admin]',
  );
  process.exit(1);
}

const email = emailArg.trim().toLowerCase();
const validRoles = new Set(['reader', 'writer', 'admin']);
if (!validRoles.has(role)) {
  console.error(`Invalid role "${role}". Expected reader, writer, or admin.`);
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: databaseUrl });

try {
  const { saltHex, hashBuffer } = await hashNewPassword(password);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO workspaces (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
      [workspaceId, workspaceId],
    );
    const userRes = await client.query(
      `INSERT INTO users (id, email, password_salt, password_hash)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (email) DO UPDATE
         SET password_salt = EXCLUDED.password_salt,
             password_hash = EXCLUDED.password_hash
       RETURNING id`,
      [`usr_${randomUUID()}`, email, saltHex, hashBuffer],
    );
    await client.query(
      `INSERT INTO memberships (user_id, workspace_id, role)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, workspace_id) DO UPDATE SET role = EXCLUDED.role`,
      [userRes.rows[0].id, workspaceId, role],
    );
    await client.query('COMMIT');
    console.log(
      `Provisioned ${email} (id=${userRes.rows[0].id}) as ${role} in workspace ${workspaceId}`,
    );
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
} finally {
  await pool.end();
}
```

### Build and Exercise the CLI + HTTP Endpoints

```bash
npm run build
INITIAL_PASSWORD="cedar-lantern-river-99" node scripts/provision-user.mjs alice@acme.example ws_acme admin
```

**Expected Output:**

```text
Provisioned alice@acme.example (id=usr_...) as admin in workspace ws_acme
```

Now start DocuFlow (`npm run start`) and test `POST /api/v1/sessions` and `DELETE /api/v1/sessions` with `curl`:

```bash
curl -i -X POST http://127.0.0.1:3000/api/v1/sessions \
  -H 'Content-Type: application/json' \
  -d '{"email":"alice@acme.example","password":"cedar-lantern-river-99"}'
```

**Expected Response:**

```http
HTTP/1.1 201 Created
Cache-Control: no-store
Content-Type: application/json; charset=utf-8

{"token":"9b4e...64_hex_chars...1a2f","expiresAt":"2026-12-21T15:55:00.000Z"}
```

---

## Step 6: Automated Tests (`test/auth-sessions.test.ts`)

Create `test/auth-sessions.test.ts` to verify login, digest-only session persistence, `Cache-Control: no-store`, invalid credentials, oversized password rejection, logout revocation, and `429` concurrency/rate-limit protection.

```ts
// test/auth-sessions.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { DbService } from '../src/db/db.service.js';
import { AuthService } from '../src/auth/auth.service.js';
import { sha256Hex } from '../src/auth/password.js';

describe('DocuFlow Milestone 4 Part 1 — Auth & Revocable Sessions', () => {
  let app: INestApplication;
  let db: DbService;
  let authService: AuthService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
    db = app.get(DbService);
    authService = app.get(AuthService);
  });

  beforeEach(async () => {
    authService.resetRateLimitsForTest();
    await db.pool.query('DELETE FROM sessions');
    await db.pool.query('DELETE FROM memberships');
    await db.pool.query('DELETE FROM users');
    await authService.provisionUser({
      email: 'alice@acme.example',
      password: 'cedar-lantern-river-99',
      workspaceId: 'ws_acme',
      role: 'admin',
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('issues an opaque 256-bit token with Cache-Control: no-store and stores only its SHA-256 digest', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/sessions')
      .send({ email: 'ALICE@acme.example', password: 'cedar-lantern-river-99' })
      .expect(201);

    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.token).toMatch(/^[a-f0-9]{64}$/);
    expect(typeof res.body.expiresAt).toBe('string');

    // Verify PostgreSQL holds ONLY the SHA-256 digest, never the plaintext token
    const rows = (await db.pool.query('SELECT token_digest FROM sessions')).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].token_digest).toBe(sha256Hex(res.body.token));
    expect(rows[0].token_digest).not.toBe(res.body.token);
  });

  it('rejects wrong password, unknown email, and oversized passwords with 401', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/sessions')
      .send({ email: 'alice@acme.example', password: 'wrong-password-12345' })
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/sessions')
      .send({ email: 'ghost@acme.example', password: 'wrong-password-12345' })
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/sessions')
      .send({ email: 'alice@acme.example', password: 'x'.repeat(300) })
      .expect(401);
  });

  it('immediately revokes the session row on DELETE /api/v1/sessions', async () => {
    const login = await request(app.getHttpServer())
      .post('/api/v1/sessions')
      .send({ email: 'alice@acme.example', password: 'cedar-lantern-river-99' })
      .expect(201);

    await request(app.getHttpServer())
      .delete('/api/v1/sessions')
      .set('Authorization', `Bearer ${login.body.token}`)
      .expect(204);

    const remaining = (
      await db.pool.query('SELECT count(*)::int AS c FROM sessions')
    ).rows[0].c;
    expect(remaining).toBe(0);

    // Repeating logout is idempotent
    await request(app.getHttpServer())
      .delete('/api/v1/sessions')
      .set('Authorization', `Bearer ${login.body.token}`)
      .expect(204);
  });

  it('caps concurrent scrypt evaluations and returns 429 on overload', async () => {
    const server = app.getHttpServer();
    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(server)
          .post('/api/v1/sessions')
          .send({ email: 'alice@acme.example', password: 'wrong-password-12345' }),
      ),
    );
    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(2);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(3);
  });
});
```

Run the suite:

```bash
npx vitest run test/auth-sessions.test.ts
```

---

## Troubleshooting and Debugging Guide

- **`Error: memory limit exceeded` inside `crypto.scrypt`:** OpenSSL defaults `maxmem` to 32 MiB. Confirm `SCRYPT_OPTIONS.maxmem` is set to at least `160 * 1024 * 1024` (160 MiB) whenever `N=131072, r=8, p=1`.
- **`error: relation "users" does not exist` during tests:** Ensure `npm run migrate` ran against the same `DATABASE_URL` used by Vitest.
- **`Cannot find module '../dist/auth/password.js'` in `scripts/provision-user.mjs`:** Run `npm run build` first so TypeScript compiles `src/auth/password.ts` into `dist/auth/password.js`.
- **Tests fail with `429` across separate `it(...)` blocks:** Ensure `authService.resetRateLimitsForTest()` is called in `beforeEach`, and remember that `maxConcurrentScrypt = 2` will intentionally shed concurrent logins inside `Promise.all`.

---

## Independent Challenges & Acceptance Criteria

**Challenges:**
1. Add a `DELETE /api/v1/sessions/all` endpoint (after completing Part 2's authentication guard) that deletes *all* active sessions for the authenticated user (`DELETE FROM sessions WHERE user_id = $1`).
2. Add a `Retry-After: 60` response header whenever `AuthService.login` throws `429 Too Many Requests`.

**Acceptance Criteria:**
- [ ] `migrations/002_identity_and_sessions.sql` applies cleanly via `npm run migrate` and creates `users`, `memberships`, and `sessions` with strict constraints.
- [ ] Passwords are hashed using `scrypt` (`N=131072, r=8, p=1, maxmem=160 MiB`), unique 32-byte random salts, and verified via `crypto.timingSafeEqual` with constant-work execution for missing users.
- [ ] `scripts/provision-user.mjs` reads `INITIAL_PASSWORD` from the environment and provisions users and memberships atomically.
- [ ] `POST /api/v1/sessions` sets `Cache-Control: no-store`, enforces rate and concurrency caps (`429`), and stores only `SHA-256(token)` in PostgreSQL.
- [ ] `DELETE /api/v1/sessions` returns `204 No Content` and removes the session row immediately.
- [ ] All tests in `test/auth-sessions.test.ts` pass cleanly.

---

## References and Further Reading

- [The Copenhagen Book](https://thecopenhagenbook.com/)
- [Node.js `node:crypto` Documentation](https://nodejs.org/api/crypto.html)
- [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
