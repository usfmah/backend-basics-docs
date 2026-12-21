## Milestone 4 (Part 2): Securing Every Workspace Route and SQL Query

In [DocuFlow Milestone 4: Users, Password Hashing, and Revocable Sessions](/lesson/docuflow-auth-sessions), we added `users`, `memberships`, and `sessions`, implemented `scrypt` login, and built immediate logout revocation.

However, our document routes (`/api/v1/workspaces/:workspaceId/documents`) still do not check `Authorization: Bearer <token>` or workspace roles! In **Part 2 of Milestone 4**, we close the security perimeter completely by applying [RBAC, Multi-Tenancy Models, and Tenant Isolation Boundaries](/lesson/rbac-multitenancy-isolation) and [Middleware, Pipes, Guards, Interceptors, and Exception Filters](/lesson/nestjs-request-lifecycle):

1. Build **`WorkspaceAccessGuard`** to enforce:
   - Valid `Authorization: Bearer <64-hex-token>` header (`401 Unauthorized` if missing or malformed).
   - Live, non-expired session in PostgreSQL (`401 Unauthorized` if revoked or expired).
   - Live membership in the target `:workspaceId` (`403 Forbidden` if not a member or workspace does not exist—preventing workspace enumeration).
   - Strict role enforcement: `reader` (`GET`/`HEAD` only), `writer` (document mutations), and `admin` (workspace settings routes decorated with `@RequireRole('admin')`).
   - Attaching a strongly typed `AuthenticatedPrincipal` onto `req.principal` for downstream controllers and audit logs.
2. Add a **`WorkspaceSettingsController`** (`GET` and `PATCH /api/v1/workspaces/:workspaceId/settings`) requiring `admin` role to prove role separation between `writer` and `admin`.
3. Audit **every single SQL query** in `PgDocumentsRepository` to guarantee mandatory `workspace_id = $1` tenant scoping (defense-in-depth against BOLA/IDOR).
4. Write a comprehensive **Vitest + Supertest security test suite** proving role boundaries, revoked session rejection, live membership revocation, and cross-tenant isolation.

---

## Request Security Pipeline and Architecture

```mermaid
flowchart TD
    Req["HTTP Request (/api/v1/workspaces/:workspaceId/...)"] --> Parse{"1. Valid Bearer 64-hex regex?"}
    Parse -->|"No"| E401A["401 Unauthorized"]
    Parse -->|"Yes"| Query["2. Single SQL Join: sessions + users + LEFT JOIN memberships (workspace_id = $2, expires_at > now())"]
    Query --> Live{"3. Live session row found?"}
    Live -->|"No (Unknown / Revoked / Expired)"| E401B["401 Unauthorized"]
    Live -->|"Yes"| Member{"4. Membership row present for workspaceId?"}
    Member -->|"No"| E403A["403 Forbidden (No enumeration leak)"]
    Member -->|"Yes"| Role{"5. Role satisfies @RequireRole or HTTP method?"}
    Role -->|"No"| E403B["403 Forbidden"]
    Role -->|"Yes"| Attach["6. Attach req.principal (userId, email, workspaceId, role)"]
    Attach --> Handler["7. Controller -> Service -> PgDocumentsRepository (WHERE workspace_id = $1 ...)"]
```

### Files Added or Modified

```text
docuflow/
├── src/
│   ├── auth/
│   │   ├── principal.ts                       (NEW: AuthenticatedPrincipal, @CurrentPrincipal, @RequireRole)
│   │   ├── workspace-access.guard.ts          (NEW: NestJS CanActivate guard)
│   │   └── auth.module.ts                     (MODIFIED: export WorkspaceAccessGuard)
│   ├── documents/
│   │   ├── documents.controller.ts            (MODIFIED: @UseGuards(WorkspaceAccessGuard))
│   │   └── pg-documents.repository.ts         (AUDITED: mandatory workspace_id = $1 on every query)
│   ├── workspaces/
│   │   ├── workspace-settings.controller.ts   (NEW: admin-only workspace settings endpoint)
│   │   └── workspaces.module.ts               (NEW)
│   └── app.module.ts                          (MODIFIED: register WorkspacesModule)
└── test/
    └── rbac-isolation.test.ts                 (NEW: full RBAC + cross-tenant security tests)
```

---

## Step 1: Define the Principal Type and Route Decorators (`src/auth/principal.ts`)

Create `src/auth/principal.ts`. Instead of sprinkling raw `req.user` casts across controllers, we define an explicit `AuthenticatedPrincipal` interface, a `@CurrentPrincipal()` parameter decorator, and a `@RequireRole(...)` metadata decorator so controllers declare admin-only routes cleanly.

```ts
// src/auth/principal.ts
import {
  createParamDecorator,
  SetMetadata,
  type ExecutionContext,
} from '@nestjs/common';
import type { WorkspaceRole } from './auth.service.js';

export interface AuthenticatedPrincipal {
  userId: string;
  email: string;
  workspaceId: string;
  role: WorkspaceRole;
}

export const REQUIRED_ROLE_KEY = 'docuflow:required_role';

/**
 * Declares an explicit minimum role for a controller or handler.
 * When omitted, WorkspaceAccessGuard applies HTTP-method defaults:
 *   - GET / HEAD -> reader | writer | admin
 *   - POST / PATCH / PUT / DELETE -> writer | admin
 */
export const RequireRole = (role: WorkspaceRole) =>
  SetMetadata(REQUIRED_ROLE_KEY, role);

export const CurrentPrincipal = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthenticatedPrincipal => {
    const req = ctx.switchToHttp().getRequest<{ principal?: AuthenticatedPrincipal }>();
    if (!req.principal) {
      throw new Error('AuthenticatedPrincipal missing — is WorkspaceAccessGuard applied?');
    }
    return req.principal;
  },
);
```

