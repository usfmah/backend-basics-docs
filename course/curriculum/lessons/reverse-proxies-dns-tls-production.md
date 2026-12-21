## Prerequisites and Learning Objectives

This lesson builds directly on [IP Addresses, Ports, Sockets, and DNS Resolution](/lesson/networking-ip-sockets-dns), [HTTP, HTTPS, TLS, and the End-to-End Request Lifecycle](/lesson/http-https-tls), [Reverse Proxies, API Gateways, and Load Balancers](/lesson/proxies-load-balancers), [Real-Time Backends: Polling, Server-Sent Events, and WebSockets](/lesson/realtime-sse-websockets), and [Continuous Integration, Release Gates, and GitHub Actions](/lesson/cicd-github-actions-gates).

In Lesson 7, you learned *why* an edge reverse proxy sits in front of your backend processes. Now we go deep into the **production edge engineering** required to put DocuFlow safely on the public internet: DNS records, automated Let's Encrypt TLS certificates, hardened Caddy and Nginx configs, Express `trust proxy` security boundaries, SSE streaming through proxies, and Twelve-Factor configuration hygiene.

By the end of this lesson, you will be able to:

- Configure **DNS records** (`A`, `AAAA`, `CNAME`, `CAA`) and choose **TTLs** strategically for normal traffic versus planned migrations.
- Explain how the **ACME protocol** (Let's Encrypt) verifies domain ownership automatically via **HTTP-01** and **DNS-01** challenges and renews 90-day X.509 certificates without downtime.
- Author production reverse proxy configurations in both **Caddy** (automatic HTTPS) and **Nginx** (explicit TLS + HTTP/2 + security headers + upload limits).
- Configure **`trust proxy`** safely in NestJS/Express so `req.ip` and `req.protocol` reflect the real client without opening an `X-Forwarded-For` spoofing hole.
- Diagnose and fix **reverse proxy buffering pitfalls** that silently break Server-Sent Events (SSE) using `X-Accel-Buffering: no` and `flush_interval -1`.
- Apply **Twelve-Factor production configuration** principles so the same immutable container runs cleanly across dev, staging, and production.

---

## The Engineering Problem: Five Edge Failures That Only Happen After Launch

Your DocuFlow container works perfectly on `http://127.0.0.1:3000`. You point a domain at your server, put a default reverse proxy in front of it, and immediately hit five production surprises:

1. **Expired TLS certificate outage**: Someone manually generated a certificate and forgot to renew it 90 days later; every browser and webhook receiver blocks the API with `ERR_CERT_DATE_INVALID`.
2. **Broken rate limiting**: Every single user on earth appears to share IP `172.20.0.2` (the reverse proxy container's IP), so one heavy user triggers the rate limiter for everyone—or worse, you blindly read `X-Forwarded-For` and an attacker bypasses rate limits by spoofing random IPs.
3. **Silent SSE stalling**: Live document status events (`GET .../events`) work locally, yet in production nothing arrives for 60 seconds and then the connection drops with `504 Gateway Timeout` because Nginx buffered the SSE stream waiting for 4 KB of output.
4. **413 Payload Too Large on valid uploads**: Nginx's default `client_max_body_size` is `1m`, rejecting valid 8 MB PDFs (or metadata requests) before they even reach your NestJS validation layer.
5. **Configuration baked into code**: Hardcoded localhost URLs or committed `.env` files leak staging credentials or break when promoted to production.

---

## DNS Records and TTL Strategy in Production

Before a client can open a TCP connection to your reverse proxy, its recursive DNS resolver queries your authoritative DNS zone for records mapping your domain (`api.docuflow.example`) to an IP address.

| Record Type | Purpose | Example Value | Engineering Notes |
| :--- | :--- | :--- | :--- |
| **`A`** | Maps hostname to an **IPv4** address | `api.docuflow.example -> 203.0.113.42` | Required for all IPv4 clients; can list multiple IPs for basic DNS round-robin |
| **`AAAA`** | Maps hostname to an **IPv6** address | `api.docuflow.example -> 2001:db8:85a3::8a2e` | Only publish if your server and firewall actually serve HTTPS over IPv6—a broken `AAAA` causes 5–20s client stalls! |
| **`CNAME`** | Canonical alias pointing one hostname to another | `api.docuflow.example -> lb-prod.cloud.example` | Cannot be used at the zone apex (`docuflow.example`) per RFC 1034 (providers use proprietary `ALIAS`/`ANAME` flattening there) |
| **`CAA`** | **Certificate Authority Authorization** restricting which CAs may issue TLS certs for your domain | `0 issue "letsencrypt.org"` | Crucial security hardening: blocks unauthorized CAs from issuing certificates for your domain |
| **`TXT`** | Arbitrary text records | ACME `DNS-01` tokens, SPF/DKIM email auth | Used to prove domain ownership for wildcard certs (`*.docuflow.example`) |

### Choosing TTL (Time-To-Live) Strategically

Every DNS record carries a **TTL** in seconds telling recursive resolvers how long they may cache the answer:

- **Steady-state production (`300s` to `3600s`)**: Reduces DNS lookup latency for returning users and shields you from brief DNS provider hiccups.
- **Before a planned IP migration (e.g., moving to a new VPS)**: Lower the TTL to **`60s`** at least 24 hours *before* the migration (wait for the old 3600s TTL to expire across the internet). Perform the cutover, verify traffic shifts cleanly within ~60 seconds, then raise the TTL back to `300s`.

---

## Automated TLS via ACME (Let's Encrypt)

Modern production backends never manage TLS certificates manually with calendar reminders. Instead, your reverse proxy speaks the **ACME protocol (RFC 8555)** to a Certificate Authority such as **Let's Encrypt** or **ZeroSSL**, obtaining free, browser-trusted X.509 certificates valid for 90 days and renewing them automatically around day 60.

```mermaid
sequenceDiagram
    participant Proxy as Reverse Proxy (Caddy / Certbot)
    participant CA as Let's Encrypt ACME Server
    participant DNS as Authoritative DNS

    Proxy->>CA: Request certificate for api.docuflow.example
    CA-->>Proxy: Issue HTTP-01 challenge token + expected key authorization
    Proxy->>Proxy: Serve token at /.well-known/acme-challenge/TOKEN on port 80
    CA->>DNS: Resolve A/AAAA for api.docuflow.example
    DNS-->>CA: 203.0.113.42
    CA->>Proxy: GET http://203.0.113.42/.well-known/acme-challenge/TOKEN
    Proxy-->>CA: 200 OK (valid key authorization)
    CA-->>Proxy: Signed X.509 Leaf + Intermediate Certificate Chain
    Proxy->>Proxy: Store cert in persistent volume & enable HTTPS :443
```

### HTTP-01 vs. DNS-01 Challenges

- **HTTP-01 Challenge** (default for Caddy on a public server): Let's Encrypt connects to **port 80** (`http://api.docuflow.example/.well-known/acme-challenge/<token>`) from multiple global vantage points. Requires ports `80` and `443` to be publicly reachable. Works cleanly for single hostnames (`api.docuflow.example`), does **not** issue wildcard certs (`*.docuflow.example`).
- **DNS-01 Challenge**: The proxy uses your DNS provider's API token to create a temporary `TXT` record at `_acme-challenge.docuflow.example`. Works even for **private/internal servers** behind a VPN and supports **wildcard certificates** (`*.docuflow.example`).

> **Rate-Limit Safety Tip:** Let's Encrypt enforces strict production rate limits (for example, 5 duplicate certificates per week). Always store Caddy's `/data` volume persistently so container restarts never re-request certificates from scratch, and test brand-new setups against Let's Encrypt's **staging CA** first!

---

## Production Reverse Proxy Configurations: Caddy vs. Nginx

Both **Caddy** and **Nginx** are battle-tested L7 reverse proxies. Caddy automates HTTPS (ACME issuance, OCSP stapling, HTTP->HTTPS redirects, HTTP/2 & HTTP/3) out of the box in ~20 lines, making it ideal for single-host and Docker Compose deployments. Nginx gives fine-grained low-level tuning and is ubiquitous across cloud fleets.

### Option A: Caddy (`Caddyfile`) — Automatic HTTPS + Safe SSE Streaming

```caddy
api.docuflow.example {
    # Enforce strict transport security and baseline browser hardening headers
    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options "nosniff"
        X-Frame-Options "DENY"
        Referrer-Policy "no-referrer"
        -Server
    }

    # Cap JSON/API request payloads (presigned binary uploads go directly to S3)
    request_body {
        max_size 2MB
    }

    # Stream Server-Sent Events immediately without proxy buffering
    @sse path /api/v1/workspaces/*/documents/*/events
    reverse_proxy @sse api:3000 {
        flush_interval -1
        transport http {
            read_timeout 0
            dial_timeout 5s
        }
    }

    # Standard API traffic with active health checks and upstream keep-alive pooling
    reverse_proxy api:3000 {
        health_uri /health/ready
        health_interval 10s
        health_timeout 3s
        header_up X-Request-ID {http.request.uuid}
    }

    # Enable zstd/gzip compression for JSON responses (Caddy skips SSE automatically)
    encode zstd gzip
}
```

### Option B: Nginx (`/etc/nginx/sites-available/docuflow.conf`)

When using Nginx, you pair it with `certbot` for ACME renewal and must explicitly disable buffering on SSE routes and set HTTP/1.1 keep-alive headers:

**Build `reverse-proxies-dns-tls-production-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 2 · upstream docuflow_api {.** Add this immediately after the preceding part in `reverse-proxies-dns-tls-production-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```text part=guided-reverse-proxies-dns-tls-production-0130
upstream docuflow_api {
    server 127.0.0.1:3000;
    keepalive 32;
}

server {
    listen 80;
    listen [::]:80;
    server_name api.docuflow.example;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name api.docuflow.example;

    ssl_certificate     /etc/letsencrypt/live/api.docuflow.example/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/api.docuflow.example/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;
    ssl_session_cache   shared:SSL:10m;

    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header X-Frame-Options "DENY" always;
    server_tokens off;

    # Reject unexpectedly huge API bodies before touching Node.js
    client_max_body_size 2m;

```

**Check this part.** server_name api.docuflow.example; return 301 https://$host$request_uri; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-reverse-proxies-dns-tls-production-0130-practice-1" type="testing-challenge" title="Verify the failure boundary in reverse-proxies-dns-tls-production-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `reverse-proxies-dns-tls-production-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 2 · Dedicated SSE block: disable proxy buffering and extend read timeout.** Add this immediately after the preceding part in `reverse-proxies-dns-tls-production-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```text part=guided-reverse-proxies-dns-tls-production-0130
    # Dedicated SSE block: disable proxy buffering and extend read timeout
    location ~ ^/api/v1/workspaces/[^/]+/documents/[^/]+/events$ {
        proxy_pass http://docuflow_api;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
        chunked_transfer_encoding on;
    }

    location / {
        proxy_pass http://docuflow_api;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_connect_timeout 5s;
        proxy_read_timeout 30s;
    }
}
```

**Check this part.** Dedicated SSE block: disable proxy buffering and extend read timeout location ~ ^/api/v1/workspaces/[^/]+/documents/[^/]+/events$ { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-reverse-proxies-dns-tls-production-0130" file="reverse-proxies-dns-tls-production-lab.mjs" title="Complete reverse-proxies-dns-tls-production-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```text
upstream docuflow_api {
    server 127.0.0.1:3000;
    keepalive 32;
}

server {
    listen 80;
    listen [::]:80;
    server_name api.docuflow.example;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name api.docuflow.example;

    ssl_certificate     /etc/letsencrypt/live/api.docuflow.example/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/api.docuflow.example/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;
    ssl_session_cache   shared:SSL:10m;

    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header X-Frame-Options "DENY" always;
    server_tokens off;

    # Reject unexpectedly huge API bodies before touching Node.js
    client_max_body_size 2m;

    # Dedicated SSE block: disable proxy buffering and extend read timeout
    location ~ ^/api/v1/workspaces/[^/]+/documents/[^/]+/events$ {
        proxy_pass http://docuflow_api;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
        chunked_transfer_encoding on;
    }

    location / {
        proxy_pass http://docuflow_api;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_connect_timeout 5s;
        proxy_read_timeout 30s;
    }
}
```
::::
### The SSE Proxy Buffering Pitfall (`X-Accel-Buffering: no`)

By default, Nginx (and many cloud CDNs/proxies) buffer upstream HTTP responses into an in-memory 4 KB–8 KB buffer before flushing bytes to the client—an optimization that frees upstream app workers quickly on normal JSON APIs. For **Server-Sent Events (`text/event-stream`)**, each event is only ~80 bytes! Buffering holds dozens of real-time updates silently inside the proxy until the buffer fills or the connection times out.

Defense-in-depth requires **both**:
1. Edge proxy configuration (`flush_interval -1` in Caddy, `proxy_buffering off` in Nginx).
2. Application response headers emitted directly by your NestJS SSE handler:
   - `Content-Type: text/event-stream`
   - `Cache-Control: no-cache, no-transform`
   - `X-Accel-Buffering: no` (explicit signal respected by Nginx and Envoy to disable response buffering per-request)

---

## Trust Boundaries: `X-Forwarded-For` and Express `trust proxy`

Remember the spoofing attack from Lesson 7: an untrusted internet client can send a forged `X-Forwarded-For: 1.2.3.4` header. When Caddy or Nginx sits in front of DocuFlow, it appends the true TCP peer IP (`203.0.113.99`) to the **right** end of the header:

```text
X-Forwarded-For: 1.2.3.4, 203.0.113.99
```

In NestJS (running on `@nestjs/platform-express`), how you configure `app.set('trust proxy', ...)` determines whether `req.ip` is secure or vulnerable:

| Setting | Behavior | Verdict |
| :--- | :--- | :--- |
| `false` (Express default) | Ignores `X-Forwarded-For`; `req.ip` is always the proxy container IP (`172.20.0.2`) | Broken rate limiting & audit logs behind a proxy |
| `true` (DANGEROUS!) | Trusts **every** hop—takes the *leftmost* client-supplied IP (`1.2.3.4`) | **Vulnerable to trivial IP spoofing!** Never use `true` in production |
| **`1`** (exact hop count) | Trusts exactly **1** trusted reverse proxy in front of Node.js—picks the rightmost proxy-appended IP (`203.0.113.99`) | **Recommended** for single-proxy architectures (Caddy -> DocuFlow) |
| **`2`** | Trusts 2 hops (e.g., Cloudflare CDN -> Caddy -> DocuFlow) | Use when an external CDN/WAF sits in front of your reverse proxy |

In DocuFlow's bootstrap (`src/app.setup.ts` or `src/main.ts`), configure this explicitly via an environment variable (`TRUST_PROXY=1`):

```ts
// Inside NestJS Express bootstrap
const trustProxyHops = Number(process.env.TRUST_PROXY ?? 0);
if (trustProxyHops > 0) {
  app.getHttpAdapter().getInstance().set('trust proxy', trustProxyHops);
}
```

And remember: **never allow direct internet access to port 3000** (enforced via Docker private network or UFW), because if an attacker bypasses Caddy and sends `X-Forwarded-For` straight to Node.js with `trust proxy = 1`, Node.js will mistake the attacker for Caddy!

---

## Twelve-Factor Production Configuration

The **Twelve-Factor App** methodology establishes clean rules for operating stateless backend services safely across environments. Four factors are critical at production launch:

1. **Strict Config Separation (Factor III)**: Everything that varies between local dev, CI, staging, and production (`DATABASE_URL`, `REDIS_URL`, `S3_BUCKET`, `CORS_ORIGIN`, `TRUST_PROXY`) lives in environment variables—**never** committed in `config.prod.json` or branched on `if (env === 'prod')` hardcoded hostnames.
2. **Backing Services as Attached Resources (Factor IV)**: Swapping local Docker Postgres for AWS RDS or swapping Moto S3 for Cloudflare R2 requires **zero code changes**—only changing `DATABASE_URL` and `S3_ENDPOINT`.
3. **Stateless Processes (Factor VI)**: Never store uploaded files, user sessions, or rate-limit counters exclusively in local container RAM or disk; keep processes disposable so rolling restarts and horizontal scaling work cleanly.
4. **Logs as Event Streams (Factor XI)**: Write structured JSON logs directly to `stdout` / `stderr`. Let `systemd` (`journalctl`), Docker logging drivers, or a log shipper collect, rotate, and ship them—never manage local log rotation inside Node.js!

---

## Executable Local Experiment: Proving `X-Forwarded-For` Hop-Count Extraction & SSE Header Flushing

Let's run a pure Node.js 24 experiment demonstrating right-to-left `X-Forwarded-For` parsing (comparing vulnerable `trust proxy = true` vs safe `trust proxy = 1`) alongside a streaming SSE endpoint emitting `X-Accel-Buffering: no`.

- **Filename**: `proxy-trust-sse-lab.mjs`
- **Dependencies**: Node.js 24 built-ins only (`node:http`, `node:assert/strict`)
- **Command**: `node proxy-trust-sse-lab.mjs`

**Build `reverse-proxies-dns-tls-production-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 4 · proxy-trust-sse-lab.mjs.** Add this immediately after the preceding part in `reverse-proxies-dns-tls-production-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-reverse-proxies-dns-tls-production-0254
// proxy-trust-sse-lab.mjs
import http from 'node:http';
import assert from 'node:assert/strict';

/**
 * Extracts client IP safely by counting exact trusted proxy hops from the RIGHT.
 * Mirrors Express's `trust proxy = <number>` behavior.
 */
function extractClientIp(remoteAddress, xForwardedForHeader, trustedProxyHops) {
  if (trustedProxyHops <= 0 || !xForwardedForHeader) {
    return remoteAddress;
  }
  const chain = xForwardedForHeader
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

  // Add the immediate TCP peer (the proxy) as the rightmost hop
  const fullPath = [...chain, remoteAddress];
  const clientIndex = Math.max(0, fullPath.length - 1 - trustedProxyHops);
  return fullPath[clientIndex];
}

// 1. Unit-verify anti-spoofing logic
const spoofedHeader = '1.2.3.4, 203.0.113.99';
const proxySocketIp = '172.20.0.2';

const naiveLeftmost = spoofedHeader.split(',')[0].trim();
const safeOneHop = extractClientIp(proxySocketIp, spoofedHeader, 1);

```

**Check this part.** import http from 'node:http'; import assert from 'node:assert/strict'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-reverse-proxies-dns-tls-production-0254-practice-1" type="testing-challenge" title="Verify the failure boundary in reverse-proxies-dns-tls-production-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `reverse-proxies-dns-tls-production-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 4 · assert.equal(naiveLeftmost, '1.2.3.4', 'Naive leftmost trusts attacker header');.** Add this immediately after the preceding part in `reverse-proxies-dns-tls-production-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-reverse-proxies-dns-tls-production-0254
assert.equal(naiveLeftmost, '1.2.3.4', 'Naive leftmost trusts attacker header');
assert.equal(safeOneHop, '203.0.113.99', '1-hop trust extracts true client IP appended by Caddy');
console.log('[PASS] Anti-spoofing check: naive=%s vs safe(1 hop)=%s', naiveLeftmost, safeOneHop);

// 2. Start a local backend demonstrating safe IP extraction and SSE anti-buffering headers
const server = http.createServer((req, res) => {
  const clientIp = extractClientIp(
    req.socket.remoteAddress ?? 'unknown',
    req.headers['x-forwarded-for'],
    1,
  );

  if (req.url === '/whoami') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        clientIp,
        proto: req.headers['x-forwarded-proto'] ?? 'http',
      }),
    );
    return;
  }

