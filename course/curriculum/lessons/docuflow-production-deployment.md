## Where DocuFlow Stands and What We Are Building

At the end of [DocuFlow Milestone 9: Multi-Stage Dockerfile, Compose Stack, and CI/CD Pipeline](/lesson/docuflow-docker-compose-cicd), DocuFlow is packaged as a hardened, non-root multi-stage container image verified by automated CI release gates.

In **Milestone 10 (Part 1)**, you leave `127.0.0.1` behind and deploy DocuFlow to the **real public internet** with production-grade infrastructure:

1. **Compute host**: A hardened Ubuntu 24.04 Linux VPS (or an equivalent PaaS alternative noted below) running Docker Engine behind a default-deny `ufw` firewall.
2. **Managed PostgreSQL 17 with strict TLS (`sslmode=verify-full`)**: Off-host durable database with automated daily snapshots and WAL archiving.
3. **Private Object Storage (AWS S3 or Cloudflare R2)**: Block Public Access enabled, CORS configured for browser/client presigned `PUT` uploads, and a **least-privilege IAM policy** scoped strictly to your bucket.
4. **Real DNS + Automatic HTTPS**: `A` and `CAA` records pointing `api.yourdomain.com` to your VPS, with Caddy automatically provisioning and renewing Let's Encrypt TLS 1.3 certificates.
5. **Secrets outside Git & Safe Pre-Traffic Migrations**: Secrets stored in `/etc/docuflow/prod.env` (`chmod 600`), migrations applied *before* switching live traffic, and end-to-end verification from an external machine.

---

## Production Architecture and Deployment Topology

Notice how cleanly DocuFlow's Twelve-Factor design lets us swap local containers (`db` and `s3`) for managed cloud services with **zero application code changes**—only environment variables change:

```mermaid
flowchart LR
    USER["External User / CLI / Webhook Receiver"] -->|"HTTPS :443 (TLS 1.3 + HTTP/2)"| CADDY["Caddy Reverse Proxy on Linux VPS (Ports 80 & 443 Only)"]
    CADDY -->|"Private Docker Bridge (http://api:3000)"| API["DocuFlow Container (ghcr.io/you/docuflow:sha-xxx)"]
    API -->|"Local Private Bridge (redis://cache:6379)"| REDIS[("Redis 7 Cache (Fail-Open)")]
    API -->|"TLS 1.3 (sslmode=verify-full)"| PG[("Managed PostgreSQL 17 (RDS / Neon / Supabase / DO)")]
    API -->|"HTTPS S3 API (Least-Privilege IAM)"| S3[("Private AWS S3 / Cloudflare R2 Bucket")]
    USER -.->|"Direct Presigned PUT / GET (TLS)"| S3
```

### PaaS Alternative Note (Render / Fly.io / Railway)

If you prefer a managed PaaS over a raw Linux VPS, every single architectural invariant below still applies:
- Point the PaaS directly at your exact production `Dockerfile` (or GHCR image digest).
- Configure the same environment variables (`DATABASE_URL`, `S3_BUCKET`, `AWS_*`, `TRUST_PROXY=1`, `REDIS_URL`) in the platform's encrypted Secrets UI.
- Set the platform's **pre-deploy release command** to `node migrate.mjs` and its **health check path** to `/health/ready`.

Walking through the Linux VPS path below teaches you every layer underneath those PaaS abstractions.

---

## Step 1: Provision and Harden Your Linux VPS

Provision a small Ubuntu 24.04 LTS Linux server (1–2 vCPU, 2 GB RAM is plenty for DocuFlow) with an **SSH public key** (disable password SSH authentication).

SSH in as `root` on first boot, create a dedicated non-root operator account (`deploy`), lock down SSH, enable the `ufw` firewall, and install Docker Engine:

```bash
# 1. Update OS security patches
apt-get update && apt-get upgrade -y

# 2. Create non-root deploy user with sudo and SSH key copied from root
adduser --disabled-password --gecos "" deploy
usermod -aG sudo deploy
mkdir -p /home/deploy/.ssh
cp /root/.ssh/authorized_keys /home/deploy/.ssh/authorized_keys
chown -R deploy:deploy /home/deploy/.ssh
chmod 700 /home/deploy/.ssh
chmod 600 /home/deploy/.ssh/authorized_keys

# 3. Disable root SSH login and password authentication
cat <<'EOF' > /etc/ssh/sshd_config.d/99-hardening.conf
PermitRootLogin no
PasswordAuthentication no
PubkeyAuthentication yes
EOF
systemctl reload ssh

# 4. Enable default-deny firewall (ALLOW SSH BEFORE ENABLING!)
ufw default deny incoming
ufw default allow outgoing
ufw limit 22/tcp comment "SSH rate-limited"
ufw allow 80/tcp comment "HTTP ACME & redirect"
ufw allow 443/tcp comment "HTTPS"
ufw --force enable
ufw status verbose
```

Before closing your root shell, open a **second terminal** and verify `ssh deploy@<VPS_IP>` succeeds! Then install Docker Engine as `deploy`:

```bash
# Install official Docker Engine + Compose plugin on Ubuntu 24.04
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker deploy
# Log out and log back in so docker group membership takes effect
```

---

## Step 2: Provision Managed PostgreSQL 17 with Strict TLS

Create a Managed PostgreSQL 17 instance (for example, AWS RDS, DigitalOcean Managed PostgreSQL, Neon, or Crunchy Bridge) in the **same geographic region** as your VPS to keep SQL query latency under 2–5 ms.

1. **Create a dedicated application role and database** (never connect your app as the superuser `postgres` in production):
   ```sql
   CREATE ROLE docuflow_app WITH LOGIN PASSWORD '<32-char-random-password>';
   CREATE DATABASE docuflow OWNER docuflow_app;
   REVOKE ALL ON DATABASE docuflow FROM PUBLIC;
   GRANT ALL PRIVILEGES ON DATABASE docuflow TO docuflow_app;
   ```
2. **Restrict inbound database firewall rules**: Allow port `5432` **only** from your VPS's static public IP (or private VPC CIDR)—never `0.0.0.0/0`.
3. **Require verified TLS (`sslmode=verify-full`)**:
   - Download your database provider's CA certificate bundle to `/etc/docuflow/pg-ca.crt` (chmod `644`).
   - Format `DATABASE_URL` with explicit verification:
     ```text
     postgres://docuflow_app:<URL_ENCODED_PASSWORD>@db.region.provider.example:5432/docuflow?sslmode=verify-full&sslrootcert=/etc/docuflow/pg-ca.crt
     ```
   - Why `verify-full` instead of `require`? `sslmode=require` encrypts traffic without verifying the server hostname, leaving connections open to MITM spoofing. `verify-full` verifies both the CA signature *and* the server hostname!

---

## Step 3: Provision Private Object Storage (AWS S3 or Cloudflare R2)

Create a private bucket (for example, `docuflow-prod-docs-<unique-suffix>`) with:

- **Block All Public Access**: **ON** (no object is ever publicly readable; clients only read via short-lived presigned URLs).
- **Default Server-Side Encryption**: SSE-S3 (`AES256`) or SSE-KMS enabled.
- **Bucket Versioning**: Enabled (protects against accidental overwrites).
- **Lifecycle Cleanup Rule**: Automatically abort incomplete multipart uploads after 1 day.

### Least-Privilege IAM Policy

Create a dedicated IAM user/token (`docuflow-prod-s3`) attached **only** to this minimal policy—zero permissions to delete the bucket, list other buckets, or modify IAM:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DocuFlowBucketObjectAccess",
      "Effect": "Allow",
      "Action": [
        "s3:PutObject",
        "s3:GetObject",
        "s3:HeadObject",
        "s3:DeleteObject"
      ],
      "Resource": "arn:aws:s3:::docuflow-prod-docs-CHANGE_ME/*"
    },
    {
      "Sid": "DocuFlowBucketHead",
      "Effect": "Allow",
      "Action": [
        "s3:ListBucket"
      ],
      "Resource": "arn:aws:s3:::docuflow-prod-docs-CHANGE_ME"
    }
  ]
}
```

> **Cloudflare R2 note:** If using Cloudflare R2 instead of AWS S3, set `S3_ENDPOINT=https://<ACCOUNT_ID>.r2.cloudflarestorage.com` and `AWS_REGION=auto`. For native AWS S3, **omit** `S3_ENDPOINT` completely so the AWS SDK resolves regional AWS endpoints automatically.