---

## Step 2: Implement `WorkspaceAccessGuard` (`src/auth/workspace-access.guard.ts`)

Create `src/auth/workspace-access.guard.ts`. Study the SQL query carefully—using `LEFT JOIN memberships` on `sessions JOIN users` accomplishes two things in **one single database round-trip**:

1. If `rows.length === 0`, the session token is missing, expired, or revoked -> throw **`401 Unauthorized`**.
2. If `rows.length === 1` and `row.role === null`, the caller's session is valid, but they do not belong to `req.params.workspaceId` (or that workspace does not exist) -> throw **`403 Forbidden`**.

Why is returning `401` for revoked/expired tokens and `403` for missing workspace membership better than returning `false` from `canActivate`? In NestJS, returning `false` from `canActivate` always triggers `403 Forbidden`—even when the session token was revoked or expired! Clients (and automated token-refresh logic) rely on `401 Unauthorized` to know "my session is dead; prompt for login" versus `403 Forbidden` to know "my session is valid, but I lack permission in this workspace."

**Assembly guide for `src/auth/workspace-access.guard.ts`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Define a request type carrying a verified principal and a rank ordering for the three roles.**

```ts part=build-docuflow-rbac-tenant-isolation-src-auth-workspace-access-guard-ts
// src/auth/workspace-access.guard.ts
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DbService } from '../db/db.service.js';
import { sha256Hex } from './password.js';
import type { WorkspaceRole } from './auth.service.js';
import {
  REQUIRED_ROLE_KEY,
  type AuthenticatedPrincipal,
} from './principal.js';

const BEARER_TOKEN_RE = /^Bearer ([a-f0-9]{64})$/;
const READ_METHODS = new Set(['GET', 'HEAD']);

const ROLE_RANK: Record<WorkspaceRole, number> = {
  reader: 1,
  writer: 2,
  admin: 3,
};

interface GuardRequest {
  method: string;
  headers: { authorization?: string };
  params: { workspaceId?: string };
  principal?: AuthenticatedPrincipal;
}
```

Ensure only the guard populates the principal. Compare reader and writer ranks. A single rank works because this policy is hierarchical. Independent capabilities would need a different representation.

**2 · Require a bearer and route workspace before querying for membership.**

```ts part=build-docuflow-rbac-tenant-isolation-src-auth-workspace-access-guard-ts
@Injectable()
export class WorkspaceAccessGuard implements CanActivate {
  constructor(
    private readonly db: DbService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<GuardRequest>();
    const match = BEARER_TOKEN_RE.exec(req.headers.authorization ?? '');
    if (!match) {
      throw new UnauthorizedException('Missing or invalid Bearer token');
    }

    const workspaceId = req.params?.workspaceId;
    if (!workspaceId) {
      throw new ForbiddenException('Workspace context required');
    }

    const tokenDigest = sha256Hex(match[1]);
```

Reject missing identity with 401. A workspace route without its scope must fail closed. Inspect that only the digest is passed into the query.

**3 · Resolve current session and membership in one statement.**

```ts part=build-docuflow-rbac-tenant-isolation-src-auth-workspace-access-guard-ts
    const result = await this.db.pool.query<{
      user_id: string;
      email: string;
      role: WorkspaceRole | null;
    }>(
      `SELECT u.id AS user_id, u.email, m.role
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN memberships m
         ON m.user_id = u.id AND m.workspace_id = $2
       WHERE s.token_digest = $1
         AND s.expires_at > now()`,
      [tokenDigest, workspaceId],
    );
```

The left join retains a valid identity without membership. Putting workspace_id in WHERE instead could collapse that distinction. Inspect the role returned for a nonmember and the row count for an expired token.

::::exercise{id="build-docuflow-rbac-tenant-isolation-src-auth-workspace-access-guard-ts-4" type="your-turn" title="Translate the two lookup failures"}

Continue `src/auth/workspace-access.guard.ts` at the current insertion point. Read the first query row. Throw UnauthorizedException for a missing row and ForbiddenException for a null role. Keep the role narrowed for later checks. Avoid disclosing whether the workspace exists.

:::hint
The expiry predicate removes the whole session row.
:::

:::hint
A valid token outside the tenant still has a user_id. Test row first and role second.
:::

:::solution
```ts part=build-docuflow-rbac-tenant-isolation-src-auth-workspace-access-guard-ts
    const row = result.rows[0];
    if (!row) {
      // Unknown, expired, or revoked session
      throw new UnauthorizedException('Session expired or revoked');
    }

    if (!row.role) {
      // Valid session, but no membership in target workspace (or workspace does not exist)
      throw new ForbiddenException('Access to workspace denied');
    }
```

Compare an expired credential with a live nonmember. The former needs authentication again. The latter cannot gain permission by signing in again. Probe an unknown workspace with that live token and expect the same 403.
:::
::::

**5 · Apply explicit method policy before defaults and attach only a verified identity.**

```ts part=build-docuflow-rbac-tenant-isolation-src-auth-workspace-access-guard-ts
    const explicitRequiredRole = this.reflector.getAllAndOverride<
      WorkspaceRole | undefined
    >(REQUIRED_ROLE_KEY, [context.getHandler(), context.getClass()]);

    const requiredRole: WorkspaceRole =
      explicitRequiredRole ?? (READ_METHODS.has(req.method) ? 'reader' : 'writer');

    if (ROLE_RANK[row.role] < ROLE_RANK[requiredRole]) {
      throw new ForbiddenException(
        `Requires workspace role "${requiredRole}" or higher`,
      );
    }

    req.principal = {
      userId: row.user_id,
      email: row.email,
      workspaceId,
      role: row.role,
    };

    return true;
  }
}
```

