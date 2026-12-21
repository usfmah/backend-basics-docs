## What We Are Building in This Lesson & Why

**Where We Left Off:** In [Lesson 58 — Practical Application](/lesson/58-practical), you formalized DocuFlow's REST contracts with OpenAPI 3.1 (`@nestjs/swagger`) and generated a strictly typed TypeScript SDK.

Remember the question Acme Legal asked way back in Lesson 02: *"Can our accounting software be notified automatically when a new invoice is ready?"* Right now, DocuFlow's document ingestion pipeline (built across Lessons 28 and 48) moves documents to `INDEXED` or `FAILED`—but external customer systems still have no way to find out automatically.

In [Lesson 59 — Concepts](/lesson/59-concepts), Sriniously walked through both sides of production webhooks: how to build a **reliable, secure webhook sender** and a **hardened webhook receiver**. Today, we will build DocuFlow's outbound webhook system—even if you have **never** used `rawBody: true`, HMAC-SHA256 signing, `crypto.timingSafeEqual`, or SSRF guards before:

1. **Webhook Database Tables (Transactional Outbox):** Save webhook events inside the **exact same PostgreSQL transaction** as the document status update so no event is ever lost on a crash.
2. **Standard Webhooks HMAC-SHA256 Signer & Per-Send SSRF Guard:** Cryptographically sign every outbound payload and block private/internal IP addresses right before sending.
3. **BullMQ Webhook Dispatcher with Retries & DLQ:** Deliver webhooks asynchronously with a `10s` timeout, log responses, retry transient failures with exponential backoff + jitter, and dead-letter/auto-disable broken endpoints.
4. **Verified Test Receiver (`rawBody: true`):** Prove in your E2E tests that valid signatures pass, tampered bodies fail (`401`), expired timestamps fail (`401`), and duplicate deliveries are safely deduplicated.

---

## Plain-English Primer: 5 Webhook Concepts Explained Simply

If you have never built webhooks before, two Node.js/NestJS details trip up almost everyone on their first try. Let's demystify all 5 pieces right now:

1. **Transactional Outbox (Never Call `fetch()` Inside a DB Transaction):**
   - Suppose a worker marks a document `INDEXED` and immediately calls `fetch('https://customer.com/hook')`. What if the customer's server takes 15 seconds or crashes? Your worker stalls or loses the event!
   - Instead, we insert a tiny row into a `webhook_outbox` table inside the **same Postgres transaction**, commit immediately, and let a BullMQ background job deliver the HTTP request safely later.
2. **HMAC-SHA256 Signature (A Tamper-Proof Wax Seal):**
   - Both DocuFlow and the customer share a secret key (`whsec_...`). Before sending a webhook, DocuFlow hashes `webhookId.timestamp.rawBody` with that secret and puts the result in the `webhook-signature` header. When the customer receives it, they compute the same hash—if even one letter changed, the hashes won't match!
3. **Why NestJS Needs `{ rawBody: true }`:**
   - Normally, NestJS parses incoming JSON into a JavaScript object (`req.body`) and throws away the original text bytes. If you turn `req.body` back into text with `JSON.stringify(req.body)`, spacing or key order can change by a single byte—completely changing the SHA-256 hash and breaking valid signatures!
   - Passing `{ rawBody: true }` to `NestFactory.create(AppModule, { rawBody: true })` tells NestJS to preserve the untouched original `Buffer` at `req.rawBody`.
4. **Why `crypto.timingSafeEqual` Replaces `===`:**
   - Normal `sigA === sigB` stops checking at the first mismatched character. An attacker can measure tiny nanosecond differences to guess your signature one character at a time. `crypto.timingSafeEqual(bufA, bufB)` always checks every byte in constant time (just verify both buffers have the same `.length` first!).
5. **Per-Send SSRF Guard:**
   - Because customers type their own webhook URLs, a malicious user could register `http://169.254.169.254/latest/meta-data/` (cloud metadata) or `http://127.0.0.1:5432` (your local Postgres!). Resolving DNS right before every `fetch()` and blocking private IP ranges stops that attack cold.

