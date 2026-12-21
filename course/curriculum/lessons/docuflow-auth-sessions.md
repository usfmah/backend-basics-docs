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

**Assembly guide for `src/auth/password.ts`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Collect Node’s password and randomness primitives behind one policy.**

```ts part=build-docuflow-auth-sessions-src-auth-password-ts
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
  maxmem: 160 * 1024 * 1024, // 160 MiB ceiling for roughly 128 MiB of work
};
```

Read the scrypt memory budget alongside the later concurrency limit. Two simultaneous evaluations need roughly twice the working memory plus application overhead. A setting above the runtime limit will make derivation fail.

**2 · Separate unpredictable secrets from deterministic lookups.**

```ts part=build-docuflow-auth-sessions-src-auth-password-ts
const DUMMY_SALT = randomBytes(32).toString('hex');
const DUMMY_HASH = Buffer.alloc(SCRYPT_KEY_LENGTH);

export function generateOpaqueSecret(): string {
  return randomBytes(32).toString('hex'); // 256 bits -> 64 hex chars
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
```

The dummy inputs exist only for absent accounts. Generate two secrets and check the 64-character hex format. Hashing the same token twice must give the same lookup value. A human password needs the slower salted derivation below.

**3 · Wrap asynchronous scrypt in a promise so authentication can wait for completion.**

```ts part=build-docuflow-auth-sessions-src-auth-password-ts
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
```

Pass the same salt representation on registration and verification. Reject on operational errors so the caller can distinguish an unavailable resource from an incorrect password. Check that a valid call resolves to 64 bytes.

::::exercise{id="build-docuflow-auth-sessions-src-auth-password-ts-4" type="your-turn" title="Salt each new password independently"}

Continue `src/auth/password.ts` at the current insertion point. Write hashNewPassword(password: string). Check both length bounds before doing expensive work. Return saltHex and hashBuffer using the helper functions above.

:::hint
Use the exported password constants. Reject input outside the inclusive range.
:::

:::hint
Generate a fresh salt for every call and await the derivation before returning.
:::

:::solution
```ts part=build-docuflow-auth-sessions-src-auth-password-ts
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
```

Hash the same valid fixture twice. Both stored pairs should differ, while repeating derivation with the first salt should reproduce its bytes. This length policy counts JavaScript UTF-16 code units.
:::
::::

**5 · Perform a derivation for absent accounts as well as known ones.**

```ts part=build-docuflow-auth-sessions-src-auth-password-ts
/**
 * Performs constant-work password verification even when no user row exists,
 * reducing timing differences without guaranteeing equal request latency.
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

The equality primitive requires equal buffer sizes. Use the dummy buffer on missing or incompatible rows, then return false unconditionally. Test missing, wrong and correct cases. Similar work reduces an obvious timing difference without guaranteeing identical request times.

::::complete-implementation{id="build-docuflow-auth-sessions-src-auth-password-ts" file="src/auth/password.ts" title="password.ts" assembled="true"}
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
  maxmem: 160 * 1024 * 1024, // 160 MiB ceiling for roughly 128 MiB of work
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
 * reducing timing differences without guaranteeing equal request latency.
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
::::

---

### Connect to the existing database module

Later files use shorter names for the providers you created in Module 4. Create the directory `src/db`. Keep `src/database` intact. Create `src/db/db.service.ts` with this complete re-export.

```ts
export { DatabaseService as DbService } from '../database/database.service.js';
```

The alias preserves the original constructor identity so Nest can resolve the existing provider. A new subclass would introduce a distinct injection token. Create `src/db/db.module.ts` the same way.

```ts
export { DatabaseModule as DbModule } from '../database/database.module.js';
```

Keep one module registration. Build and verify that both paths resolve before importing them into authentication. If the database module already appears in AppModule, retain it once and add AuthModule alongside it. Preserve any other providers and imports.

## Step 3: Build `AuthService` (`src/auth/auth.service.ts`)

Create `src/auth/auth.service.ts`. It owns:
1. **`provisionUser`**: Validates inputs, hashes the password via `scrypt`, ensures the workspace exists (or links an existing one), inserts into `users`, and upserts `memberships` atomically inside a single database transaction.
2. **`login`**: Enforces our fixed-window login rate limit (`30` attempts per 60s window) and our `scrypt` concurrency cap (`maxConcurrentScrypt = 2`), rejecting excess traffic with **`429 Too Many Requests`** *before* allocating 128 MiB of RAM. Always decrements `activeScrypt` inside `finally`. On success, generates a 256-bit opaque token and stores only `sha256Hex(token)` in `sessions` with a 1-hour expiry (`now() + interval '1 hour'`).
3. **`logout`**: Extracts the Bearer token if present and executes `DELETE FROM sessions WHERE token_digest = $1`. Idempotent: deleting an already-deleted or malformed token does not leak existence and succeeds quietly.

**Assembly guide for `src/auth/auth.service.ts`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Import Nest exceptions, database access and the password helpers into the service boundary.**

```ts part=build-docuflow-auth-sessions-src-auth-auth-service-ts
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
```

The controller should not choose a hashing policy or issue SQL. Check that only the raw token and expiration cross the successful login boundary defined next.

**2 · Declare domain roles, the public login result and the accepted header shape.**

```ts part=build-docuflow-auth-sessions-src-auth-auth-service-ts
export type WorkspaceRole = 'reader' | 'writer' | 'admin';