The handler metadata can override the class requirement. Check an admin-only PATCH against a writer. Populate the request after authorization so downstream handlers cannot observe an unverified principal.

::::complete-implementation{id="build-docuflow-rbac-tenant-isolation-src-auth-workspace-access-guard-ts" file="src/auth/workspace-access.guard.ts" title="workspace-access.guard.ts" assembled="true"}
```ts
// src/auth/workspace-access.guard.ts
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DbService } from '../db/db.service.js';
import { sha256Hex } from './password.js';
import type { WorkspaceRole } from './auth.service.js';
import {
  REQUIRED_ROLE_KEY,
  type AuthenticatedPrincipal,
} from './principal.js';

const BEARER_TOKEN_RE = /^Bearer ([a-f0-9]{64})$/;
const READ_METHODS = new Set(['GET', 'HEAD']);

const ROLE_RANK: Record<WorkspaceRole, number> = {
  reader: 1,
  writer: 2,
  admin: 3,
};

interface GuardRequest {
  method: string;
  headers: { authorization?: string };
  params: { workspaceId?: string };
  principal?: AuthenticatedPrincipal;
}
@Injectable()
export class WorkspaceAccessGuard implements CanActivate {
  constructor(
    private readonly db: DbService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<GuardRequest>();
    const match = BEARER_TOKEN_RE.exec(req.headers.authorization ?? '');
    if (!match) {
      throw new UnauthorizedException('Missing or invalid Bearer token');
    }

    const workspaceId = req.params?.workspaceId;
    if (!workspaceId) {
      throw new ForbiddenException('Workspace context required');
    }

    const tokenDigest = sha256Hex(match[1]);
    const result = await this.db.pool.query<{
      user_id: string;
      email: string;
      role: WorkspaceRole | null;
    }>(
      `SELECT u.id AS user_id, u.email, m.role
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN memberships m
         ON m.user_id = u.id AND m.workspace_id = $2
       WHERE s.token_digest = $1
         AND s.expires_at > now()`,
      [tokenDigest, workspaceId],
    );
    const row = result.rows[0];
    if (!row) {
      // Unknown, expired, or revoked session
      throw new UnauthorizedException('Session expired or revoked');
    }

    if (!row.role) {
      // Valid session, but no membership in target workspace (or workspace does not exist)
      throw new ForbiddenException('Access to workspace denied');
    }
    const explicitRequiredRole = this.reflector.getAllAndOverride<
      WorkspaceRole | undefined
    >(REQUIRED_ROLE_KEY, [context.getHandler(), context.getClass()]);

    const requiredRole: WorkspaceRole =
      explicitRequiredRole ?? (READ_METHODS.has(req.method) ? 'reader' : 'writer');

    if (ROLE_RANK[row.role] < ROLE_RANK[requiredRole]) {
      throw new ForbiddenException(
        `Requires workspace role "${requiredRole}" or higher`,
      );
    }

    req.principal = {
      userId: row.user_id,
      email: row.email,
      workspaceId,
      role: row.role,
    };

    return true;
  }
}
```
::::

Export `WorkspaceAccessGuard` from `src/auth/auth.module.ts`:

```ts
// src/auth/auth.module.ts
import { Module } from '@nestjs/common';
import { DbModule } from '../db/db.module.js';
import { AuthService } from './auth.service.js';
import { SessionsController } from './sessions.controller.js';
import { WorkspaceAccessGuard } from './workspace-access.guard.js';

@Module({
  imports: [DbModule],
  controllers: [SessionsController],
  providers: [AuthService, WorkspaceAccessGuard],
  exports: [AuthService, WorkspaceAccessGuard],
})
export class AuthModule {}
```

---

## Step 3: Guard `DocumentsController` and Add Admin `WorkspaceSettingsController`

First, attach `@UseGuards(WorkspaceAccessGuard)` at the class level of `src/documents/documents.controller.ts` (and make sure `DocumentsModule` imports `AuthModule`):

```ts
// src/documents/documents.controller.ts (class header excerpt)
import { Controller, UseGuards } from '@nestjs/common';
import { WorkspaceAccessGuard } from '../auth/workspace-access.guard.js';

@Controller('api/v1/workspaces/:workspaceId/documents')
@UseGuards(WorkspaceAccessGuard)
export class DocumentsController {
  // All GET/HEAD routes automatically require reader|writer|admin.
  // All POST/PATCH/DELETE routes automatically require writer|admin.
}
```

Next, create `src/workspaces/workspace-settings.controller.ts` to expose workspace metadata and quota settings restricted strictly to `admin` members for mutations:

**Assembly guide for `src/workspaces/workspace-settings.controller.ts`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Register the controller with the workspace guard.**

```ts part=build-docuflow-rbac-tenant-isolation-src-workspaces-workspace-settings-controller-ts
// src/workspaces/workspace-settings.controller.ts
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Patch,
  UseGuards,
} from '@nestjs/common';
import { DbService } from '../db/db.service.js';
import { WorkspaceAccessGuard } from '../auth/workspace-access.guard.js';
import {
  CurrentPrincipal,
  RequireRole,
  type AuthenticatedPrincipal,
} from '../auth/principal.js';

@Controller('api/v1/workspaces/:workspaceId/settings')
@UseGuards(WorkspaceAccessGuard)
export class WorkspaceSettingsController {
  constructor(private readonly db: DbService) {}
```