---

## Step 4: Configure Production DNS Records

At your DNS provider (Cloudflare, Route 53, Namecheap, etc.), configure two records for your API hostname (e.g., `api.yourdomain.com`):

| Type | Name | Value | TTL | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **`A`** | `api` | `<YOUR_VPS_IPV4>` | `300` | Disable CDN orange-cloud proxying initially until Caddy obtains its Let's Encrypt cert cleanly |
| **`CAA`** | `@` (or `api`) | `0 issue "letsencrypt.org"` | `3600` | Restricts certificate issuance strictly to Let's Encrypt |

Verify DNS propagation from your local laptop before starting Caddy:

```bash
dig +short A api.yourdomain.com
dig +short CAA yourdomain.com
```

Wait until `dig +short A api.yourdomain.com` returns your exact VPS IPv4 address.

---

## Step 5: Configure Production Secrets, `Caddyfile`, and `compose.deploy.yaml` on the VPS

Create a clean deployment directory `/opt/docuflow` and a tightly locked secrets directory `/etc/docuflow` on your VPS:

```bash
sudo mkdir -p /opt/docuflow /etc/docuflow
sudo chown deploy:deploy /opt/docuflow
sudo chmod 750 /etc/docuflow
```

### 1. Create `/etc/docuflow/prod.env` (Outside Git, `chmod 600`)

```bash
sudo tee /etc/docuflow/prod.env > /dev/null <<'EOF'
DOCUFLOW_IMAGE=ghcr.io/your-org/docuflow:sha-REPLACE_ME
NODE_ENV=production
PORT=3000
BIND_HOST=0.0.0.0
TRUST_PROXY=1
DATABASE_URL=postgres://docuflow_app:REPLACE_PASSWORD@db.region.provider.example:5432/docuflow?sslmode=verify-full&sslrootcert=/etc/docuflow/pg-ca.crt
REDIS_URL=redis://cache:6379
AWS_REGION=us-east-1
AWS_ACCESS_KEY_ID=REPLACE_ACCESS_KEY
AWS_SECRET_ACCESS_KEY=REPLACE_SECRET_KEY
S3_BUCKET=docuflow-prod-docs-CHANGE_ME
# Leave S3_ENDPOINT unset for AWS S3, or set for Cloudflare R2:
# S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
EOF

sudo chown deploy:deploy /etc/docuflow/prod.env
sudo chmod 600 /etc/docuflow/prod.env
```

### 2. Create `/opt/docuflow/Caddyfile`

Replace `api.yourdomain.com` and `ops@yourdomain.com` with your real domain and alert email:

```caddy
{
    email ops@yourdomain.com
}

api.yourdomain.com {
    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options "nosniff"
        X-Frame-Options "DENY"
        Referrer-Policy "no-referrer"
        -Server
    }

    request_body {
        max_size 2MB
    }

    @sse path /api/v1/workspaces/*/documents/*/events
    reverse_proxy @sse api:3000 {
        flush_interval -1
        transport http {
            read_timeout 0
            dial_timeout 5s
        }
    }

    reverse_proxy api:3000 {
        health_uri /health/ready
        health_interval 10s
        health_timeout 3s
        header_up X-Request-ID {http.request.uuid}
    }

    encode zstd gzip
}
```

### 3. Create `/opt/docuflow/compose.deploy.yaml`

Notice how clean production Compose is when PostgreSQL and S3 are managed off-host:

**Build `/opt/docuflow/compose.deploy.yaml` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 3 · /opt/docuflow/compose.deploy.yaml.** Add this immediately after the preceding part in `/opt/docuflow/compose.deploy.yaml`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-docuflow-production-deployment-0253
# /opt/docuflow/compose.deploy.yaml
services:
  cache:
    image: redis:7-alpine
    restart: unless-stopped
    command: ["redis-server", "--maxmemory", "128mb", "--maxmemory-policy", "allkeys-lru", "--save", ""]
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 10s
      timeout: 3s
      retries: 5
    deploy:
      resources:
        limits:
          cpus: "0.5"
          memory: 192M
    networks:
      - internal

```

**Check this part.** /opt/docuflow/compose.deploy.yaml command: ["redis-server", "--maxmemory", "128mb", "--maxmemory-policy", "allkeys-lru", "--save", ""] Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-docuflow-production-deployment-0253-practice-1" type="testing-challenge" title="Verify the failure boundary in compose.deploy.yaml"}
**Your task.** Trace one success and one failure through the unit you just added to `/opt/docuflow/compose.deploy.yaml`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 3 · image: ${DOCUFLOW_IMAGE:?DOCUFLOW_IMAGE must be pinned to a commit SHA tag}.** Add this immediately after the preceding part in `/opt/docuflow/compose.deploy.yaml`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-docuflow-production-deployment-0253
  api:
    image: ${DOCUFLOW_IMAGE:?DOCUFLOW_IMAGE must be pinned to a commit SHA tag}
    restart: unless-stopped
    init: true
    read_only: true
    tmpfs:
      - /tmp:size=64M
    security_opt:
      - no-new-privileges:true
    env_file:
      - /etc/docuflow/prod.env
    volumes:
      - /etc/docuflow/pg-ca.crt:/etc/docuflow/pg-ca.crt:ro
    depends_on:
      cache:
        condition: service_healthy
    stop_grace_period: 30s
    deploy:
      resources:
        limits:
          cpus: "1.0"
          memory: 512M
    networks:
      - internal

```

**Check this part.** image: ${DOCUFLOW_IMAGE:?DOCUFLOW_IMAGE must be pinned to a commit SHA tag} - /etc/docuflow/pg-ca.crt:/etc/docuflow/pg-ca.crt:ro Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 3 · image: caddy:2.9-alpine.** Add this immediately after the preceding part in `/opt/docuflow/compose.deploy.yaml`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```yaml part=guided-docuflow-production-deployment-0253
  caddy:
    image: caddy:2.9-alpine
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
      - "443:443/udp"
    volumes:
      - /opt/docuflow/Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    depends_on:
      api:
        condition: service_healthy
    deploy:
      resources:
        limits:
          cpus: "0.5"
          memory: 128M
    networks:
      - internal

volumes:
  caddy_data:
  caddy_config:

networks:
  internal:
    driver: bridge
```

**Check this part.** - /opt/docuflow/Caddyfile:/etc/caddy/Caddyfile:ro condition: service_healthy Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-docuflow-production-deployment-0253" file="/opt/docuflow/compose.deploy.yaml" title="Complete compose.deploy.yaml reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```yaml
# /opt/docuflow/compose.deploy.yaml
services:
  cache:
    image: redis:7-alpine
    restart: unless-stopped
    command: ["redis-server", "--maxmemory", "128mb", "--maxmemory-policy", "allkeys-lru", "--save", ""]
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 10s
      timeout: 3s
      retries: 5
    deploy:
      resources:
        limits:
          cpus: "0.5"
          memory: 192M
    networks:
      - internal

  api:
    image: ${DOCUFLOW_IMAGE:?DOCUFLOW_IMAGE must be pinned to a commit SHA tag}
    restart: unless-stopped
    init: true
    read_only: true
    tmpfs:
      - /tmp:size=64M
    security_opt:
      - no-new-privileges:true
    env_file:
      - /etc/docuflow/prod.env
    volumes:
      - /etc/docuflow/pg-ca.crt:/etc/docuflow/pg-ca.crt:ro
    depends_on:
      cache:
        condition: service_healthy
    stop_grace_period: 30s
    deploy:
      resources:
        limits:
          cpus: "1.0"
          memory: 512M
    networks:
      - internal

  caddy:
    image: caddy:2.9-alpine
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
      - "443:443/udp"
    volumes:
      - /opt/docuflow/Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    depends_on:
      api:
        condition: service_healthy
    deploy:
      resources:
        limits:
          cpus: "0.5"
          memory: 128M
    networks:
      - internal

volumes:
  caddy_data:
  caddy_config:

networks:
  internal:
    driver: bridge
```
::::
---

