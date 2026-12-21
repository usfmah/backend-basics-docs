## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed [CORS, CSRF, XSS, SQL Injection, and OWASP Defenses](/lesson/web-security-cors-csrf-xss-injection), [Identity, Trust, Password Hashing, and Salts](/lesson/identity-passwords-hashing), and [Node.js Internals, V8, libuv, and the Event Loop](/lesson/nodejs-runtime-event-loop).

By the end of this lesson, you will be able to:

- Explain why authentication endpoints require **rate limiting** and **concurrency caps** to prevent online brute-force guessing, credential stuffing, and memory/CPU Denial of Service (DoS).
- Compare the five core rate-limiting algorithms (**Fixed Window**, **Sliding Window Log**, **Sliding Window Counter**, **Token Bucket**, and **Leaky Bucket**) across burst behavior, memory footprint, and edge-case flaws.
- Design a **bounded concurrency semaphore** around memory-hard `scrypt` verification so a login flood cannot crash your Node.js process with an Out-Of-Memory (OOM) kill.
- Separate **configuration** from **secrets**, compare environment variables versus dedicated secret managers, prevent `.env` leaks in Git, and execute zero-downtime **secret rotation**.
- Apply **`Cache-Control: no-store`** and fail-fast startup validation to keep sensitive responses and misconfigurations out of production.

---

## The Motivating Engineering Problem

In [Identity, Trust, Password Hashing, and Salts](/lesson/identity-passwords-hashing), we configured `scrypt` with `N=131072, r=8, p=1` so each password verification uses **128 MiB of RAM** and **~140 ms of CPU**. That makes offline GPU cracking prohibitively expensive—but it creates an unexpected **online Denial-of-Service vulnerability**!

Watch what happens on a 1 GiB cloud container if `POST /api/v1/sessions` has no rate limit and no concurrency limit:
1. An attacker fires **20 simultaneous `POST /api/v1/sessions` requests** from a single laptop.
2. Node.js hands the first 4 calls to the default 4-thread libuv thread pool (consuming $4 \times 128\text{ MiB} = 512\text{ MiB}$ of native memory simultaneously and saturating all 4 libuv threads, stalling disk I/O and DNS lookups for the entire app).
3. If `UV_THREADPOOL_SIZE` was increased to 16, all 16 threads run `scrypt` concurrently—allocating **$16 \times 128\text{ MiB} = 2\text{ GiB}$ of RAM** in one millisecond. The Linux kernel OOM killer immediately terminates your Node.js process (`SIGKILL`), knocking DocuFlow offline for every legitimate customer!

Even without crashing RAM, an unthrottled login endpoint allows **credential stuffing**—attackers testing millions of leaked `(email, password)` pairs from breaches on other websites until they stumble into reused customer passwords.

Security engineering therefore pairs cryptography with **traffic shaping (rate limiting + concurrency bounding)** and **disciplined secrets management**.

---

## Rate-Limiting Algorithms Compared

Rate limiting caps how many requests a caller (identified by IP address, user ID, API key, or workspace ID) may send within a given time horizon, returning **`429 Too Many Requests`** (ideally with a `Retry-After` header) once the budget is exceeded.

```mermaid
flowchart LR
    Req["Incoming Request"] --> Key["Extract Key (IP / Account / API Key)"]
    Key --> Limiter{"Rate Limiter Check"}
    Limiter -->|"Within Budget"| Concurrency{"Concurrency Cap (active < MAX)"}
    Limiter -->|"Budget Exceeded"| R429A["429 Too Many Requests + Retry-After"]
    Concurrency -->|"Slot Acquired"| Handler["Execute Expensive Work (e.g., scrypt)"]
    Concurrency -->|"Saturated"| R429B["429 Too Many Requests (Shed Load)"]
    Handler --> Release["finally: Release Slot"]
```

Five classic algorithms dominate backend systems:

### 1. Fixed Window Counter
Divide time into fixed buckets (e.g., `12:00:00–12:00:59`, `12:01:00–12:01:59`). Increment a counter per key; reset when the window expires.
- **Pros:** $O(1)$ memory (two integers per key: `count` and `windowEnd`), trivial to implement in-process or in Redis (`INCR` + `EXPIRE`).
- **Cons (Boundary Burst Problem):** If the limit is 30 requests/minute, a caller can send 30 requests at `12:00:59` and 30 more at `12:01:00`—delivering **60 requests in 2 seconds** (2x the intended rate).

### 2. Sliding Window Log
Store a sorted list (or Redis Sorted Set `ZSET`) of the exact timestamp of every request for that key. On each request, prune timestamps older than `now - windowMs`, count remaining entries, and allow if `count < limit`.
- **Pros:** Mathematically exact—zero boundary bursts.
- **Cons:** Memory scales linearly with the limit ($O(\text{limit})$ timestamps per active key). Storing 10,000 timestamps per user across 100,000 users burns gigabytes of Redis RAM.

### 3. Sliding Window Counter (Weighted Approximation)
Keep only two integer counters: the **previous window's count** and the **current window's count**. Estimate the sliding count by weighting the previous window by the remaining overlap percentage:

$$\text{estimated} = \text{currentCount} + \text{previousCount} \times \left(1 - \frac{\text{elapsedInCurrentWindow}}{\text{windowSize}}\right)$$

- **Pros:** $O(1)$ memory like Fixed Window while smoothing away boundary spikes with >99% accuracy in real traffic.

### 4. Token Bucket (Most Popular for APIs)
Imagine a bucket holding at most `capacity` tokens (e.g., 10 tokens). Tokens refill continuously at `refillRate` tokens per second (e.g., 2 tokens/sec). Each request removes 1 token; if the bucket has `< 1` token, reject with `429`.
- **Pros:** $O(1)$ memory (`tokens` + `lastRefillTimestamp`), allows **controlled short bursts** (up to `capacity`) while strictly enforcing the long-term average rate (`refillRate`). Used by AWS API Gateway, Stripe, and Envoy.
- **Note on Lazy Refill:** You do **not** run a `setInterval` timer to refill buckets! Compute elapsed time lazily on each incoming request: `tokens = Math.min(capacity, tokens + elapsedSec * refillRate)`.

### 5. Leaky Bucket (Queue / Smooth Pacing)
Requests enter a fixed-size FIFO queue and drain at a strictly constant outflow rate (like water dripping from a hole in a bucket). Excess requests overflow and are dropped (`429`).
- **Pros:** Produces a perfectly smooth output rate to protect fragile downstream databases or third-party APIs.
- **Cons:** Legitimate bursts experience queuing delay rather than instant acceptance.

| Algorithm | Memory per Key | Handles Short Bursts? | Boundary Spike Bug? | Best Fit |
| :--- | :--- | :--- | :--- | :--- |
| **Fixed Window** | $O(1)$ | Yes (up to 2x at edge) | Yes | Simple auth caps & quick local guards |
| **Sliding Window Log** | $O(N)$ | No | No | Strict low-volume limits (e.g., 5 password resets/hour) |
| **Sliding Window Counter** | $O(1)$ | Mild | Minimal | High-scale distributed API rate limiting in Redis |
| **Token Bucket** | $O(1)$ | Yes (bounded to `capacity`) | No | General-purpose REST APIs & per-API-key quotas |
| **Leaky Bucket** | $O(1)$ or $O(Q)$ | Smoothed | No | Outbound webhook pacing & traffic shaping |

### Single-Instance vs. Multi-Instance Rate Limiting
An in-memory `Map` rate limiter works cleanly on a single Node.js instance (and is ideal for Milestone 4 before Redis is introduced in Module 8). When you scale horizontally to $K$ stateless replicas behind a load balancer, in-memory counters divide accuracy by $K$ (a limit of 30/min per replica becomes $30 \times K$/min globally). For distributed rate limiting, store counters in **Redis** using an atomic **Lua script** so read-check-increment executes without race conditions across replicas.

