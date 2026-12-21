## Learning Objectives

By the end of this Concepts lesson, you will be able to:

1. Adopt an **attacker's mental model** by mapping **trust boundaries** and challenging implicit developer assumptions whenever untrusted data crosses between systems, languages, or privilege levels.
2. Explain the root cause of **injection attacks** (confusing data with executable code) and prevent **SQL injection**, **NoSQL operator injection**, and **OS command injection** using parameterized queries, argument arrays, least-privilege DML-only DB roles, and strict validation.
3. Design secure authentication and credential storage using **salted slow KDFs** (`Argon2id`, `bcrypt`, `scrypt`), CSPRNG session IDs, hardened cookies (`HttpOnly`, `Secure`, `SameSite`), and **three-layer rate limiting** (per-IP, per-account, global).
4. Evaluate **stateful server-side sessions** against **stateless JWTs**—including Base64 payload transparency, revocation workarounds, and safe token storage.
5. Eliminate horizontal (**BOLA/IDOR**) and vertical (**BFLA**) broken access control by enforcing point-of-access ownership queries, returning **`404` instead of `403`** to prevent enumeration, using UUIDs, applying **default deny**, running automated negative authz tests, and logging audit trails.
6. Mitigate **XSS** (sanitization + CSP), **CSRF** (`SameSite` + CORS), **clickjacking** (`X-Frame-Options`), and **security misconfigurations** (leaked Git secrets, production `DEBUG` mode).

---

## Core Concepts & Terminology

> [!INSTRUCTOR]
> **Source Attribution:** Every definition, attack walkthrough, and concept sequence in this section is derived directly from Sriniously's original lecture (*20. Backend Security: Everything You Need to Know*, `00:00:00`–`02:50:02`). Timestamps link each idea back to the original transcript.

| Term | Instructor's Definition | Timestamp |
|---|---|---|
| **Injection Attack** | An attack arising when user input crosses a language boundary and is interpreted as executable code/commands rather than pure data. | `00:29:51` |
| **Parameterized Query** | A database query using placeholders (`$1`) that sends SQL structure and user data separately so the DB engine treats user input strictly as data. | `00:30:32` |
| **Rainbow Table** | A large precomputed lookup table mapping common passwords to their hash outputs under popular hashing algorithms. | `01:07:09` |
| **Salt** | A cryptographically random, per-user string stored alongside the hash and concatenated with the password before hashing to defeat rainbow tables and identical hashes. | `01:12:44` |
| **Cost Factor (Work Factor)** | A tunable parameter in slow KDFs (`Argon2id`, `bcrypt`, `scrypt`) controlling compute time per hash (e.g., ~400ms) to cripple offline GPU brute forcing. | `01:17:46` |
| **`HttpOnly` / `Secure` / `SameSite`** | Browser cookie protections: `HttpOnly` blocks JS access (XSS defense), `Secure` requires HTTPS/TLS, and `SameSite` (`Strict`/`Lax`/`None`) restricts cross-site attachment (CSRF defense). | `01:24:34` |
| **BOLA / IDOR** | *Broken Object Level Authorization* (horizontal): an authenticated user accesses or modifies another user's record because ownership is not verified at the DB/repository layer. | `01:59:19` |
| **BFLA** | *Broken Function Level Authorization* (vertical): a lower-privilege user invokes privileged/admin API routes because role checks are missing. | `02:06:42` |
| **Security Through Obscurity** | Relying on hiding URLs or implementation details (like an unlinked admin route) instead of enforcing real server-side authorization. | `02:09:15` |
| **Default Deny** | An authorization policy that rejects any request not explicitly permitted, ensuring newly added endpoints are protected by default. | `02:15:23` |
| **XSS (Cross-Site Scripting)** | Executing arbitrary attacker JavaScript in a victim's browser in the context of the app (stored, reflected, or DOM-based). | `02:18:37` |
| **CSP (Content Security Policy)** | An HTTP response header telling the browser which script/image origins are trusted and blocking inline scripts—a last line of defense against XSS. | `02:28:43` |
| **CSRF** | *Cross-Site Request Forgery*: a malicious site triggers requests from a victim's browser to a target site, abusing automatic browser cookie attachment. | `02:31:12` |
| **Clickjacking** | Embedding a legitimate site inside a malicious iframe to trick users and capture clicks/credentials, mitigated by `X-Frame-Options`. | `02:40:17` |