Check that the class decorator protects both methods. Inject the same database provider used by the guard to avoid opening another pool.

**2 · Read settings through a guarded workspace route.**

```ts part=build-docuflow-rbac-tenant-isolation-src-workspaces-workspace-settings-controller-ts
  @Get()
  async getSettings(
    @Param('workspaceId') workspaceId: string,
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
  ) {
    const res = await this.db.pool.query<{
      id: string;
      name: string;
      quota_bytes: string;
      used_bytes: string;
    }>(
      `SELECT id, name, quota_bytes, used_bytes
       FROM workspaces
       WHERE id = $1`,
      [workspaceId],
    );
    const ws = res.rows[0];
    if (!ws) throw new NotFoundException('Workspace not found');
    return {
      workspaceId: ws.id,
      name: ws.name,
      quotaBytes: Number(ws.quota_bytes),
      usedBytes: Number(ws.used_bytes),
      viewerRole: principal.role,
    };
  }
```

The guard handles membership while the query still limits results to the route tenant. Inspect how quota values are represented because database bigint values may exceed safe JavaScript integer precision.

**3 · Restrict settings updates to admins and validate the name before writing.**

```ts part=build-docuflow-rbac-tenant-isolation-src-workspaces-workspace-settings-controller-ts
  @Patch()
  @RequireRole('admin')
  async updateSettings(
    @Param('workspaceId') workspaceId: string,
    @Body() body: { name?: unknown } | undefined,
  ) {
    if (
      typeof body?.name !== 'string' ||
      body.name.trim().length < 1 ||
      body.name.trim().length > 120
    ) {
      throw new BadRequestException('name must be a non-empty string up to 120 chars');
    }

    const res = await this.db.pool.query<{ id: string; name: string }>(
      `UPDATE workspaces
       SET name = $2
       WHERE id = $1
       RETURNING id, name`,
      [workspaceId, body.name.trim()],
    );
    if (!res.rows[0]) throw new NotFoundException('Workspace not found');
    return { workspaceId: res.rows[0].id, name: res.rows[0].name };
  }
}
```

A bound name and route ID keep data separate from SQL syntax. Verify empty input gets 400 for an admin, while a writer is rejected before the update. RETURNING avoids a second lookup.

::::complete-implementation{id="build-docuflow-rbac-tenant-isolation-src-workspaces-workspace-settings-controller-ts" file="src/workspaces/workspace-settings.controller.ts" title="workspace-settings.controller.ts" assembled="true"}
```ts
// src/workspaces/workspace-settings.controller.ts
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Patch,
  UseGuards,
} from '@nestjs/common';
import { DbService } from '../db/db.service.js';
import { WorkspaceAccessGuard } from '../auth/workspace-access.guard.js';
import {
  CurrentPrincipal,
  RequireRole,
  type AuthenticatedPrincipal,
} from '../auth/principal.js';

@Controller('api/v1/workspaces/:workspaceId/settings')
@UseGuards(WorkspaceAccessGuard)
export class WorkspaceSettingsController {
  constructor(private readonly db: DbService) {}
  @Get()
  async getSettings(
    @Param('workspaceId') workspaceId: string,
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
  ) {
    const res = await this.db.pool.query<{
      id: string;
      name: string;
      quota_bytes: string;
      used_bytes: string;
    }>(
      `SELECT id, name, quota_bytes, used_bytes
       FROM workspaces
       WHERE id = $1`,
      [workspaceId],
    );
    const ws = res.rows[0];
    if (!ws) throw new NotFoundException('Workspace not found');
    return {
      workspaceId: ws.id,
      name: ws.name,
      quotaBytes: Number(ws.quota_bytes),
      usedBytes: Number(ws.used_bytes),
      viewerRole: principal.role,
    };
  }
  @Patch()
  @RequireRole('admin')
  async updateSettings(
    @Param('workspaceId') workspaceId: string,
    @Body() body: { name?: unknown } | undefined,
  ) {
    if (
      typeof body?.name !== 'string' ||
      body.name.trim().length < 1 ||
      body.name.trim().length > 120
    ) {
      throw new BadRequestException('name must be a non-empty string up to 120 chars');
    }

    const res = await this.db.pool.query<{ id: string; name: string }>(
      `UPDATE workspaces
       SET name = $2
       WHERE id = $1
       RETURNING id, name`,
      [workspaceId, body.name.trim()],
    );
    if (!res.rows[0]) throw new NotFoundException('Workspace not found');
    return { workspaceId: res.rows[0].id, name: res.rows[0].name };
  }
}
```
::::

Register `WorkspaceSettingsController` inside `src/workspaces/workspaces.module.ts` and import `WorkspacesModule` in `src/app.module.ts`:

```ts
// src/workspaces/workspaces.module.ts
import { Module } from '@nestjs/common';
import { DbModule } from '../db/db.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { WorkspaceSettingsController } from './workspace-settings.controller.js';

@Module({
  imports: [DbModule, AuthModule],
  controllers: [WorkspaceSettingsController],
})
export class WorkspacesModule {}
```

---

## Step 4: Defense-in-Depth SQL Tenant Scoping Audit (`PgDocumentsRepository`)

Now perform a line-by-line security audit of **every SQL statement** in `src/documents/pg-documents.repository.ts`. Remember the BOLA lesson from [RBAC, Multi-Tenancy Models, and Tenant Isolation Boundaries](/lesson/rbac-multitenancy-isolation): `WorkspaceAccessGuard` proves the user belongs to `req.params.workspaceId`, **not** that `req.params.documentId` belongs to that workspace!

