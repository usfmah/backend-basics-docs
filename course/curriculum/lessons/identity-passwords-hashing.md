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

Suppose an early-stage engineering team adds login to a document platform. They want to avoid storing raw passwords, so they store `SHA-256(password)` in PostgreSQL.

- **File:** Conceptual schema anti-pattern (illustrative pseudocode — do not apply)
- **Layer:** Persistence schema (`users` table)
- **Responsibility:** Shows why unsalted fast hashing fails under a database read breach.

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

Three operational traps bite Node.js engineers when using `crypto.scrypt`:

1. **OpenSSL's default `maxmem` cap is 32 MiB.** If you call `crypto.scrypt` with `N = 131072, r = 8` (128 MiB) without setting `maxmem`, OpenSSL immediately throws `Error: memory limit exceeded`. You must explicitly pass a headroom budget such as `maxmem: 160 * 1024 * 1024` (160 MiB).
2. **Never use `scryptSync` inside an HTTP request handler.** As you learned in [Node.js Internals, V8, libuv, and the Event Loop](/lesson/nodejs-runtime-event-loop), synchronous CPU work blocks the single JavaScript event loop—every other user's `/health` or `GET /documents` request freezes for 150 ms. Always use the asynchronous `crypto.scrypt(...)` API so OpenSSL runs off the main thread in the **libuv thread pool**.
3. **Bound concurrency to avoid OOM crashes.** Because each in-flight `scrypt` call allocates 128 MiB of native memory, 16 simultaneous login requests would allocate **2 GiB of RAM** instantly and trigger the Linux OOM killer! In [Rate Limiting, Secure Configuration, and Secrets Management](/lesson/rate-limiting-secrets-config) and [DocuFlow Milestone 4: Users, Password Hashing, and Revocable Sessions](/lesson/docuflow-auth-sessions), we explicitly cap concurrent login verifications (e.g., `active <= 2`) so password hashing can never exhaust RAM or starve the libuv thread pool.

::::exercise{id="ex-m05-scrypt-memory-math" type="predict-output" title="Predict scrypt Memory Cost and OpenSSL maxmem Failure"}
Suppose an engineer upgrades DocuFlow's password hashing parameters in `src/auth/password.ts` from `N = 131072` ($2^{17}$) to `N = 262144` ($2^{18}$), keeping `r = 8` and `p = 1`, while leaving `maxmem: 160 * 1024 * 1024` unchanged:

```js
// Exercise snippet — predict what happens at runtime
const SCRYPT_OPTIONS = {
  N: 262144, // 2^18
  r: 8,
  p: 1,
  maxmem: 160 * 1024 * 1024,
};
```

Answer three questions before revealing the solution:
1. How many MiB of RAM does **one** call require with `N = 262144, r = 8, p = 1`?
2. What exact runtime error happens when `crypto.scrypt(...)` executes with `maxmem: 160 MiB`?
3. If your production container has a **512 MiB** RAM limit (and Node.js baseline heap uses ~180 MiB), what is the minimum safe `maxmem` and maximum safe concurrent login count?

:::hint{title="Apply the scrypt memory formula"}
Plug `N = 262144`, `r = 8`, `p = 1` into $\text{Memory} \approx 128 \times N \times r \times p$. Notice that doubling `N` doubles memory linearly.
:::

:::hint{title="Check container headroom"}
Compare the required single-call RAM against `maxmem` (160 MiB) first, then add the 180 MiB Node.js baseline to $k \times \text{perCallRam}$ and keep the total strictly below 512 MiB.
:::

:::solution
1. **Per-call RAM:**
   $$128 \times 262144 \times 8 \times 1 = 268{,}435{,}456\text{ bytes} = 256\text{ MiB}$$
2. **Runtime error:** OpenSSL immediately rejects the call with `Error: memory limit exceeded` (or `ERR_CRYPTO_INVALID_SCRYPT_PARAMS` / OpenSSL `memory limit exceeded` depending on OpenSSL version) because 256 MiB exceeds `maxmem` (160 MiB). Every login and signup fails with HTTP `500` until `maxmem` is raised!
3. **Safe configuration for a 512 MiB container:**
   - Set `maxmem` to at least **`300 * 1024 * 1024` (300 MiB)** (~17% headroom above 256 MiB).
   - Set `maxConcurrentVerifications = 1`: one call uses $180 + 256 = 436\text{ MiB} < 512\text{ MiB}$, whereas two concurrent calls would demand $180 + 512 = 692\text{ MiB}$ and trigger an immediate Linux OOM kill (`SIGKILL`).