**Crucial caveat for `X-Forwarded-For`:** If you rate-limit by client IP behind a reverse proxy (Caddy/NGINX), never blindly trust the first IP in `X-Forwarded-For`—any attacker can forge `X-Forwarded-For: 1.2.3.4` to bypass your IP limiter! Configure your server to trust **only** the IP appended by your own trusted reverse proxy.

---

## Bounding Expensive `scrypt` Concurrency

Rate limiting controls *requests per minute*, while **concurrency limiting** controls *in-flight operations right now*.

Even with a rate limit of 30 logins/minute, an attacker can send all 30 requests in the exact same millisecond. If all 30 call `scrypt` (`N=131072, r=8, p=1`) simultaneously:
- RAM spikes to $30 \times 128\text{ MiB} = 3.84\text{ GiB}$ (instant OOM crash).
- The libuv thread pool starves completely.

The solution is a tiny, zero-dependency **in-flight concurrency guard**:

```ts
private activeVerifications = 0;
private readonly maxConcurrentVerifications = 2;

async verifyWithBackpressure() {
  if (this.activeVerifications >= this.maxConcurrentVerifications) {
    throw new HttpException('Too many concurrent login attempts', 429);
  }
  this.activeVerifications++;
  try {
    // Run scrypt (~140 ms, 128 MiB)
  } finally {
    // CRITICAL: Always decrement in finally so thrown errors never leak slots!
    this.activeVerifications--;
  }
}
```

With `maxConcurrentVerifications = 2`:
- Peak memory dedicated to password hashing is strictly capped at **$2 \times 128\text{ MiB} = 256\text{ MiB}$**—no login flood can ever OOM your container.
- At most 2 of libuv's 4 default threads are ever occupied by `scrypt`, leaving 2 threads free for DNS and filesystem work.
- Because each verification takes ~140 ms, 2 concurrent slots still sustain **~14 legitimate logins per second** (~840/minute) per replica while instantly shedding attack bursts with `429`.

---

## Secrets Management, Configuration Hygiene, and `Cache-Control: no-store`

Hardcoding secrets or mishandling configuration causes more breaches than zero-day exploits. Separate every runtime setting into two categories:
- **Non-secret configuration:** `PORT=3000`, `LOG_LEVEL=info`, `PG_POOL_MAX=20`, `CORS_ALLOWED_ORIGINS=https://app.docuflow.example`.
- **Secrets (credentials):** `DATABASE_URL` password, `S3_SECRET_ACCESS_KEY`, webhook signing secrets, OAuth `CLIENT_SECRET`, JWT signing private keys.

### Core Rules of Secrets Management

1. **Never commit `.env` or real secrets to Git.**
   Add `.env` and `.env.*` to `.gitignore` on Day 1, and commit only a placeholder `.env.example` containing fake values (`DATABASE_URL=postgres://postgres:CHANGE_ME@127.0.0.1:56432/docuflow`). Remember: deleting a secret in a later commit does **not** remove it from Git history—if a real secret is ever pushed to a repository, assume it is compromised and **rotate it immediately**.
2. **Never pass secrets in CLI command-line arguments (`argv`).**
   When running administrative scripts like `node scripts/provision-user.mjs alice@acme.example ws_acme admin`, pass the password via an environment variable (`INITIAL_PASSWORD=...`) or `stdin`, never as a positional argument! On Linux, command-line arguments are world-readable via `ps aux` and `/proc/<pid>/cmdline`, and are saved in `~/.bash_history`.