```

**Check this part.** assert.equal(naiveLeftmost, '1.2.3.4', 'Naive leftmost trusts attacker header'); assert.equal(safeOneHop, '203.0.113.99', '1-hop trust extracts true client IP appended by Caddy'); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 4 · if (req.url === '/events') {.** Add this immediately after the preceding part in `reverse-proxies-dns-tls-production-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-reverse-proxies-dns-tls-production-0254
  if (req.url === '/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
    });
    res.write('event: status\ndata: {"status":"PROCESSING"}\n\n');
    setTimeout(() => {
      res.write('event: status\ndata: {"status":"INDEXED"}\n\n');
      res.end();
    }, 50);
    return;
  }

  res.writeHead(404).end();
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();

```

**Check this part.** if (req.url === '/events') { 'content-type': 'text/event-stream; charset=utf-8', Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 4 · Simulate a request arriving from Caddy where the attacker injected 1.2.3.4.** Add this immediately after the preceding part in `reverse-proxies-dns-tls-production-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-reverse-proxies-dns-tls-production-0254
try {
  // Simulate a request arriving from Caddy where the attacker injected 1.2.3.4
  const whoamiRes = await fetch(`http://127.0.0.1:${port}/whoami`, {
    headers: {
      'x-forwarded-for': '1.2.3.4, 203.0.113.99',
      'x-forwarded-proto': 'https',
    },
  });
  const whoami = await whoamiRes.json();
  assert.deepEqual(whoami, { clientIp: '203.0.113.99', proto: 'https' });
  console.log('[PASS] /whoami behind 1 trusted proxy:', JSON.stringify(whoami));

  // Verify SSE anti-buffering header and live chunk streaming
  const sseRes = await fetch(`http://127.0.0.1:${port}/events`);
  assert.equal(sseRes.headers.get('x-accel-buffering'), 'no');
  const sseBody = await sseRes.text();
  assert.ok(sseBody.includes('"INDEXED"'));
  console.log('[PASS] /events sent X-Accel-Buffering: no and streamed terminal status');
} finally {
  server.close();
}
```

**Check this part.** Simulate a request arriving from Caddy where the attacker injected 1.2.3.4 const whoamiRes = await fetch(`http://127.0.0.1:${port}/whoami`, { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-reverse-proxies-dns-tls-production-0254" file="reverse-proxies-dns-tls-production-lab.mjs" title="Complete reverse-proxies-dns-tls-production-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// proxy-trust-sse-lab.mjs
import http from 'node:http';
import assert from 'node:assert/strict';

