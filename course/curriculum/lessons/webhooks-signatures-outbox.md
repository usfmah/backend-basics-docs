## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed [PostgreSQL Job Queues, Leases, Fencing, and Transactional Outbox](/lesson/postgres-queues-transactional-outbox), [Fault Tolerance, Error Classification, Timeouts, and Retry Storms](/lesson/fault-tolerance-timeouts-retries), and [DocuFlow Milestone 8A: Graceful Shutdown, Timeouts, and Fail-Fast Configuration](/lesson/docuflow-shutdown-config-resilience).

By the end of this lesson, you will be able to:

1. Contrast pull-based polling with push-based webhook integrations and articulate when each fits.
2. Design a crash-safe outbound webhook pipeline backed by a PostgreSQL transactional outbox and trigger.
3. Generate and verify HMAC-SHA256 webhook signatures with timestamp-based replay protection and constant-time comparison (`crypto.timingSafeEqual`).
4. Prevent Server-Side Request Forgery (SSRF) when delivering webhooks to customer-supplied URLs by enforcing HTTPS, DNS IP validation, and `redirect: 'error'`.
5. Build a receiver deduplication strategy using stable event identifiers and idempotent storage.

---

## The Engineering Problem: Reliable Server-to-Server Notifications

Suppose an accounting platform integrates with DocuFlow. Whenever a user uploads a quarterly PDF invoice and DocuFlow finishes extracting its text (`INDEXED`) or fails permanently (`FAILED`), the accounting system wants to pull the extracted text immediately and attach it to a ledger entry.

Without server-to-server push notifications, the accounting platform has only one option: **polling**. Every five seconds it sends `GET /api/v1/workspaces/:workspaceId/documents/:id` asking, "Is it indexed yet?" If 2,000 customer integrations each poll 50 pending documents every 5 seconds, your API receives 20,000 read requests per second—almost all returning identical `QUEUED` or `PROCESSING` JSON payloads. You burn database connections and CPU answering "no change" over and over, while customers still suffer up to 5 seconds of average notification delay.

**Webhooks** invert the direction of HTTP communication. Instead of the customer asking your server for updates, the customer registers an HTTPS callback URL (`https://partner.example.com/webhooks/docuflow`) and a shared secret. When a domain event occurs inside DocuFlow, *DocuFlow* becomes the HTTP client and sends a `POST` request carrying the JSON event payload to the customer's endpoint.

Turning your backend into an HTTP client that calls untrusted, customer-supplied URLs introduces four hard engineering problems that naive `await fetch(customerUrl)` implementations get wrong:

1. **Dual-write loss and phantom events**: If your ingestion worker updates `documents.status = 'INDEXED'` and then calls `fetch(customerUrl)`, a crash or network outage drops the notification forever. Conversely, if you call `fetch()` before committing the database transaction and the transaction rolls back, the customer receives a notification for a state transition that never persisted.
2. **Forgery and replay attacks**: Customer webhook endpoints are public HTTPS URLs on the internet. Without cryptographic authentication, any attacker who discovers the URL can forge `document.indexed` events, or capture a legitimate payload and replay it hours later.
3. **Server-Side Request Forgery (SSRF)**: A malicious workspace admin can register `http://169.254.169.254/latest/meta-data/` (cloud instance credentials), `http://127.0.0.1:56379/` (your internal Redis), or a public URL that responds with `302 Found -> Location: http://10.0.0.5/admin`. Your own server sits inside your private network and would dutifully execute the request on the attacker's behalf.
4. **Slow or failing receivers**: If a customer's server hangs for 60 seconds or returns `503 Service Unavailable`, an unguarded dispatcher ties up sockets, starves other tenants, or loses the event entirely.

---

## Push vs. Pull Integrations

Webhooks do not replace pull APIs; they complement them. Understanding the trade-offs helps you choose the right boundary.

| Dimension | Pull (Client Polling) | Push (Webhooks) |
|---|---|---|
| **Latency** | Bounded by polling interval (often seconds to minutes) | Near real-time (milliseconds after state commit) |
| **Wasted traffic** | High—most polls see no state change | Minimal—HTTP traffic occurs only on state transitions |
| **Firewall / NAT traversal** | Easy—client initiates outbound HTTPS | Harder—receiver must expose a public HTTPS endpoint |
| **Failure handling** | Client controls its own retry cadence | Producer must persist, retry with backoff, and expose delivery logs |
| **Eventual reconciliation** | Built-in (next poll fetches latest truth) | Requires a pull endpoint anyway to recover after prolonged receiver outage |

A mature integration platform always pairs **thin push notifications** with a **pull API**. When a webhook arrives saying "document `doc_42` reached `INDEXED`," the receiver can fetch the full resource if needed, and if the receiver was offline for three days past the webhook retry window, it can reconcile via `GET /documents?updated_after=...`.

---

## Transactional Outbox and Database Triggers

In [PostgreSQL Job Queues, Leases, Fencing, and Transactional Outbox](/lesson/postgres-queues-transactional-outbox), you saw why writing to a database and publishing to an external system in two separate steps is fundamentally broken. The **transactional outbox** fixes this by turning the outbound notification into a row inside the *same* ACID database transaction that mutates domain state.