3. **Environment variables vs. dedicated Secret Managers.**
   - **Local dev & simple single-server setups:** Inject environment variables via your process supervisor (`systemd` `EnvironmentFile` with `chmod 600`) or container orchestrator.
   - **Production cloud & multi-service teams:** Store secrets in a dedicated **Secrets Manager** (AWS Secrets Manager, GCP Secret Manager, HashiCorp Vault). Secret managers provide audit logs (who read which secret when), fine-grained IAM scoping, encryption at rest with KMS, and automated rotation without redeploying images.
4. **Fail fast on missing or weak configuration at startup.**
   Validate required environment variables at process boot (covered thoroughly in [DocuFlow Milestone 8A: Graceful Shutdown, Timeouts, and Fail-Fast Configuration](/lesson/docuflow-shutdown-config-resilience)). Never silently fall back to hardcoded defaults like `process.env.JWT_SECRET ?? 'dev-secret'` in production!
5. **Design for zero-downtime key rotation (dual-key overlap).**
   Never design a system that only accepts a single active secret key. Support an ordered list of keys (e.g., `[currentKey, previousKey]`): sign new artifacts with `currentKey`, verify incoming artifacts against both `currentKey` and `previousKey`, and remove `previousKey` only after all old artifacts expire.
6. **Set `Cache-Control: no-store` on all credential endpoints.**
   Any endpoint that issues tokens, returns session metadata, or exposes secrets (such as `POST /api/v1/sessions`) MUST include `Cache-Control: no-store` so neither browser disk caches nor shared reverse-proxy caches ever persist credentials.

---

## Executable Local Experiment: Token Bucket Rate Limiter + Concurrency Cap

Let's run a standalone Node.js 24 experiment implementing a lazy-refill **Token Bucket** rate limiter and a **Concurrency Cap** protecting simulated expensive `scrypt` calls.

**Filename:** `rate-limit-lab.mjs`
**Dependencies:** Node.js 24 built-ins only (`node:assert/strict`)

**Assembly guide for `rate-limit-lab.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Compute an allowance on demand from the caller’s previous timestamp.**

```js part=build-rate-limiting-secrets-config-rate-limit-lab-mjs
import assert from 'node:assert/strict';

class TokenBucketLimiter {
  constructor({ capacity, refillPerSecond }) {
    this.capacity = capacity;
    this.refillPerSecond = refillPerSecond;
    this.buckets = new Map();
  }

  consume(key, cost = 1, nowMs = Date.now()) {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.capacity, lastRefillMs: nowMs };
      this.buckets.set(key, bucket);
    }

    // Lazy refill based on elapsed wall-clock time
    const elapsedSec = Math.max(0, (nowMs - bucket.lastRefillMs) / 1000);
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedSec * this.refillPerSecond);
    bucket.lastRefillMs = nowMs;

    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens),
        retryAfterSec: 0,
      };
    }
```

Elapsed time buys fractional tokens up to capacity. Check that an idle caller cannot accumulate an unlimited burst. The in-memory map needs eviction if keys are unbounded.

**2 · Translate the deficit into a retry interval and define a separate active-work limit.**

```js part=build-rate-limiting-secrets-config-rate-limit-lab-mjs
    const deficit = cost - bucket.tokens;
    const retryAfterSec = Math.ceil(deficit / this.refillPerSecond);
    return {
      allowed: false,
      remaining: 0,
      retryAfterSec,
    };
  }
}