Verify that **every single query** enforces `workspace_id = $1`:

| Operation | Required SQL Predicate | What Happens on Cross-Tenant ID Probe? |
| :--- | :--- | :--- |
| **`create`** | `INSERT INTO documents (id, workspace_id, title, mime_type, status) VALUES ($1, $2, ...)` using route `workspaceId` (never `req.body`) | Impossible to insert into another workspace. |
| **`findById`** | `SELECT ... FROM documents WHERE workspace_id = $1 AND id = $2` | Returns 0 rows -> controller returns **`404 Not Found`** (zero existence leak). |
| **`list`** | `SELECT ... FROM documents WHERE workspace_id = $1 ORDER BY updated_at DESC, id ASC LIMIT $2` | Only returns rows from caller's authorized workspace. |
| **`updateTitle`** | `UPDATE documents SET title = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2 RETURNING ...` | Affects 0 rows -> returns **`404 Not Found`**. |
| **`delete`** | `DELETE FROM documents WHERE workspace_id = $1 AND id = $2` | Affects 0 rows -> returns **`404 Not Found`**. |

If any query in your repository currently uses `WHERE id = $1` alone, refactor it immediately so `workspaceId` is always `$1` and the `WHERE` clause always filters `workspace_id = $1`.

---

## Step 5: Write Full RBAC and Cross-Tenant Security Tests (`test/rbac-isolation.test.ts`)

Security guarantees are only real when proven by automated tests that try to break them. Create `test/rbac-isolation.test.ts` covering every role boundary, session revocation case, live membership removal, and cross-tenant BOLA probe:

**Assembly guide for `test/rbac-isolation.test.ts`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Provision identities through a helper and use real login responses as test inputs.**

```ts part=build-docuflow-rbac-tenant-isolation-test-rbac-isolation-test-ts
// test/rbac-isolation.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../dist/app.module.js';
import { configureApp } from '../dist/app.setup.js';
import { DbService } from '../dist/db/db.service.js';
import { AuthService, type WorkspaceRole } from '../dist/auth/auth.service.js';

describe('DocuFlow Milestone 4 Part 2 — Workspace RBAC & Tenant Isolation', () => {
  let app: INestApplication;
  let db: DbService;
  let authService: AuthService;

  async function loginAs(
    email: string,
    workspaceId: string,
    role: WorkspaceRole,
  ): Promise<string> {
    const password = 'cedar-lantern-river-99';
    await authService.provisionUser({ email, password, workspaceId, role });
    const res = await request(app.getHttpServer())
      .post('/api/v1/sessions')
      .send({ email, password })
      .expect(201);
    return `Bearer ${res.body.token}`;
  }
```

Use only a disposable migrated database. This suite deletes shared rows. The helper distinguishes account creation from authentication so a fixture error fails before a role assertion.

**2 · Bootstrap the guarded app and reset the database before each case.**

```ts part=build-docuflow-rbac-tenant-isolation-test-rbac-isolation-test-ts
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    db = app.get(DbService);
    authService = app.get(AuthService);
  });

  beforeEach(async () => {
    authService.resetRateLimitsForTest();
    await db.pool.query('DELETE FROM documents');
    await db.pool.query('DELETE FROM sessions');
    await db.pool.query('DELETE FROM memberships');
    await db.pool.query('DELETE FROM users');
    await db.pool.query('DELETE FROM workspaces');
  });

  afterAll(async () => {
    await app.close();
  });
```

Clean up in dependency order. Reset admission state to prevent earlier test attempts from producing unrelated 429s. Run this suite separately from other writers.

**3 · Compare missing credentials, logout and natural expiry.**

```ts part=build-docuflow-rbac-tenant-isolation-test-rbac-isolation-test-ts
  it('rejects unauthenticated requests, malformed tokens, revoked tokens, and expired tokens with 401', async () => {
    const server = app.getHttpServer();
    const acmeDocs = '/api/v1/workspaces/ws_acme/documents';

    await request(server).get(acmeDocs).expect(401);
    await request(server)
      .get(acmeDocs)
      .set('Authorization', 'Bearer not-a-64-hex-token')
      .expect(401);

    const readerAuth = await loginAs('reader@acme.example', 'ws_acme', 'reader');
    await request(server).get(acmeDocs).set('Authorization', readerAuth).expect(200);

    // Logout immediately invalidates the token
    await request(server)
      .delete('/api/v1/sessions')
      .set('Authorization', readerAuth)
      .expect(204);
    await request(server).get(acmeDocs).set('Authorization', readerAuth).expect(401);

    // Expired session rejected at query time
    const expiredAuth = await loginAs('exp@acme.example', 'ws_acme', 'reader');
    await db.pool.query(
      "UPDATE sessions SET expires_at = now() - interval '1 second'",
    );
    await request(server).get(acmeDocs).set('Authorization', expiredAuth).expect(401);
  });
```

Reuse a token that worked before deletion. Modify expiry directly to avoid sleeping. Check for 401 on the very next request in both cases.

**4 · Prove read permissions without granting mutations.**

