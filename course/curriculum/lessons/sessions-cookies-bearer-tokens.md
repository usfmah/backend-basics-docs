## Prerequisites and Learning Objectives

::::visualization{id="trace-session-authentication" kind="auth" title="Session creation, lookup, and authorization"}
::::

Before starting this lesson, make sure you have completed [Identity, Trust, Password Hashing, and Salts](/lesson/identity-passwords-hashing) and are comfortable with [HTTP, HTTPS, TLS, and the End-to-End Request Lifecycle](/lesson/http-https-tls) and [HTTP Methods, Status Codes, and Wire Semantics](/lesson/http-methods-status-codes).

By the end of this lesson, you will be able to:

- Explain how **stateful server-side sessions** bridge the gap between stateless HTTP requests and continuous authenticated user identity.
- Generate high-entropy **opaque 256-bit random session tokens** and prove why storing only `SHA-256(token)` in PostgreSQL protects active sessions during a read-only database breach.
- Prevent **session fixation**, enforce absolute and idle expirations, and perform **immediate revocation** on logout, password change, or suspected compromise.
- Configure browser cookies safely using `HttpOnly`, `Secure`, `SameSite=Lax`/`Strict`, `Path=/`, and the `__Host-` cookie prefix.
- Compare **cookie transport** against **`Authorization: Bearer` headers** and choose the right mechanism for browser SPAs, server-rendered web apps, mobile clients, and programmatic APIs.

---

## The Motivating Engineering Problem

In [Identity, Trust, Password Hashing, and Salts](/lesson/identity-passwords-hashing), we verified a user's email and password using `scrypt` (`N=131072, r=8, p=1`), which intentionally takes ~140 ms and 128 MiB of RAM.

Now the user wants to list documents, upload a PDF, search their workspace, and check document status—making 40 HTTP requests over the next ten minutes. HTTP is **stateless**: TCP connections close, load balancers route consecutive requests to different backend replicas, and every HTTP request arrives with zero built-in memory of previous requests.

You cannot send the user's password on every request:
1. Running `scrypt` on every API call would collapse your server at 10 requests per second.
2. Keeping the user's plaintext password in browser memory or mobile storage for hours dramatically increases the blast radius of any client-side compromise.

Instead, the server exchanges the slow, high-value primary credential (the password) once for a **temporary session credential** (a session token). Every subsequent request presents that session token, allowing the server to verify the caller's identity in less than 1 millisecond via a fast indexed lookup—while retaining the power to revoke that session instantaneously at any moment.

---

## Stateful Sessions: Architecture and Lifecycle

A **stateful session** stores the authoritative session record on the server (in PostgreSQL or Redis) and gives the client only a random, meaningless identifier—an **opaque token**—that points to that server-side record.

```mermaid
sequenceDiagram
    participant Client as "Client (Browser / CLI)"
    participant API as "Auth & API Server"
    participant DB as "PostgreSQL (sessions)"

    Client->>API: "POST /api/v1/sessions { email, password }"
    API->>API: "Verify password via scrypt + timingSafeEqual"
    API->>API: "token = randomBytes(32).hex (256 bits)"
    API->>API: "digest = SHA-256(token)"
    API->>DB: "INSERT INTO sessions (token_digest, user_id, expires_at)"
    DB-->>API: "OK"
    API-->>Client: "201 Created { token } + Cache-Control: no-store"

    Client->>API: "GET /api/v1/workspaces/ws_1/documents + Authorization: Bearer token"
    API->>API: "digest = SHA-256(token)"
    API->>DB: "SELECT user_id FROM sessions WHERE token_digest = $1 AND expires_at > now()"
    DB-->>API: "user_id"
    API-->>Client: "200 OK [documents]"

    Client->>API: "DELETE /api/v1/sessions + Authorization: Bearer token"
    API->>DB: "DELETE FROM sessions WHERE token_digest = $1"
    DB-->>API: "OK (immediately revoked)"
    API-->>Client: "204 No Content"
```

### Why Opaque 256-Bit Random Tokens?

A session token must be **unpredictable** (unforgeable). Never use auto-incrementing integers (`session_id = 1042`), timestamps, or `Math.random()`. `Math.random()` uses a non-cryptographic pseudorandom generator (xorshift128+ in V8) whose internal state can be recovered from a few observed outputs.