class ConcurrencyGuard {
  constructor(maxConcurrent) {
    this.maxConcurrent = maxConcurrent;
    this.active = 0;
  }
```

Round the wait up so the caller does not retry prematurely. The arithmetic assumes a positive rate and costs within capacity. A full bucket says nothing about unfinished operations.

::::exercise{id="build-rate-limiting-secrets-config-rate-limit-lab-mjs-3" type="your-turn" title="Protect a scarce slot through asynchronous completion"}

Continue `rate-limit-lab.mjs` at the current insertion point. Implement async run(task) in ConcurrencyGuard. Reject with an Error carrying status 429 when full. Otherwise hold one slot until settlement, returning the result or propagating failure. Close the class.

:::hint
Increment active before invoking task. Synchronous throws also need cleanup.
:::

:::hint
Use return await inside try with a decrement in finally. Returning an unawaited promise releases prematurely.
:::

:::solution
```js part=build-rate-limiting-secrets-config-rate-limit-lab-mjs
  async run(task) {
    if (this.active >= this.maxConcurrent) {
      const err = new Error('Too many concurrent expensive operations');
      err.status = 429;
      throw err;
    }
    this.active++;
    try {
      return await task();
    } finally {
      this.active--;
    }
  }
}
```

Run the five-task burst below and inspect how many succeed. Add a rejecting task, then verify the next invocation can use its slot. Releasing during promise creation would let too many operations run.
:::
::::

**4 · Spend three units from one new caller at a fixed timestamp.**

```js part=build-rate-limiting-secrets-config-rate-limit-lab-mjs
// --- Part 1: Verify Token Bucket burst + refill math deterministically ---
const limiter = new TokenBucketLimiter({ capacity: 3, refillPerSecond: 1 });
const t0 = 1_700_000_000_000;

// Burst of 3 immediate requests succeeds
assert.equal(limiter.consume('ip:203.0.113.10', 1, t0).allowed, true);
assert.equal(limiter.consume('ip:203.0.113.10', 1, t0).allowed, true);
assert.equal(limiter.consume('ip:203.0.113.10', 1, t0).allowed, true);
```

A fixed time removes scheduler noise. Check that each request sees a different remaining balance even though no refill occurs between them.

::::exercise{id="build-rate-limiting-secrets-config-rate-limit-lab-mjs-5" type="predict-output" title="Predict the next refill"}

Continue `rate-limit-lab.mjs` at the current insertion point. At t0 spend one more unit for ip:203.0.113.10. Predict allowed and retryAfterSec. Check a separate caller at t0 and retry the original caller at t0 plus 1000 ms.

:::hint
The refill rate is one per second. The second key has its own state.
:::

:::hint
Call consume with a cost of one and pass the timestamp explicitly. Assert each returned allowed flag.
:::

:::solution
```js part=build-rate-limiting-secrets-config-rate-limit-lab-mjs
// 4th request at t0 is rejected with Retry-After: 1s
const fourth = limiter.consume('ip:203.0.113.10', 1, t0);
assert.equal(fourth.allowed, false);
assert.equal(fourth.retryAfterSec, 1);
console.log('4th burst request rejected:', fourth);

// Different caller has an isolated bucket
assert.equal(limiter.consume('ip:198.51.100.22', 1, t0).allowed, true);
console.log('Separate IP bucket unaffected by attacker burst.');

// After 1,000 ms, 1 token has refilled
const afterOneSec = limiter.consume('ip:203.0.113.10', 1, t0 + 1000);
assert.equal(afterOneSec.allowed, true);
console.log('Request after 1s refill allowed:', afterOneSec);
```

The fourth burst attempt fails with a one-second delay. The other key succeeds immediately. A second later the original caller has one unit. A shared bucket would incorrectly deny the second caller too.
:::
::::

**6 · Measure concurrent admission with outcomes collected independently.**

```js part=build-rate-limiting-secrets-config-rate-limit-lab-mjs
// --- Part 2: Verify Concurrency Cap protects memory-heavy scrypt ---
const scryptGuard = new ConcurrencyGuard(2);
const fakeScrypt = () => new Promise((resolve) => setTimeout(() => resolve('derived-key'), 40));

// Fire 5 simultaneous login requests; only 2 may run concurrently, 3 must shed immediately with 429
const results = await Promise.allSettled(
  Array.from({ length: 5 }, () => scryptGuard.run(fakeScrypt))
);

const succeeded = results.filter((r) => r.status === 'fulfilled').length;
const rejected429 = results.filter((r) => r.status === 'rejected' && r.reason.status === 429).length;