**Trade-off:** Raising `N` to `262144` doubles offline cracking cost, but cuts your container's peak login concurrency in half unless you provision more RAM. For 512 MiB–1 GiB containers, `N = 131072, r = 8, p = 1` (`128 MiB`) with `maxConcurrentVerifications = 2` is the sweet spot.
:::
::::

---

## Timing Side-Channel Attacks and Constant-Work Login

Even with perfect `scrypt` parameters, two subtle leaks can betray secrets over the network.

### Leak 1: Non-Constant-Time String/Buffer Comparison (`===`)

Suppose you compare a derived hash against the stored hash using JavaScript's `===`:

- **File:** Illustrative anti-pattern (pseudocode)
- **Responsibility:** Demonstrates short-circuit byte comparison leakage.

```js
// VULNERABLE: short-circuits on the first mismatched byte!
if (derivedHash.toString('hex') === storedHashHex) { /* ... */ }
```

Ordinary equality operators iterate byte-by-byte and return `false` the microsecond they encounter the first differing byte. While practical exploitation over noisy internet latency is harder for salted password hashes than for HMAC signatures, security engineering mandates **zero timing leaks** on secret comparisons.

Node.js provides `crypto.timingSafeEqual(bufA, bufB)`, which XORs every byte across both buffers and checks the accumulated result only at the very end, taking constant time regardless of where a mismatch occurs. Note that `timingSafeEqual` throws a `RangeError` if `bufA.length !== bufB.length`, so you must verify identical byte lengths first (fixed-length 64-byte `scrypt` digests always match in length when decoded properly).

### Leak 2: User Enumeration via Early Return

Look at this seemingly clean login routine:

- **File:** Illustrative anti-pattern (pseudocode — authentication service layer)
- **Responsibility:** Demonstrates how early returns leak whether an email exists via wall-clock timing.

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

**The Fix: Constant-Work Verification.** When `user` is not found, you still run `scrypt` against a dummy salt (and run `timingSafeEqual` against a dummy 64-byte buffer) before rejecting the request. Now both existing and non-existing accounts perform the exact same ~150 ms `scrypt` work and return the exact same generic `401 Unauthorized` response.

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

::::exercise{id="ex-m05-timing-bug" type="find-the-bug" title="Spot and Fix Two Timing Side-Channel Bugs in Login"}
**Target file:** Conceptual `verifyLogin(email, password)` helper in an authentication service

A junior developer tried to write a secure login helper, but it contains **three security flaws** (two timing side-channels and one DoS/error edge case). Identify every flaw and rewrite the function safely.

```ts
// Exercise starter (buggy — diagnose all flaws before revealing)
async function verifyLogin(email: string, password: string): Promise<string | null> {
  const user = await findUserByEmail(email);
  if (!user) return null;

  const derived = await deriveScrypt(password, user.passwordSalt);
  if (derived.toString('hex') === user.passwordHash.toString('hex')) {
    return user.id;
  }
  return null;
}
```

:::hint{title="Check what happens when user is null"}
How long does `verifyLogin('ghost@acme.example', 'any-password')` take compared to `verifyLogin('alice@acme.example', 'wrong-password')`? Also consider what happens if an attacker sends a 10 MiB `password` string.
:::

:::hint{title="Check the comparison operator and length guard"}
Replacing `===` with `crypto.timingSafeEqual(a, b)` eliminates byte-by-byte short-circuiting, but remember that `timingSafeEqual` throws a `RangeError` if the two buffers differ in length.
:::

:::solution
**Three flaws identified:**
1. **User enumeration timing leak:** `if (!user) return null;` skips `deriveScrypt`, responding in ~2 ms for unknown emails versus ~140 ms for registered emails.
2. **Non-constant-time equality check:** `derived.toString('hex') === ...` short-circuits on the first mismatched character instead of using `crypto.timingSafeEqual`.
3. **Missing password length upper bound (and email normalization):** Passing a 5 MiB string forces excessive copying/hashing work before rejection, and unnormalized email casing (`Alice@...`) can miss rows.