## Step 6: Execute Safe Deployment (Pull -> Migrate -> Start -> Verify)

Never start the new API container before verifying the image pulls cleanly and migrations apply cleanly! Follow this exact four-step release script on your VPS:

```bash
cd /opt/docuflow

# 1. Pull the exact immutable image digest built by CI
docker compose --env-file /etc/docuflow/prod.env -f compose.deploy.yaml pull api

# 2. Run database migrations using the NEW image BEFORE switching live API traffic
docker compose --env-file /etc/docuflow/prod.env -f compose.deploy.yaml run --rm --no-deps api node migrate.mjs

# 3. Boot/update cache, api, and caddy and wait for HEALTHY status
docker compose --env-file /etc/docuflow/prod.env -f compose.deploy.yaml up -d --wait

# 4. Inspect container status and verify Caddy obtained a real Let's Encrypt certificate
docker compose --env-file /etc/docuflow/prod.env -f compose.deploy.yaml ps
docker compose --env-file /etc/docuflow/prod.env -f compose.deploy.yaml logs caddy --tail 30
```

Look for `"certificate obtained successfully"` in Caddy's JSON log output!

---

## Step 7: Verify Live Production From an External Network

Now switch back to your **local laptop** (outside the VPS) and verify TLS, HTTP security headers, health probes, and a full authenticated document lifecycle over the real internet:

```bash
# 1. Verify HTTP -> HTTPS 308 redirect on port 80
curl -sI http://api.yourdomain.com/health/live | grep -E "HTTP/|Location:"

# 2. Verify TLS 1.3 certificate validity, HSTS, and security headers on port 443
curl -sI https://api.yourdomain.com/health/ready

# 3. Verify JSON readiness response
curl -fsS https://api.yourdomain.com/health/ready
echo ""

# 4. Confirm internal ports (3000, 5432, 6379) are unreachable from the internet
nc -zv -w 3 api.yourdomain.com 3000 2>&1 || true
```

### Expected External Verification Output

```text
HTTP/1.1 308 Permanent Redirect
Location: https://api.yourdomain.com/health/live

HTTP/2 200
strict-transport-security: max-age=31536000; includeSubDomains
x-content-type-options: nosniff
x-frame-options: DENY
referrer-policy: no-referrer

{"status":"ready","checks":{"postgres":"ok","redis":"ok"}}
```

Finally, verify one complete end-to-end intake flow against `https://api.yourdomain.com`: provision an initial workspace/admin user via your one-off container command, log in via `POST /api/v1/sessions`, create a document, upload a real PDF straight to your private S3/R2 bucket via the presigned URL, complete the upload, observe `INDEXED` status, and confirm full-text search returns your PDF's text!

---

## Troubleshooting and Debugging Guide

- **Caddy fails to obtain Let's Encrypt certificate (`acme: error: 400 :: urn:ietf:params:acme:error:connection`)**: Confirm ports `80/tcp` and `443/tcp` are open in **both** `ufw` *and* your cloud provider's Security Group / Cloud Firewall, and confirm `dig +short A api.yourdomain.com` matches the VPS IP.
- **`migrate.mjs` fails with `self-signed certificate in certificate chain`**: Verify `/etc/docuflow/pg-ca.crt` contains the exact root CA PEM from your managed Postgres provider and is mounted read-only into the `api` container at the exact path referenced in `sslrootcert=...`.
- **Presigned `PUT` upload to S3 returns `403 SignatureDoesNotMatch` or CORS error**: Verify `Content-Type` sent by the client matches the exact `ContentType` signed in `PutObjectCommand`, and confirm your S3 bucket CORS policy allows `PUT` and `GET` from your web origin if uploading from a browser.
- **`/health/ready` returns `503` after deploy**: Run `docker compose -f compose.deploy.yaml logs api --tail 50` to check whether Managed PostgreSQL rejected the VPS IP or a required env var is missing.