/**
 * Extracts client IP safely by counting exact trusted proxy hops from the RIGHT.
 * Mirrors Express's `trust proxy = <number>` behavior.
 */
function extractClientIp(remoteAddress, xForwardedForHeader, trustedProxyHops) {
  if (trustedProxyHops <= 0 || !xForwardedForHeader) {
    return remoteAddress;
  }
  const chain = xForwardedForHeader
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

  // Add the immediate TCP peer (the proxy) as the rightmost hop
  const fullPath = [...chain, remoteAddress];
  const clientIndex = Math.max(0, fullPath.length - 1 - trustedProxyHops);
  return fullPath[clientIndex];
}

// 1. Unit-verify anti-spoofing logic
const spoofedHeader = '1.2.3.4, 203.0.113.99';
const proxySocketIp = '172.20.0.2';

const naiveLeftmost = spoofedHeader.split(',')[0].trim();
const safeOneHop = extractClientIp(proxySocketIp, spoofedHeader, 1);

assert.equal(naiveLeftmost, '1.2.3.4', 'Naive leftmost trusts attacker header');
assert.equal(safeOneHop, '203.0.113.99', '1-hop trust extracts true client IP appended by Caddy');
console.log('[PASS] Anti-spoofing check: naive=%s vs safe(1 hop)=%s', naiveLeftmost, safeOneHop);