```mermaid
flowchart LR
    Worker["Ingestion Worker"] -->|"Single SQL Transaction"| Tx["BEGIN ... UPDATE documents SET status = 'INDEXED' ... COMMIT"]
    Tx -->|"AFTER UPDATE Trigger"| Outbox["webhook_deliveries (Outbox Table)"]
    Dispatcher["WebhookDispatcherService"] -->|"SELECT ... FOR UPDATE SKIP LOCKED"| Outbox
    Dispatcher -->|"HTTPS POST + HMAC-SHA256"| Receiver["Customer Webhook Endpoint"]
    Receiver -->|"2xx OK"| MarkSent["UPDATE delivered_at = now()"]
    Receiver -->|"5xx / Timeout"| Backoff["Increment attempts + exponential next_run_at"]
```

Why attach a PostgreSQL `AFTER UPDATE` trigger (`trg_document_terminal_outbox`) rather than remembering to call `outboxService.enqueue(...)` in application code?

- **Completeness across all write paths**: Whether a document reaches `INDEXED` from the main ingestion worker, a manual administrative repair script, or a future batch reprocessor, the database trigger guarantees an outbox row is created atomically whenever `OLD.status` transitions into `'INDEXED'` or `'FAILED'`.
- **Zero partial commits**: If the `UPDATE documents` transaction rolls back due to a constraint error or connection drop, PostgreSQL rolls back the trigger's `INSERT INTO webhook_deliveries` automatically. No phantom webhook can ever escape.
- **Stable event identity**: The outbox row gets a primary key `id` (`uuid`, generated via `gen_random_uuid()`). Every retry attempt sends that **exact same `id`** in the payload (`eventId`) and header (`X-DocuFlow-Event-Id`). Even if a timeout occurred *after* the receiver processed the first attempt, the receiver sees the identical `eventId` on retry and skips duplicate side effects.

### Outbox Dispatch Loop with `FOR UPDATE SKIP LOCKED`

A background dispatcher polls `webhook_deliveries` for due, undelivered rows whose attempt count is below the retry cap (for example, `attempts < 5`):

```sql
UPDATE webhook_deliveries
SET attempts = attempts + 1,
    next_run_at = now() + (interval '1 second' * power(2, attempts + 3))
WHERE id = (
  SELECT d.id
  FROM webhook_deliveries d
  JOIN webhook_endpoints e ON e.id = d.endpoint_id
  WHERE d.delivered_at IS NULL
    AND d.attempts < 5
    AND d.next_run_at <= now()
    AND e.active = true
  ORDER BY d.next_run_at ASC
  LIMIT 1
  FOR UPDATE OF d SKIP LOCKED
)
RETURNING id, workspace_id, endpoint_id, document_id, event_type, payload, attempts;
```

Notice two subtle reliability invariants in that single SQL statement:

1. **Lease-before-network**: We increment `attempts` and push `next_run_at` into the future *before* making the outbound HTTP request. If the Node.js process crashes mid-`fetch()`, the row will not be hammered continuously—it waits until the backoff window expires, then another instance retries it.
2. **Exponential backoff schedule**: With `power(2, attempts + 3)` where `attempts` starts at `0`, consecutive retry delays are `8s`, `16s`, `32s`, `64s`, and `128s`. In high-volume production systems, adding ±20% random jitter prevents synchronized retry waves if a partner recovers from an outage.

---

## Cryptographic Payload Signing with HMAC-SHA256

When a receiver gets a `POST` request claiming a document is `INDEXED`, how does it prove two facts?

1. **Authenticity**: The request was generated by DocuFlow, not an attacker.
2. **Integrity**: No network proxy or attacker altered `documentId` or `status` in transit.

We achieve both using a **Hash-based Message Authentication Code (HMAC)** with SHA-256. Unlike a plain hash `SHA256(body)`—which anyone on the internet can compute—an HMAC mixes a high-entropy **shared signing secret** (`K`, at least 32 random bytes) with the message bytes using a nested cryptographic construction:

$$\text{HMAC}(K, m) = H\Big((K' \oplus \text{opad}) \;\|\; H\big((K' \oplus \text{ipad}) \;\|\; m\big)\Big)$$

This double-hashing construction also resists **length-extension attacks** that break naive `SHA256(secret + message)` schemes.

### Preventing Replay Attacks with Signed Timestamps

HMAC alone proves the payload was signed by someone who knows the secret, *at some point in history*. If an attacker intercepts a valid webhook (for example, via a leaked proxy log), they could re-POST the exact same headers and body days later to re-trigger downstream workflows.

The standard defense (used by Stripe, GitHub, and DocuFlow) binds a **Unix timestamp** (`t`, in seconds) directly into the signed input:

```text
Signed payload string:  `${timestamp}.${rawBody}`
Signature header:       X-DocuFlow-Signature: t=1740000123,v1=9f86d081884c7d659a2feaa0c55ad015...
```