assert.equal(succeeded, 2);
assert.equal(rejected429, 3);
assert.equal(scryptGuard.active, 0); // No leaked slots!
console.log(`Concurrency test: ${succeeded} allowed, ${rejected429} shed with 429, active after=${scryptGuard.active}`);
```

Settling every task preserves both successes and failures for inspection. Compare the count with maxConcurrent. A fixed limit bounds simultaneous work but cannot guarantee fairness among callers.

::::complete-implementation{id="build-rate-limiting-secrets-config-rate-limit-lab-mjs" file="rate-limit-lab.mjs" title="rate-limit-lab.mjs" assembled="true"}
```js
import assert from 'node:assert/strict';

class TokenBucketLimiter {
  constructor({ capacity, refillPerSecond }) {
    this.capacity = capacity;
    this.refillPerSecond = refillPerSecond;
    this.buckets = new Map();
  }

  consume(key, cost = 1, nowMs = Date.now()) {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.capacity, lastRefillMs: nowMs };
      this.buckets.set(key, bucket);
    }

    // Lazy refill based on elapsed wall-clock time
    const elapsedSec = Math.max(0, (nowMs - bucket.lastRefillMs) / 1000);
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedSec * this.refillPerSecond);
    bucket.lastRefillMs = nowMs;

    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens),
        retryAfterSec: 0,
      };
    }
    const deficit = cost - bucket.tokens;
    const retryAfterSec = Math.ceil(deficit / this.refillPerSecond);
    return {
      allowed: false,
      remaining: 0,
      retryAfterSec,
    };
  }
}

class ConcurrencyGuard {
  constructor(maxConcurrent) {
    this.maxConcurrent = maxConcurrent;
    this.active = 0;
  }
  async run(task) {
    if (this.active >= this.maxConcurrent) {
      const err = new Error('Too many concurrent expensive operations');
      err.status = 429;
      throw err;
    }
    this.active++;
    try {
      return await task();
    } finally {
      this.active--;
    }
  }
}
// --- Part 1: Verify Token Bucket burst + refill math deterministically ---
const limiter = new TokenBucketLimiter({ capacity: 3, refillPerSecond: 1 });
const t0 = 1_700_000_000_000;

// Burst of 3 immediate requests succeeds
assert.equal(limiter.consume('ip:203.0.113.10', 1, t0).allowed, true);
assert.equal(limiter.consume('ip:203.0.113.10', 1, t0).allowed, true);
assert.equal(limiter.consume('ip:203.0.113.10', 1, t0).allowed, true);
// 4th request at t0 is rejected with Retry-After: 1s
const fourth = limiter.consume('ip:203.0.113.10', 1, t0);
assert.equal(fourth.allowed, false);
assert.equal(fourth.retryAfterSec, 1);
console.log('4th burst request rejected:', fourth);

// Different caller has an isolated bucket
assert.equal(limiter.consume('ip:198.51.100.22', 1, t0).allowed, true);
console.log('Separate IP bucket unaffected by attacker burst.');

// After 1,000 ms, 1 token has refilled
const afterOneSec = limiter.consume('ip:203.0.113.10', 1, t0 + 1000);
assert.equal(afterOneSec.allowed, true);
console.log('Request after 1s refill allowed:', afterOneSec);
// --- Part 2: Verify Concurrency Cap protects memory-heavy scrypt ---
const scryptGuard = new ConcurrencyGuard(2);
const fakeScrypt = () => new Promise((resolve) => setTimeout(() => resolve('derived-key'), 40));

// Fire 5 simultaneous login requests; only 2 may run concurrently, 3 must shed immediately with 429
const results = await Promise.allSettled(
  Array.from({ length: 5 }, () => scryptGuard.run(fakeScrypt))
);

const succeeded = results.filter((r) => r.status === 'fulfilled').length;
const rejected429 = results.filter((r) => r.status === 'rejected' && r.reason.status === 429).length;