// 2. Start a local backend demonstrating safe IP extraction and SSE anti-buffering headers
const server = http.createServer((req, res) => {
  const clientIp = extractClientIp(
    req.socket.remoteAddress ?? 'unknown',
    req.headers['x-forwarded-for'],
    1,
  );

  if (req.url === '/whoami') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        clientIp,
        proto: req.headers['x-forwarded-proto'] ?? 'http',
      }),
    );
    return;
  }

  if (req.url === '/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
    });
    res.write('event: status\ndata: {"status":"PROCESSING"}\n\n');
    setTimeout(() => {
      res.write('event: status\ndata: {"status":"INDEXED"}\n\n');
      res.end();
    }, 50);
    return;
  }

  res.writeHead(404).end();
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();

try {
  // Simulate a request arriving from Caddy where the attacker injected 1.2.3.4
  const whoamiRes = await fetch(`http://127.0.0.1:${port}/whoami`, {
    headers: {
      'x-forwarded-for': '1.2.3.4, 203.0.113.99',
      'x-forwarded-proto': 'https',
    },
  });
  const whoami = await whoamiRes.json();
  assert.deepEqual(whoami, { clientIp: '203.0.113.99', proto: 'https' });
  console.log('[PASS] /whoami behind 1 trusted proxy:', JSON.stringify(whoami));

  // Verify SSE anti-buffering header and live chunk streaming
  const sseRes = await fetch(`http://127.0.0.1:${port}/events`);
  assert.equal(sseRes.headers.get('x-accel-buffering'), 'no');
  const sseBody = await sseRes.text();
  assert.ok(sseBody.includes('"INDEXED"'));
  console.log('[PASS] /events sent X-Accel-Buffering: no and streamed terminal status');
} finally {
  server.close();
}
```
::::
Expected output:

```text
[PASS] Anti-spoofing check: naive=1.2.3.4 vs safe(1 hop)=203.0.113.99
[PASS] /whoami behind 1 trusted proxy: {"clientIp":"203.0.113.99","proto":"https"}
[PASS] /events sent X-Accel-Buffering: no and streamed terminal status
```

---

## Common Mistakes and Production Failure Scenarios

| Mistake | Production Consequence | Fix |
| :--- | :--- | :--- |
| Setting `app.set('trust proxy', true)` in Express | Attackers bypass IP rate limiting on `/api/v1/sessions` by sending a random `X-Forwarded-For` on every request | Set exact hop count (`TRUST_PROXY=1`) and block direct access to port `3000` |
| Setting `HSTS` with `includeSubDomains` + `preload` before testing HTTPS on all subdomains | Staging or internal subdomains without TLS become completely unreachable in browsers for a year | Start with `max-age=300`, verify every subdomain supports HTTPS, then raise to `max-age=31536000` |
| Leaving Caddy `/data` unmounted in Docker | Every container recreation wipes the TLS cert cache and triggers Let's Encrypt rate-limit lockouts | Mount named volumes `caddy_data:/data` and `caddy_config:/config` |
| Publishing an `AAAA` DNS record when the server lacks IPv6 firewall/listener rules | Dual-stack clients try IPv6 first, time out after 5–20 seconds, and show sluggish API latency | Only add `AAAA` once `curl -6 https://api.docuflow.example/health/live` succeeds cleanly |
| Enabling gzip/proxy buffering on SSE routes | Live document indexing notifications freeze in the proxy until timeout | Emit `X-Accel-Buffering: no` from the app and set `flush_interval -1` (Caddy) / `proxy_buffering off` (Nginx) |