**Fixed implementation:**
```ts
const DUMMY_SALT = randomBytes(32).toString('hex');
const DUMMY_HASH = Buffer.alloc(64);

async function verifyLogin(email: string, password: string): Promise<string | null> {
  if (typeof password !== 'string' || password.length === 0 || password.length > 256) {
    return null;
  }
  const normalizedEmail = email.trim().toLowerCase();
  const user = await findUserByEmail(normalizedEmail);

  const saltToUse = user?.passwordSalt ?? DUMMY_SALT;
  const derived = await deriveScrypt(password, saltToUse);

  if (!user || user.passwordHash.length !== derived.length) {
    timingSafeEqual(derived, DUMMY_HASH);
    return null;
  }
  return timingSafeEqual(derived, user.passwordHash) ? user.id : null;
}
```

**Why this works:** Both existing and non-existing accounts always execute `deriveScrypt` and `timingSafeEqual`, flattening wall-clock response times and preventing email harvesting. Rejecting passwords longer than 256 chars up front stops CPU/memory abuse.

**Verification:** Measure 5 calls for a registered email (wrong password) and 5 calls for a non-existent email; both medians should land within a few milliseconds of each other (~135–150 ms).
:::
::::

---

## Password Policy and Normalization Details

Modern password guidance (NIST SP 800-63B and OWASP) overturned decades of bad advice:

1. **Prioritize length over arbitrary character-class rules.** Forcing "1 uppercase, 1 symbol, 1 digit" while capping passwords at 12 characters produces predictable patterns (`Password1!`). Requiring a minimum length (e.g., 12–15 characters) and allowing spaces and Unicode passphrases (`correct horse battery staple`) produces far stronger passwords.
2. **Enforce a reasonable upper length bound (e.g., 256 bytes).** Without a maximum length check, an attacker could POST a 10 MiB password string to trigger massive hashing work and memory copies (Denial of Service). Always reject passwords longer than 256 characters *before* invoking `scrypt`.
3. **Never silently truncate passwords.** Unlike `bcrypt` (which silently ignores bytes past byte 72), `scrypt` hashes the entire password up to your explicit bound.
4. **Normalize Unicode consistently (NFC) and preserve spaces.** Never `.trim()` a user's password; leading/trailing spaces may be intentional. Normalize email identifiers consistently (e.g., `.trim().toLowerCase()`) before querying `users`.

---

## Guided Local Experiment: Timing SHA-256 vs. Tuned `scrypt` and Constant-Work Verification

Let's assemble a standalone Node.js 24 experiment (`password-hashing-lab.mjs`) step by step. We will measure SHA-256 speed against memory-hard `scrypt`, prove per-user salt uniqueness, verify `timingSafeEqual`, and confirm constant-work login latency.

### Step 1: Configure Tuned `scrypt` Parameters and Async Wrapper

- **File:** `password-hashing-lab.mjs` (**Create** — partial, step 1 of 5)
- **Layer:** Standalone cryptographic utility script
- **Responsibility:** Declare production `scrypt` memory/cost parameters and wrap callback-based `crypto.scrypt` in a Promise so OpenSSL runs off the event loop in libuv.
- **Imports/Dependencies:** Node.js 24 built-ins only (`node:crypto`, `node:perf_hooks`).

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
```

**Why this design works:** Using a 64-byte (`512-bit`) derived key length gives fixed-width output buffers that pair cleanly with `timingSafeEqual`. Wrapping `scrypt` in a Promise keeps our call sites ergonomic with `await` while offloading the 128 MiB computation to the libuv worker thread pool. If `maxmem` were omitted, OpenSSL would throw `memory limit exceeded` immediately on the first invocation.

### Step 2: Implement Password Hashing and Constant-Time Verification

Next, we add two pure functions: `hashPassword` (enforcing length bounds and generating a fresh 32-byte salt) and `verifyPassword` (re-deriving the key and comparing buffers in constant time).

- **File:** `password-hashing-lab.mjs` (**Modify** — append step 2 of 5)
- **Layer:** Cryptographic domain helpers
- **Responsibility:** Enforce password length policy (15–256 chars), generate per-user salts, and verify candidate passwords without timing leaks.

```js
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
```

**How it works and failure modes:** Calling `randomBytes(32)` draws 256 bits from the OS CSPRNG (`getrandom()` on Linux), guaranteeing unique salts across millions of accounts. Checking `derived.length !== storedHashBuffer.length` before `timingSafeEqual` guards against corrupt database values throwing an unhandled `RangeError`. Notice we never call `.trim()` on `password`—passphrases with spaces remain intact.

### Step 3: Benchmark SHA-256 vs. `scrypt` and Verify Salt Uniqueness

Now let's append the first set of live measurements: running 100,000 SHA-256 hashes on a single CPU thread, comparing that against one `scrypt` evaluation, and verifying that Alice and Bob get completely unrelated hashes even when they pick the exact same passphrase.

- **File:** `password-hashing-lab.mjs` (**Modify** — append step 3 of 5)
- **Layer:** Experimental verification harness
- **Responsibility:** Quantify the throughput gap between SHA-256 and `scrypt` and verify salt uniqueness + positive/negative verification.

```js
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
```

**What this proves:** You will see SHA-256 exceed 1,000,000 hashes/sec on a *single* CPU thread while `scrypt` executes roughly 6–8 hashes/sec and reserves 128 MiB per evaluation. Furthermore, `!aliceRecord.hashBuffer.equals(bobRecord.hashBuffer)` confirms that identical passwords never share stored digests.

### Step 4: Implement and Measure Constant-Work Login

Finally, let's simulate an in-memory `users` table and prove that looking up a missing user (`ghost@docuflow.local`) takes the same wall-clock time as looking up an existing user (`alice@docuflow.local`) with a wrong password.

- **File:** `password-hashing-lab.mjs` (**Modify** — append step 4 of 5)
- **Layer:** Login verification harness
- **Responsibility:** Execute dummy `scrypt` + `timingSafeEqual` work when a user record does not exist, eliminating email-enumeration timing leaks.

```js
// 4. Compare constant-work login timing for existing vs non-existing users
const fakeUsers = new Map([['alice@docuflow.local', aliceRecord]]);
const DUMMY_SALT = randomBytes(32).toString('hex');
const DUMMY_HASH = Buffer.alloc(KEY_LENGTH);

