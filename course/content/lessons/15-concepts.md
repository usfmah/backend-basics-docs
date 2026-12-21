## Learning Objectives

By the end of this Concepts lesson, you will be able to:

1. Distinguish clearly between **authentication** (*"who are you?"*) and **authorization** (*"what can you do?"*).
2. Trace the historical evolution of authentication—from implicit trust, physical wax seals, shared passphrases, and password hashing (after the 1961 MIT CTSS plaintext leak) to **Multi-Factor Authentication (MFA)**, asymmetric cryptography, and modern token systems.
3. Compare **stateful session-based authentication** (backed by cookies and persistent stores like Redis/Memcached/DB) against **stateless JWT-based authentication**, including scalability, revocation tradeoffs, and hybrid strategies.
4. Explain how **HTTP cookies** (especially `HttpOnly` cookies) and **API keys** work in browser and machine-to-machine workflows.
5. Explain how **OAuth 2.0** solves delegated authorization without password sharing and how **OpenID Connect (OIDC)** layers authentication on top via JWT ID tokens.
6. Apply **Role-Based Access Control (RBAC)** to enforce granular permissions and return `HTTP 403 Forbidden` when an authenticated user lacks required privileges.
7. Harden authentication endpoints against **account enumeration** (generic error messages) and **timing side-channel attacks** (constant-time hash comparison and equalized response times).

---

## Core Concepts & Terminology

> [!INSTRUCTOR]
> **Source Attribution:** Every definition, historical example, and sequence in this section is derived directly from Sriniously's original lecture (*8. Authentication and authorization for backend engineers*, `00:00:00`–`01:35:56`). Timestamps link each idea back to the original transcript.

| Term | Instructor's Definition | Timestamp |
|---|---|---|
| **Authentication** | A mechanism to assign and verify an identity for a subject in a given context, answering *"who are you?"*. | `00:00:24` |
| **Authorization** | The process of determining a subject's capabilities and permissions in a given context, answering *"what can you do?"*. | `00:01:00` |
| **Hashing** | A deterministic, irreversible cryptographic computation that transforms a plaintext string of any length into a fixed-length hash string for secure password storage. | `00:10:25` |
| **Multi-Factor Authentication (MFA)** | Combining multiple authentication factors: *something you know* (password/PIN), *something you have* (smart card/OTP generator), and *something you are* (biometrics). | `00:13:32` |
| **Session** | A temporary server-side context storing user data mapped to a unique session ID in a persistent store (DB, Redis, Memcached) so the server remembers the user across stateless HTTP requests. | `00:21:29` |
| **JWT (JSON Web Token)** | A stateless, self-contained, Base64-encoded token consisting of a header, payload (claims like `sub`, `iat`, `name`, `role`), and cryptographic signature used to transfer verifiable claims between parties. | `00:27:37` |
| **Cookie** | A browser storage mechanism set from the server side, isolated to the issuing server's origin, and automatically attached to every subsequent request to that server. | `00:38:35` |
| **HttpOnly Cookie** | A cookie flag that prevents client-side JavaScript from reading the cookie's value (such as a session ID). | `00:43:27` |
| **API Key** | A cryptographically random string issued with specific permissions and an expiry date for programmatic and machine-to-machine server access. | `00:50:56` |
| **OAuth 2.0** | An open authorization framework solving delegated access using bearer tokens across four roles: **resource owner**, **client**, **resource server**, and **authorization server**. | `01:02:59` |
| **OpenID Connect (OIDC)** | An authentication layer built on top of OAuth 2.0 that introduces a JWT **ID token** carrying user identity claims (`sub`, `iat`, `iss`, `name`, `email`). | `01:10:59` |
| **RBAC (Role-Based Access Control)** | An authorization model assigning users to roles (e.g., `user`, `admin`, `moderator`) mapped to specific resource-level permissions. | `01:24:46` |
| **Timing Attack** | A side-channel attack exploiting measurable response-time differences (e.g., fast failure on missing user vs. slower failure during password hashing) to infer valid usernames. | `01:30:37` |

---

## Detailed Explanation (Instructor's Original Sequence)

### 1. Authentication vs. Authorization & Historical Evolution (`00:00:00` – `00:18:33`)