assert.equal(succeeded, 2);
assert.equal(rejected429, 3);
assert.equal(scryptGuard.active, 0); // No leaked slots!
console.log(`Concurrency test: ${succeeded} allowed, ${rejected429} shed with 429, active after=${scryptGuard.active}`);
```
::::

**Command:**

```bash
node rate-limit-lab.mjs
```

**Expected Output:**

```text
4th burst request rejected: { allowed: false, remaining: 0, retryAfterSec: 1 }
Separate IP bucket unaffected by attacker burst.
Request after 1s refill allowed: { allowed: true, remaining: 0, retryAfterSec: 0 }
Concurrency test: 2 allowed, 3 shed with 429, active after=0
```

---

## Common Mistakes and Production Failure Scenarios

1. **Unbounded `Map` growth in an in-memory rate limiter (memory leak!).** If an attacker rotates 500,000 spoofed or botnet IP addresses and your `this.buckets` Map never evicts stale entries, your Node.js heap slowly fills until V8 crashes with `FATAL ERROR: JavaScript heap out of memory`. Always bound `Map` size or sweep expired entries periodically.
2. **Account lockout DoS.** Locking a user account permanently after 5 failed password attempts lets any attacker lock out your CEO and every enterprise customer by sending 5 wrong passwords per email address! Prefer per-IP + per-account rate limiting and exponential backoff over permanent lockouts.
3. **Forgetting `finally` when releasing a concurrency counter.** If `db.query(...)` or `scrypt(...)` throws an exception and `this.active--` is not inside a `finally` block, two database blips permanently leak both slots—locking out *every* login until the server restarts!
4. **Baking secrets into Docker images (`ARG` or `COPY .env`).** Image layers live forever in container registries (`docker history` prints build args in plaintext). Inject secrets strictly at runtime via environment variables or mounted secret volumes.
5. **Omitting `Retry-After` on `429` responses.** Without `Retry-After`, naive SDKs retry immediately in a tight loop, amplifying your overload into a retry storm.

---

## Exercises and Knowledge Checks

1. **Memory Math for OOM Prevention:** Your container has a 512 MiB memory limit. Node.js + NestJS baseline heap uses ~160 MiB. If `scrypt` uses `N=131072, r=8, p=1` (128 MiB per call), what is the absolute maximum safe `maxConcurrentVerifications` value? *(Expected answer: `2`, because $160 + 2 \times 128 = 416\text{ MiB} < 512\text{ MiB}$, whereas `3` would push to 544 MiB and trigger an OOM kill.)*
2. **Fix the Memory Leak:** Extend `TokenBucketLimiter` in `rate-limit-lab.mjs` with a `pruneStale(maxIdleMs, nowMs)` method that deletes keys whose bucket is already full and hasn't been touched for `maxIdleMs`.
3. **Sliding Window Counter Calculation:** A route allows 100 requests per 60-second window. In the previous minute (`12:00`), a client sent 80 requests. At `12:01:15` (15 seconds into the current minute), the client has sent 35 requests. Using the Sliding Window Counter formula, what is the estimated request rate, and should the next request be allowed? *(Expected answer: $35 + 80 \times (45/60) = 35 + 60 = 95 < 100$, so allowed.)*
4. **Incident Response:** A junior engineer accidentally commits `.env` containing the production PostgreSQL password and pushes to GitHub, then pushes a second commit deleting `.env`. Why is the password still compromised, and what exact two actions must you take?

---

## References and Further Reading

- [OWASP Secrets Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html)
- [OWASP Denial of Service Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Denial_of_Service_Cheat_Sheet.html)
- [Node.js Best Practices — Security](https://github.com/goldbergyoni/nodebestpractices)
- [RFC 6585 — Additional HTTP Status Codes (`429 Too Many Requests`)](https://datatracker.ietf.org/doc/html/rfc6585)
