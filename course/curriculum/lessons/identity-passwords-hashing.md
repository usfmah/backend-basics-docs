## Prerequisites and Learning Objectives

Before starting this lesson, make sure you are comfortable with [What Backend Engineering Is and Client-Server Architecture](/lesson/what-is-backend), [Node.js Internals, V8, libuv, and the Event Loop](/lesson/nodejs-runtime-event-loop), and [DocuFlow Milestone 3: Concurrency-Safe Writes, TypeORM Comparison, and Query Tuning](/lesson/docuflow-transactions-typeorm-tuning).

By the end of this lesson, you will be able to:

- Draw clear **identity and trust boundaries** between untrusted clients and backend state, and distinguish **authentication (AuthN)** from **authorization (AuthZ)**.
- Explain mathematically and practically why plaintext password storage, symmetric encryption, and fast cryptographic hashes (MD5, SHA-1, SHA-256) collapse under offline GPU cracking attacks.
- Explain how **per-user cryptographic salts** defeat rainbow tables and identical-password detection across accounts.
- Compare memory-hard key derivation functions (**scrypt** and **Argon2id**) against CPU-only functions (PBKDF2, bcrypt) and tune `scrypt` parameters (`N=131072, r=8, p=1`) safely within Node.js memory budgets.
- Identify and eliminate **timing side-channel attacks** using `crypto.timingSafeEqual` and **constant-work login flows** that prevent account enumeration.

---

## The Motivating Engineering Problem

Every request arriving at your backend over TCP/IP is just a stream of bytes sent by an unknown machine on the network. Nothing in an HTTP packet inherently proves who sent it. A caller can write `X-User-Id: admin` or `{"email": "alice@company.com"}` in any request using `curl` in two seconds.

Suppose an early-stage engineering team adds login to a document platform. They want to avoid storing raw passwords, so they store `SHA-256(password)` in PostgreSQL:

```sql
-- Conceptual anti-pattern — NEVER store passwords like this
CREATE TABLE users (
  id uuid PRIMARY KEY,
  email text UNIQUE NOT NULL,
  password_sha256 text NOT NULL
);
```

Six months later, a misconfigured database backup or SQL injection flaw exposes a read-only copy of the `users` table. The engineers breathe a sigh of relief: "At least we hashed the passwords with SHA-256!"

Within **four hours**, attackers have recovered 78% of user passwords and logged into customer accounts across the platform. Why did SHA-256 fail so completely?

1. **Speed is a bug, not a feature, for password hashing.** SHA-256 was engineered to verify gigabytes of files and TLS packets in milliseconds. A single consumer GPU (such as an NVIDIA RTX 4090) computes over **20 billion SHA-256 hashes per second**. A cluster of eight GPUs rented for a few dollars an hour can test every 8-character password and billions of dictionary + mutation combinations in minutes.
2. **Unsalted hashes are identical for identical passwords.** If 4,000 users chose `Summer2026!`, all 4,000 rows share the exact same SHA-256 digest. Cracking one digest cracks all 4,000 accounts simultaneously, and attackers can precompute lookup tables (**rainbow tables**) for common passwords once and reuse them against every breached database forever.
3. **Timing leaks on the live login endpoint.** Even before the database breach, the login code checked `if (!user) return 401;` immediately (2 ms) while valid emails proceeded to hash the password (80 ms). Attackers probed `/login` with a list of 100,000 email addresses and measured response latency to harvest every valid customer email on the platform.

Password authentication is a hostile environment: you must assume that an attacker will eventually obtain a full read-only copy of your `users` table **and** can measure your live login endpoint down to the millisecond.

---

## Identity, Trust Boundaries, AuthN vs. AuthZ

Security architecture begins by separating three distinct concepts that beginners frequently blur together:

| Concept | Question Answered | Example in DocuFlow | HTTP Failure Status |
| :--- | :--- | :--- | :--- |
| **Identity** | Who is represented in the system? | A `users` row with `id`, `email`, `password_salt`, and `password_hash`. | N/A |
| **Authentication (AuthN)** | Can this caller *prove* they control that identity? | Submitting a valid password at `POST /api/v1/sessions` or presenting a live session token in `Authorization: Bearer ...`. | `401 Unauthorized` |
| **Authorization (AuthZ)** | Is this proven identity *permitted* to perform this action on this resource? | Checking `memberships` to confirm the user is a `writer` in `ws_acme` before allowing `POST /api/v1/workspaces/ws_acme/documents`. | `403 Forbidden` (or `404` when hiding existence) |