Always use the OS cryptographic random number generator (`crypto.randomBytes`):

- **File:** Conceptual token generation snippet (partial)
- **Layer:** Authentication cryptographic utility
- **Imports:** `node:crypto` (`randomBytes`)

```js
import { randomBytes } from 'node:crypto';
const token = randomBytes(32).toString('hex'); // 256 bits = 64 lowercase hex chars
```

With 256 bits of cryptographic entropy, there are $2^{256} \approx 1.15 \times 10^{77}$ possible tokens. Even if a billion active sessions exist simultaneously, an attacker's probability of guessing a valid token is roughly $10^{-68}$—effectively zero over the lifetime of the universe.

---

## Why Store Only `SHA-256(token)` in the Database?

Here is a security detail that separates hobby backends from production-grade systems: **never store the raw session token in PostgreSQL or Redis.** Store only its SHA-256 digest (`sessions.token_digest`).

Wait—in [Identity, Trust, Password Hashing, and Salts](/lesson/identity-passwords-hashing), we explicitly warned *against* using SHA-256 for passwords. Why is SHA-256 suddenly completely safe for session tokens?

**Entropy.**
- A human password has low entropy (~30–50 bits), so an attacker can guess it against a fast SHA-256 hash.
- A `randomBytes(32)` session token has **256 bits of uniform random entropy**. Reversing `SHA-256(token)` requires testing on average $2^{255}$ values—physically impossible even with every computer on Earth running for billions of years.
- Because the token is verified on *every single HTTP request*, `scrypt` (140 ms) would destroy API latency, whereas SHA-256 takes less than **0.005 milliseconds** (5 microseconds) and needs no salt because every 256-bit random token is globally unique by construction.

Now compare the blast radius of a read-only database leak (for example, a stolen snapshot, exposed backup, or `SELECT`-only SQL injection):

| Storage Design | What Attacker Steals from `sessions` Table | Can Attacker Hijack Active Admin Sessions? |
| :--- | :--- | :--- |
| Raw `token` column | Plaintext bearer tokens (`a8f3...91c0`) | **YES — instantly.** Attacker copies the string into `Authorization: Bearer` and becomes any logged-in admin. |
| Hashed `token_digest` (`SHA-256(token)`) | Irreversible 64-char SHA-256 digests | **NO.** Knowing `SHA-256(token)` does not yield `token`, and sending the digest as the Bearer token computes `SHA-256(SHA-256(token))`, which matches nothing in the table. |

Storing token digests costs one line of code and completely neutralizes session hijacking from read-only database leaks and accidental database log exports.

---

## Session Fixation, Rotation, Expiration, and Revocation

### Session Fixation
In older web frameworks that assigned a session ID to anonymous visitors *before* login, an attacker could plant a known session ID in a victim's browser (via a URL parameter or a compromised subdomain cookie), wait for the victim to log in, and then reuse that same session ID as an authenticated user.

**Defense:** Always generate a brand-new 256-bit random session token upon authentication (and upon privilege elevation such as entering an admin mode or completing MFA), and never accept a client-supplied session ID from query strings.

### Expiration Policies: Absolute vs. Idle Timeouts
A session that lives forever is a permanent liability if a laptop is stolen or a token leaks from a browser extension. Production systems combine two timeouts:

1. **Absolute Lifetime (Hard Cap):** Every session has a fixed `expires_at` (for example, 1 hour for high-security APIs like DocuFlow, or 7–30 days for consumer apps). Once `now() >= expires_at`, the session is dead even if the user was active one second ago.
2. **Idle (Sliding) Timeout (Optional):** Track `last_seen_at` (updated at most once every few minutes to avoid turning every `GET` request into a PostgreSQL write). If `now() - last_seen_at > 30 minutes`, reject the session.

Always filter expired rows directly in your lookup SQL query:

- **File:** Conceptual lookup query (persistence layer — `sessions` table)
- **Responsibility:** Enforce expiry at read time using the `token_digest` primary key index.

```sql
SELECT s.user_id
FROM sessions s
WHERE s.token_digest = $1
  AND s.expires_at > now();
```

