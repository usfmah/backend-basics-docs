## What We Are Building in This Lesson & Why

**Where We Left Off:** In [Lesson 14](/lesson/14-practical), you wrapped up Milestone 1 by giving DocuFlow strict JSON wire contracts (`DocumentSerializer`), clean `400`/`415` error handling, and a `100kb` body limit on `/api/v1/workspaces/:workspaceId/documents`.

Right now, though, there are **no locks on the doors**: anyone on the internet can read or delete `acme-legal`'s contracts without proving who they are!

In [Lesson 15 — Concepts](/lesson/15-concepts), Sriniously walked through **authentication** (*"who are you?"*), **authorization** (*"what are you allowed to do?"*), stateless **JWTs**, programmatic **API keys**, **RBAC**, and timing-safe password checks. Today—kicking off **Milestone 2**—we will lock down DocuFlow with real multi-tenant security:
1. **Timing-safe Login (`POST /api/v1/auth/login`):** Checks salted `scrypt` password hashes in constant time and returns a signed JWT.
2. **Dual Authentication (`AuthGuard`):** Accepts **either** `Authorization: Bearer <jwt>` (for humans) **or** `X-API-Key: df_live_...` (for automated scripts/pipelines).
3. **Tenant Isolation + RBAC (`WorkspaceRbacGuard`):** Makes sure you belong to the workspace in the URL *and* have the right role (`owner`, `editor`, or `viewer`).

> [!IMPORTANT]
> **Stay on Schedule:** Keep users and API keys in simple **in-memory seed arrays/maps** for now. Do **not** install `class-validator` yet ([Lesson 18](/lesson/18-practical)) and do **not** add PostgreSQL yet ([Lesson 24](/lesson/24-practical)).

---

## Plain-English Primer: Guards, `ExecutionContext`, `@Roles` & `Reflector`

Before writing code, here are the 4 new NestJS security pieces you'll use today:

1. **Guard (`implements CanActivate`):** Think of a Guard as a bouncer standing in front of your controller. Before any route handler runs, NestJS calls `canActivate(context)`. Return `true` to let the request in, or throw `UnauthorizedException` (`401`) / `ForbiddenException` (`403`) to block it.
2. **`ExecutionContext`:** The object NestJS hands to `canActivate(...)`. It lets you grab the Express `Request` (`context.switchToHttp().getRequest()`) *and* inspect which controller method is about to run (`context.getHandler()`).
3. **Custom Metadata (`@Roles(...)`) + `Reflector`:** Instead of repeating `if (role !== 'owner')` inside every controller method, you stick a small label on each route with `@Roles('owner', 'editor')` (built with `SetMetadata`). Inside your Guard, NestJS's built-in `Reflector` reads that label back at runtime!
4. **Guard Ordering (`@UseGuards(AuthGuard, WorkspaceRbacGuard)`):** NestJS runs guards **left to right**, so **Authentication** (`401`) always runs before **Authorization** (`403`).