Notice the counterintuitive naming in the HTTP specification (covered in [HTTP Methods, Status Codes, and Wire Semantics](/lesson/http-methods-status-codes)): `401 Unauthorized` actually means **unauthenticated** (missing or invalid proof of identity), whereas `403 Forbidden` means **authenticated, but not authorized** to perform the requested operation.

```mermaid
flowchart LR
    Client["Untrusted Client (Browser / CLI / Script)"] -->|"1. Untrusted bytes over TLS"| Boundary["Trust Boundary (API Server)"]
    Boundary -->|"2. AuthN: Verify credentials or token"| Identity["Verified Principal (userId)"]
    Identity -->|"3. AuthZ: Check workspace role"| Policy["Access Decision (Allow / Deny)"]
    Policy -->|"Allowed"| Domain["Domain Service & Tenant-Scoped SQL"]
    Policy -->|"Denied (403)"| Reject["Error Envelope"]
    Boundary -->|"Invalid Proof (401)"| Reject
```

A **trust boundary** is the exact line where unverified input stops and verified server state begins. Never accept an identity claim from the client (such as a `userId` field in a JSON body or a plain unsigned cookie) as proof of identity. Authentication derives the verified principal on the server from cryptographic proof; authorization then uses that server-derived principal to inspect server-owned permissions.

---

## Why Plaintext, Encryption, and Fast Hashes Fail

When storing passwords, three naive strategies repeatedly appear in production incidents:

### 1. Plaintext Storage
Storing raw passwords means anyone with database read access—an attacker, a compromised backup bucket, a misconfigured log shipper, or a curious employee with read-only SQL access—immediately owns every account. Because users reuse passwords across banking, email, and work services, a plaintext breach causes cascading real-world harm.

### 2. Symmetric Encryption (AES-256-GCM)
"Why not encrypt passwords with AES-256 so the database doesn't hold plaintext?" Because encryption is **reversible** by definition. To decrypt or verify passwords, the application server must hold the decryption key. If an attacker compromises the application container or reads both the database and environment variables, every single password can be decrypted back to plaintext in milliseconds. Authentication never needs to *recover* a user's password—it only needs to *verify* whether a candidate password matches the original.

### 3. Fast Cryptographic Hash Functions (MD5, SHA-1, SHA-256, SHA-512)
Cryptographic hash functions are one-way (preimage resistant), collision resistant, and deterministic. Those properties are perfect for verifying file integrity, Git commits, and session token digests (which we cover in [Stateful Sessions, Cookies, and Opaque Bearer Tokens](/lesson/sessions-cookies-bearer-tokens)). They are terrible for human-chosen passwords because **human passwords have low entropy**.

A 256-bit randomly generated token has $2^{256} \approx 1.15 \times 10^{77}$ possible values; no computer on Earth can brute-force it, so SHA-256 is completely safe for random tokens. A human password, by contrast, is drawn from a tiny effective search space (dictionary words, keyboard patterns, predictable substitutions like `P@ssw0rd1`). Because SHA-256 executes in a few dozen CPU cycles using almost no RAM, GPUs and custom ASICs execute thousands of parallel hashing pipelines per chip, turning offline guessing into a trivial brute-force exercise.

---

## Per-User Cryptographic Salts

Before fixing hash speed, we must eliminate shared digests and precomputed lookup tables. A **salt** is a unique, cryptographically random byte string (at least 16 bytes; 32 bytes is standard) generated fresh for every password and stored alongside the hash:

$$\text{hash} = \text{KDF}(\text{password}, \text{salt})$$

Crucial properties of salts:

1. **Salts are not secret.** You store `password_salt` in plain hex or bytes right next to `password_hash` in the `users` table. Its job is uniqueness, not secrecy.
2. **Salts must be unique per user and per password change.** Reusing a single global salt across the whole database provides almost no protection: an attacker can still crack all users who share a password in one shot. Generating a fresh `crypto.randomBytes(32)` per account guarantees that even if Alice and Bob pick the exact same password, their stored `password_hash` values are completely unrelated.
3. **Salts destroy rainbow tables.** An attacker can no longer build a universal lookup table in advance; they must run the full brute-force attack independently against each user's unique salt.

### What About a Pepper?
A **pepper** is an optional application-wide secret key (stored outside the database, e.g., in a secrets manager or KMS) mixed into the password via HMAC before hashing (`HMAC-SHA256(pepper, password)`). If an attacker obtains *only* a SQL database dump and never compromises the application secrets, they cannot crack hashes offline at all. However, a pepper adds key-rotation complexity and is strictly a defense-in-depth layer *on top of* per-user salts and memory-hard hashing—never a replacement for them.