Never rely solely on a periodic cleanup cron job to enforce expiry—if the cleanup job lags by 10 minutes, expired tokens would remain valid unless the lookup query itself asserts `expires_at > now()`. Run a periodic `DELETE FROM sessions WHERE expires_at <= now()` purely to reclaim disk space.

### Immediate Revocation
The greatest operational strength of stateful sessions is **instant, deterministic revocation**:
- **Single-device logout:** `DELETE FROM sessions WHERE token_digest = $1` invalidates the current token immediately. The very next request with that token fails with `401 Unauthorized`.
- **Global logout / Password reset / Account compromise:** `DELETE FROM sessions WHERE user_id = $1` kicks every device out of the account within milliseconds.
- **Role downgrade or removal:** Because authorization checks live `memberships` (as we will build in [DocuFlow Milestone 4: Workspace RBAC, Tenant Isolation, and Security Tests](/lesson/docuflow-rbac-tenant-isolation)), removing a user from a workspace revokes their access immediately without waiting for any token to expire.

---

## Transport Mechanism 1: Browser Cookies

When your client is a web browser, the HTTP `Set-Cookie` and `Cookie` headers provide built-in storage and automatic attachment on matching requests. However, a bare `Set-Cookie: sid=abc123` is dangerously insecure. Every production session cookie must be hardened with explicit attributes:

```http
Set-Cookie: __Host-sid=4f9c...8a12; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=3600
```

Let's dissect every single attribute:

| Attribute | Security Purpose | What Breaks If Omitted |
| :--- | :--- | :--- |
| **`HttpOnly`** | Blocks JavaScript (`document.cookie`) from reading or modifying the cookie. | Any Cross-Site Scripting (XSS) bug in your frontend or a third-party analytics script can steal the session token and exfiltrate it to an attacker server. |
| **`Secure`** | Instructs the browser to send the cookie **only over HTTPS** (and `localhost` in modern browsers for local dev). | On public Wi-Fi or an accidental plain HTTP redirect, the browser sends the session cookie in plaintext where a network attacker can sniff it. |
| **`SameSite=Lax`** | Blocks sending the cookie on cross-site subrequests (such as hidden `<form method="POST">` submissions or `fetch()` calls from `evil.com`), while still allowing top-level GET navigations (clicking a link to your app). | Cross-Site Request Forgery (CSRF) attacks become trivial—an evil page can silently submit state-changing requests using the victim's cookies. |
| **`SameSite=Strict`** | Never sends the cookie on *any* cross-site navigation, even clicking a link in an email or Slack. | Strongest CSRF protection, but slightly worse UX (users clicking an external link to a document appear logged out on the first load). |
| **`Path=/`** | Restricts the cookie to paths starting with `/`. | Without explicit `Path=/`, browsers default to the directory of the login endpoint (e.g., `/api/v1`), causing confusing missing-cookie bugs. |
| **Omit `Domain`** | Makes the cookie **host-only** (bound strictly to `app.example.com`, NOT `*.example.com`). | Setting `Domain=example.com` exposes your session cookie to every sibling subdomain (`blog.example.com`, `staging.example.com`), expanding the attack surface. |
| **`__Host-` Prefix** | Browser-enforced invariant: cookies named `__Host-*` are **rejected** unless `Secure` is set, `Path=/` is set, and `Domain` is omitted. | Prevents a compromised subdomain from planting a forged cookie that overrides your main app's session cookie (cookie tossing). |

::::exercise{id="ex-m05-cookie-host-prefix" type="find-the-bug" title="Diagnose a Silently Dropped __Host- Session Cookie"}
An engineer deploys a login endpoint on `https://app.docuflow.example/api/v1/login` that emits the following response header:

```http
Set-Cookie: __Host-sid=9e2c18a4f0b7...; Domain=docuflow.example; Path=/api; HttpOnly; Secure; SameSite=Lax; Max-Age=3600
```

Users report that login returns `200 OK`, yet the very next request has **no cookie attached** and immediately redirects back to `/login`.

Identify **both** browser specification violations causing this cookie to be silently dropped, and write the corrected `Set-Cookie` header.

:::hint{title="Check the three strict browser rules for __Host-"}
Cookies prefixed with `__Host-` must satisfy three exact invariants simultaneously: `Secure` must be set, `Path` must equal `/`, and `Domain` must be **absent**.
:::