Notice the version prefix `v1=`. Including a scheme version lets you rotate algorithms (e.g., adding `v2=` alongside `v1=`) or dual-sign with two active secrets during zero-downtime secret rotation without breaking existing receivers.

### Verification Rules on the Receiver

A secure webhook receiver MUST execute five strict steps—in order—using the **exact raw request bytes** (never `JSON.stringify(req.body)`, because key ordering and whitespace changes alter the digest):

1. Parse `t` and one or more `v1` hex signatures from `X-DocuFlow-Signature`.
2. Reject if `|nowSeconds - t| > toleranceSeconds` (typically 300 seconds = 5 minutes) to defeat replays.
3. Recompute `expected = HMAC-SHA256(secret, "${t}.${rawBody}")`.
4. Compare `expected` and `received` using **`crypto.timingSafeEqual`** on equal-length `Buffer` instances—never `===`, which short-circuits on the first mismatching byte and leaks timing information.
5. Check `eventId` against a `processed_webhook_events` table (`INSERT ... ON CONFLICT DO NOTHING`) inside the receiver's database transaction so legitimate at-least-once retries are idempotent no-ops.

```mermaid
sequenceDiagram
    participant D as "DocuFlow Dispatcher"
    participant R as "Customer Receiver"
    participant DB as "Receiver PostgreSQL"
    D->>R: "POST /webhook (X-DocuFlow-Signature: t=1740000123,v1=...)"
    R->>R: "1. Check |now - t| <= 300s"
    R->>R: "2. Compute HMAC-SHA256(secret, t + '.' + rawBody)"
    R->>R: "3. timingSafeEqual(expectedBuf, receivedBuf)"
    R->>DB: "4. INSERT INTO processed_events(event_id) ON CONFLICT DO NOTHING"
    alt "New eventId"
        R->>DB: "5. Apply business effect + COMMIT"
        R-->>D: "200 OK"
    else "Duplicate retry"
        R-->>D: "200 OK (idempotent no-op)"
    end
```

---

## Defending Against Server-Side Request Forgery (SSRF)

Allowing users to enter an arbitrary webhook URL turns your server into an open HTTP proxy into your own private infrastructure unless you lock down every layer of outbound networking.

Consider how attackers exploit naive webhook dispatchers:

| Attack Vector | Example Malicious Input | Why Naive Checks Fail |
|---|---|---|
| **Loopback / localhost** | `http://127.0.0.1:56379/` or `http://[::1]:3000/metrics` | Hits internal services bound to loopback |
| **Cloud metadata service** | `http://169.254.169.254/latest/meta-data/iam/security-credentials/` | Steals IAM role tokens from EC2/GCP/Azure metadata IP |
| **RFC 1918 private LAN** | `https://10.0.12.4:5432/` or `https://192.168.1.1/` | Scans internal databases, admin panels, Kubernetes APIs |
| **HTTP redirect bypass** | `https://attacker.com/hook` returns `302 -> http://169.254.169.254/` | URL validator checked `attacker.com`, then `fetch()` followed redirect blindly |
| **DNS rebinding** | `https://rebind.attacker.com` resolves to `93.184.216.34` during validation, then `127.0.0.1` (TTL 0s) milliseconds later on `fetch()` | Two separate DNS lookups return different IPs |
| **Alternative IP encodings** | `http://2130706433/` (decimal `127.0.0.1`) or `http://[::ffff:127.0.0.1]/` | String regex checking `startsWith('127.')` misses integer/IPv6-mapped IPv4 forms |

### Mandatory Four-Layer SSRF Defense