---

## Memory-Hard Key Derivation Functions: scrypt and Argon2id

To defeat GPU and ASIC cracking rigs, password hashing uses **Key Derivation Functions (KDFs)** deliberately engineered to be slow and expensive on attacker hardware while remaining acceptable (50–200 ms) for a single legitimate login on your backend server.

### Evolution of Password KDFs

| Algorithm | Resistance Mechanism | GPU / ASIC Vulnerability | Status in Modern Backends |
| :--- | :--- | :--- | :--- |
| **PBKDF2-HMAC-SHA256** | High CPU iteration count (e.g., 600,000 rounds) | Uses tiny RAM (< 1 KB). GPUs/ASICs parallelize thousands of threads cheaply. | Legacy / FIPS compliance only. |
| **bcrypt** | Blowfish key setup + 4 KB state table | 4 KB fits inside GPU shared memory/caches; also silently truncates passwords at **72 bytes**. | Acceptable legacy choice; watch the 72-byte limit. |
| **scrypt** | Memory-hard: allocates a large RAM buffer (e.g., 128 MiB) filled via pseudorandom lookups | High memory bandwidth bottleneck cripples GPUs and makes custom ASICs prohibitively expensive. Built into Node.js `node:crypto`! | **Excellent choice** (zero native dependencies in Node.js). |
| **Argon2id** | Winner of the Password Hashing Competition; hybrid data-independent (`Argon2i`) + data-dependent (`Argon2d`) memory passes | State-of-the-art resistance against both GPU cracking and CPU cache side-channel attacks. | **Gold standard** (via `argon2` native binding or WebAssembly/OpenSSL when available). |

### How `scrypt` Works Internally

Why does `scrypt` crush GPUs? A modern GPU has thousands of arithmetic cores, so CPU-bound loops like PBKDF2 parallelize effortlessly across all of them. However, a GPU has a fixed pool of VRAM and limited memory bandwidth shared across those cores.

`scrypt` requires three tuning parameters:

- **`N` (CPU/memory cost factor)**: Must be a power of 2 (e.g., $2^{17} = 131072$). It determines how many large blocks are generated and then accessed in a pseudorandom order so the attacker cannot skip storing them in RAM.
- **`r` (block size parameter)**: Typically `8`. Each block has size $128 \times r$ bytes (1,024 bytes when $r = 8$).
- **`p` (parallelization parameter)**: Typically `1`. Controls independent mixing chains.

The total RAM required for **one** `scrypt` invocation is approximately:

$$\text{Memory (bytes)} \approx 128 \times N \times r \times p$$

Let's plug in the production DocuFlow parameters (`N = 131072`, `r = 8`, `p = 1`):

$$\text{Memory} \approx 128 \times 131072 \times 8 \times 1 = 134{,}217{,}728\text{ bytes} = 128\text{ MiB}$$

Think about what 128 MiB per guess means:
- For **your server**, verifying one user login takes ~100–180 ms on a single CPU thread and temporarily allocates 128 MiB of RAM (freed immediately after the call).
- For **an attacker's 24 GB GPU**, 24 GB / 128 MiB = at most **192 concurrent guesses** instead of tens of thousands! The GPU's massive core count sits idle waiting on memory bandwidth.

### Critical Node.js Caveat: `maxmem` and the libuv Thread Pool

Two operational traps bite Node.js engineers when using `crypto.scrypt`:

1. **OpenSSL's default `maxmem` cap is 32 MiB.** If you call `crypto.scrypt` with `N = 131072, r = 8` (128 MiB) without setting `maxmem`, OpenSSL immediately throws `Error: memory limit exceeded`. You must explicitly pass a headroom budget such as `maxmem: 160 * 1024 * 1024` (160 MiB).
2. **Never use `scryptSync` inside an HTTP request handler.** As you learned in [Node.js Internals, V8, libuv, and the Event Loop](/lesson/nodejs-runtime-event-loop), synchronous CPU work blocks the single JavaScript event loop—every other user's `/health` or `GET /documents` request freezes for 150 ms. Always use the asynchronous `crypto.scrypt(...)` API so OpenSSL runs off the main thread in the **libuv thread pool**.
3. **Bound concurrency to avoid OOM crashes.** Because each in-flight `scrypt` call allocates 128 MiB of native memory, 16 simultaneous login requests would allocate **2 GiB of RAM** instantly and trigger the Linux OOM killer! In [Rate Limiting, Secure Configuration, and Secrets Management](/lesson/rate-limiting-secrets-config) and [DocuFlow Milestone 4: Users, Password Hashing, and Revocable Sessions](/lesson/docuflow-auth-sessions), we explicitly cap concurrent login verifications (e.g., `active <= 2`) so password hashing can never exhaust RAM or starve the libuv thread pool.