:::hint{title="Think about why Domain is forbidden"}
If `Domain=docuflow.example` were allowed, a compromised `marketing.docuflow.example` subdomain could overwrite `app.docuflow.example`'s session cookie (cookie tossing).
:::

:::solution
**Two violations found:**
1. **`Domain=docuflow.example` is present:** The `__Host-` prefix strictly forbids *any* `Domain` attribute (even `Domain=app.docuflow.example` is rejected!) so the cookie stays strictly host-only.
2. **`Path=/api` instead of `Path=/`:** The `__Host-` prefix requires `Path=/` verbatim.

**Corrected header:**
```http
Set-Cookie: __Host-sid=9e2c18a4f0b7...; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=3600
```

**Verification:** Inspect the response in Chrome DevTools -> Application -> Cookies (or Network -> Response Headers -> Cookies tab). Browsers display a warning triangle next to rejected `Set-Cookie` attributes when `__Host-` invariants are violated.
:::
::::

---

## Transport Mechanism 2: `Authorization: Bearer` Headers

Non-browser clients—CLIs, mobile apps, backend-to-backend integrations, automated test suites, and API consumers—do not have a browser cookie jar. Even browser Single-Page Applications (SPAs) communicating with a separate API domain often use explicit headers.

With Bearer transport, the client explicitly attaches the token on every request:

```http
GET /api/v1/workspaces/ws_acme/documents HTTP/1.1
Host: api.docuflow.example
Authorization: Bearer 9e2c18a4f0b7...64_hex_chars...3d11
```

### Strict Parsing Rules on the Server
Never parse the `Authorization` header loosely (e.g., `header.split(' ')[1]` without validation). Enforce an exact format check before hashing or touching PostgreSQL:

- **File:** Conceptual auth guard parser (transport layer)
- **Responsibility:** Validate Bearer syntax strictly and reject malformed headers before hashing or querying PostgreSQL.

```ts
const match = /^Bearer ([a-f0-9]{64})$/.exec(authHeader ?? '');
if (!match) {
  throw new UnauthorizedException('Missing or malformed Bearer token');
}
const rawToken = match[1];
```

Why does strict regex validation matter?
1. It rejects extra whitespace, trailing garbage, wrong schemes (`Basic ...`), and oversized headers *before* hashing or hitting PostgreSQL.
2. Never accept session tokens in URL query parameters (`?token=...`). URLs are recorded verbatim in reverse proxy access logs, browser history, `Referer` headers, and crash reports.

### Comparing Cookies vs. `Authorization: Bearer`

| Dimension | `HttpOnly` Cookie (`__Host-sid`) | `Authorization: Bearer` Header |
| :--- | :--- | :--- |
| **Primary Clients** | Web browsers (same-site web apps & BFF architectures) | Mobile apps, CLIs, SDKs, API integrations, SPAs |
| **XSS Token Exfiltration** | Resistant to direct token theft (`document.cookie` cannot read it), though XSS can still make authenticated requests while active | Vulnerable if token is stored in `localStorage` or `sessionStorage` (readable by any JS on the origin) |
| **CSRF Exposure** | **Automatically attached** by the browser -> requires `SameSite=Lax/Strict` + CSRF protection (see [CORS, CSRF, XSS, SQL Injection, and OWASP Defenses](/lesson/web-security-cors-csrf-xss-injection)) | **Immune to CSRF** because browsers never attach `Authorization` headers automatically on cross-site requests |
| **Caching & Proxies** | Set `Cache-Control: no-store` on auth responses | Set `Cache-Control: no-store` on `/sessions` responses so CDNs/browsers never cache issued tokens |
| **Logout Mechanics** | Server deletes DB row **and** sends `Set-Cookie: __Host-sid=; Max-Age=0` | Server deletes DB row; client discards token from memory/keychain |

For DocuFlow's REST API, we use **opaque 256-bit Bearer tokens** stored as SHA-256 digests in PostgreSQL because DocuFlow serves CLI scripts, automated intake clients, webhooks, and browser UIs cleanly without CSRF complexity—and every token is strictly revocable on the server.