---

## Detailed Explanation (Instructor's Original Sequence)

### 1. Security Mindset: Assumptions, Trust Boundaries & Defense in Depth (`00:00:00` – `00:07:54`)

No backend is ever 100% secure (`00:03:12`). Sriniously emphasizes thinking like an attacker: **every vulnerability is an exploited developer assumption** (`00:05:25`) occurring whenever data crosses a **trust boundary** (`00:07:24`)—between browser and backend, backend and SQL/NoSQL database, backend and OS shell, or privilege levels.

### 2. Injection Attacks: SQL, NoSQL & OS Command Injection (`00:07:55` – `00:48:23`)

All injection attacks share one root cause (`00:08:28`, `00:29:51`): user data crosses into another interpreted language and gets concatenated as code.

- **SQL Injection (`00:11:35` – `00:39:22`):** In a live TablePlus PostgreSQL demo (`00:15:18`), concatenating user input enables tautology bypasses (`' OR '1'='1' --`) that dump every row, stacked DDL (`'; DROP TABLE users; --`), `UNION` extraction, or file/OS access.
  - **Primary Fix (`00:30:32`):** **Parameterized queries (prepared statements)** (`SELECT * FROM users WHERE email = $1`) send the SQL AST and parameters separately.
  - **Least-Privilege DB Accounts (`00:25:20` – `00:26:03`):** Connect your backend using a **DML-only** database user (`SELECT`, `INSERT`, `UPDATE`, `DELETE`) with **no DDL privileges** (`DROP`, `ALTER`), limiting blast radius even if injection occurs.
- **NoSQL Operator Injection (`00:39:23` – `00:40:19`):** Passing raw JSON objects into MongoDB lets attackers send `{"password": {"$ne": ""}}` (`$ne`, `$gt`, `$exists`) to bypass equality checks. Always validate and coerce primitive types before querying.
- **OS Command Injection (`00:41:04` – `00:44:58`):** Interpolating a user-supplied filename into a shell string (e.g., `ffmpeg -i input.mp4 ${filename}` with `; rm -rf /` or `& spyware`) executes arbitrary OS commands. **Fix:** Avoid shell interpreters completely—pass the binary and an **argument array** (`execFile('ffmpeg', ['-i', inputPath, outputPath])`).

### 3. Authentication: Build vs. Buy, Password Hashing, Sessions, JWTs & Rate Limiting (`00:48:24` – `01:51:57`)

- **Build vs. Buy (`00:49:51` – `00:57:07`):** Production auth involves multi-device session revocation, Redis/DB stores, OAuth social login, and account linking; Sriniously recommends managed auth providers (e.g., Clerk) or battle-tested libraries (e.g., Lucia Auth) early on.
- **Password Storage (`00:58:02` – `01:19:37`):**
  - Never store plaintext passwords (>70% of users reuse passwords across sites, `00:59:41`).
  - Plain hashes fail against **rainbow tables** (`01:07:09`); adding a unique per-user **CSPRNG salt** defeats rainbow tables (`01:12:44`).
  - Fast hashes (`SHA-256`, `MD5`) can be brute-forced at billions of hashes/sec on GPUs (`01:15:26`). Always use an intentionally **slow KDF**—**`Argon2id`**, **`bcrypt`**, or **`scrypt`**—with a tunable **cost factor** (`01:17:13` – `01:17:46`).
- **Sessions & Cookies vs. JWT (`01:19:38` – `01:46:27`):**
  - **Stateful Sessions (Generally Preferred):** Generate a 128–256 bit CSPRNG session ID, store metadata (user, expiry, IP, user agent) in Redis/PostgreSQL, and transmit it in a cookie with **`HttpOnly`**, **`Secure`**, and **`SameSite=Lax|Strict`**.
  - **Stateless JWTs:** Base64-encoded header + payload + cryptographic signature (`jwt.io` demo `01:30:51`). **Never store secrets in JWT payloads**—Base64 is publicly decodable (`01:43:20`). JWTs complicate immediate revocation (requiring short expiry + refresh tokens or Redis blacklists `01:37:21`) and should live in `HttpOnly` cookies rather than `localStorage` (vulnerable to XSS).