> [!TIP]
> **Read the Official Docs (5 minutes):** Skim [NestJS Raw Body FAQ](https://docs.nestjs.com/faq/raw-body) to see how `rawBody: true` works in NestJS, and bookmark [Node.js `crypto` Docs](https://nodejs.org/api/crypto.html) and [Standard Webhooks](https://www.standardwebhooks.com/) for header and HMAC details.

---

## Requirements & Expected Behavior

Your DocuFlow webhook subsystem must satisfy these requirements:

1. **Tenant Endpoint Registration API:**
   - `POST /api/v1/workspaces/:workspaceId/webhooks` registers a customer webhook URL with subscribed events (`['document.indexed', 'document.failed']`) and generates a cryptographically random signing secret (`whsec_...`).
2. **Transactional Outbox Atomicity:**
   - Marking a document `INDEXED` or `FAILED` inserts a row into `webhook_outbox` inside the **exact same PostgreSQL transaction** (zero inline `fetch()` calls during document processing).
3. **Standard Webhooks Headers & Signing:**
   - Every outbound `POST` includes:
     - `webhook-id`: unique delivery UUID (`msg_...`)
     - `webhook-timestamp`: Unix epoch seconds
     - `webhook-signature`: `v1,<base64(HMAC-SHA256(secret, "${id}.${timestamp}.${rawBody}"))>`
     - `Content-Type: application/json`
4. **SSRF & Timeout Hardening:**
   - Resolves the destination hostname right before sending and rejects loopback (`127.0.0.0/8`, `::1`), link-local/cloud metadata (`169.254.0.0/16`), and private RFC 1918 ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`).
   - Enforces a `10s` request timeout and sets `redirect: 'error'` so `3xx` redirects cannot pivot to internal hosts.
5. **Retries, Delivery Logs & DLQ:**
   - Logs every attempt in `webhook_deliveries` (HTTP status, latency, first 2 KB of response body).
   - Retries transient failures (`5xx`, `429`, timeouts) with exponential backoff + random jitter up to 5 attempts, then marks the delivery `DEAD_LETTERED` (and sets `endpoint.active = false` after 10 consecutive failures).
6. **Hardened Receiver Verification:**
   - Rejects tampered payloads (`401`), rejects expired timestamps older than 5 minutes (`401`), and deduplicates repeated `webhook-id` deliveries (`200` idempotent no-op).

---

## Step-by-Step Implementation Guidance

### Step 1 — Build the HMAC-SHA256 Signer & Constant-Time Verifier (Lead by Example)

Let's start with a pure Functional Core file (`src/webhooks/webhook-signature.ts`)—zero database or network code, so you can unit-test it in milliseconds! Let's walk through it line by line:

```typescript
// src/webhooks/webhook-signature.ts
import * as crypto from 'node:crypto';

export function signWebhookPayload(
  secret: string,
  webhookId: string,
  timestampSec: number,
  rawBody: string | Buffer,
): string {
  // 1. Keep exact raw UTF-8 bytes without re-parsing JSON
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;

  // 2. Standard Webhooks signed string format: "<id>.<timestamp>.<rawBody>"
  const signedContent = `${webhookId}.${timestampSec}.${bodyStr}`;

  // 3. Compute HMAC-SHA256 digest and encode as base64
  const digest = crypto
    .createHmac('sha256', secret)
    .update(signedContent)
    .digest('base64');

  return `v1,${digest}`;
}

export function verifyWebhookSignature(params: {
  secret: string;
  webhookId: string;
  timestampSec: number;
  rawBody: Buffer;
  signatureHeader: string;
  nowSec: number;
  toleranceSec?: number;
}): boolean {
  // 1. Block replay attacks older (or newer) than 5 minutes (300 seconds)
  const tolerance = params.toleranceSec ?? 300;
  if (Math.abs(params.nowSec - params.timestampSec) > tolerance) {
    return false;
  }

  // 2. Recompute the expected signature from the untouched rawBody Buffer
  const expected = signWebhookPayload(
    params.secret,
    params.webhookId,
    params.timestampSec,
    params.rawBody,
  );

  // 3. Convert both strings to Buffers and compare in constant time
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(params.signatureHeader, 'utf8');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}
```

**Line-by-line highlights:**
- Notice `nowSec` is passed in as a parameter instead of calling `Date.now()` inside the function! That makes it trivial to test expired timestamps using your `FakeClock` from Lesson 54.
- `if (expectedBuf.length !== providedBuf.length) return false;` is critical because `crypto.timingSafeEqual` throws an error if given two buffers of different lengths.

### Step 2 — Now Your Turn: Create the Three Webhook Tables & Transactional Outbox

1. **Add TypeORM entities and a PostgreSQL migration for three tables:**
   - `webhook_endpoints`: `id`, `workspace_id`, `url`, `secret`, `events` (`text[]`), `active` (`boolean`), `consecutive_failures` (`int`).
   - `webhook_outbox`: `id`, `workspace_id`, `event_type`, `payload_json` (`text` — serialized **once** so every retry signs the exact same bytes!), `status` (`PENDING` | `DISPATCHED`), `created_at`.
   - `webhook_deliveries`: `id`, `endpoint_id`, `outbox_id`, `attempt_number`, `http_status`, `response_excerpt` (`varchar(2048)`), `status` (`SUCCESS` | `RETRYING` | `DEAD_LETTERED`), `created_at`.

2. **Write to `webhook_outbox` inside your document state transaction (`src/documents/documents.service.ts`):**

   ```typescript
   await this.dataSource.transaction(async (manager) => {
     await manager.update(
       DocumentEntity,
       { id: docId, version },
       { status: 'INDEXED', version: version + 1 },
     );

     const payloadJson = JSON.stringify({
       event: 'document.indexed',
       workspaceId,
       documentId: docId,
       occurredAt: this.clock.now().toISOString(),
     });

     await manager.insert(WebhookOutboxEntity, {
       workspaceId,
       eventType: 'document.indexed',
       payloadJson,
       status: 'PENDING',
     });
   });
   ```

   After the transaction commits, enqueue one BullMQ job per matching active `webhook_endpoint` so one slow customer server never blocks another customer!

### Step 3 — Now Your Turn: Build the Per-Send SSRF Guard (`src/webhooks/ssrf-guard.ts`)

Create `src/webhooks/ssrf-guard.ts` and call `await assertSafeWebhookTarget(endpoint.url)` **right before every `fetch()` call** (not just when the user registers the URL, because DNS records can change later!):

```typescript
// src/webhooks/ssrf-guard.ts
import * as dns from 'node:dns/promises';
import * as net from 'node:net';

const PRIVATE_IPV4_PREFIXES = ['10.', '127.', '169.254.', '192.168.', '0.'];

function isPrivateIp(ip: string): boolean {
  if (
    ip === '::1' ||
    ip.startsWith('fc') ||
    ip.startsWith('fd') ||
    ip.startsWith('fe80:')
  ) {
    return true;
  }
  if (PRIVATE_IPV4_PREFIXES.some((prefix) => ip.startsWith(prefix))) {
    return true;
  }
  if (ip.startsWith('172.')) {
    const secondOctet = Number(ip.split('.')[1]);
    if (secondOctet >= 16 && secondOctet <= 31) return true;
  }
  return false;
}

export async function assertSafeWebhookTarget(rawUrl: string): Promise<void> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported webhook protocol: ${parsed.protocol}`);
  }

  const host = parsed.hostname;
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error(`SSRF blocked private IP: ${host}`);
    return;
  }

  const records = await dns.lookup(host, { all: true });
  for (const record of records) {
    if (isPrivateIp(record.address)) {
      throw new Error(
        `SSRF blocked resolved private IP ${record.address} for ${host}`,
      );
    }
  }
}
```

### Step 4 — Now Your Turn: Build the BullMQ Dispatcher (`src/webhooks/webhook-dispatcher.processor.ts`)

In your BullMQ processor, wire the delivery lifecycle together:
1. Call `await assertSafeWebhookTarget(endpoint.url)`.
2. Sign `outbox.payloadJson` with `signWebhookPayload(...)`.
3. Send `fetch(endpoint.url, { method: 'POST', headers, body: outbox.payloadJson, redirect: 'error', signal: AbortSignal.timeout(10_000) })`.
4. Read up to 2,048 bytes of the response text and save a row in `webhook_deliveries`.
5. On `2xx`: reset `endpoint.consecutive_failures = 0`.
6. On non-`2xx` or timeout: throw an error so BullMQ retries with exponential backoff + random jitter:
   ```typescript
   // Exponential backoff (5s, 20s, 80s, ...) capped at 30m + +/-20% jitter
   const baseDelayMs = Math.min(5_000 * Math.pow(4, attemptsMade - 1), 1_800_000);
   const jitterMs = baseDelayMs * (0.8 + Math.random() * 0.4);
   ```
7. After the 5th failed attempt: mark the delivery `DEAD_LETTERED`, increment `consecutive_failures`, and set `endpoint.active = false` if `consecutive_failures >= 10`.

---

## Exercises & Independent Challenges

### Exercise 1 — Prove Why `rawBody: true` Matters
In your E2E test suite, boot a test NestJS receiver with `NestFactory.create(AppModule, { rawBody: true })` and verify `req.rawBody` with `verifyWebhookSignature`.
1. Send a valid signed payload formatted with extra whitespace (`{\n  "event": "document.indexed"\n}`) and verify the receiver returns `200 OK`.
2. Now test hashing `JSON.stringify(req.body)` instead of `req.rawBody` on that exact same request—watch it fail with `401 Unauthorized`!

### Exercise 2 — Replay Attack & Duplicate Delivery Drill
1. Take a valid signed webhook request, advance your `FakeClock` by `301` seconds (just past the 5-minute window), replay the exact request, and assert the receiver rejects it with `401 Unauthorized`.
2. Send the same valid `webhook-id` twice inside the 5-minute window and assert your receiver's `processed_deliveries` unique constraint runs the side effect **only once**.

### Exercise 3 — SSRF Defense Test
Try dispatching a webhook to `http://169.254.169.254/latest/meta-data/` and `http://127.0.0.1:5432`. Confirm `assertSafeWebhookTarget` rejects both before any outbound network connection is opened.

---

## Testing & Verification Instructions

Run your unit and integration tests for the webhook subsystem:

```bash
# 1. Fast unit tests for HMAC signing, constant-time verify, replay window & SSRF IP ranges
npm run test:unit -- webhook

# 2. Integration test: document.indexed -> outbox row -> dispatcher delivers signed POST
npm run test:integration -- webhook
```

In your integration test, simulate a flaky customer server that returns `503 Service Unavailable` on attempts 1 and 2, then `200 OK` on attempt 3, and confirm:
1. `webhook_deliveries` logs all 3 attempts with their HTTP status codes and truncated response bodies.
2. All 3 attempts carry the **same** `webhook-id` so the customer can deduplicate safely.
3. Returning `500` on all 5 attempts moves the delivery to `DEAD_LETTERED` without crashing the worker.

---

## Acceptance Criteria

- [ ] `webhook_endpoints`, `webhook_outbox`, and `webhook_deliveries` entities and PostgreSQL migration are implemented.
- [ ] Document `INDEXED`/`FAILED` transitions write to `webhook_outbox` inside the same database transaction (zero inline `fetch()` calls).
- [ ] Outbound deliveries include Standard Webhooks headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`) signed with HMAC-SHA256 over the raw JSON string.
- [ ] Per-send DNS-resolved SSRF guard blocks loopback, private, and cloud metadata IPs and disables `3xx` redirects (`redirect: 'error'`).
- [ ] BullMQ dispatcher enforces a `10s` timeout, logs up to 2 KB of response body, retries transient failures with exponential backoff + jitter, and dead-letters/auto-disables failing endpoints.
- [ ] A NestJS receiver test with `rawBody: true` verifies constant-time HMAC checks, rejects replayed timestamps > 5 minutes old, and deduplicates duplicate `webhook-id` deliveries.
- [ ] I read [NestJS Raw Body FAQ](https://docs.nestjs.com/faq/raw-body) and committed my work.