::::exercise{id="ex-m05-session-transport-choice" type="design-challenge" title="Choose Session Transport for a Multi-Client SaaS"}
You are designing authentication for a SaaS platform that has two official clients:
1. A browser-based admin dashboard hosted at `https://app.docuflow.example` (same-site with a Backend-for-Frontend at `https://app.docuflow.example/bff`).
2. A developer CLI (`docuflow-cli`) and webhook automation SDK calling `https://api.docuflow.example`.

Propose the session transport architecture for **each** client, specify the exact storage model in PostgreSQL, and explain two response/logging safeguards required across both paths.

:::hint{title="Match the transport to the client threat model"}
Browser sessions benefit most from `HttpOnly` cookies (defending against `localStorage` token theft via XSS), whereas CLI tools have no browser cookie jar and cannot be hit by cross-site browser CSRF.
:::

:::hint{title="Check shared server-side storage and HTTP cache headers"}
Can both clients share the exact same `sessions(token_digest, user_id, expires_at)` PostgreSQL table? Remember what happens if a CDN or reverse proxy caches a login response.
:::

:::solution
**Architecture recommendation:**
1. **Browser Dashboard (via same-site BFF):** Use an **`HttpOnly; Secure; SameSite=Lax; Path=/` `__Host-sid` cookie** paired with `Origin` / `Sec-Fetch-Site` CSRF checks on state-changing requests. This keeps the session token completely invisible to JavaScript (`document.cookie` / XSS exfiltration) while still using the exact same opaque 256-bit random token format.
2. **Developer CLI & SDKs:** Use **`Authorization: Bearer <64-hex-token>`** stored in the OS keychain (or `0600`-permissioned config file). CLIs have no browser cookie jar and are naturally immune to browser CSRF.
3. **Shared PostgreSQL Storage:** Both transports resolve against the exact same `sessions` table storing **only `token_digest = SHA-256(rawToken)`**, `user_id`, and `expires_at`, with `WHERE token_digest = $1 AND expires_at > now()`.
4. **Two mandatory safeguards:**
   - Send **`Cache-Control: no-store`** on every login / session-issuance response so proxies and browser caches never save tokens.
   - Redact `authorization`, `cookie`, and `set-cookie` headers unconditionally in structured HTTP access logs and error trackers.

**Trade-off:** Supporting two transports adds one small token-extraction adapter in the BFF, but eliminates `localStorage` XSS token theft in the browser without forcing awkward cookie jars onto CLI users.
:::
::::

---

## Guided Local Experiment: Opaque Digest-Backed Session Store & Cookie Header Builder

Let's assemble a runnable Node.js 24 script (`sessions-lab.mjs`) step by step to demonstrate digest-only storage, read-only DB leak immunity, read-time expiry checks, immediate revocation, and hardened `Set-Cookie` formatting.

### Step 1: Token Hashing Helper and Session Issuance

- **File:** `sessions-lab.mjs` (**Create** — partial, step 1 of 5)
- **Layer:** Session store domain logic
- **Responsibility:** Compute SHA-256 token digests and issue 256-bit random tokens while storing only their digest in the simulated `sessions` table.
- **Imports/Dependencies:** Node.js 24 built-ins only (`node:crypto`, `node:assert/strict`).

```js
import { randomBytes, createHash } from 'node:crypto';
import assert from 'node:assert/strict';

function hashToken(rawToken) {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

class InMemorySessionStore {
  constructor() {
    // Simulates PostgreSQL table: sessions(token_digest PRIMARY KEY, user_id, expires_at)
    this.rows = new Map();
  }

  createSession(userId, ttlMs = 3600_000, nowMs = Date.now()) {
    const rawToken = randomBytes(32).toString('hex');
    const tokenDigest = hashToken(rawToken);
    const expiresAt = nowMs + ttlMs;
    this.rows.set(tokenDigest, { tokenDigest, userId, expiresAt });
    return { rawToken, expiresAt };
  }
```

**Why we pass `nowMs = Date.now()` as an injectable parameter:** Accepting an explicit clock value lets us test expiration boundaries deterministically without brittle `setTimeout` sleeps. Notice that `rawToken` is returned to the caller once and **never** written to `this.rows`.

### Step 2: Strict Bearer Authentication, Revocation, and Table Inspection