Sriniously anchors the entire lecture in a two-question distinction (`00:00:24`–`00:01:00`):
- **Authentication (`401 Unauthorized`):** *"Who are you?"* — verifying identity.
- **Authorization (`403 Forbidden`):** *"What can you do?"* — verifying permissions for that verified identity.

He then traces how identity verification evolved (`00:01:54`–`00:17:09`):
1. **Implicit trust -> physical wax seals** (*something you have*, `00:04:32`) -> **telegraph passphrases** (*something you know*, `00:07:12`).
2. **The 1961 MIT CTSS plaintext password incident (`00:09:04`):** Storing raw passwords meant a single leak compromised every account. This birthed **cryptographic password hashing** (`00:10:07`–`00:10:25`): hash on signup, and on login hash the submitted password and compare hashes—never store plaintext.
3. **Asymmetric cryptography, PKI & Kerberos (`00:11:42`–`00:12:30`):** Diffie-Hellman key exchange, Public Key Infrastructure (PKI), and Kerberos enabled secure identity verification across untrusted networks.
4. **Multi-Factor Authentication (`00:13:32`):** Combining two or more factors (*know* + *have* + *are*).
5. **Emerging paradigms (`00:16:04`–`00:17:09`):** Zero Trust, passwordless WebAuthn (hardware-backed public/private keys), decentralized identity, behavioral biometrics, and post-quantum cryptography.

### 2. Overcoming HTTP Statelessness: Stateful Sessions & HttpOnly Cookies (`00:18:34` – `00:25:40`, `00:38:24` – `00:44:34`)

Because HTTP is stateless (`00:19:31`), every request arrives isolated with no memory of prior logins or shopping carts. **Stateful session-based authentication** solves this (`00:21:26`–`00:25:05`, `00:42:10`):
1. The client submits credentials (`POST /login`).
2. The server verifies the password hash, generates a unique `sessionId`, and stores `sessionId -> userData` in a persistent store (a database or fast in-memory store like **Redis** or **Memcached**, `00:25:05`).
3. The server returns the `sessionId` inside an **`HttpOnly` cookie** (`00:43:27`), which is isolated to the issuing origin, unreadable by client-side JavaScript, and automatically sent back by the browser on every subsequent request.
4. On each request, the server looks up the `sessionId` in Redis/DB to reconstruct who the user is.

### 3. Stateless JWT Authentication & Hybrid Strategies (`00:25:41` – `00:38:23`, `00:44:35` – `00:50:25`)

Storing sessions for millions of users consumes RAM and makes global replication across distant servers harder (`00:26:09`–`00:26:48`). **Stateless JWT authentication** shifts session state into a signed, self-contained token (`00:27:37`–`00:31:12`):

Inspecting a live token on `jwt.io` (`00:28:23`), Sriniously breaks down its three Base64-encoded parts separated by dots (`header.payload.signature`):
- **Header:** Token type (`JWT`) and signing algorithm (e.g., `HS256`).
- **Payload (Claims):** JSON fields such as `sub` (subject/user ID), `iat` (issued at), `exp`, `name`, and `role`. *(Base64 is encoding, not encryption—anyone can decode the payload!)*
- **Signature:** Computed using the server's secret key (or private key). Any tampering invalidates the signature immediately.

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Backend Server
    participant R as Redis (Stateful Only)

    Note over C,R: Stateful Session Flow (00:42:10)
    C->>S: POST /login (email, password)
    S->>R: SET sessionId -> { userId, role }
    S-->>C: 200 OK + Set-Cookie: sid=...; HttpOnly
    C->>S: GET /documents (Cookie: sid=...)
    S->>R: GET sessionId
    S-->>C: 200 OK (data)

    Note over C,S: Stateless JWT Flow (00:44:38)
    C->>S: POST /login (email, password)
    S-->>C: 200 OK + signed JWT
    C->>S: GET /documents (Authorization: Bearer <jwt>)
    S->>S: Verify JWT signature locally (no DB lookup)
    S-->>C: 200 OK (data)