async function constantWorkLogin(email, password) {
  const start = performance.now();
  const record = fakeUsers.get(email);
  const derived = await deriveScrypt(password, record ? record.saltHex : DUMMY_SALT);
  const matches = record
    ? timingSafeEqual(derived, record.hashBuffer)
    : timingSafeEqual(derived, DUMMY_HASH) && false;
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

**Why both `DUMMY_SALT` and `DUMMY_HASH` are used:** Even when `record` is `undefined`, the function still invokes `deriveScrypt(password, DUMMY_SALT)` and executes `timingSafeEqual(derived, DUMMY_HASH)` before forcing `false`. An attacker observing latency sees ~137 ms in both cases and cannot distinguish registered emails from non-existent ones.

### Step 5: Run and Verify the Complete Experiment

Run the assembled script with Node.js 24:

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

::::complete-implementation{id="impl-m05-password-lab" file="password-hashing-lab.mjs" title="Complete Password Hashing and Constant-Work Lab"}
Compare your incrementally assembled script against this complete executable file.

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
  const matches = record
    ? timingSafeEqual(derived, record.hashBuffer)
    : timingSafeEqual(derived, DUMMY_HASH) && false;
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
::::

---

## Storing Algorithm Parameters for Future Upgrades

Hardware gets faster every year. A `scrypt` cost factor that takes 150 ms in 2026 might take 25 ms in 2031. How do you upgrade password hashing parameters without forcing every user to reset their password?

Store versioned metadata alongside the salt and hash—either as explicit columns or in a standard PHC string format:

```text
$scrypt$ln=17,r=8,p=1$<base64-salt>$<base64-hash>
```

On successful login, check whether the user's stored parameters are weaker than your current application target. Because the user just provided their plaintext password in the login request, you can transparently re-hash it with the stronger parameters and `UPDATE users SET password_salt = $1, password_hash = $2` before returning the session token. This **transparent rehash-on-login** pattern lets you migrate from PBKDF2 or bcrypt to `scrypt` or `Argon2id` with zero user friction.

::::exercise{id="ex-m05-rehash-migration" type="your-turn" title="Implement Transparent Rehash-on-Login Parameter Upgrade"}
**Target file:** `password-hashing-lab.mjs` (extend with versioned parameter upgrade logic)

Suppose existing `users` rows store `{ saltHex, hashBuffer, scryptN }` where legacy accounts were hashed with `scryptN: 32768` ($2^{15}$) and your new security target is `TARGET_N = 131072` ($2^{17}$).

Write `authenticateAndUpgrade(userRecord, candidatePassword, saveUpdatedRecord)` that:
- Verifies `candidatePassword` using the user's **stored** `userRecord.scryptN` (so legacy accounts still verify!).
- If verification succeeds **and** `userRecord.scryptN < TARGET_N`, re-hashes `candidatePassword` with a **brand-new 32-byte salt** and `TARGET_N`, then calls `await saveUpdatedRecord(...)`.
- Never calls `saveUpdatedRecord` if verification fails or if `scryptN` is already up to date.

```js
// Exercise starter (partial)
const TARGET_N = 131072;

async function authenticateAndUpgrade(userRecord, candidatePassword, saveUpdatedRecord) {
  // 1. Derive with userRecord.scryptN and compare with timingSafeEqual
  // 2. If valid and outdated, generate fresh salt + re-hash with TARGET_N and persist
}
```

:::hint{title="Verify with the stored parameters first"}
Pass `{ N: userRecord.scryptN, r: 8, p: 1, maxmem: 160 * 1024 * 1024 }` when verifying `candidatePassword`. If you verified with `TARGET_N`, every legacy user would be locked out!
:::

:::hint{title="Never reuse the old salt on rehash"}
When upgrading to `TARGET_N`, call `hashPassword(candidatePassword)` (or generate a fresh `randomBytes(32).toString('hex')` salt) and persist `{ saltHex, hashBuffer, scryptN: TARGET_N }`.
:::

:::solution
```js
const TARGET_N = 131072;

function deriveWithN(password, saltHex, N) {
  return new Promise((resolve, reject) => {
    const options = { N, r: 8, p: 1, maxmem: 160 * 1024 * 1024 };
    scrypt(password, saltHex, KEY_LENGTH, options, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

async function authenticateAndUpgrade(userRecord, candidatePassword, saveUpdatedRecord) {
  const derived = await deriveWithN(candidatePassword, userRecord.saltHex, userRecord.scryptN);
  if (
    derived.length !== userRecord.hashBuffer.length ||
    !timingSafeEqual(derived, userRecord.hashBuffer)
  ) {
    return false;
  }

  if (userRecord.scryptN < TARGET_N) {
    const newSaltHex = randomBytes(32).toString('hex');
    const newHashBuffer = await deriveWithN(candidatePassword, newSaltHex, TARGET_N);
    await saveUpdatedRecord({
      saltHex: newSaltHex,
      hashBuffer: newHashBuffer,
      scryptN: TARGET_N,
    });
  }
  return true;
}
```

**Why this works:** Legacy accounts continue logging in seamlessly because verification respects `userRecord.scryptN`. Once authenticated, the plaintext password is available in memory for one instant—enough to generate a fresh salt, re-derive at `TARGET_N`, and upgrade the database row transparently.

**Trade-off:** The single login that triggers the upgrade pays two `scrypt` calls (the fast legacy one plus the new one), so keep the concurrency cap active and handle `saveUpdatedRecord` failures gracefully (log and retry on next login rather than failing an already-authenticated user).
:::
::::

---

## Common Mistakes and Production Failure Scenarios

1. **Calling `crypto.scryptSync` on an Express/NestJS route.** Under a modest burst of 20 logins/second, synchronous 150 ms hashing completely blocks the event loop for 3 seconds, causing readiness probes to fail and load balancers to mark the server dead. Always use asynchronous `crypto.scrypt`.
2. **Omitting `maxmem` when raising `N`.** Setting `N: 131072, r: 8` without `maxmem` works in nobody's environment—OpenSSL rejects it immediately because its default cap is 32 MiB. Always calculate $128 \times N \times r \times p$ and set `maxmem` explicitly with ~25% headroom.
3. **Logging request bodies on error.** An exception filter or HTTP access logger that dumps `req.body` on `400` or `500` errors silently writes plaintext user passwords to centralized logs (CloudWatch, Datadog, stdout). Redact `password`, `authorization`, and `cookie` fields unconditionally.
4. **Returning "Email not found" vs. "Incorrect password".** Helpful error messages are a gift to credential-stuffing bots. Always return a single generic `401 Unauthorized` response with constant-work timing.
5. **Forgetting concurrency limits on login.** Unbounded concurrent `scrypt` calls turn a 128 MiB defense against offline GPU attackers into an online RAM exhaustion vector against your own server. Pair `scrypt` with an in-process concurrency cap and rate limiting (covered in [Rate Limiting, Secure Configuration, and Secrets Management](/lesson/rate-limiting-secrets-config)).

---

## References and Further Reading

- [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
- [The Copenhagen Book — Password Authentication](https://thecopenhagenbook.com/)
- [Node.js `crypto.scrypt` and `crypto.timingSafeEqual` Documentation](https://nodejs.org/api/crypto.html)
- [RFC 7914: The scrypt Password-Based Key Derivation Function](https://datatracker.ietf.org/doc/html/rfc7914)