```ts part=build-docuflow-rbac-tenant-isolation-test-rbac-isolation-test-ts
  it('enforces reader, writer, and admin role boundaries strictly', async () => {
    const server = app.getHttpServer();
    const acmeDocs = '/api/v1/workspaces/ws_acme/documents';
    const acmeSettings = '/api/v1/workspaces/ws_acme/settings';

    const readerAuth = await loginAs('reader@acme.example', 'ws_acme', 'reader');
    const writerAuth = await loginAs('writer@acme.example', 'ws_acme', 'writer');
    const adminAuth = await loginAs('admin@acme.example', 'ws_acme', 'admin');

    // Reader: GET allowed, POST document forbidden, PATCH settings forbidden
    await request(server).get(acmeDocs).set('Authorization', readerAuth).expect(200);
    await request(server)
      .post(acmeDocs)
      .set('Authorization', readerAuth)
      .send({ title: 'Reader Attempt', mimeType: 'text/plain' })
      .expect(403);
    await request(server)
      .patch(acmeSettings)
      .set('Authorization', readerAuth)
      .send({ name: 'Hijacked Name' })
      .expect(403);
```

Use the same identity on both requests. A valid create body prevents an unrelated 400 from masking a missing role check. Check for an explicit 403.

**5 · Distinguish writing documents from administering the workspace.**

```ts part=build-docuflow-rbac-tenant-isolation-test-rbac-isolation-test-ts
    // Writer: POST document allowed, PATCH workspace settings forbidden
    const created = await request(server)
      .post(acmeDocs)
      .set('Authorization', writerAuth)
      .send({ title: 'Q4 Report', mimeType: 'application/pdf' })
      .expect(201);
    expect(created.body.id).toBeTruthy();

    await request(server)
      .patch(acmeSettings)
      .set('Authorization', writerAuth)
      .send({ name: 'Writer Rename Attempt' })
      .expect(403);

    // Admin: PATCH workspace settings allowed
    const updated = await request(server)
      .patch(acmeSettings)
      .set('Authorization', adminAuth)
      .send({ name: 'Acme Corporation' })
      .expect(200);
    expect(updated.body.name).toBe('Acme Corporation');
  });
```

Change the identity while keeping the settings endpoint fixed. A writer may create a document but must fail an admin-only mutation. Confirm the positive admin control.

**6 · Create a private record and vary the route scope.**

```ts part=build-docuflow-rbac-tenant-isolation-test-rbac-isolation-test-ts
  it('prevents cross-tenant access and BOLA document ID probing across workspaces', async () => {
    const server = app.getHttpServer();
    const acmeWriter = await loginAs('alice@acme.example', 'ws_acme', 'writer');
    const globexWriter = await loginAs('bob@globex.example', 'ws_globex', 'writer');

    // Alice creates a confidential document in ws_acme
    const acmeDoc = await request(server)
      .post('/api/v1/workspaces/ws_acme/documents')
      .set('Authorization', acmeWriter)
      .send({ title: 'Acme Acquisition Plan', mimeType: 'application/pdf' })
      .expect(201);

    // Attack 1: Bob tries to access ws_acme directly -> 403 Forbidden
    await request(server)
      .get(`/api/v1/workspaces/ws_acme/documents/${acmeDoc.body.id}`)
      .set('Authorization', globexWriter)
      .expect(403);

    // Attack 2: Bob probes a non-existent workspace -> identical 403 (no enumeration)
    await request(server)
      .get('/api/v1/workspaces/ws_does_not_exist/documents')
      .set('Authorization', globexWriter)
      .expect(403);
```

Testing the victim workspace exercises the guard. Testing an unknown workspace checks disclosure. Both should refuse the nonmember before a document lookup.

**7 · Probe a foreign identifier through an authorized route.**

```ts part=build-docuflow-rbac-tenant-isolation-test-rbac-isolation-test-ts
    // Attack 3 (BOLA): Bob uses his OWN valid ws_globex URL with Alice's acmeDoc.id -> 404 Not Found!
    await request(server)
      .get(`/api/v1/workspaces/ws_globex/documents/${acmeDoc.body.id}`)
      .set('Authorization', globexWriter)
      .expect(404);

    // Attack 4 (BOLA Write): Bob tries to delete Alice's document via ws_globex -> 404 Not Found!
    await request(server)
      .delete(`/api/v1/workspaces/ws_globex/documents/${acmeDoc.body.id}`)
      .set('Authorization', globexWriter)
      .expect(404);

    // Confirm Alice's document is completely untouched
    await request(server)
      .get(`/api/v1/workspaces/ws_acme/documents/${acmeDoc.body.id}`)
      .set('Authorization', acmeWriter)
      .expect(200);
  });
```

This time the guard can pass. Verify both read and update fail at the repository boundary and use the owner’s credentials to prove the record remained unchanged.

::::exercise{id="build-docuflow-rbac-tenant-isolation-test-rbac-isolation-test-ts-8" type="testing-challenge" title="Remove a membership during a live session"}

Continue `test/rbac-isolation.test.ts` at the current insertion point. Use loginAs for `temp@acme.example` in ws_acme as writer. Prove GET on that workspace’s documents works. Delete only this membership and repeat with the same authorization. Expect 403. Close the suite.

:::hint
Filter memberships by workspace_id and the user ID from users for that email.
:::

:::hint
Keep the sessions table intact. Use the same Authorization value before and after the DELETE.
:::

:::solution
```ts part=build-docuflow-rbac-tenant-isolation-test-rbac-isolation-test-ts
  it('revokes access immediately when workspace membership is removed', async () => {
    const server = app.getHttpServer();
    const writerAuth = await loginAs('temp@acme.example', 'ws_acme', 'writer');

    await request(server)
      .get('/api/v1/workspaces/ws_acme/documents')
      .set('Authorization', writerAuth)
      .expect(200);

    // Admin removes the user from ws_acme while their session is still alive
    await db.pool.query(
      `DELETE FROM memberships
       WHERE workspace_id = 'ws_acme'
         AND user_id = (SELECT id FROM users WHERE email = 'temp@acme.example')`,
    );

    // Next request fails immediately with 403 (zero stale-token window!)
    await request(server)
      .get('/api/v1/workspaces/ws_acme/documents')
      .set('Authorization', writerAuth)
      .expect(403);
  });
});
```