```

**The JWT Revocation Tradeoff (`00:32:57`–`00:36:03`, `00:48:55`):** Because no server store tracks active JWTs, you cannot revoke a single stolen JWT before it expires without either rotating the global signing secret (logging out *every* user) or adding a **hybrid revocation blacklist** in Redis/DB (`00:36:03`). Sriniously also warns against storing JWTs in browser `localStorage` (`00:32:36`) and notes that many production systems use a **hybrid strategy**: stateful `HttpOnly` cookies for web apps and stateless JWTs for mobile apps and third-party APIs (`00:49:40`). For medium-to-large production apps, managed providers like **Auth0** or **Clerk** offload hashing, salting, and token maintenance (`00:37:08`–`00:37:52`).

### 4. API Keys, OAuth 2.0 & OpenID Connect (`00:50:26` – `01:19:09`)

1. **API Keys (`00:50:26`–`00:57:36`):** Programmatic, machine-to-machine workflows (like your backend server calling OpenAI/ChatGPT to summarize text using an API key stored in an environment variable, `00:55:13`) cannot click through human login forms. Platforms issue cryptographically random **API keys** with scoped permissions and expiration dates.
2. **OAuth 2.0 — Delegated Authorization (`00:58:01`–`01:10:29`):** Early apps solved cross-platform integration by asking users for raw passwords—granting total, unrevocable access (*the delegation problem*, `00:59:43`). OAuth 2.0 solves this with four roles—**Resource Owner** (user), **Client** (third-party app), **Authorization Server** (issues tokens after user consent), and **Resource Server** (hosts protected resources)—and four grant flows (`01:08:45`–`01:09:46`):
   - **Authorization Code flow** (server-side web apps — recommended).
   - **Implicit flow** (browser-based — now discouraged).
   - **Client Credentials flow** (machine-to-machine).
   - **Device Code flow** (limited-input devices like Smart TVs).
3. **OpenID Connect / OIDC (`01:10:59`–`01:17:19`):** OAuth 2.0 is strictly *authorization* (accessing Google Keep notes), not *authentication*. OIDC layers authentication on top of OAuth 2.0 by returning a signed JWT **ID Token** (`sub`, `iat`, `iss`, `name`, `email`), powering *"Sign in with Google/Facebook/Discord"* (`01:13:21`).

**Sriniously's Selection Rules of Thumb (`01:17:20`–`01:17:42`):**
- **Stateful sessions** -> SaaS / web applications.
- **Stateless JWTs** -> Globally distributed scalable APIs and mobile clients.
- **OAuth 2.0 / OIDC** -> Third-party delegated integrations and external social sign-in.
- **API Keys** -> Server-to-server and programmatic automation.

### 5. Authorization & Role-Based Access Control (`01:19:10` – `01:27:43`)

Using a note-taking app with a 30-day soft-delete *"Dead Zone"* (`01:20:01`), Sriniously shows why hardcoded *"god mode"* admin secret strings fail (`01:21:54`–`01:22:44`): they are easily intercepted and impossible to govern as teams grow.

**RBAC (`01:23:31`–`01:27:25`)** solves this cleanly:
- Assign users to roles (`user`, `admin`, `moderator`, or custom roles).
- Map each role to explicit resource permissions (e.g., only `admin` can restore/purge Dead Zone notes).
- Deduce identity and role early in the request lifecycle (middleware/guard, `01:26:37`) and reject unauthorized actions with **`HTTP 403 Forbidden`** (`01:27:25`).

### 6. Auth Security Hardening: Generic Errors & Timing Attacks (`01:27:44` – `01:35:56`)

1. **Preventing Account Enumeration (`01:27:44`–`01:29:32`):** Never return `"User not found"`, `"Incorrect password"`, or `"Account locked"`. Always return a single generic failure message such as **`"Authentication failed"`** (or `"Invalid credentials"`).
2. **Preventing Timing Attacks (`01:30:34`–`01:35:15`):** Even with identical error messages, if a server returns in `2 ms` when a username does not exist but takes `120 ms` to run password hashing when the username *does* exist, an attacker can measure latency to enumerate valid accounts. Defend against this using **constant-time hash comparisons** and equalizing work/latency (e.g., running a dummy hash or simulated delay like `setTimeout` in Node.js / `time.Sleep` in Go, `01:34:44`).

---

## Deep Technical Explanation

> [!EXTENSION]
> **Course Extension (Beyond the Video):** Below is how Sriniously's authentication and authorization principles harden a **multi-tenant** SaaS platform like **DocuFlow**.

### 1. Tenant Isolation Is Mandatory Alongside RBAC

In a single-tenant app, checking `role === 'editor'` is sufficient. In a **multi-tenant** system like DocuFlow (`/api/v1/workspaces/:workspaceId/documents`), RBAC alone is **not enough**:
- An attacker who is an `owner` of `ws_evil` holds a valid JWT with `role: 'owner'`.
- If your guard only checks `@Roles('owner', 'editor')` without checking `actor.workspaceId === req.params.workspaceId`, that user can read, modify, or delete `ws_acme`'s confidential contracts!

Therefore, DocuFlow enforces **two-dimensional authorization** on every workspace route:
1. **Tenant boundary check:** Does the authenticated JWT or API key belong to `:workspaceId`? If not -> `403 Forbidden`.
2. **Role/Scope permission check:** Does the actor's role (`owner` / `editor` / `viewer`) or API key scopes (`documents:read`, `documents:write`) permit this action? If not -> `403 Forbidden`.

### 2. Constant-Time Password Verification in Node.js

Instead of `setTimeout` (which can still leak variance under load), production Node.js services use `crypto.scrypt` with a per-user random salt and compare hashes using **`crypto.timingSafeEqual(bufA, bufB)`**. When a user email is not found, run `crypto.scrypt` against a precomputed dummy hash so both *"unknown user"* and *"wrong password"* execute the exact same CPU work before returning `401 Unauthorized` with `"Authentication failed"`.

### 3. Storing API Keys Like Passwords

Never store raw API keys in plaintext. Prefix keys for easy identification and secret scanning (e.g., `df_live_<32-hex-chars>`), display the full key to the user **once** at creation time, and store only its **SHA-256 hash** (with `timingSafeEqual` verification) alongside its `workspaceId`, `scopes`, and `expiresAt`.

---

## Common Misconceptions

1. **"JWTs encrypt my payload so users can't see what's inside."**
   False. Standard JWTs (JWS) are **Base64Url-encoded**, not encrypted (`00:28:23`). Anyone can decode the header and payload in one line of JavaScript. Never put passwords, secrets, or sensitive PII in JWT claims.
2. **"401 Unauthorized and 403 Forbidden are interchangeable."**
   No. `401 Unauthorized` means *unauthenticated* (missing, expired, or invalid credentials — *"who are you?"*). `403 Forbidden` means *authenticated, but not permitted* (valid identity, insufficient role/scope or wrong workspace — *"you cannot do this"*, `01:27:25`).
3. **"If I return `'Authentication failed'` for both missing users and wrong passwords, I am immune to account enumeration."**
   Not if your endpoint returns in 2 ms for missing users and 100 ms for valid users. Attackers use statistical timing attacks (`01:30:37`) unless you equalize work and use constant-time comparisons.

---

## Connections to Previous & Upcoming Lessons

- **Previous Concepts ([Lesson 13 — Serialization & Deserialization](/lesson/13-concepts)):** JWT headers and payloads are JSON objects serialized and Base64Url-encoded for wire transport.
- **Immediate Practical Pair ([Lesson 16 — Practical Application](/lesson/16-practical)):** You will implement DocuFlow's workspace JWT authentication, scoped API key authentication (`X-API-Key`), timing-safe login verification, and RBAC + tenant-isolation guards in NestJS.
- **Upcoming Concepts:**
  - **[Lesson 19 — Controllers, Services, Repositories, Middlewares & Request Context](/lesson/19-concepts):** Shows how authenticated identity and roles are propagated cleanly via Request Context so handlers never trust client-supplied `userId` fields.
  - **[Lesson 25 — Caching](/lesson/25-concepts):** Introduces Redis as a fast in-memory store for stateful sessions and JWT revocation blacklists.

---

## Knowledge Check

Test your understanding before moving to the Practical Application lesson:

1. **401 vs. 403:** A DocuFlow user with a valid, unexpired JWT and role `viewer` in `ws_acme` sends `DELETE /api/v1/workspaces/ws_acme/documents/doc_1`. Should the server return `401` or `403`, and why?
2. **Stateful vs. Stateless Tradeoff:** Why is revoking a single compromised JWT harder than revoking a single compromised Redis session, and what hybrid pattern solves it?
3. **OAuth 2.0 vs. OIDC:** What problem does OAuth 2.0 solve on its own, and what extra artifact does OpenID Connect (OIDC) add to turn it into an authentication protocol?
4. **Timing Attack Defense:** Explain how an attacker can discover whether `ceo@acme.com` has an account on a login endpoint that always returns `401 { "message": "Authentication failed" }`, and how to fix it.