Next, add `authenticateBearer`, `revoke`, and `dumpDatabaseTable` inside `InMemorySessionStore` (closing the class).

- **File:** `sessions-lab.mjs` (**Modify** — append inside `InMemorySessionStore`, step 2 of 5)
- **Layer:** Session verification & revocation methods
- **Responsibility:** Validate Bearer format with a strict regex, enforce `expiresAt > nowMs` at read time, and delete sessions immediately on logout.

```js
  authenticateBearer(authHeader, nowMs = Date.now()) {
    const match = /^Bearer ([a-f0-9]{64})$/.exec(authHeader ?? '');
    if (!match) return null;

    const tokenDigest = hashToken(match[1]);
    const row = this.rows.get(tokenDigest);
    if (!row || row.expiresAt <= nowMs) {
      return null;
    }
    return { userId: row.userId, expiresAt: row.expiresAt };
  }

  revoke(rawToken) {
    return this.rows.delete(hashToken(rawToken));
  }

  dumpDatabaseTable() {
    return [...this.rows.values()];
  }
}
```

**How it works and failure modes:** If an attacker sends a malformed token, a Bearer token with extra spaces, or a leaked 64-hex `tokenDigest`, `authenticateBearer` either fails the regex or computes `SHA-256(tokenDigest)` which matches zero rows and returns `null`. Because `row.expiresAt <= nowMs` is checked on every read, expired tokens stop working the exact millisecond they expire even if no background cleanup job has run.

::::exercise{id="ex-m05-session-rotation" type="your-turn" title="Implement Session Rotation and Global User Revocation"}
**Target file:** `sessions-lab.mjs` (extend `InMemorySessionStore`)

Add two security-critical methods to `InMemorySessionStore`:
1. `rotateSession(oldRawToken, ttlMs = 3600_000, nowMs = Date.now())`: Verifies `oldRawToken` is currently active and unexpired. If invalid/expired, returns `null`. Otherwise, **deletes the old session digest** and issues a **brand-new 256-bit token** for the same `userId` (defending against session fixation during privilege elevation).
2. `revokeAllForUser(userId)`: Deletes **every** active session belonging to `userId` (used on password reset or account compromise) and returns the number of revoked sessions.

```js
// Exercise starter (partial — inside InMemorySessionStore)
rotateSession(oldRawToken, ttlMs = 3600_000, nowMs = Date.now()) {
  // Verify existing session, delete old digest, mint & return new session
}

revokeAllForUser(userId) {
  // Remove all rows matching userId and return count
}
```

:::hint{title="Reuse authenticateBearer or hashToken inside rotateSession"}
Look up `oldDigest = hashToken(oldRawToken)` in `this.rows`. Confirm `row && row.expiresAt > nowMs` before deleting `oldDigest` and calling `this.createSession(row.userId, ttlMs, nowMs)`.
:::

:::hint{title="Avoid mutating while miscounting in revokeAllForUser"}
Iterate over `for (const [digest, row] of this.rows.entries())` (JS `Map` safely supports deleting keys during iteration), delete when `row.userId === userId`, and increment a counter.
:::

:::solution
```js
  rotateSession(oldRawToken, ttlMs = 3600_000, nowMs = Date.now()) {
    const oldDigest = hashToken(oldRawToken);
    const existing = this.rows.get(oldDigest);
    if (!existing || existing.expiresAt <= nowMs) {
      return null;
    }
    this.rows.delete(oldDigest);
    return this.createSession(existing.userId, ttlMs, nowMs);
  }

  revokeAllForUser(userId) {
    let removed = 0;
    for (const [digest, row] of this.rows.entries()) {
      if (row.userId === userId) {
        this.rows.delete(digest);
        removed++;
      }
    }
    return removed;
  }
```

**Why this works:** `rotateSession` atomically invalidates the pre-elevation token before returning the new token, so any attacker holding the old token immediately gets `401`. In PostgreSQL, wrap `DELETE` + `INSERT` in a single transaction (`BEGIN ... COMMIT`) so a crash cannot leave both tokens active. `revokeAllForUser` maps directly to `DELETE FROM sessions WHERE user_id = $1`, powered by the `idx_sessions_user_id` index.