export interface LoginResult {
  token: string;
  expiresAt: string;
}

const VALID_ROLES = new Set<WorkspaceRole>(['reader', 'writer', 'admin']);
const WORKSPACE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const BEARER_TOKEN_RE = /^Bearer ([a-f0-9]{64})$/;
```

A TypeScript union disappears at runtime. Retain a set for validating CLI or HTTP values. Compare a generated token with the anchored expression and try adding one extra character.

**3 · Inject the pool owner and keep admission counters on the shared provider.**

```ts part=build-docuflow-auth-sessions-src-auth-auth-service-ts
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
```

Each process owns its own counters. Creating a provider per request would erase the limit. Keep the test reset method away from HTTP routes and verify that it resets the window between tests.

**4 · Validate provisioning inputs and derive credentials before checking out a connection.**

```ts part=build-docuflow-auth-sessions-src-auth-auth-service-ts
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
```

This trusted operation is for administrators. Normalize email consistently with login. Reject unsupported roles before starting any write. Hashing outside the transaction reduces time spent holding a pool slot.

**5 · Begin the provisioning transaction and ensure its workspace exists.**

```ts part=build-docuflow-auth-sessions-src-auth-auth-service-ts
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
```

All statements must use this client. Pool-level calls could execute on other connections outside the transaction. A conflict leaves an existing workspace name unchanged. Check with a second provisioning call.

**6 · Upsert the account and retain its actual primary key.**

```ts part=build-docuflow-auth-sessions-src-auth-auth-service-ts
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
```

An email conflict changes a global password even if the requested workspace is new. Restrict this command accordingly. RETURNING supplies the existing ID on conflict. Using the candidate UUID could break the membership foreign key.

**7 · Bind the effective identity to the workspace and commit before reporting success.**

```ts part=build-docuflow-auth-sessions-src-auth-auth-service-ts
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
```

The composite conflict target changes only this user’s role here. Force an invalid membership in a disposable test and verify no new account survives. Finally releases the client on success and failure. For a failed rollback use the earlier transaction helper’s broken-client disposal policy.

**8 · Reject excessive attempts before starting expensive work.**

```ts part=build-docuflow-auth-sessions-src-auth-auth-service-ts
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
```

The window caps total attempts while the concurrent cap bounds in-flight work. A user can consume capacity for other callers in this small model. Compare the 31st sequential attempt with three overlapping attempts.

**9 · Narrow the unknown request fields and normalize only the email.**

```ts part=build-docuflow-auth-sessions-src-auth-auth-service-ts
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
```

Passwords retain spaces and case. Oversized values fail before derivation. Try a numeric password and check that no database slot is reserved. Invalid inputs share the same public response.

::::exercise{id="build-docuflow-auth-sessions-src-auth-auth-service-ts-10" type="your-turn" title="Reserve capacity and look up one candidate"}

Continue `src/auth/auth.service.ts` at the current insertion point. Increment activeScrypt before awaiting anything. Open try and use this.db.pool.query with a bound normalized email. Return only id, password_salt and password_hash in userRes. Leave try open.

:::hint
The pool result generic must describe a string ID, a string salt and a Buffer hash.
:::

:::hint
Use WHERE email = $1 and [email]. An empty rows array is an ordinary lookup miss.
:::

:::solution
```ts part=build-docuflow-auth-sessions-src-auth-auth-service-ts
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
```

Check that a missing email yields zero rows and an existing one yields exactly one. The unique constraint makes a first-row lookup meaningful. Counting this query against the limit protects memory conservatively at the cost of throughput during database stalls.
:::
::::

**11 · Verify even a missing candidate and mint a token only on success.**

```ts part=build-docuflow-auth-sessions-src-auth-auth-service-ts
      const user = userRes.rows[0];
      const isValid = await verifyPasswordConstantWork(rawPassword, user);
      if (!isValid || !user) {
        throw new UnauthorizedException('Invalid email or password');
      }

      const rawToken = generateOpaqueSecret();
      const tokenDigest = sha256Hex(rawToken);