- **Three-Layer Authentication Rate Limiting (`01:46:28` – `01:51:57`):**
  1. **Per-IP Limit:** Stops single-host brute force, but is weak against shared NAT/universities and rotating-IP botnets.
  2. **Per-Account Lockout/Throttle:** Stops distributed attacks on one account, but is bypassed by **password spraying** (1 password tried across 10,000 accounts).
  3. **Global System-Wide Limit + Alerting / CAPTCHA:** Protects overall server availability and triggers incident escalation.

### 4. Authorization Vulnerabilities: BOLA/IDOR & BFLA (`01:51:58` – `02:18:36`)

Authentication and route-level guards do **not** guarantee object ownership (`01:53:29`).
- **BOLA / IDOR (Horizontal, `01:59:19`):** Authenticated User A requests `GET /invoices/7` belonging to User B. **Fix (`02:04:59` – `02:06:10`):** Enforce ownership inside *every* repository query (`SELECT/UPDATE/DELETE ... WHERE id = $1 AND user_id = $2`).
- **404 vs. 403 & UUIDs (`02:01:49` – `02:12:17`):** Fetching a record first and returning `403 Forbidden` confirms that ID `7` exists (**resource enumeration**). Scoping the DB query by owner returns zero rows -> **`404 Not Found`**. Use **UUIDs** instead of sequential integers to prevent predictable guessing.
- **BFLA (Vertical, `02:06:42`):** A regular member calls an admin endpoint (`DELETE /admin/users/5`). Never rely on **security through obscurity** (`02:09:15`); enforce centralized **default-deny** role middleware (`02:15:23`), run **automated negative authorization tests** in CI/CD (`02:16:11`), and record **audit logs** (`02:14:49`).

### 5. XSS, CSRF, Misconfiguration & Five-Layer Defense in Depth (`02:18:37` – `02:50:02`)

- **XSS (`02:18:37` – `02:31:11`):** Stored, reflected, and DOM-based XSS (e.g., React `dangerouslySetInnerHTML` or unsanitized Remark/Rehype markdown). Prevent with **server-side HTML sanitization** + **Content Security Policy (CSP)** headers.
- **CSRF (`02:31:12` – `02:35:24`):** Modern backends mitigate most CSRF risks using **`SameSite=Strict`/`Lax` cookies** paired with strict **CORS** policies.
- **Security Misconfigurations (`02:35:25` – `02:41:30`):**
  - **Git Secrets (`02:36:39`):** Deleting a committed secret in a later commit does *not* remove it from Git history—**rotate and revoke it immediately**.
  - **Production `DEBUG` Mode (`02:37:24`):** Leaks stack traces, SQL queries, and sensitive payloads.
  - **Security Headers (`02:39:52`):** Use framework middleware to set `X-Frame-Options` (anti-clickjacking), CSP, and related headers.
- **Five-Layer Defense in Depth (`02:42:56`):**

```mermaid
flowchart LR
    L1["1. Strict Input\nValidation &\nSanitization"] --> L2["2. Parameterized\nQueries & Arg\nArrays"] --> L3["3. Point-of-Access\nDefault-Deny\nAuthorization"] --> L4["4. Security Headers\n(CSP, CORS,\nX-Frame-Options)"] --> L5["5. Audit Logging,\nRate Limiting &\nMonitoring"]
```

Sriniously closes by recommending **PortSwigger Web Security Academy** (free labs from the creators of Burp Suite), the **OWASP Top 10**, and the **OWASP Cheat Sheet Series** (`02:46:13` – `02:48:06`).

---

## Deep Technical Explanation

> [!EXTENSION]
> **Course Extension (Beyond the Video):** Two additional OWASP backend threats especially critical for a document-intake platform like **DocuFlow**—**SSRF** and **File Upload Abuse**.

### SSRF (Server-Side Request Forgery) & File Upload Defenses in DocuFlow