---

## Exercises and Knowledge Checks

1. **DNS Migration Runbook**: Your `api.docuflow.example` `A` record currently has a TTL of `3600` seconds (1 hour). You need to move DocuFlow to a new VPS IP next Friday with minimal stale traffic. Write the exact 4-step timeline (including when to lower TTL, when to update the `A` record, and when to shut down the old server).
2. **Multi-Hop `trust proxy` Calculation**: Your architecture changes from `Client -> Caddy -> DocuFlow` to `Client -> Cloudflare CDN -> Caddy -> DocuFlow`. What value should `TRUST_PROXY` be set to, and what happens if you forget to update it from `1`?
3. **ACME Challenge Selection**: You need a TLS certificate for an internal admin portal `admin.internal.docuflow.example` that is **not** reachable from the public internet on port 80. Which ACME challenge type (`HTTP-01` or `DNS-01`) must you use, and why?
4. **Caddy vs. Nginx Payload Limits**: In DocuFlow, users upload 10 MB PDFs via **presigned S3 URLs** directly to object storage rather than through the NestJS API. Why is keeping Caddy's `max_size 2MB` safe for DocuFlow's API while still allowing 10 MB PDF uploads?

---

## References and Further Reading

- [MDN: Transport Layer Security (TLS)](https://developer.mozilla.org/en-US/docs/Web/Security/Transport_Layer_Security)
- [Let's Encrypt: How ACME Works & Challenge Types](https://letsencrypt.org/docs/challenge-types/)
- [Caddy Server Documentation: Automatic HTTPS & Reverse Proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)
- [OWASP HTTP Security Response Headers Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/HTTP_Headers_Cheat_Sheet.html)
- [The Twelve-Factor App](https://12factor.net/)