```

The explicit user check also narrows the row for TypeScript. Try a wrong password and confirm no INSERT follows. Only the digest should reach the sessions table.

**12 · Let PostgreSQL assign the expiry and return its value to the client.**

```ts part=build-docuflow-auth-sessions-src-auth-auth-service-ts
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
```

Using the stored timestamp avoids a second expiration calculation on a differently skewed clock. If insertion fails, the raw secret never leaves the method. Finally releases capacity even on failure. Test a refused login followed by a valid one.

::::exercise{id="build-docuflow-auth-sessions-src-auth-auth-service-ts-13" type="your-turn" title="Revoke exactly one session"}

Continue `src/auth/auth.service.ts` at the current insertion point. Implement async logout(authorizationHeader: string or undefined) returning Promise<void>. Ignore malformed headers and delete by digest with a parameterized query. End the class. Replaying logout must succeed.

:::hint
The first capture of BEARER_TOKEN_RE contains only the token. Hash it without the scheme.
:::

:::hint
Delete using token_digest = $1. Affected row count zero already satisfies the postcondition.
:::

:::solution
```ts part=build-docuflow-auth-sessions-src-auth-auth-service-ts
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

Issue two sessions, revoke the first twice and check only the second digest remains. A database error must still propagate. Silently acknowledging such an error would leave a live credential after apparent logout.
:::
::::

::::complete-implementation{id="build-docuflow-auth-sessions-src-auth-auth-service-ts" file="src/auth/auth.service.ts" title="auth.service.ts" assembled="true"}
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
::::

---

## Step 4: Build `SessionsController` and `AuthModule`

Create `src/auth/sessions.controller.ts`. Notice two critical HTTP details:
1. `@Header('Cache-Control', 'no-store')` on `POST /api/v1/sessions` instructs compliant caches not to store the issued bearer token.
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

Notice that `scripts/provision-user.mjs` reads `INITIAL_PASSWORD` from the **environment**, never from `process.argv` (to keep credentials out of the command’s positional arguments):

**Assembly guide for `scripts/provision-user.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Read identity and workspace from arguments and credentials from the local environment.**

```js part=build-docuflow-auth-sessions-scripts-provision-user-mjs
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
```

Check the database target before continuing. A password typed literally in a shell assignment can still enter history. Use only disposable fixture values here. Import the compiled helper after running the build.

**2 · Validate the role, hash the password and begin a single-client transaction.**

```js part=build-docuflow-auth-sessions-scripts-provision-user-mjs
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
```

The script owns a pool independent of Nest. A role typo must exit before acquiring resources. Check that a missing password and an unknown role each produce a nonzero exit.

**3 · Persist the returned identity and its workspace role.**

```js part=build-docuflow-auth-sessions-scripts-provision-user-mjs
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
```

The conflict branch retains the original account ID. Inspect the membership parameter array and confirm it uses the returned ID. Running twice with the same email must not create two users.

**4 · Announce success only after commit and clean up both levels of ownership.**

```js part=build-docuflow-auth-sessions-scripts-provision-user-mjs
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