> [!TIP]
> **Read the Official Docs (5 minutes):** Skim [NestJS Guards](https://docs.nestjs.com/guards), [NestJS Custom Decorators](https://docs.nestjs.com/custom-decorators), and [NestJS Authentication](https://docs.nestjs.com/security/authentication) to see how `CanActivate` and `Reflector` fit together.

---

## Requirements & Expected Behavior

1. **Timing-Safe Login (`POST /api/v1/auth/login`):**
   - Accepts `{ email, password }`.
   - Verifies salted `crypto.scrypt` hashes using `crypto.timingSafeEqual`. If the email doesn't exist, still runs a **dummy hash** so attackers can't tell valid emails from invalid ones by response time.
   - Returns the exact same `401 Unauthorized` (`{ "statusCode": 401, "message": "Authentication failed" }`) for both unknown emails and wrong passwords.
   - Returns `200 OK` with `{ "accessToken": "<jwt>", "tokenType": "Bearer", "expiresInSeconds": 3600 }` on success.
2. **Dual Authentication (`AuthGuard`):**
   - `Authorization: Bearer <jwt>` verifies signature + expiry and attaches `req.actor = { type: 'user', actorId, workspaceId, role }`.
   - `X-API-Key: <key>` hashes the incoming key with SHA-256, compares it against stored hashes with `timingSafeEqual`, checks `expiresAt`, and attaches `req.actor = { type: 'api_key', actorId, workspaceId, role }`.
   - Missing, invalid, or expired credentials return `401 Unauthorized`.
3. **Workspace Isolation & RBAC Matrix (`WorkspaceRbacGuard`):**
   - A valid user from `globex-finance` calling `/api/v1/workspaces/acme-legal/documents` **must** get `403 Forbidden` (even if they are an `owner` in `globex-finance`!).
   - Within their own workspace:

| Endpoint | `owner` | `editor` | `viewer` |
|---|---|---|---|
| `GET /documents` & `GET /documents/:documentId` | Allowed (`200`) | Allowed (`200`) | Allowed (`200`) |
| `POST /documents` & `PATCH /documents/:documentId` | Allowed | Allowed | Blocked (`403`) |
| `DELETE /documents/:documentId` | Allowed (`204`) | Blocked (`403`) | Blocked (`403`) |

4. **Public Health Check:** `GET /health` remains accessible without any token or API key.

---

## Step-by-Step Implementation Guidance

### Step 1 — Install `jsonwebtoken`

```bash
npm install jsonwebtoken
npm install -D @types/jsonwebtoken
```

### Step 2 — Build `@Roles(...)` and `WorkspaceRbacGuard` (Lead by Example)

Let's walk through the authorization guard completely so you can see how `SetMetadata`, `Reflector`, and `ExecutionContext` work together in plain TypeScript.

First, create `src/auth/roles.decorator.ts`:

```typescript
// src/auth/roles.decorator.ts
import { SetMetadata } from '@nestjs/common';
import { WorkspaceRole } from './auth.types';

export const ROLES_KEY = 'docuflow_roles';
export const Roles = (...roles: WorkspaceRole[]) => SetMetadata(ROLES_KEY, roles);
```

Now create `src/auth/guards/workspace-rbac.guard.ts`:

```typescript
// src/auth/guards/workspace-rbac.guard.ts
import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthenticatedActor, WorkspaceRole } from '../auth.types';
import { ROLES_KEY } from '../roles.decorator';

@Injectable()
export class WorkspaceRbacGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{
      actor?: AuthenticatedActor;
      params: { workspaceId?: string };
    }>();

    const actor = req.actor;
    if (!actor) {
      throw new ForbiddenException('Missing authenticated actor');
    }

    // 1. Tenant isolation check: does the actor belong to the workspace in the URL?
    if (req.params.workspaceId && actor.workspaceId !== req.params.workspaceId) {
      throw new ForbiddenException('Access denied for this workspace');
    }

    // 2. Role check: read @Roles(...) from the route method (or controller class)
    const requiredRoles = this.reflector.getAllAndOverride<WorkspaceRole[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (requiredRoles && !requiredRoles.includes(actor.role)) {
      throw new ForbiddenException('Insufficient permissions');
    }

    return true;
  }
}
```

Look how clean that is: one 35-line guard protects **every** workspace endpoint in your app!

### Step 3 — Now Your Turn: Auth Types & Timing-Safe Password Helper

1. Create `src/auth/auth.types.ts` defining `WorkspaceRole = 'owner' | 'editor' | 'viewer'` and `AuthenticatedActor` (`type: 'user' | 'api_key'`, `actorId`, `workspaceId`, `role`).
2. Create `src/auth/password.util.ts` using Node's built-in `crypto` module:
   - `hashPassword(password)`: generates a 16-byte random hex salt, derives a 64-byte key with `scryptSync`, and returns `${salt}:${derivedHex}`.
   - `verifyPasswordTimingSafe(password, storedHash)`: splits `salt:keyHex`, re-derives with `scryptSync`, and compares buffers using `timingSafeEqual`.
   - `export const DUMMY_PASSWORD_HASH = hashPassword('docuflow-dummy-timing-guard')` (used when an email isn't found so CPU time stays constant).

### Step 4 — Now Your Turn: Build `AuthService` & `AuthController`

Create `src/auth/auth.service.ts` with in-memory seeded accounts (all using password `"password123"` hashed with `hashPassword(...)` at startup):
- `owner@acme.com` (`owner` in `acme-legal`)
- `editor@acme.com` (`editor` in `acme-legal`)
- `viewer@acme.com` (`viewer` in `acme-legal`)
- `owner@globex.com` (`owner` in `globex-finance`)
- One seeded API key for `acme-legal`: raw key `df_live_acme_intake_key_001` (stored **only as its SHA-256 hash**, role `editor`, with a future `expiresAt`).

Implement three methods on `AuthService`:
1. `login(email, password)`: lowercases `email`, always calls `verifyPasswordTimingSafe(password, user ? user.passwordHash : DUMMY_PASSWORD_HASH)`, throws `new UnauthorizedException('Authentication failed')` if `!user || !isValid`, otherwise signs a JWT (`{ sub: user.id, workspaceId: user.workspaceId, role: user.role }`, `expiresIn: '1h'`).
2. `verifyJwt(token)`: verifies the JWT with `jwt.verify(...)` and returns an `AuthenticatedActor` (or throws `UnauthorizedException`).
3. `verifyApiKey(rawKey)`: hashes `rawKey` with SHA-256, compares against stored key hashes with `timingSafeEqual`, checks `expiresAt > Date.now()`, and returns an `AuthenticatedActor` (or throws `UnauthorizedException`).

Expose `POST /api/v1/auth/login` in `src/auth/auth.controller.ts` with `@HttpCode(HttpStatus.OK)`.

### Step 5 — Now Your Turn: Implement `AuthGuard` & Protect `DocumentsController`

1. Create `src/auth/guards/auth.guard.ts` implementing `CanActivate`:
   - If `req.headers['authorization']` starts with `Bearer `, verify via `authService.verifyJwt(...)`.
   - Else if `req.headers['x-api-key']` is present, verify via `authService.verifyApiKey(...)`.
   - Otherwise throw `new UnauthorizedException('Authentication required')`.
   - Attach `req.actor = actor` and return `true`.
2. Add `@UseGuards(AuthGuard, WorkspaceRbacGuard)` on `DocumentsController`, and stamp each route with `@Roles(...)` matching the RBAC table above!

---

## Exercises & Independent Challenges

### Exercise 1 — Expired & Revoked API Keys
Add a second seeded API key `df_live_acme_expired_key_002` with an `expiresAt` in the past, plus a `revoked: boolean` flag on your API key records. Verify that both expired and revoked keys return `401 Unauthorized` with a generic message.

### Exercise 2 — Hybrid JWT Logout Blacklist (In-Memory Preview)
Include a unique `jti: randomUUID()` claim when signing JWTs, and add `POST /api/v1/auth/logout` (protected by `AuthGuard`) that stores the caller's `jti` in an in-memory `Set<string>` (we will move this to Redis in Lesson 26!). Update `verifyJwt` to reject any blacklisted `jti` with `401 Unauthorized`.

---

## Testing & Verification Instructions

Start DocuFlow (`npm run start:dev`) and test every security boundary:

```bash
# 1. No credentials -> expect 401 Unauthorized
curl -i http://localhost:3000/api/v1/workspaces/acme-legal/documents

# 2. Unknown email -> expect 401 "Authentication failed"
curl -i -X POST http://localhost:3000/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"nobody@acme.com","password":"wrong"}'

# 3. Login as acme-legal viewer and save JWT
VIEWER_TOKEN=$(curl -s -X POST http://localhost:3000/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"viewer@acme.com","password":"password123"}' | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).accessToken)")

# 4. Viewer GET works (200), Viewer POST is blocked (403 Forbidden)
curl -i -H "Authorization: Bearer $VIEWER_TOKEN" \
  http://localhost:3000/api/v1/workspaces/acme-legal/documents
curl -i -X POST -H "Authorization: Bearer $VIEWER_TOKEN" -H "Content-Type: application/json" \
  -d '{"title":"Should Fail","mimeType":"application/pdf"}' \
  http://localhost:3000/api/v1/workspaces/acme-legal/documents

# 5. Cross-tenant test: globex-finance owner tries to access acme-legal -> expect 403 Forbidden
GLOBEX_TOKEN=$(curl -s -X POST http://localhost:3000/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"owner@globex.com","password":"password123"}' | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).accessToken)")
curl -i -H "Authorization: Bearer $GLOBEX_TOKEN" \
  http://localhost:3000/api/v1/workspaces/acme-legal/documents

# 6. Automated API key intake -> expect 201 Created
curl -i -X POST http://localhost:3000/api/v1/workspaces/acme-legal/documents \
  -H "X-API-Key: df_live_acme_intake_key_001" \
  -H "Content-Type: application/json" \
  -d '{"title":"Automated Invoice","mimeType":"application/pdf","sizeBytes":10240}'
```

---

## Acceptance Criteria

- [ ] `POST /api/v1/auth/login` verifies salted `scrypt` hashes in constant time (using a dummy hash on missing emails) and returns the exact same `401 "Authentication failed"` for unknown emails and wrong passwords.
- [ ] `AuthGuard` accepts both `Authorization: Bearer <jwt>` and `X-API-Key` (stored hashed, compared with `timingSafeEqual`, checked for expiry).
- [ ] `WorkspaceRbacGuard` enforces both tenant isolation (`actor.workspaceId === :workspaceId`) and role permissions (`owner`, `editor`, `viewer`) using `@Roles(...)` and `Reflector`.
- [ ] A valid `owner` of `globex-finance` receives `403 Forbidden` when calling any `/api/v1/workspaces/acme-legal/...` endpoint.
- [ ] A `viewer` can `GET` (`200`) but gets `403` on `POST`/`DELETE`; an `editor` can `POST` (`201`) but gets `403` on `DELETE`; an `owner` can perform all operations.
- [ ] `GET /health` remains public (`200 OK`), and I read [NestJS Guards](https://docs.nestjs.com/guards) and committed my work.