---

## Timing Side-Channel Attacks and Constant-Work Login

Even with perfect `scrypt` parameters, two subtle leaks can betray secrets over the network.

### Leak 1: Non-Constant-Time String/Buffer Comparison (`===`)

Suppose you compare a derived hash against the stored hash using JavaScript's `===`:

```js
// VULNERABLE: short-circuits on the first mismatched byte!
if (derivedHash.toString('hex') === storedHashHex) { ... }
```

Ordinary equality operators iterate byte-by-byte and return `false` the microsecond they encounter the first differing byte. While practical exploitation over noisy internet latency is harder for salted password hashes than for HMAC signatures, security engineering mandates **zero timing leaks** on secret comparisons.

Node.js provides `crypto.timingSafeEqual(bufA, bufB)`, which XORs every byte across both buffers and checks the accumulated result only at the very end, taking constant time regardless of where a mismatch occurs. Note that `timingSafeEqual` throws a `RangeError` if `bufA.length !== bufB.length`, so you must verify identical byte lengths first (fixed-length 64-byte `scrypt` digests always match in length when decoded properly).

### Leak 2: User Enumeration via Early Return

Look at this seemingly clean login routine:

```ts
// VULNERABLE TO USER ENUMERATION TIMING ATTACK
async function loginVulnerable(email: string, password: string) {
  const user = await findUserByEmail(email);
  if (!user) {
    // Returns in ~2 ms!
    throw new UnauthorizedException('Invalid credentials');
  }
  const derived = await deriveScrypt(password, user.passwordSalt);
  // Returns in ~150 ms!
  if (!timingSafeEqual(derived, user.passwordHash)) {
    throw new UnauthorizedException('Invalid credentials');
  }
  return createSession(user.id);
}
```

Even though both branches return the exact same HTTP status (`401`) and identical error message (`Invalid credentials`), the **wall-clock duration** tells an attacker everything:
- Response in `3 ms` -> Email does **not** exist.
- Response in `155 ms` -> Email **does** exist in your database!

**The Fix: Constant-Work Verification.** When `user` is not found, you still run `scrypt` against a dummy salt (or a freshly generated random salt) before rejecting the request. Now both existing and non-existing accounts perform the exact same 150 ms `scrypt` work and return the exact same generic `401 Unauthorized` response.

```mermaid
sequenceDiagram
    participant Attacker
    participant API as "AuthService (Login)"
    participant DB as "PostgreSQL (users)"
    participant KDF as "libuv scrypt (128 MiB)"

    Attacker->>API: "POST /sessions { email: unknown@x.com, password }"
    API->>DB: "SELECT id, password_salt, password_hash FROM users WHERE email = $1"
    DB-->>API: "0 rows"
    API->>KDF: "derive(password, dummySalt) — identical cost (~140 ms)"
    KDF-->>API: "dummyDerivedKey"
    API-->>Attacker: "401 Unauthorized (~145 ms total)"
```

---

## Password Policy and Normalization Details

Modern password guidance (NIST SP 800-63B and OWASP) overturned decades of bad advice:

1. **Prioritize length over arbitrary character-class rules.** Forcing "1 uppercase, 1 symbol, 1 digit" while capping passwords at 12 characters produces predictable patterns (`Password1!`). Requiring a minimum length (e.g., 12–15 characters) and allowing spaces and Unicode passphrases (`correct horse battery staple`) produces far stronger passwords.
2. **Enforce a reasonable upper length bound (e.g., 256 bytes).** Without a maximum length check, an attacker could POST a 10 MiB password string to trigger massive hashing work and memory copies (Denial of Service). Always reject passwords longer than 256 characters *before* invoking `scrypt`.
3. **Never silently truncate passwords.** Unlike `bcrypt` (which silently ignores bytes past byte 72), `scrypt` hashes the entire password up to your explicit bound.
4. **Normalize Unicode consistently (NFC) and preserve spaces.** Never `.trim()` a user's password; leading/trailing spaces may be intentional. Normalize email identifiers consistently (e.g., `.trim().toLowerCase()`) before querying `users`.