Rollback covers failures before commit. Releasing a checked-out client lets pool.end finish. Check that the process exits without Ctrl+C and review the duplication with provisionUser. A shared transactional function would reduce future drift.

::::complete-implementation{id="build-docuflow-auth-sessions-scripts-provision-user-mjs" file="scripts/provision-user.mjs" title="provision-user.mjs" assembled="true"}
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
::::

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

Update the existing test.include field in `vitest.config.ts` to `['test/**/*.spec.ts', 'test/**/*.test.ts']` so Vitest discovers both naming conventions. Keep the other settings. Set DATABASE_URL to a dedicated disposable database, apply the migrations there and confirm the target before continuing.

## Step 6: Automated Tests (`test/auth-sessions.test.ts`)

Create `test/auth-sessions.test.ts` to verify login, digest-only session persistence, `Cache-Control: no-store`, invalid credentials, oversized password rejection, logout revocation, and `429` concurrency/rate-limit protection.

**Assembly guide for `test/auth-sessions.test.ts`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Resolve application providers from the same compiled module graph that serves requests.**

```ts part=build-docuflow-auth-sessions-test-auth-sessions-test-ts
// test/auth-sessions.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../dist/app.module.js';
import { DbService } from '../dist/db/db.service.js';
import { AuthService } from '../dist/auth/auth.service.js';
import { sha256Hex } from '../dist/auth/password.js';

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
```

Compile the app before testing so Nest sees emitted decorator metadata. Use an isolated, migrated test database only. The fixture below deletes identity rows and must never point at shared data.

**2 · Reset admission state and seed a known identity before each case.**

```ts part=build-docuflow-auth-sessions-test-auth-sessions-test-ts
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
```

Delete dependent rows first to respect foreign keys. Parallel suites sharing this database can delete each other’s fixtures. Use separate databases or run suites serially. Verify the fixture can authenticate before testing failures.

**3 · Compare client-visible token material with the database representation.**

```ts part=build-docuflow-auth-sessions-test-auth-sessions-test-ts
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
```

An uppercase email checks normalization. Assert format and cache policy at the HTTP layer, then compute the digest independently from the returned token. Inspecting just a successful status would miss plaintext storage.

**4 · Compare wrong, unknown and oversized credentials.**

```ts part=build-docuflow-auth-sessions-test-auth-sessions-test-ts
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
```

All should yield 401 for different internal reasons. Verify no session row is created. These status assertions do not measure timing or prove equal computational cost.

::::exercise{id="build-docuflow-auth-sessions-test-auth-sessions-test-ts-5" type="testing-challenge" title="Test repeated revocation"}

Continue `test/auth-sessions.test.ts` at the current insertion point. Log in as the seeded Alice, pass the returned bearer to DELETE /api/v1/sessions twice, expect 204 both times and check the session table after the first request.

:::hint
Use the same server and the token from the successful response.
:::

:::hint
Count rows with count(*)::int to get a JavaScript number. This suite starts with one session.
:::

:::solution
```ts part=build-docuflow-auth-sessions-test-auth-sessions-test-ts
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
```

The intermediate count distinguishes deletion from a controller that always returns 204. Remove the DELETE statement temporarily and confirm this check fails. Restoring it should also leave the second call successful.
:::
::::

**6 · Generate overlapping requests to observe rejection under load.**

```ts part=build-docuflow-auth-sessions-test-auth-sessions-test-ts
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

The cap limits simultaneous work, so the expected distribution assumes all five requests arrive before the first derivation finishes. If scheduling changes, hold the derivation behind a controlled promise in a unit test to establish the overlap deterministically.

::::complete-implementation{id="build-docuflow-auth-sessions-test-auth-sessions-test-ts" file="test/auth-sessions.test.ts" title="auth-sessions.test.ts" assembled="true"}
```ts
// test/auth-sessions.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../dist/app.module.js';
import { DbService } from '../dist/db/db.service.js';
import { AuthService } from '../dist/auth/auth.service.js';
import { sha256Hex } from '../dist/auth/password.js';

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
::::

Run the suite:

```bash
npm run build && npx vitest run test/auth-sessions.test.ts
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