A 401 would test invalidation of identity instead of authorization. A 200 suggests stale permissions. Check the session remains stored and the role is gone. A role cache would need explicit invalidation to preserve this behavior.
:::
::::

::::complete-implementation{id="build-docuflow-rbac-tenant-isolation-test-rbac-isolation-test-ts" file="test/rbac-isolation.test.ts" title="rbac-isolation.test.ts" assembled="true"}
```ts
// test/rbac-isolation.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../dist/app.module.js';
import { configureApp } from '../dist/app.setup.js';
import { DbService } from '../dist/db/db.service.js';
import { AuthService, type WorkspaceRole } from '../dist/auth/auth.service.js';

describe('DocuFlow Milestone 4 Part 2 — Workspace RBAC & Tenant Isolation', () => {
  let app: INestApplication;
  let db: DbService;
  let authService: AuthService;

  async function loginAs(
    email: string,
    workspaceId: string,
    role: WorkspaceRole,
  ): Promise<string> {
    const password = 'cedar-lantern-river-99';
    await authService.provisionUser({ email, password, workspaceId, role });
    const res = await request(app.getHttpServer())
      .post('/api/v1/sessions')
      .send({ email, password })
      .expect(201);
    return `Bearer ${res.body.token}`;
  }
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    db = app.get(DbService);
    authService = app.get(AuthService);
  });

  beforeEach(async () => {
    authService.resetRateLimitsForTest();
    await db.pool.query('DELETE FROM documents');
    await db.pool.query('DELETE FROM sessions');
    await db.pool.query('DELETE FROM memberships');
    await db.pool.query('DELETE FROM users');
    await db.pool.query('DELETE FROM workspaces');
  });

  afterAll(async () => {
    await app.close();
  });
  it('rejects unauthenticated requests, malformed tokens, revoked tokens, and expired tokens with 401', async () => {
    const server = app.getHttpServer();
    const acmeDocs = '/api/v1/workspaces/ws_acme/documents';

    await request(server).get(acmeDocs).expect(401);
    await request(server)
      .get(acmeDocs)
      .set('Authorization', 'Bearer not-a-64-hex-token')
      .expect(401);

    const readerAuth = await loginAs('reader@acme.example', 'ws_acme', 'reader');
    await request(server).get(acmeDocs).set('Authorization', readerAuth).expect(200);

    // Logout immediately invalidates the token
    await request(server)
      .delete('/api/v1/sessions')
      .set('Authorization', readerAuth)
      .expect(204);
    await request(server).get(acmeDocs).set('Authorization', readerAuth).expect(401);

    // Expired session rejected at query time
    const expiredAuth = await loginAs('exp@acme.example', 'ws_acme', 'reader');
    await db.pool.query(
      "UPDATE sessions SET expires_at = now() - interval '1 second'",
    );
    await request(server).get(acmeDocs).set('Authorization', expiredAuth).expect(401);
  });
  it('enforces reader, writer, and admin role boundaries strictly', async () => {
    const server = app.getHttpServer();
    const acmeDocs = '/api/v1/workspaces/ws_acme/documents';
    const acmeSettings = '/api/v1/workspaces/ws_acme/settings';

    const readerAuth = await loginAs('reader@acme.example', 'ws_acme', 'reader');
    const writerAuth = await loginAs('writer@acme.example', 'ws_acme', 'writer');
    const adminAuth = await loginAs('admin@acme.example', 'ws_acme', 'admin');

    // Reader: GET allowed, POST document forbidden, PATCH settings forbidden
    await request(server).get(acmeDocs).set('Authorization', readerAuth).expect(200);
    await request(server)
      .post(acmeDocs)
      .set('Authorization', readerAuth)
      .send({ title: 'Reader Attempt', mimeType: 'text/plain' })
      .expect(403);
    await request(server)
      .patch(acmeSettings)
      .set('Authorization', readerAuth)
      .send({ name: 'Hijacked Name' })
      .expect(403);
    // Writer: POST document allowed, PATCH workspace settings forbidden
    const created = await request(server)
      .post(acmeDocs)
      .set('Authorization', writerAuth)
      .send({ title: 'Q4 Report', mimeType: 'application/pdf' })
      .expect(201);
    expect(created.body.id).toBeTruthy();

    await request(server)
      .patch(acmeSettings)
      .set('Authorization', writerAuth)
      .send({ name: 'Writer Rename Attempt' })
      .expect(403);

    // Admin: PATCH workspace settings allowed
    const updated = await request(server)
      .patch(acmeSettings)
      .set('Authorization', adminAuth)
      .send({ name: 'Acme Corporation' })
      .expect(200);
    expect(updated.body.name).toBe('Acme Corporation');
  });
  it('prevents cross-tenant access and BOLA document ID probing across workspaces', async () => {
    const server = app.getHttpServer();
    const acmeWriter = await loginAs('alice@acme.example', 'ws_acme', 'writer');
    const globexWriter = await loginAs('bob@globex.example', 'ws_globex', 'writer');

    // Alice creates a confidential document in ws_acme
    const acmeDoc = await request(server)
      .post('/api/v1/workspaces/ws_acme/documents')
      .set('Authorization', acmeWriter)
      .send({ title: 'Acme Acquisition Plan', mimeType: 'application/pdf' })
      .expect(201);

    // Attack 1: Bob tries to access ws_acme directly -> 403 Forbidden
    await request(server)
      .get(`/api/v1/workspaces/ws_acme/documents/${acmeDoc.body.id}`)
      .set('Authorization', globexWriter)
      .expect(403);

    // Attack 2: Bob probes a non-existent workspace -> identical 403 (no enumeration)
    await request(server)
      .get('/api/v1/workspaces/ws_does_not_exist/documents')
      .set('Authorization', globexWriter)
      .expect(403);
    // Attack 3 (BOLA): Bob uses his OWN valid ws_globex URL with Alice's acmeDoc.id -> 404 Not Found!
    await request(server)
      .get(`/api/v1/workspaces/ws_globex/documents/${acmeDoc.body.id}`)
      .set('Authorization', globexWriter)
      .expect(404);

    // Attack 4 (BOLA Write): Bob tries to delete Alice's document via ws_globex -> 404 Not Found!
    await request(server)
      .delete(`/api/v1/workspaces/ws_globex/documents/${acmeDoc.body.id}`)
      .set('Authorization', globexWriter)
      .expect(404);

    // Confirm Alice's document is completely untouched
    await request(server)
      .get(`/api/v1/workspaces/ws_acme/documents/${acmeDoc.body.id}`)
      .set('Authorization', acmeWriter)
      .expect(200);
  });
  it('revokes access immediately when workspace membership is removed', async () => {
    const server = app.getHttpServer();
    const writerAuth = await loginAs('temp@acme.example', 'ws_acme', 'writer');

    await request(server)
      .get('/api/v1/workspaces/ws_acme/documents')
      .set('Authorization', writerAuth)
      .expect(200);

    // Admin removes the user from ws_acme while their session is still alive
    await db.pool.query(
      `DELETE FROM memberships
       WHERE workspace_id = 'ws_acme'
         AND user_id = (SELECT id FROM users WHERE email = 'temp@acme.example')`,
    );

    // Next request fails immediately with 403 (zero stale-token window!)
    await request(server)
      .get('/api/v1/workspaces/ws_acme/documents')
      .set('Authorization', writerAuth)
      .expect(403);
  });
});
```
::::