---

## Executable Local Experiment: Timing SHA-256 vs. Tuned `scrypt` and Constant-Work Verification

Let's run a standalone Node.js 24 experiment comparing SHA-256 speed against memory-hard `scrypt`, verifying per-user salts, testing `timingSafeEqual`, and measuring the timing difference between vulnerable early-return login and constant-work login.

**Filename:** `password-hashing-lab.mjs`
**Dependencies:** Node.js 24 built-ins only (`node:crypto`, `node:perf_hooks`)

```js
import { randomBytes, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';

// Production scrypt parameters: ~128 MiB RAM per call
const SCRYPT_OPTIONS = {
  N: 131072, // 2^17
  r: 8,
  p: 1,
  maxmem: 160 * 1024 * 1024, // 160 MiB headroom above 128 MiB
};
const KEY_LENGTH = 64;

function deriveScrypt(password, saltHex) {
  return new Promise((resolve, reject) => {
    scrypt(password, saltHex, KEY_LENGTH, SCRYPT_OPTIONS, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

async function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 15 || password.length > 256) {
    throw new Error('Password must be between 15 and 256 characters');
  }
  const saltHex = randomBytes(32).toString('hex');
  const hashBuffer = await deriveScrypt(password, saltHex);
  return { saltHex, hashBuffer };
}

async function verifyPassword(candidate, saltHex, storedHashBuffer) {
  const derived = await deriveScrypt(candidate, saltHex);
  if (derived.length !== storedHashBuffer.length) {
    return false;
  }
  return timingSafeEqual(derived, storedHashBuffer);
}

// 1. Benchmark fast SHA-256 vs memory-hard scrypt
const shaStart = performance.now();
const shaIterations = 100_000;
for (let i = 0; i < shaIterations; i++) {
  createHash('sha256').update(`password-guess-${i}`).digest();
}
const shaMs = performance.now() - shaStart;
console.log(
  `SHA-256: ${shaIterations} hashes in ${shaMs.toFixed(1)} ms ` +
    `(${Math.round((shaIterations / shaMs) * 1000).toLocaleString()} hashes/sec on 1 CPU core)`
);

const scryptStart = performance.now();
const aliceRecord = await hashPassword('river-lantern-cedar-42');
const scryptMs = performance.now() - scryptStart;
console.log(`scrypt (N=131072, r=8, p=1): 1 hash in ${scryptMs.toFixed(1)} ms`);

// 2. Prove per-user salt uniqueness for identical passwords
const bobRecord = await hashPassword('river-lantern-cedar-42');
console.log(
  'Same password produces distinct hashes:',
  !aliceRecord.hashBuffer.equals(bobRecord.hashBuffer)
);

// 3. Verify correct vs wrong password
const ok = await verifyPassword('river-lantern-cedar-42', aliceRecord.saltHex, aliceRecord.hashBuffer);
const bad = await verifyPassword('wrong-password-attempt', aliceRecord.saltHex, aliceRecord.hashBuffer);
console.log('Correct password verified:', ok);
console.log('Wrong password rejected:', !bad);

// 4. Compare constant-work login timing for existing vs non-existing users
const fakeUsers = new Map([['alice@docuflow.local', aliceRecord]]);
const DUMMY_SALT = randomBytes(32).toString('hex');
const DUMMY_HASH = Buffer.alloc(KEY_LENGTH);

async function constantWorkLogin(email, password) {
  const start = performance.now();
  const record = fakeUsers.get(email);
  const derived = await deriveScrypt(password, record ? record.saltHex : DUMMY_SALT);
  const matches = record ? timingSafeEqual(derived, record.hashBuffer) : timingSafeEqual(derived, DUMMY_HASH) && false;
  const elapsedMs = performance.now() - start;
  return { authenticated: Boolean(record && matches), elapsedMs };
}

const existingResult = await constantWorkLogin('alice@docuflow.local', 'not-the-right-password');
const missingResult = await constantWorkLogin('ghost@docuflow.local', 'not-the-right-password');

console.log(
  `Constant-work login — existing user (wrong pw): ${existingResult.authenticated} in ${existingResult.elapsedMs.toFixed(1)} ms`
);
console.log(
  `Constant-work login — missing user:             ${missingResult.authenticated} in ${missingResult.elapsedMs.toFixed(1)} ms`
);
```

**Command:**

```bash
node password-hashing-lab.mjs
```

**Expected Output (timings vary by CPU):**

