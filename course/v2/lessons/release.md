## Decide what counts as a release

Continuous integration (CI) runs tests against a clean checkout. Continuous delivery makes a tested artifact available for an operator to promote. Continuous deployment would also promote it automatically. Our workflow packages the image for manual promotion. A successful build gives no evidence that a remote browser can reach the service.

## Prepare an actual host

Use a Linux VM you control with Docker Engine, a DNS name, a private managed PostgreSQL database reachable from that VM and a private S3 bucket. Use a restricted VM role with read and write access to its bucket or a securely injected equivalent. Configure database TLS with a trusted CA and hostname verification. Restrict database access to the app network. Redis is optional. These resources may cost money. Keep this a synthetic-data staging exercise until the security and recovery checks pass.

Point the DNS A record to the host's public IPv4 address. Only add AAAA if IPv6 also routes there. Permit inbound 80 and 443, restrict SSH to administrative sources and expose no database or Docker ports. Install Caddy as a system service on the host. A reverse proxy accepts external HTTPS, obtains a certificate and forwards the request to a loopback port.

## Promote the tested artifact

Add the workflow from the panel to your own project. The reference branch is curriculum-v2. Adjust its branch condition if your release branch differs. Review the Actions run and download its docuflow artifact for the exact commit. Unzip it locally. Substitute your SSH destination for `user@host`.

```bash
scp docuflow.tar.gz user@host:~/
ssh user@host
docker load -i docuflow.tar.gz
docker tag docuflow:latest docuflow:release1
```

Expect a loaded image. On the VM use a protected file `/etc/docuflow.env` readable only by the deployment operator. Store one NAME=value per line for DATABASE_URL, BUCKET, AWS_REGION and optional REDIS_URL. Use a private bucket with public access blocked. Omit S3_ENDPOINT for AWS. Keep emulator credentials off this machine. Ensure the container can obtain credentials from the configured role. Test connectivity before migration. Take the backup described in the next lesson before changing an existing database.

```bash
docker run --rm --env-file /etc/docuflow.env docuflow:release1 node migrate.mjs
docker run -d --restart unless-stopped --name flow1 --env-file /etc/docuflow.env -p 127.0.0.1:3300:3000 docuflow:release1
curl -fsS http://127.0.0.1:3300/health/ready
```

Expect ready. For the first writer use the same invite.mjs procedure as the membership lesson inside a one-off container with the production environment file. Supply INITIAL_PASSWORD through a temporary protected secret and remove it after provisioning. Avoid putting values in shell history.

## Expose and validate

On a dedicated host place this configuration in `/etc/caddy/Caddyfile` using your real domain. Preserve other sites if sharing the host.

```caddy
api.example.com {
  respond /health/ready 404
  reverse_proxy 127.0.0.1:3300
}
```

On the host run `sudo caddy validate --config /etc/caddy/Caddyfile` then `sudo systemctl reload caddy`. From a different network run `curl -i https://api.example.com/health` with the real name. Expect 200 over a valid certificate. A certificate failure calls for checking DNS, time, port reachability and Caddy logs. A 502 suggests the upstream listener is unreachable.

Check anonymous denial, sign in, create synthetic metadata, upload text, wait for INDEXED, search, download and compare bytes. Verify a second tenant cannot access it. Record the commit, hostname and time. Which step proves public reachability? The external HTTPS request. These commands are an operator procedure and require your own infrastructure.
