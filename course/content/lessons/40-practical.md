## What We Are Building in This Lesson & Why

**Where We Left Off:** In [Lesson 38 — Practical](/lesson/38-practical), you taught **DocuFlow** how to shut down gracefully without dropping requests or corrupting background jobs. Across Lessons 16–38, you have built authentication, RBAC, PostgreSQL, Redis, BullMQ, Elasticsearch, typed config, observability, and graceful shutdown.

Now put on your security engineer hat! A working backend is not automatically a *safe* backend. What if a bot hammers `/auth/login` 1,000 times a second? What if a logged-in user from **Acme Legal** guesses a document UUID belonging to **Globex Finance**? What if someone uploads a filename like `../../etc/passwd` or feeds DocuFlow a URL pointing to `http://169.254.169.254` (cloud metadata)?

In [Lesson 39 — Concepts](/lesson/39-concepts), Sriniously walked through the **OWASP Top 10** and **Five-Layer Defense in Depth**. Today, we will harden every trust boundary in DocuFlow step by step:

1. **HTTP Security Headers (`helmet`):** Lock down browser defenses (`Content-Security-Policy`, `X-Frame-Options`, `X-Content-Type-Options`) in one middleware call.
2. **Layered Rate Limiting (`@nestjs/throttler`):** Stop bursts and brute-force attacks with global limits plus strict login throttling (`429 Too Many Requests`).
3. **BOLA/IDOR & Default-Deny BFLA Audits:** Guarantee every single TypeORM query scopes by `workspaceId` (returning `404`, never `403`, to prevent ID guessing) and protect every non-`@Public()` route by default.
4. **Injection, Upload & SSRF Defenses:** Verify zero raw string-interpolated SQL, sanitize upload filenames/MIME types, and add a reusable **SSRF URL guard** (`assertSafeExternalUrl`).
5. **Security Audit Logging & Negative Tests:** Log structured `WARN` audit events on security denials and write automated tests that actively *try to hack* your own API—and prove the attacks fail!

---

## Plain-English Primer: 5 Security Terms Without the Jargon

Don't let security acronyms intimidate you—each one is a simple, practical concept:

1. **`helmet`:** Express middleware you plug into `src/main.ts` (`app.use(helmet(...))`). It automatically adds protective HTTP response headers that tell browsers *"don't load this page in an invisible iframe (clickjacking)"* and *"don't guess file types (MIME sniffing)."*
2. **`@nestjs/throttler`:** A NestJS **Guard** (`ThrottlerGuard`) that counts how many requests an IP sends in a time window. If someone exceeds the limit, it immediately replies `429 Too Many Requests` *before* your controller or database does any work.
3. **BOLA / IDOR (Broken Object Level Authorization):** Remember our apartment building analogy? BOLA is when someone from Apartment A unlocks the building front door (valid login!), walks down the hall, and opens Apartment B's door just by changing the document ID in the URL. The fix: **every** DB query checks `where: { id, workspaceId }` and returns `404 Not Found` if it doesn't match!
4. **BFLA (Broken Function Level Authorization):** When a `viewer` (read-only) calls an admin/editor action like `DELETE /documents/:id` and the server forgets to check their role. The fix: **default-deny** global `APP_GUARD` + explicit `@Roles(...)` checks.
5. **SSRF (Server-Side Request Forgery):** When an attacker gives your server a URL to fetch (like a webhook or URL import), but instead of `https://example.com/file.pdf`, they pass `http://127.0.0.1:6379` or `http://169.254.169.254` to trick *your server* into attacking its own private network!