1. **Strict protocol and credential check**: Parse with `new URL(target)`. Require `url.protocol === 'https:'` (never `http:`, `file:`, `gopher:`, or `ftp:`), reject embedded credentials (`url.username || url.password`), and restrict to standard HTTPS port `443` (or empty default port).
2. **Disable redirects unconditionally**: Pass `redirect: 'error'` to `fetch()`. A webhook endpoint has no legitimate reason to bounce a signed POST containing secret payloads to another host; if it returns `301`/`302`/`307`/`308`, abort immediately.
3. **Resolve DNS and reject all non-public IP ranges**: Use `dns.lookup(hostname, { all: true })` and inspect every returned IPv4 and IPv6 address. Reject loopback (`127.0.0.0/8`, `::1`), RFC 1918 private (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`), Carrier-Grade NAT (`100.64.0.0/10`), Unique Local IPv6 (`fc00::/7`), unspecified (`0.0.0.0/8`, `::`), multicast, and IPv4-mapped IPv6 (`::ffff:0:0/96` unwrapped and checked against the IPv4 rules).
4. **Network-level egress firewall + pinned lookup**: In production, combine application validation with a dedicated egress proxy (like Smokescreen) or VPC security groups/NetworkPolicies that block worker pods from reaching `169.254.169.254`, private CIDRs, and internal database ports entirely. In Node.js custom agents (such as Undici's `Agent({ connect: { lookup } })`), pinning the validated IP inside the `lookup` callback closes the DNS rebinding TOCTOU gap as well.

Also enforce a tight request timeout (`AbortSignal.timeout(4000)`) and always drain or cancel the response body (`await response.body?.cancel()`) so slow or huge customer responses cannot exhaust memory or leak keep-alive sockets.

---

## Executable Local Experiment: HMAC Signing, Replay Rejection, and SSRF Guard

Let's run a complete, self-contained Node.js 24 script that implements:
- A real SSRF URL & IP validator (`validateWebhookUrl`)
- An HMAC-SHA256 `t=<unix>,v1=<hex>` signer and constant-time verifier with replay window checks
- A local HTTP receiver exercising valid delivery, tampered payload rejection, replayed timestamp rejection, and idempotent duplicate event deduplication

**Filename**: `webhook-security-lab.mjs`
**Dependencies**: Node.js 24 built-ins only (`node:crypto`, `node:http`, `node:net`, `node:dns/promises`)
**Run command**: `node webhook-security-lab.mjs`

**Build `webhooks-signatures-outbox-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 9 · webhook-security-lab.mjs.** Add this immediately after the preceding part in `webhooks-signatures-outbox-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-webhooks-signatures-outbox-0191
// webhook-security-lab.mjs
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';

// --- 1. SSRF IP & URL Guard ---

function ipv4ToInt(ip) {
  return ip.split('.').reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;
}

function isBlockedIpv4(ip) {
  const n = ipv4ToInt(ip);
  const blockedRanges = [
    [0x00000000, 0xff000000], // 0.0.0.0/8 (unspecified)
    [0x0a000000, 0xff000000], // 10.0.0.0/8 (RFC 1918)
    [0x64400000, 0xffc00000], // 100.64.0.0/10 (CGNAT)
    [0x7f000000, 0xff000000], // 127.0.0.0/8 (loopback)
    [0xa9fe0000, 0xffff0000], // 169.254.0.0/16 (link-local & cloud metadata)
    [0xac100000, 0xfff00000], // 172.16.0.0/12 (RFC 1918)
    [0xc0a80000, 0xffff0000], // 192.168.0.0/16 (RFC 1918)
    [0xe0000000, 0xf0000000], // 224.0.0.0/4 (multicast)
    [0xf0000000, 0xf0000000], // 240.0.0.0/4 (reserved)
  ];
  return blockedRanges.some(([base, mask]) => ((n & mask) >>> 0) === base);
}

```

**Check this part.** import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'; import { lookup } from 'node:dns/promises'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-webhooks-signatures-outbox-0191-practice-1" type="testing-challenge" title="Verify the failure boundary in webhooks-signatures-outbox-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `webhooks-signatures-outbox-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

**Constraints.** Use the lesson’s existing test framework. Keep the fixture isolated. Do not invoke external services or change public behavior to make the assertion pass.

**Acceptance criteria.** The test fails when the cleanup or invariant check is removed, passes after it is restored, and closes any handle it opens.

:::hint{title="Follow the awaited operation"}
Find the first awaited operation in the unit. Make its test double reject after acquisition or before commit, then inspect the cleanup branch.
:::

:::hint{title="Assert state as well as status"}
Query or inspect the fixture after the failure. A response code alone cannot prove that a row or resource was cleaned up.
:::

:::solution
Write the failure test around the existing operation, return a rejected promise from its injected dependency, then assert the domain or HTTP failure expected by the surrounding lesson. In a finally block, close the application or connection. Afterward query the isolated fixture and assert that the uncommitted row is absent or the acquired resource has been released. This solution intentionally leaves the exact method and fixture names to the test framework already introduced in this lesson.

**Why this works.** It proves the postcondition after failure and leaves production behavior unchanged. A mock-only test can prove control flow, while an integration test is needed to prove database rollback or pool cleanup.

**Verification.** Remove the cleanup or rollback temporarily and run only this test. Confirm it fails, restore the code, then run the lesson’s complete test command.
:::
::::

**Part 2 of 9 · function isBlockedIp(rawIp) {.** Add this immediately after the preceding part in `webhooks-signatures-outbox-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-webhooks-signatures-outbox-0191
function isBlockedIp(rawIp) {
  const ip = rawIp.toLowerCase();
  if (net.isIPv4(ip)) return isBlockedIpv4(ip);
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // fc00::/7 ULA
    if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
      return true; // fe80::/10 link-local
    }
    if (ip.startsWith('::ffff:')) {
      const mapped = ip.slice('::ffff:'.length);
      if (net.isIPv4(mapped)) return isBlockedIpv4(mapped);
    }
    return false;
  }
  return true; // Unknown format -> fail closed
}

```

**Check this part.** function isBlockedIp(rawIp) { const ip = rawIp.toLowerCase(); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 9 · async function validateWebhookUrl(rawUrl, resolver = lookup) {.** Add this immediately after the preceding part in `webhooks-signatures-outbox-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-webhooks-signatures-outbox-0191
async function validateWebhookUrl(rawUrl, resolver = lookup) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL syntax');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Blocked protocol: ${parsed.protocol} (HTTPS required)`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Blocked URL credentials');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error(`Blocked non-standard port: ${parsed.port}`);
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (isBlockedIp(host)) throw new Error(`Blocked private/reserved IP literal: ${host}`);
    return parsed;
  }

```

**Check this part.** async function validateWebhookUrl(rawUrl, resolver = lookup) { parsed = new URL(rawUrl); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 9 · const records = await resolver(host, { all: true });.** Add this immediately after the preceding part in `webhooks-signatures-outbox-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-webhooks-signatures-outbox-0191
  const records = await resolver(host, { all: true });
  if (!records.length) throw new Error(`DNS returned no addresses for ${host}`);
  for (const rec of records) {
    if (isBlockedIp(rec.address)) {
      throw new Error(`Blocked DNS target ${host} -> ${rec.address}`);
    }
  }
  return parsed;
}

// --- 2. HMAC-SHA256 Signing & Constant-Time Verification ---

function signWebhookPayload(rawBody, secret, timestampSec = Math.floor(Date.now() / 1000)) {
  const mac = createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest('hex');
  return `t=${timestampSec},v1=${mac}`;
}

function verifyWebhookSignature({ rawBody, header, secret, nowSec = Math.floor(Date.now() / 1000), toleranceSec = 300 }) {
  if (!header) return { ok: false, reason: 'missing_signature_header' };

  let timestamp = null;
  const signatures = [];
  for (const part of header.split(',')) {
    const [k, v] = part.trim().split('=');
    if (k === 't' && /^\d+$/.test(v ?? '')) timestamp = Number(v);
    if (k === 'v1' && /^[0-9a-f]{64}$/i.test(v ?? '')) signatures.push(v.toLowerCase());
  }

```

**Check this part.** const records = await resolver(host, { all: true }); if (!records.length) throw new Error(`DNS returned no addresses for ${host}`); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 9 · if (timestamp === null || signatures.length === 0) {.** Add this immediately after the preceding part in `webhooks-signatures-outbox-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-webhooks-signatures-outbox-0191
  if (timestamp === null || signatures.length === 0) {
    return { ok: false, reason: 'malformed_signature_header' };
  }
  if (Math.abs(nowSec - timestamp) > toleranceSec) {
    return { ok: false, reason: 'timestamp_outside_tolerance' };
  }

  const expectedHex = createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  const matched = signatures.some((sigHex) => {
    const candidateBuf = Buffer.from(sigHex, 'hex');
    return candidateBuf.length === expectedBuf.length && timingSafeEqual(candidateBuf, expectedBuf);
  });

  return matched ? { ok: true } : { ok: false, reason: 'signature_mismatch' };
}

// --- 3. Run SSRF Checks + Live HTTP Receiver Simulation ---

const mockDns = async (host) => {
  const table = {
    'hooks.partner.example': [{ address: '93.184.216.34', family: 4 }],
    'evil-rebind.example': [{ address: '169.254.169.254', family: 4 }],
    'internal.corp': [{ address: '10.0.4.12', family: 4 }],
  };
  return table[host] ?? [];
};

```

**Check this part.** if (timestamp === null || signatures.length === 0) { return { ok: false, reason: 'malformed_signature_header' }; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-webhooks-signatures-outbox-0191-practice-2" type="testing-challenge" title="Verify the failure boundary in webhooks-signatures-outbox-lab.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `webhooks-signatures-outbox-lab.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

**Constraints.** Use the lesson’s existing test framework. Keep the fixture isolated. Do not invoke external services or change public behavior to make the assertion pass.

**Acceptance criteria.** The test fails when the cleanup or invariant check is removed, passes after it is restored, and closes any handle it opens.

:::hint{title="Follow the awaited operation"}
Find the first awaited operation in the unit. Make its test double reject after acquisition or before commit, then inspect the cleanup branch.
:::

:::hint{title="Assert state as well as status"}
Query or inspect the fixture after the failure. A response code alone cannot prove that a row or resource was cleaned up.
:::

:::solution
Write the failure test around the existing operation, return a rejected promise from its injected dependency, then assert the domain or HTTP failure expected by the surrounding lesson. In a finally block, close the application or connection. Afterward query the isolated fixture and assert that the uncommitted row is absent or the acquired resource has been released. This solution intentionally leaves the exact method and fixture names to the test framework already introduced in this lesson.

**Why this works.** It proves the postcondition after failure and leaves production behavior unchanged. A mock-only test can prove control flow, while an integration test is needed to prove database rollback or pool cleanup.

**Verification.** Remove the cleanup or rollback temporarily and run only this test. Confirm it fails, restore the code, then run the lesson’s complete test command.
:::
::::

**Part 6 of 9 · console.log('=== SSRF Guard Checks ===');.** Add this immediately after the preceding part in `webhooks-signatures-outbox-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-webhooks-signatures-outbox-0191
console.log('=== SSRF Guard Checks ===');
const testUrls = [
  'https://hooks.partner.example/docuflow',
  'http://hooks.partner.example/docuflow',
  'https://127.0.0.1/admin',
  'https://169.254.169.254/latest/meta-data/',
  'https://[::ffff:127.0.0.1]/secret',
  'https://evil-rebind.example/hook',
  'https://internal.corp/hook',
];
for (const u of testUrls) {
  try {
    await validateWebhookUrl(u, mockDns);
    console.log(`ALLOW  ${u}`);
  } catch (err) {
    console.log(`BLOCK  ${u} -> ${err.message}`);
  }
}

console.log('\n=== Signed Delivery & Receiver Verification ===');
const sharedSecret = randomBytes(32).toString('hex');
const processedEventIds = new Set();

const receiver = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const rawBody = Buffer.concat(chunks).toString('utf8');

```

**Check this part.** console.log('=== SSRF Guard Checks ==='); 'https://hooks.partner.example/docuflow', Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 7 of 9 · const check = verifyWebhookSignature({.** Add this immediately after the preceding part in `webhooks-signatures-outbox-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-webhooks-signatures-outbox-0191
  const check = verifyWebhookSignature({
    rawBody,
    header: req.headers['x-docuflow-signature'],
    secret: sharedSecret,
  });

  if (!check.ok) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ accepted: false, reason: check.reason }));
    return;
  }

  const event = JSON.parse(rawBody);
  if (processedEventIds.has(event.id)) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ accepted: true, deduplicated: true, eventId: event.id }));
    return;
  }

  processedEventIds.add(event.id);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ accepted: true, deduplicated: false, eventId: event.id }));
});

await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
const { port } = receiver.address();
const receiverUrl = `http://127.0.0.1:${port}/webhook`;

```

**Check this part.** const check = verifyWebhookSignature({ header: req.headers['x-docuflow-signature'], Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 8 of 9 · const payloadObj = {.** Add this immediately after the preceding part in `webhooks-signatures-outbox-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-webhooks-signatures-outbox-0191
const payloadObj = {
  id: randomUUID(),
  type: 'document.indexed',
  workspaceId: 'ws_acme',
  documentId: 'doc_101',
  status: 'INDEXED',
};
const rawPayload = JSON.stringify(payloadObj);

async function sendCase(label, body, signatureHeader) {
  const response = await fetch(receiverUrl, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(2000),
    headers: {
      'Content-Type': 'application/json',
      'X-DocuFlow-Signature': signatureHeader,
    },
    body,
  });
  const json = await response.json();
  console.log(`${label}: HTTP ${response.status} ->`, json);
}

const validSig = signWebhookPayload(rawPayload, sharedSecret);
await sendCase('1. First valid delivery    ', rawPayload, validSig);
await sendCase('2. Retry same event ID     ', rawPayload, validSig);
await sendCase('3. Tampered payload        ', rawPayload.replace('INDEXED', 'FAILED'), validSig);

```

**Check this part.** type: 'document.indexed', const rawPayload = JSON.stringify(payloadObj); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 9 of 9 · const oldTimestamp = Math.floor(Date.now() / 1000) - 600; // 10 minutes old.** Add this immediately after the preceding part in `webhooks-signatures-outbox-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-webhooks-signatures-outbox-0191
const oldTimestamp = Math.floor(Date.now() / 1000) - 600; // 10 minutes old
const staleSig = signWebhookPayload(rawPayload, sharedSecret, oldTimestamp);
await sendCase('4. Stale replay (10m old)  ', rawPayload, staleSig);

receiver.close();
```

**Check this part.** const oldTimestamp = Math.floor(Date.now() / 1000) - 600; // 10 minutes old const staleSig = signWebhookPayload(rawPayload, sharedSecret, oldTimestamp); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-webhooks-signatures-outbox-0191" file="webhooks-signatures-outbox-lab.mjs" title="Complete webhooks-signatures-outbox-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// webhook-security-lab.mjs
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';

// --- 1. SSRF IP & URL Guard ---

function ipv4ToInt(ip) {
  return ip.split('.').reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;
}

function isBlockedIpv4(ip) {
  const n = ipv4ToInt(ip);
  const blockedRanges = [
    [0x00000000, 0xff000000], // 0.0.0.0/8 (unspecified)
    [0x0a000000, 0xff000000], // 10.0.0.0/8 (RFC 1918)
    [0x64400000, 0xffc00000], // 100.64.0.0/10 (CGNAT)
    [0x7f000000, 0xff000000], // 127.0.0.0/8 (loopback)
    [0xa9fe0000, 0xffff0000], // 169.254.0.0/16 (link-local & cloud metadata)
    [0xac100000, 0xfff00000], // 172.16.0.0/12 (RFC 1918)
    [0xc0a80000, 0xffff0000], // 192.168.0.0/16 (RFC 1918)
    [0xe0000000, 0xf0000000], // 224.0.0.0/4 (multicast)
    [0xf0000000, 0xf0000000], // 240.0.0.0/4 (reserved)
  ];
  return blockedRanges.some(([base, mask]) => ((n & mask) >>> 0) === base);
}

function isBlockedIp(rawIp) {
  const ip = rawIp.toLowerCase();
  if (net.isIPv4(ip)) return isBlockedIpv4(ip);
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // fc00::/7 ULA
    if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
      return true; // fe80::/10 link-local
    }
    if (ip.startsWith('::ffff:')) {
      const mapped = ip.slice('::ffff:'.length);
      if (net.isIPv4(mapped)) return isBlockedIpv4(mapped);
    }
    return false;
  }
  return true; // Unknown format -> fail closed
}

async function validateWebhookUrl(rawUrl, resolver = lookup) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL syntax');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Blocked protocol: ${parsed.protocol} (HTTPS required)`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Blocked URL credentials');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error(`Blocked non-standard port: ${parsed.port}`);
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (isBlockedIp(host)) throw new Error(`Blocked private/reserved IP literal: ${host}`);
    return parsed;
  }

  const records = await resolver(host, { all: true });
  if (!records.length) throw new Error(`DNS returned no addresses for ${host}`);
  for (const rec of records) {
    if (isBlockedIp(rec.address)) {
      throw new Error(`Blocked DNS target ${host} -> ${rec.address}`);
    }
  }
  return parsed;
}

// --- 2. HMAC-SHA256 Signing & Constant-Time Verification ---

function signWebhookPayload(rawBody, secret, timestampSec = Math.floor(Date.now() / 1000)) {
  const mac = createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest('hex');
  return `t=${timestampSec},v1=${mac}`;
}

function verifyWebhookSignature({ rawBody, header, secret, nowSec = Math.floor(Date.now() / 1000), toleranceSec = 300 }) {
  if (!header) return { ok: false, reason: 'missing_signature_header' };

  let timestamp = null;
  const signatures = [];
  for (const part of header.split(',')) {
    const [k, v] = part.trim().split('=');
    if (k === 't' && /^\d+$/.test(v ?? '')) timestamp = Number(v);
    if (k === 'v1' && /^[0-9a-f]{64}$/i.test(v ?? '')) signatures.push(v.toLowerCase());
  }

  if (timestamp === null || signatures.length === 0) {
    return { ok: false, reason: 'malformed_signature_header' };
  }
  if (Math.abs(nowSec - timestamp) > toleranceSec) {
    return { ok: false, reason: 'timestamp_outside_tolerance' };
  }

  const expectedHex = createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  const matched = signatures.some((sigHex) => {
    const candidateBuf = Buffer.from(sigHex, 'hex');
    return candidateBuf.length === expectedBuf.length && timingSafeEqual(candidateBuf, expectedBuf);
  });

  return matched ? { ok: true } : { ok: false, reason: 'signature_mismatch' };
}

// --- 3. Run SSRF Checks + Live HTTP Receiver Simulation ---

const mockDns = async (host) => {
  const table = {
    'hooks.partner.example': [{ address: '93.184.216.34', family: 4 }],
    'evil-rebind.example': [{ address: '169.254.169.254', family: 4 }],
    'internal.corp': [{ address: '10.0.4.12', family: 4 }],
  };
  return table[host] ?? [];
};

console.log('=== SSRF Guard Checks ===');
const testUrls = [
  'https://hooks.partner.example/docuflow',
  'http://hooks.partner.example/docuflow',
  'https://127.0.0.1/admin',
  'https://169.254.169.254/latest/meta-data/',
  'https://[::ffff:127.0.0.1]/secret',
  'https://evil-rebind.example/hook',
  'https://internal.corp/hook',
];
for (const u of testUrls) {
  try {
    await validateWebhookUrl(u, mockDns);
    console.log(`ALLOW  ${u}`);
  } catch (err) {
    console.log(`BLOCK  ${u} -> ${err.message}`);
  }
}

console.log('\n=== Signed Delivery & Receiver Verification ===');
const sharedSecret = randomBytes(32).toString('hex');
const processedEventIds = new Set();

const receiver = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const rawBody = Buffer.concat(chunks).toString('utf8');

  const check = verifyWebhookSignature({
    rawBody,
    header: req.headers['x-docuflow-signature'],
    secret: sharedSecret,
  });

  if (!check.ok) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ accepted: false, reason: check.reason }));
    return;
  }

  const event = JSON.parse(rawBody);
  if (processedEventIds.has(event.id)) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ accepted: true, deduplicated: true, eventId: event.id }));
    return;
  }

  processedEventIds.add(event.id);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ accepted: true, deduplicated: false, eventId: event.id }));
});