**Verification:** Issue a session, call `rotateSession(rawToken)`, assert `authenticateBearer('Bearer ' + rawToken) === null`, and assert the newly returned token resolves to the same `userId`.
:::
::::

### Step 3: Build the Hardened `__Host-` Cookie Header Helper

- **File:** `sessions-lab.mjs` (**Modify** — append step 3 of 5)
- **Layer:** HTTP transport serializer
- **Responsibility:** Construct a browser-compliant `__Host-sid` `Set-Cookie` header with every mandatory defense attribute.

```js
function buildHardenedSessionCookie(rawToken, maxAgeSeconds) {
  return [
    `__Host-sid=${rawToken}`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ].join('; ');
}
```

**Why these exact attributes:** `Path=/`, `Secure`, and omitted `Domain` satisfy the browser's `__Host-` prefix contract; `HttpOnly` blocks `document.cookie` theft under XSS; `SameSite=Lax` blocks cross-site POST CSRF.

### Step 4: Verify DB-Leak Immunity, Expiry, and Immediate Revocation

- **File:** `sessions-lab.mjs` (**Modify** — append step 4 of 5)
- **Layer:** Executable assertion suite
- **Responsibility:** Prove that replaying a leaked database `tokenDigest` fails, that expired sessions fail immediately, and that `revoke` invalidates a live token on the very next call.

```js
const store = new InMemorySessionStore();
const t0 = Date.now();

// 1. Issue a session and verify valid request
const { rawToken } = store.createSession('user_alice', 60_000, t0);
console.log('Issued raw token (prefix):', rawToken.slice(0, 12) + '...');

const principal = store.authenticateBearer(`Bearer ${rawToken}`, t0 + 10_000);
assert.equal(principal?.userId, 'user_alice');
console.log('Valid Bearer token resolved principal:', principal.userId);

// 2. Simulate a read-only database dump — attacker steals token_digest
const leakedRows = store.dumpDatabaseTable();
console.log('Leaked DB row digest (prefix):', leakedRows[0].tokenDigest.slice(0, 12) + '...');
assert.notEqual(leakedRows[0].tokenDigest, rawToken);

const hijackAttempt = store.authenticateBearer(`Bearer ${leakedRows[0].tokenDigest}`, t0 + 10_000);
assert.equal(hijackAttempt, null);
console.log('Attacker replay of leaked DB digest rejected:', hijackAttempt === null);

// 3. Verify read-time expiry and immediate revocation
assert.equal(store.authenticateBearer(`Bearer ${rawToken}`, t0 + 60_001), null);
console.log('Expired session rejected without waiting for cleanup job: true');

assert.equal(store.revoke(rawToken), true);
assert.equal(store.authenticateBearer(`Bearer ${rawToken}`, t0 + 15_000), null);
console.log('Revoked session immediately rejected: true');

// 4. Inspect hardened Set-Cookie header
console.log('Hardened Set-Cookie header:\n ', buildHardenedSessionCookie(rawToken, 3600));
```

### Step 5: Execute and Inspect Output

```bash
node sessions-lab.mjs
```

**Expected Output:**

```text
Issued raw token (prefix): 7c4a91f0b23e...
Valid Bearer token resolved principal: user_alice
Leaked DB row digest (prefix): 31e8c4d90a5b...
Attacker replay of leaked DB digest rejected: true
Expired session rejected without waiting for cleanup job: true
Revoked session immediately rejected: true
Hardened Set-Cookie header:
  __Host-sid=7c4a91f0b23e...; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=3600
```

::::complete-implementation{id="impl-m05-sessions-lab" file="sessions-lab.mjs" title="Complete Opaque Session Store and Cookie Lab"}
Compare your incrementally assembled script against this complete executable reference.