Run the entire Milestone 4 test suite:

```bash
npm run build && npx vitest run --no-file-parallelism test/auth-sessions.test.ts test/rbac-isolation.test.ts
```

**Expected Output:**

```text
 ✓ test/auth-sessions.test.ts (4 tests)
 ✓ test/rbac-isolation.test.ts (4 tests)

 Test Files  2 passed (2)
      Tests  8 passed (8)
```

---

## Troubleshooting and Debugging Guide

- **`Nest can't resolve dependencies of WorkspaceAccessGuard (DbService, ?)`:** Make sure `Reflector` is imported from `@nestjs/core` (NestJS provides `Reflector` automatically) and that `DocumentsModule` and `WorkspacesModule` both import `AuthModule` and `DbModule`.
- **Previous Milestone 2/3 tests now fail with `401 Unauthorized`:** That proves your guard works! Update your Milestone 2/3 integration tests to call `provisionUser` + `POST /api/v1/sessions` in a shared test helper and attach `.set('Authorization', bearerToken)` to all workspace requests.
- **Cross-tenant BOLA test returns `200` instead of `404`:** Inspect `PgDocumentsRepository.findById` and `delete`. Ensure the SQL `WHERE` clause includes **both** `workspace_id = $1 AND id = $2`, not `WHERE id = $1` alone.
- **Role check ignored on `PATCH /settings`:** Verify `@RequireRole('admin')` is placed on the method (not misspelled) and that `WorkspaceAccessGuard` uses `this.reflector.getAllAndOverride(...)` inspecting `[context.getHandler(), context.getClass()]`.

---

## Independent Challenges & Acceptance Criteria

**Challenges:**
1. **Static SQL Scoping Audit Script:** Write a short Node.js script `scripts/audit-tenant-sql.mjs` that scans `src/documents/pg-documents.repository.ts` and fails CI if any `SELECT`, `UPDATE`, or `DELETE` query against `documents` lacks `workspace_id`.
2. **Admin Member Management Endpoint:** Add `POST /api/v1/workspaces/:workspaceId/members` decorated with `@RequireRole('admin')` that assigns an existing user a role in that workspace, and write a Vitest test proving a `writer` gets `403` while an `admin` gets `201`.

**Acceptance Criteria:**
- [ ] `WorkspaceAccessGuard` rejects missing, malformed, expired, and revoked Bearer tokens with `401 Unauthorized`.
- [ ] `WorkspaceAccessGuard` rejects valid sessions lacking membership in `:workspaceId` (and non-existent workspaces) identically with `403 Forbidden`.
- [ ] Role hierarchy works strictly: `reader` can `GET`/`HEAD` documents only; `writer` can mutate documents but gets `403` on admin settings; `admin` can update workspace settings.
- [ ] `req.principal` is attached on authorized requests and accessible via `@CurrentPrincipal()`.
- [ ] Every SQL query in `PgDocumentsRepository` includes an explicit `workspace_id = $1` predicate, returning `404` on cross-tenant document ID probes.
- [ ] Removing a user's `memberships` row revokes workspace access immediately on the very next request.
- [ ] All tests in `test/rbac-isolation.test.ts` pass cleanly.

---

## References and Further Reading

- [NestJS Guards Documentation](https://docs.nestjs.com/guards)
- [OWASP Authorization Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)
- [OWASP API Security Top 10 — Broken Object Level Authorization](https://owasp.org/API-Security/editions/2023/en/0xa1-broken-object-level-authorization/)