await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
const { port } = receiver.address();
const receiverUrl = `http://127.0.0.1:${port}/webhook`;

const payloadObj = {
  id: randomUUID(),
  type: 'document.indexed',
  workspaceId: 'ws_acme',
  documentId: 'doc_101',
  status: 'INDEXED',
};
const rawPayload = JSON.stringify(payloadObj);

async function sendCase(label, body, signatureHeader) {
  const response = await fetch(receiverUrl, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(2000),
    headers: {
      'Content-Type': 'application/json',
      'X-DocuFlow-Signature': signatureHeader,
    },
    body,
  });
  const json = await response.json();
  console.log(`${label}: HTTP ${response.status} ->`, json);
}

const validSig = signWebhookPayload(rawPayload, sharedSecret);
await sendCase('1. First valid delivery    ', rawPayload, validSig);
await sendCase('2. Retry same event ID     ', rawPayload, validSig);
await sendCase('3. Tampered payload        ', rawPayload.replace('INDEXED', 'FAILED'), validSig);

const oldTimestamp = Math.floor(Date.now() / 1000) - 600; // 10 minutes old
const staleSig = signWebhookPayload(rawPayload, sharedSecret, oldTimestamp);
await sendCase('4. Stale replay (10m old)  ', rawPayload, staleSig);