---

## Independent Challenges and Acceptance Criteria

1. **Automated Zero-Secret Deploy Script**: Write `/opt/docuflow/deploy.sh <image-tag>` that updates `DOCUFLOW_IMAGE` in `/etc/docuflow/prod.env`, records the previous tag to `/opt/docuflow/.last_known_good_image`, runs `node migrate.mjs`, updates the `api` service, polls `https://api.yourdomain.com/health/ready`, and automatically rolls back if health checks fail.
2. **TLS Grade Audit**: Inspect your live endpoint's certificate chain and cipher suite using `openssl s_client -connect api.yourdomain.com:443 -servername api.yourdomain.com </dev/null 2>/dev/null | openssl x509 -noout -issuer -dates` and verify TLS 1.3 is negotiated with a valid 90-day Let's Encrypt certificate.

### Milestone 10 (Part 1) Acceptance Checklist

- [ ] Linux VPS hardened: non-root SSH key-only login, `ufw` default-deny allowing only ports `22`, `80`, and `443`.
- [ ] Managed PostgreSQL 17 reachable only from the VPS IP using a least-privilege app role and `sslmode=verify-full`.
- [ ] Private AWS S3 or Cloudflare R2 bucket has Block Public Access enabled and a bucket-scoped least-privilege IAM policy.
- [ ] `A` and `CAA` DNS records resolve cleanly, and Caddy serves `https://api.yourdomain.com` with automatic Let's Encrypt HTTPS.
- [ ] Secrets live strictly in `/etc/docuflow/prod.env` (`chmod 600`), never committed to Git.
- [ ] External `curl https://api.yourdomain.com/health/ready` returns `200 OK` over HTTP/2 + TLS 1.3, and a full authenticated PDF upload -> ingest -> search -> signed download succeeds end-to-end.

---

::::exercise{id="ex-m11-public-readiness" type="your-turn" title="Before routing public traffic, design one release check that distinguishes process liveness from dependency readiness and prevents a half-migrated instance from receiving writes."}
**Your task.** Liveness should not flap because PostgreSQL is briefly unavailable. Readiness should reflect required dependencies and schema compatibility.

**Constraints.** Use only concepts introduced in this lesson. Keep the example isolated and state the assumption behind your answer.

**Acceptance criteria.** Your response includes a reproducible check, the expected result, and one limitation of the chosen approach.

:::hint{title="Start with the invariant"}
Write down which state or behavior must remain true when the request is repeated or a dependency fails.
:::

:::hint{title="Choose one observable check"}
Turn the invariant into an assertion, query result, route status, or measured plan that another learner can reproduce.
:::

:::solution
Keep liveness tied to the process event loop and local ability to serve, so a transient database outage does not trigger restart loops. Make readiness check PostgreSQL and the required schema version; it should return a non-success status until both pass. Before shifting traffic, deploy one instance, run the readiness probe and a read-only request, then confirm the instance becomes ready only after migrations finish. The limitation is that a successful point-in-time check cannot guarantee the dependency stays healthy after traffic is routed.

**Trade-off.** The reference answer assumes the scale and failure model stated in the prompt. Different workloads can justify another design if the same invariant is verified.

**Verification.** Complete the task in the lesson’s existing lab or test file, run its stated command, and compare the observed result with the acceptance criteria.
:::
::::

## References and Further Reading

- [PostgreSQL Documentation: SSL Support & `sslmode=verify-full`](https://www.postgresql.org/docs/current/libpq-ssl.html)
- [AWS S3 Security Best Practices](https://docs.aws.amazon.com/AmazonS3/latest/userguide/security-best-practices.html)
- [Caddy Server: Automatic HTTPS Documentation](https://caddyserver.com/docs/automatic-https)
- [Ubuntu Server Guide: UFW Firewall](https://ubuntu.com/server/docs/firewalls)