> [!TIP]
> **Read the Official Docs (5 minutes):** Skim [NestJS Security: Helmet](https://docs.nestjs.com/security/helmet), [NestJS Security: Rate Limiting](https://docs.nestjs.com/security/rate-limiting), and bookmark the [OWASP Cheat Sheet Series](https://cheatsheetseries.owasp.org/).

---

## Requirements & Expected Behavior

By the end of this lesson, DocuFlow will enforce six layers of defense:

1. **Helmet Security Headers:** Every response includes `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and hides `X-Powered-By`. Any auth cookies use `httpOnly: true`, `secure: cfg.nodeEnv === 'production'`, and `sameSite: 'lax'`.
2. **Layered Rate Limiting:**
   - Global burst + sustained limits (`10 req/sec` and `100 req/min` per IP).
   - Strict auth route limit (`5 req/min` on `POST /auth/login`) plus a per-account Redis failure counter (`auth:fail:<email>` with 15-minute TTL).
   - Exceeding limits returns `429 Too Many Requests`.
3. **Zero BOLA/IDOR:** Every `SELECT`, `UPDATE`, and `DELETE` on documents includes `workspaceId` in the `WHERE` clause and returns **`404 Not Found`** on cross-tenant mismatches.
4. **Default-Deny BFLA:** Global `APP_GUARD` requires authentication on every route unless explicitly marked `@Public()`; destructive routes enforce `@Roles('owner', 'editor')`.
5. **Injection, Upload & SSRF Hygiene:** Zero string-interpolated SQL (`query(\`...\`)`), zero shell `exec(...)`, strict MIME allowlist (`application/pdf`, `text/csv`, `application/json`), safe filenames, and `assertSafeExternalUrl(url)` blocking loopback, RFC1918 private IPs, and `169.254.169.254`.
6. **Security Audit Logging:** Failed logins, rate-limit trips, SSRF blocks, and role denials emit structured `WARN` logs with `event: 'security.audit'`, `action`, `actorId`, `workspaceId`, `ip`, and `requestId`.

---

## Step-by-Step Implementation Guidance

### Step 1 — Install `helmet` and `@nestjs/throttler`

```bash
npm install helmet @nestjs/throttler
```

### Step 2 — Enable Helmet & Layered Rate Limiting

In `src/main.ts`, register `helmet` right after creating `app`:

```typescript
import helmet from 'helmet';

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'no-referrer' },
  }),
);
```

In `src/app.module.ts`, register `ThrottlerModule` with two tiers (short burst + sustained window) and bind `ThrottlerGuard` globally:

```typescript
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';

@Module({
  imports: [
    ThrottlerModule.forRoot([
      { name: 'short', ttl: 1000, limit: 10 },       // burst: 10 req/sec
      { name: 'sustained', ttl: 60_000, limit: 100 }, // sustained: 100 req/min
    ]),
  ],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule {}
```

On `POST /auth/login`, tighten the limit with `@Throttle({ short: { ttl: 60_000, limit: 5 } })` and increment a Redis key `auth:fail:<email>` (15-minute TTL) on failed logins to stop distributed brute-force attempts.

### Step 3 — Worked Example: Build the SSRF URL Guard (`src/security/ssrf.guard.ts`)

Let's walk through a reusable SSRF defense line by line so you see how DNS resolution + IP blocking work together:

```typescript
import { BadRequestException } from '@nestjs/common';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const PRIVATE_IP_PATTERNS = [
  /^127\./,                       // IPv4 loopback (localhost)
  /^10\./,                        // RFC1918 private network
  /^192\.168\./,                  // RFC1918 private network
  /^172\.(1[6-9]|2\d|3[01])\./,   // RFC1918 private network
  /^169\.254\./,                  // Cloud metadata (AWS/GCP/Azure IMDS)
  /^0\./,                         // Unspecified address
  /^::1$/, /^fc/i, /^fd/i, /^fe80:/i, // IPv6 loopback, private & link-local
];

export async function assertSafeExternalUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BadRequestException('Invalid URL format');
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new BadRequestException('Only HTTP/HTTPS URLs are permitted');
  }

  // Resolve hostnames to their real IP so an attacker can't hide 127.0.0.1 behind a domain!
  const { address } = isIP(parsed.hostname)
    ? { address: parsed.hostname }
    : await lookup(parsed.hostname);

  if (PRIVATE_IP_PATTERNS.some((re) => re.test(address))) {
    throw new BadRequestException('Target URL resolves to a restricted network address');
  }

  return parsed;
}
```

**Line-by-Line Walkthrough:**
- **`new URL(rawUrl)` + protocol check:** Immediately blocks `file:///etc/passwd`, `ftp://`, or `gopher://` tricks.
- **`lookup(parsed.hostname)`:** Even if an attacker registers `evil.example.com` pointing to `127.0.0.1`, resolving DNS first catches the hidden loopback IP!
- **`PRIVATE_IP_PATTERNS`:** Blocks localhost, internal VPC ranges (`10.x`, `172.16–31.x`, `192.168.x`), IPv6 private ranges, and the infamous `169.254.169.254` cloud metadata endpoint.

### Step 4 — Now Your Turn: Audit BOLA/BFLA & Add `AuditLoggerService`

1. **Audit every method in `DocumentsService` / `DocumentsRepository`:**
   - Make sure every `findOne`, `update`, and `delete` includes `{ id: documentId, workspaceId }` in its parameterized TypeORM `where` clause.
   - If no row matches, throw `new NotFoundException('Document not found')`—**never** `403 Forbidden`, so attackers can't tell whether a UUID exists in another workspace!
2. **Verify Default-Deny Auth (`APP_GUARD`):**
   - Confirm your `JwtOrApiKeyAuthGuard` (from Lesson 16/18) is registered globally via `APP_GUARD` and only skips routes decorated with `@Public()` (like `/health/live` and `/auth/login`).
   - Confirm destructive routes (like `DELETE .../documents/:id`) enforce `@Roles('owner', 'editor')`.
3. **Create `src/security/audit-logger.service.ts`:**
   - Inject Lesson 36's Pino logger and expose a helper `logSecurityEvent({ action, actorId, workspaceId, ip, requestId, reason })` that emits a structured `WARN` log with `event: 'security.audit'`.
   - Call it on failed logins (`auth.failed`), role denials (`authz.denied_bfla`), and rate-limit or SSRF blocks (`security.blocked`).

---

## Exercises & Independent Challenges

### Exercise 1 — Write Negative Authorization Tests (`test/security-authz.spec.ts`)
Write automated Jest/Supertest tests that actively try three attacks and prove DocuFlow stops all three:
1. **Unauthenticated Attack:** `GET /api/v1/workspaces/ws-a/documents` with no token -> expects **`401 Unauthorized`**.
2. **Horizontal BOLA Attack:** Authenticated user in `ws-a` requests a valid document UUID belonging to `ws-b` -> expects **`404 Not Found`** (not `200` and not `403`).
3. **Vertical BFLA Attack:** Authenticated `viewer` in `ws-a` calls `DELETE /api/v1/workspaces/ws-a/documents/:id` -> expects **`403 Forbidden`** and emits a `security.audit` log.

### Exercise 2 — SQL Injection & Upload Filename Audit
1. Run `grep -rn "\.query(" src/` and confirm zero raw SQL queries use template-literal interpolation (`${...}`).
2. Add validation on `CreateDocumentDto` rejecting path-traversal characters (`..`, `/`, `\`), `<script>` tags, and any MIME type outside `['application/pdf', 'text/csv', 'application/json']`.

---

## Testing & Verification Instructions

```bash
# 1. Inspect Helmet security headers
curl -I http://localhost:3000/health/live
# Expected:
#   Content-Security-Policy: default-src 'self'; ...
#   X-Frame-Options: DENY
#   X-Content-Type-Options: nosniff
#   (and NO X-Powered-By header!)

# 2. Trigger login rate limiting (6 rapid attempts)
for i in {1..6}; do
  curl -s -o /dev/null -w "Attempt $i: HTTP %{http_code}\n" \
    -X POST http://localhost:3000/api/v1/auth/login \
    -H "Content-Type: application/json" \
    -d '{"email":"alice@acme.com","password":"wrong"}'
done
# Expected: Attempts 1-5 -> 401; Attempt 6 -> 429

# 3. Verify SSRF guard blocks localhost & AWS metadata IP
npx jest src/security/ssrf.guard.spec.ts

# 4. Run your negative authorization test suite
npx jest test/security-authz.spec.ts
```

---

## Acceptance Criteria

- [ ] `helmet` is active in `src/main.ts` with CSP, `X-Frame-Options: DENY`, `nosniff`, and no `X-Powered-By` header.
- [ ] `@nestjs/throttler` enforces global burst/sustained limits and stricter login throttling, returning `429 Too Many Requests` when exceeded.
- [ ] Every document `SELECT`/`UPDATE`/`DELETE` scopes by `workspaceId` via parameterized TypeORM queries and returns `404 Not Found` on cross-tenant access.
- [ ] Default-deny authentication (`APP_GUARD`) and RBAC `RolesGuard` protect all non-`@Public()` routes.
- [ ] `assertSafeExternalUrl()` blocks loopback, RFC1918 private networks, and `169.254.169.254`, and upload DTOs reject path traversal / unsafe MIME types.
- [ ] `AuditLoggerService` logs structured `WARN` events for security denials, and your automated BOLA/BFLA negative tests pass.
- [ ] I skimmed [NestJS Helmet](https://docs.nestjs.com/security/helmet), [NestJS Rate Limiting](https://docs.nestjs.com/security/rate-limiting), and [OWASP Cheat Sheets](https://cheatsheetseries.owasp.org/) and committed my work.