receiver.close();
```
::::
**Expected output** (UUID will differ per run):

```text
=== SSRF Guard Checks ===
ALLOW  https://hooks.partner.example/docuflow
BLOCK  http://hooks.partner.example/docuflow -> Blocked protocol: http: (HTTPS required)
BLOCK  https://127.0.0.1/admin -> Blocked private/reserved IP literal: 127.0.0.1
BLOCK  https://169.254.169.254/latest/meta-data/ -> Blocked private/reserved IP literal: 169.254.169.254
BLOCK  https://[::ffff:127.0.0.1]/secret -> Blocked private/reserved IP literal: ::ffff:127.0.0.1
BLOCK  https://evil-rebind.example/hook -> Blocked DNS target evil-rebind.example -> 169.254.169.254
BLOCK  https://internal.corp/hook -> Blocked DNS target internal.corp -> 10.0.4.12

=== Signed Delivery & Receiver Verification ===
1. First valid delivery    : HTTP 200 -> { accepted: true, deduplicated: false, eventId: '...' }
2. Retry same event ID     : HTTP 200 -> { accepted: true, deduplicated: true, eventId: '...' }
3. Tampered payload        : HTTP 401 -> { accepted: false, reason: 'signature_mismatch' }
4. Stale replay (10m old)  : HTTP 401 -> { accepted: false, reason: 'timestamp_outside_tolerance' }
```

Look closely at case 3: modifying a single word (`INDEXED` -> `FAILED`) completely changes the SHA-256 HMAC digest, causing `timingSafeEqual` to return `false`. In case 4, even though the HMAC signature itself is mathematically valid for that secret and payload, the timestamp check rejects it before any business logic runs.

---

## Common Mistakes and Production Failure Scenarios

1. **Verifying HMAC against re-serialized JSON**: Express's `express.json()` parses the body into an object and discards the original bytes. Recomputing the signature over `JSON.stringify(req.body)` breaks whenever the producer uses different whitespace, unicode escaping, or property order. Receivers must capture raw bytes via a `verify` callback (`express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } })`).
2. **Comparing signatures with `===`**: Standard string equality exits on the first differing character. Over local networks or high-frequency loops, statistical timing measurements can leak signature bytes. Always convert hex strings to `Buffer` and use `crypto.timingSafeEqual` after checking equal byte lengths.
3. **Allowing redirects (`redirect: 'follow'`)**: `fetch()` follows HTTP 30x redirects by default. Never leave the default enabled for outbound webhooks—it completely bypasses hostname validation and leaks your `X-DocuFlow-Signature` header to unintended hosts.
4. **Synchronous webhook delivery inside HTTP request handlers**: Never `await fetch(webhookUrl)` inside a user-facing API controller or ingestion transaction. A single slow partner stalls your database locks and drops your API availability. Always decouple through the outbox.
5. **Treating HTTP 4xx as retryable forever**: A `500`, `502`, `503`, `504`, `429`, or network timeout is transient and should be retried with backoff. A `400` or `404` usually means the partner misconfigured or deleted their endpoint; retrying aggressively wastes dispatcher capacity. Cap total attempts (e.g., 5–10) and record `last_status` so operators can inspect dead deliveries.
6. **Zero-downtime secret rotation forgotten**: If a tenant rotates their signing secret, in-flight outbox rows signed with the previous secret may fail verification during the cutover window. Supporting dual signing (`v1=<newSig>,v1=<oldSig>`) during a 24-hour grace window prevents dropped events during rotation.

---

## Exercises and Knowledge Checks

1. **Dual-Secret Rotation**: Extend `signWebhookPayload` and `verifyWebhookSignature` in `webhook-security-lab.mjs` so the producer can pass an array of `[currentSecret, previousSecret]` (emitting two `v1=` values in the header) and the receiver accepts the request if *any* `v1` matches its configured secret. Verify that a single corrupted signature alongside a valid one still passes, while two invalid ones fail.
2. **Redirect Trap Test**: Add a second route `/redirect-trap` to the local HTTP receiver in `webhook-security-lab.mjs` that responds with `302 Found` and `Location: /webhook`. Confirm that `fetch(..., { redirect: 'error' })` throws a `TypeError` instead of following the redirect.
3. **Architecture Reasoning**: Why does `webhook_deliveries` store a JSONB snapshot of the event `payload` at trigger time rather than only storing `document_id` and reading the `documents` row when the dispatcher runs 30 seconds later? Think about what happens if the document is updated or deleted before delivery succeeds.

---

## References and Further Reading

- [OWASP Server-Side Request Forgery Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)
- [Node.js `node:crypto` HMAC and `timingSafeEqual` Documentation](https://nodejs.org/api/crypto.html)
- [Standard Webhooks Specification](https://www.standardwebhooks.com/)
- [PostgreSQL PL/pgSQL Trigger Functions](https://www.postgresql.org/docs/current/plpgsql-trigger.html)