```text
SHA-256: 100000 hashes in 94.2 ms (1,061,571 hashes/sec on 1 CPU core)
scrypt (N=131072, r=8, p=1): 1 hash in 138.4 ms
Same password produces distinct hashes: true
Correct password verified: true
Wrong password rejected: true
Constant-work login — existing user (wrong pw): false in 136.8 ms
Constant-work login — missing user:             false in 137.5 ms
```

Observe the staggering ratio: even on a *single* CPU thread, SHA-256 computes over **1,000,000 hashes per second**, whereas `scrypt` computes roughly **7 hashes per second** while demanding 128 MiB of RAM per evaluation—over five orders of magnitude slower on CPU alone, and vastly worse on GPUs.

---

## Storing Algorithm Parameters for Future Upgrades

Hardware gets faster every year. A `scrypt` cost factor that takes 150 ms in 2026 might take 25 ms in 2031. How do you upgrade password hashing parameters without forcing every user to reset their password?

Store versioned metadata alongside the salt and hash—either as explicit columns or in a standard PHC string format:

```text
$scrypt$ln=17,r=8,p=1$<base64-salt>$<base64-hash>
```

On successful login, check whether the user's stored parameters are weaker than your current application target. Because the user just provided their plaintext password in the login request, you can transparently re-hash it with the stronger parameters and `UPDATE users SET password_salt = $1, password_hash = $2` in the background before returning the session token. This **transparent rehash-on-login** pattern lets you migrate from PBKDF2 or bcrypt to `scrypt` or `Argon2id` with zero user friction.

---

## Common Mistakes and Production Failure Scenarios

1. **Calling `crypto.scryptSync` on an Express/NestJS route.** Under a modest burst of 20 logins/second, synchronous 150 ms hashing completely blocks the event loop for 3 seconds, causing readiness probes to fail and load balancers to mark the server dead. Always use asynchronous `crypto.scrypt`.
2. **Omitting `maxmem` when raising `N`.** Setting `N: 131072, r: 8` without `maxmem` works in nobody's environment—OpenSSL rejects it immediately because its default cap is 32 MiB. Always calculate $128 \times N \times r \times p$ and set `maxmem` explicitly with ~25% headroom.
3. **Logging request bodies on error.** An exception filter or HTTP access logger that dumps `req.body` on `400` or `500` errors silently writes plaintext user passwords to centralized logs (CloudWatch, Datadog, stdout). Redact `password`, `authorization`, and `cookie` fields unconditionally.
4. **Returning "Email not found" vs. "Incorrect password".** Helpful error messages are a gift to credential-stuffing bots. Always return a single generic `401 Unauthorized` response with constant-work timing.
5. **Forgetting concurrency limits on login.** Unbounded concurrent `scrypt` calls turn a 128 MiB defense against offline GPU attackers into an online RAM exhaustion vector against your own server. Pair `scrypt` with an in-process concurrency cap and rate limiting (covered in [Rate Limiting, Secure Configuration, and Secrets Management](/lesson/rate-limiting-secrets-config)).

---

## Exercises and Knowledge Checks

1. **Calculate `scrypt` memory footprint.** If an engineer changes `N` from `131072` ($2^{17}$) to `262144` ($2^{18}$) while keeping `r = 8, p = 1`, how much RAM does a single login require, and what minimum `maxmem` value should be configured? *(Expected answer: 256 MiB per call; set `maxmem` to at least ~300 MiB, and reduce max concurrent logins accordingly.)*
2. **Spot the timing bug.** Modify `password-hashing-lab.mjs` to add a `vulnerableLogin` function that returns immediately when `!record`. Run 5 iterations of both `vulnerableLogin` and `constantWorkLogin` for a missing email and verify the >50x latency gap disappears with constant-work verification.
3. **Explain the salt vs. pepper distinction.** Why is storing `password_salt` in the same PostgreSQL row as `password_hash` completely safe, whereas storing an application pepper in that same table defeats its entire purpose?
4. **Design a migration path.** Write down the exact SQL and service logic steps needed to migrate a legacy table containing `bcrypt` hashes to `scrypt` (`N=131072, r=8, p=1`) without locking out users.

---

## References and Further Reading

- [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
- [The Copenhagen Book — Password Authentication](https://thecopenhagenbook.com/)
- [Node.js `crypto.scrypt` and `crypto.timingSafeEqual` Documentation](https://nodejs.org/api/crypto.html)
- [RFC 7914: The scrypt Password-Based Key Derivation Function](https://datatracker.ietf.org/doc/html/rfc7914)