```js
import { randomBytes, createHash } from 'node:crypto';
import assert from 'node:assert/strict';

function hashToken(rawToken) {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

class InMemorySessionStore {
  constructor() {
    // Simulates PostgreSQL table: sessions(token_digest PRIMARY KEY, user_id, expires_at)
    this.rows = new Map();
  }

  createSession(userId, ttlMs = 3600_000, nowMs = Date.now()) {
    const rawToken = randomBytes(32).toString('hex');
    const tokenDigest = hashToken(rawToken);
    const expiresAt = nowMs + ttlMs;
    this.rows.set(tokenDigest, { tokenDigest, userId, expiresAt });
    return { rawToken, expiresAt };
  }

  authenticateBearer(authHeader, nowMs = Date.now()) {
    const match = /^Bearer ([a-f0-9]{64})$/.exec(authHeader ?? '');
    if (!match) return null;

    const tokenDigest = hashToken(match[1]);
    const row = this.rows.get(tokenDigest);
    if (!row || row.expiresAt <= nowMs) {
      return null;
    }
    return { userId: row.userId, expiresAt: row.expiresAt };
  }

  revoke(rawToken) {
    return this.rows.delete(hashToken(rawToken));
  }

  dumpDatabaseTable() {
    return [...this.rows.values()];
  }
}

function buildHardenedSessionCookie(rawToken, maxAgeSeconds) {
  return [
    `__Host-sid=${rawToken}`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ].join('; ');
}

const store = new InMemorySessionStore();
const t0 = Date.now();

// 1. Issue a session and verify valid request
const { rawToken } = store.createSession('user_alice', 60_000, t0);
console.log('Issued raw token (prefix):', rawToken.slice(0, 12) + '...');

const principal = store.authenticateBearer(`Bearer ${rawToken}`, t0 + 10_000);
assert.equal(principal?.userId, 'user_alice');
console.log('Valid Bearer token resolved principal:', principal.userId);

// 2. Simulate a read-only database dump — attacker steals token_digest
const leakedRows = store.dumpDatabaseTable();
console.log('Leaked DB row digest (prefix):', leakedRows[0].tokenDigest.slice(0, 12) + '...');
assert.notEqual(leakedRows[0].tokenDigest, rawToken);

const hijackAttempt = store.authenticateBearer(`Bearer ${leakedRows[0].tokenDigest}`, t0 + 10_000);
assert.equal(hijackAttempt, null);
console.log('Attacker replay of leaked DB digest rejected:', hijackAttempt === null);

// 3. Verify read-time expiry and immediate revocation
assert.equal(store.authenticateBearer(`Bearer ${rawToken}`, t0 + 60_001), null);
console.log('Expired session rejected without waiting for cleanup job: true');

assert.equal(store.revoke(rawToken), true);
assert.equal(store.authenticateBearer(`Bearer ${rawToken}`, t0 + 15_000), null);
console.log('Revoked session immediately rejected: true');

// 4. Inspect hardened Set-Cookie header
console.log('Hardened Set-Cookie header:\n ', buildHardenedSessionCookie(rawToken, 3600));
```
::::

---

## Common Mistakes and Production Failure Scenarios

1. **Storing sessions in Node.js process RAM (`new Map()`).** Works on your laptop, then breaks completely when you restart the server (every user is logged out) or scale horizontally to 2+ backend containers behind a load balancer (a user who logged into Replica A gets `401` when routed to Replica B). Always persist sessions in a shared store such as PostgreSQL or Redis.
2. **Missing `Cache-Control: no-store` on login responses.** Reverse proxies, corporate HTTP caches, or browser disk caches may cache responses containing freshly issued session tokens unless `Cache-Control: no-store` is explicitly set on `POST /api/v1/sessions`.
3. **Logging the `Authorization` or `Cookie` HTTP headers.** Access logs and error trackers that serialize `req.headers` expose live bearer tokens to anyone who reads logs. Explicitly strip `authorization`, `cookie`, and `set-cookie` from all loggers.
4. **Accepting `DELETE /sessions` without clearing client state or returning `204`.** Logout should be idempotent: even if the token is already expired or deleted, `DELETE /api/v1/sessions` safely deletes by digest and returns `204 No Content`.
5. **Forgetting to revoke sessions on password change.** When a user resets a compromised password, leaving existing rows in `sessions` allows the attacker to stay logged in until those sessions expire. Always invalidate all other sessions for that `user_id` inside the same database transaction that updates `password_hash`.

---

## References and Further Reading

- [The Copenhagen Book — Sessions](https://thecopenhagenbook.com/sessions)
- [OWASP Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)
- [MDN: Using HTTP Cookies](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Cookies)
- [RFC 6750: The OAuth 2.0 Authorization Framework: Bearer Token Usage](https://datatracker.ietf.org/doc/html/rfc6750)