1. **SSRF on URL-Based Document Intake / Webhooks:** If DocuFlow accepts a user-supplied URL (e.g., for importing a document or registering a webhook), an attacker can submit `http://169.254.169.254/latest/meta-data/` (AWS IMDS) or `http://127.0.0.1:6379` (internal Redis). Defense: resolve DNS first, reject all private/loopback/link-local IP ranges (`127.0.0.0/8`, `10.0.0.0/8`, `169.254.0.0/16`, `::1`), require `https://` in production, and disable open redirects.
2. **File Upload Hardening:** Never trust client-supplied `Content-Type` or filenames (`../../etc/passwd`). Generate random UUID storage keys, enforce strict `MAX_DOCUMENT_SIZE_BYTES`, allowlist MIME types, and never pass user filenames to shell commands.

---

## Common Misconceptions

1. **"Using an ORM like TypeORM automatically makes SQL injection impossible."**
   ORMs parameterize standard repository methods, but calling `.query(\`SELECT ... WHERE title = '${input}'\`)` or `.where(\`status = '${status}'\`)` re-introduces classic SQL injection immediately.
2. **"JWT payloads are encrypted, so we can safely put sensitive fields inside them."**
   Standard JWS JWTs are only **Base64Url-encoded**, not encrypted—anyone can paste them into `jwt.io` and read every claim (`01:43:20`).
3. **"Deleting an accidentally committed `.env` file in the next Git commit fixes the leak."**
   The secret remains permanently in Git history (and any fork/clone/CI log). You must **revoke and rotate** the credential immediately (`02:36:39`).
4. **"Returning `403 Forbidden` when User A requests User B's document ID is the most accurate response."**
   Returning `403` confirms that the target document ID exists, enabling resource enumeration. Scoping the query with `AND workspace_id = $2` and returning `404 Not Found` leaks zero existence information (`02:01:49`).

---

## Connections to Previous & Upcoming Lessons

- **Previous Lessons:**
  - **[Lesson 09 — Concepts](/lesson/09-concepts)** (*HTTP*) & **[Lesson 15 — Concepts](/lesson/15-concepts)** (*AuthN/AuthZ*): Established cookies, CORS, JWTs, sessions, and RBAC—now re-examined through an attacker's lens.
  - **[Lesson 17 — Concepts](/lesson/17-concepts)** (*Validation*) & **[Lesson 33 — Concepts](/lesson/33-concepts)** (*Config Management*): Provide Layer 1 (input validation) and secret hygiene.
  - **[Lesson 35 — Concepts](/lesson/35-concepts)** (*Observability*): Powers Layer 5 (security audit logs and anomaly alerting).
- **Immediate Practical Pair ([Lesson 40 — Practical Application](/lesson/40-practical)):** You will harden **DocuFlow** with Helmet security headers, layered `@nestjs/throttler` rate limiting, repository-level BOLA/IDOR tenant isolation (`404` on cross-tenant access), SSRF/upload guards, audit logging, and automated negative authorization tests.
- **Upcoming Lessons:**
  - **Lesson 53 (Testing for Backend Engineers):** Expands automated negative security/authz tests into a full CI testing pyramid.
  - **Lesson 59 (Webhooks):** Applies HMAC-SHA256 signature verification and replay protection to DocuFlow's outbound webhooks.

---

## Knowledge Check

1. **Injection Root Cause:** Why do SQL injection, NoSQL operator injection, and OS command injection all stem from the exact same fundamental bug, and what is the primary structural fix for each?
2. **BOLA & Enumeration:** In DocuFlow, a user authenticated in Workspace A calls `GET /api/v1/workspaces/ws-a/documents/<doc-from-ws-b>`. Why should the repository execute `WHERE id = $1 AND workspace_id = $2` and return `404` instead of fetching by `id` alone and returning `403`?
3. **Layered Rate Limiting:** Why is per-IP rate limiting alone insufficient to protect a login endpoint, and what specific attack bypasses per-account lockout?
4. **Password Hashing:** Explain why `SHA-256(password + salt)` is still insecure for storing user passwords compared to `Argon2id` or `bcrypt`.
