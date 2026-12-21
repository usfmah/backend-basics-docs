## Prerequisites and Learning Objectives

This lesson builds directly on [Linux Server Operations, Processes, Signals, Systemd, and Ports](/lesson/linux-processes-signals-networking) and [Memory, Persistence, and How File Systems Work](/lesson/memory-persistence-filesystems).

In Lesson 84, we saw how a Linux kernel isolates processes using PIDs, file descriptors, users, and `systemd` resource limits. Containers are not magic mini-virtual machines; they are **normal Linux processes** wrapped in two kernel primitives—**namespaces** and **cgroups**—packaged together with their filesystem dependencies as an **OCI image**.

By the end of this lesson, you will be able to:

- Explain how containers differ architecturally from Virtual Machines (VMs) using **Linux namespaces** (`pid`, `net`, `mnt`, `uts`, `ipc`, `user`) and **control groups (cgroups v2)**.
- Trace how **OCI images** use stacked read-only filesystem layers and a copy-on-write **OverlayFS** upper layer.
- Design a **Dockerfile** ordered for optimal layer-cache reuse so source edits never re-download `node_modules`.
- Build a **multi-stage Dockerfile** that compiles TypeScript in a build stage and copies only compiled artifacts and production dependencies into a slim, **non-root** runtime image.
- Prevent secret leaks and bloated build contexts using `.dockerignore`.
- Architect multi-service stacks with **Docker Compose** using isolated internal bridge networks, embedded DNS service discovery, named volumes, and `depends_on: condition: service_healthy`.

---

## The Engineering Problem: "It Works on My Machine" and Dependency Drift

Suppose your team develops DocuFlow locally on macOS with Node.js `24.4.0`, your CI server runs Ubuntu 24.04 with Node.js `22.12.0`, and your production VM runs Debian 12 with an older native `libc` library and missing PDF system fonts. Even if the exact same Git commit is deployed everywhere, subtle runtime drift breaks production:

- Native C++ add-ons compiled against one glibc version fail to load on another.
- Global packages installed months ago on one engineer's laptop silently mask missing `package.json` dependencies.
- Running two apps on one server that require different Node.js or PostgreSQL client versions creates irreconcilable host conflicts.

Virtual machines solved environment isolation by emulating entire hardware stacks and booting a full guest OS kernel per app—at the cost of gigabytes of RAM, tens of seconds of boot time, and heavy image sizes. Containers achieve **reproducible filesystem and process isolation** at native process speed by sharing the host Linux kernel directly.

---

## How Containers Actually Work: Namespaces + cgroups + OverlayFS

A Docker container is simply a standard Linux process running on the host kernel with three kernel features enabled:

```mermaid
flowchart TD
    subgraph VM["Virtual Machine Architecture"]
        VAPP1["App A + Bins/Libs"] --> GOS1["Full Guest OS Kernel"]
        VAPP2["App B + Bins/Libs"] --> GOS2["Full Guest OS Kernel"]
        GOS1 --> HYP["Hypervisor (KVM / Xen)"]
        GOS2 --> HYP
        HYP --> HOS1["Host OS Kernel + Hardware"]
    end

    subgraph CONT["Linux Container Architecture"]
        CAPP1["DocuFlow Process (PID Namespace + cgroup)"] --> ENG["Container Runtime (containerd / runc)"]
        CAPP2["Postgres Process (PID Namespace + cgroup)"] --> ENG
        ENG --> HOS2["Shared Host Linux Kernel (Namespaces + cgroups + OverlayFS)"]
    end
```

### 1. Namespaces: Controlling What a Process Can *See*

Linux namespaces partition global kernel resources so each container gets its own private view:

| Namespace | What It Isolates | Practical Effect Inside DocuFlow Container |
| :--- | :--- | :--- |
| **`pid`** | Process ID tree | `node dist/main.js` sees itself as **PID 1** (and cannot see or signal host processes); on the host, it is just normal PID `48219`. |
| **`net`** | Network interfaces, routing tables, IP addresses, ports | Container gets its own virtual Ethernet (`eth0`, e.g., `172.20.0.5`) and loopback `127.0.0.1`; two containers can both bind port `3000` without conflict. |
| **`mnt`** | Filesystem mount points | Container sees its own `/` root directory (`node:24-bookworm-slim` filesystem) rather than the host's `/`. |
| **`uts`** | Hostname and domain name | Container has its own hostname (`docuflow-api`). |
| **`ipc`** | Shared memory and POSIX message queues | Prevents processes in different containers from reading each other's shared memory segments. |
| **`user`** | UID/GID mappings | Maps container UIDs to unprivileged host UIDs (used by rootless Docker / Podman). |

### 2. Control Groups (cgroups v2): Controlling What a Process Can *Use*

Namespaces hide other processes, but without limits one runaway container could consume 100% of host RAM and crash PostgreSQL. **cgroups** enforce hard resource quotas at the kernel scheduler and memory allocator levels:

- **Memory limit** (`--memory=512m` or Compose `deploy.resources.limits.memory`): If the container exceeds 512 MB, the kernel OOM-killer terminates only the container's process (exit code **`137`** = `128 + 9 (SIGKILL)`).
- **CPU quota** (`--cpus=1.0`): Caps how many CPU microseconds per period the container's threads may consume.
- **PIDs limit** (`--pids-limit=256`): Stops fork bombs from exhausting the host's process table.

### 3. Union Filesystems (OverlayFS) and Immutable Image Layers

An **OCI container image** is not one monolithic tarball. It is an ordered stack of **immutable, content-addressed read-only layers** identified by SHA-256 digests. Each `FROM`, `RUN`, `COPY`, or `ADD` instruction in a `Dockerfile` creates a new layer storing only the filesystem diff produced by that step.

When you start a container from an image, Docker mounts all image layers read-only (`lowerdir`) and places a single thin **writable copy-on-write layer** (`upperdir`) on top via Linux **OverlayFS**:

```mermaid
flowchart TD
    MERGED["Merged View Seen by Container (/app, /usr, /etc)"]
    UPPER["Writable Container Layer (ephemeral - discarded on docker rm)"]
    L4["Layer 4 (RO): COPY dist/ + migrations/ (2 MB)"]
    L3["Layer 3 (RO): COPY node_modules/ (45 MB)"]
    L2["Layer 2 (RO): Node.js 24 Binary Layer (90 MB)"]
    L1["Layer 1 (RO): Debian Bookworm Slim Base (75 MB)"]

    MERGED --> UPPER
    UPPER --> L4
    L4 --> L3
    L3 --> L2
    L2 --> L1
```

Two profound operational rules follow directly from OverlayFS:
1. **Container filesystems are ephemeral**: Anything written to `/tmp` or `/app/uploads` inside the writable upper layer vanishes forever when the container is replaced during a deploy. Persistent state (PostgreSQL data files, Caddy TLS certificates) **must** live in a **named volume** or external managed storage (S3/RDS).
2. **Shared layers save massive disk and network bandwidth**: If five containers share `node:24-bookworm-slim`, Linux stores and caches those 165 MB of base layers **once** on disk and shares their read-only memory pages across containers.

---

## Dockerfile Layer Caching and Multi-Stage Builds

Docker builds an image top-to-bottom. Before executing an instruction, the builder checks whether the parent layer and the instruction's inputs (command string and file checksums for `COPY`) match a cached layer. **The moment one layer changes, every subsequent layer in the Dockerfile is invalidated and rebuilt from scratch.**

### Anti-Pattern: Naive Single-Stage Dockerfile

Look at what goes wrong in a typical beginner Dockerfile:

```dockerfile
# BAD EXAMPLE — DO NOT USE IN PRODUCTION
FROM node:24
WORKDIR /app
COPY . .
RUN npm install
RUN npm run build
CMD ["npm", "start"]
```

Count the six production defects in those 6 lines:
1. **Cache busting on every edit**: `COPY . .` runs *before* `npm install`, so changing a single comment in `src/health.controller.ts` invalidates the cache and forces a full 45-second `npm install`!
2. **Non-deterministic installs**: `npm install` can mutate `package-lock.json` and pull unexpected patch versions, whereas `npm ci` installs exact locked versions cleanly.
3. **Bloated attack surface (`~1.1 GB`)**: `node:24` includes compilers (`gcc`, `python3`, `git`, `curl`) and all `devDependencies` (TypeScript, Vitest, ESLint, Supertest) that production never needs—and that expand CVE exposure.
4. **Running as `root`**: Without a `USER` directive, the Node.js process runs as UID `0` inside the container.
5. **Broken signal forwarding**: `CMD ["npm", "start"]` runs `npm` as PID 1, which often swallows or delays `SIGTERM` instead of delivering it cleanly to `node`.
6. **Secret leakage**: Without `.dockerignore`, `COPY . .` bakes local `.env` files, `.git` history, and test fixtures straight into image layers—and deleting a file in a later `RUN rm .env` layer **does not erase it** from the earlier read-only layer!

### Production Pattern: Multi-Stage, Cache-Ordered, Non-Root Dockerfile

A **multi-stage build** uses multiple `FROM` statements in a single `Dockerfile`. The `build` stage installs all dev dependencies and runs `tsc`, while the final runtime stage starts fresh from a minimal base image (`node:24-bookworm-slim`) and copies **only** the compiled JavaScript and pruned production `node_modules`:

```dockerfile
# Stage 1: Install dependencies and compile TypeScript
FROM node:24-bookworm-slim AS build
WORKDIR /app

# Copy lockfiles first so dependency layer stays cached across code edits
COPY package.json package-lock.json ./
RUN npm ci

# Now copy source and compile, then strip devDependencies
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# Stage 2: Minimal non-root production runtime
FROM node:24-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000
ENV BIND_HOST=0.0.0.0

# Copy only runtime artifacts with ownership assigned to unprivileged 'node' user
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json migrate.mjs openapi.json ./
COPY --chown=node:node migrations ./migrations

USER node
EXPOSE 3000

# Exec-form CMD launches node directly (no shell wrapper swallowing SIGTERM)
CMD ["node", "dist/main.js"]
```

Notice the engineering details:
- **Size reduction**: Typically drops from ~1,100 MB (`node:24` + devDependencies) down to **~240 MB** (`node:24-bookworm-slim` + pruned prod dependencies).
- **`--chown=node:node` + `USER node`**: The official `node` base image ships with a pre-created unprivileged user `node` (UID `1000`). Using `--chown` during `COPY` avoids an extra `RUN chown -R` layer that would duplicate every copied file in OverlayFS!
- **Exec form vs Shell form**: Always write `CMD ["node", "dist/main.js"]` (JSON array / exec form) rather than `CMD node dist/main.js` (shell form). Shell form launches `/bin/sh -c "node dist/main.js"` as PID 1, and `/bin/sh` does **not** forward `SIGTERM` to child processes!
- **Why `bookworm-slim` instead of `alpine`?** Debian `bookworm-slim` uses standard GNU `glibc` (matching virtually all prebuilt Node.js native binaries and PDF libraries) while staying small (~75 MB base). Alpine uses `musl libc`, which occasionally triggers subtle DNS resolution or native binary recompilation headaches.

### `.dockerignore` Hygiene

Before Docker builds an image, the CLI tars up the entire build context directory and sends it to the Docker daemon. A strict `.dockerignore` keeps builds fast and prevents leaking local secrets into image layers:

```text
node_modules
dist
.git
.github
.env
.env.*
coverage
*.log
*.tar.gz
docker-compose*.yml
compose*.yaml
Dockerfile*
README.md
```

---

## Container Networking and Docker Compose Mechanics

When you run `docker compose up`, Docker creates a dedicated **user-defined bridge network** for your project (for example, `docuflow_default`). Understanding how packets move inside this bridge network prevents the single most common Docker mistake (`ECONNREFUSED 127.0.0.1:5432`).

```mermaid
flowchart LR
    HOST["Host Browser / curl (127.0.0.1:3000)"] -->|"Published Port 127.0.0.1:3000:3000"| API["api container (172.22.0.4:3000)"]

    subgraph BRIDGE["Docker User-Defined Bridge Network (docuflow_internal)"]
        DNS["Docker Embedded DNS (127.0.0.11)"]
        API -.->|"DNS lookup: db -> 172.22.0.2"| DNS
        API -->|"postgres://...:5432"| DB["db container (postgres:17-alpine, 172.22.0.2:5432)"]
        API -->|"redis://cache:6379"| REDIS["cache container (redis:7-alpine, 172.22.0.3:6379)"]
        API -->|"http://s3:5000"| S3["s3 container (motoserver/moto, 172.22.0.5:5000)"]
    end

    DB --- VOL[("Named Volume: pgdata (persists across container recreates)")]
```

Four rules govern Docker Compose networking and lifecycle:

1. **`localhost` inside a container means THAT container—not the host, and not Postgres!** Inside the `api` container, `127.0.0.1:5432` points to `api`'s own network namespace (where nothing listens on 5432). To reach PostgreSQL, `api` connects to **`db:5432`**, resolved by Docker's embedded DNS server (`127.0.0.11`) to the `db` container's bridge IP.
2. **Only publish ports that must be reached from outside**: In production, PostgreSQL (`db`) and Redis (`cache`) need **no `ports:` section at all**. Other containers on the same Compose network still reach `db:5432` and `cache:6379` privately, while the host network and internet cannot touch them.
3. **Never rely on bare `depends_on`**: Writing `depends_on: [db]` only waits until the Postgres *container starts*—not until PostgreSQL finishes recovery and accepts SQL queries (which takes 1–3 seconds). Always pair a **`healthcheck`** on `db` (`pg_isready`) and `cache` (`redis-cli ping`) with `depends_on: { db: { condition: service_healthy } }`.
4. **Bind mounts vs Named Volumes**:
   - **Named volumes** (`pgdata:/var/lib/postgresql/data`) are managed by Docker under `/var/lib/docker/volumes/` with proper Linux filesystem permissions and performance. Use them for persistent database data.
   - **Bind mounts** (`./Caddyfile:/etc/caddy/Caddyfile:ro`) map a specific host path into the container. Add `:ro` (read-only) for config files so a compromised container cannot tamper with its own config.

---

## Executable Local Experiment: Inspecting Image Layers, Cache Reuse, and Non-Root Isolation

Let's verify multi-stage size reduction, layer-cache hits, and non-root container execution on a minimal self-contained Node.js app.

- **Directory**: `container-lab/`
- **Dependencies**: Docker Engine (or Docker Desktop / OrbStack / Colima) + Node.js 24 image

Create a temporary lab directory and write three tiny files:

```bash
mkdir -p container-lab/src && cd container-lab
```

**1. `package.json`**:

```json
{
  "name": "container-lab",
  "version": "1.0.0",
  "type": "module",
  "scripts": {
    "build": "mkdir -p dist && cp src/server.mjs dist/server.mjs"
  }
}
```

**2. `src/server.mjs`**:

```js
// src/server.mjs
import http from 'node:http';
import os from 'node:os';
import process from 'node:process';

const port = Number(process.env.PORT ?? 3000);
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      pid: process.pid,
      uid: process.getuid?.(),
      gid: process.getgid?.(),
      hostname: os.hostname(),
      nodeVersion: process.version,
    }),
  );
});

process.on('SIGTERM', () => {
  console.log('Received SIGTERM inside container, draining...');
  server.close(() => process.exit(0));
  server.closeIdleConnections();
});

server.listen(port, '0.0.0.0', () => {
  console.log(`Listening on 0.0.0.0:${port} as UID=${process.getuid?.()} PID=${process.pid}`);
});
```

**3. `Dockerfile`**:

```dockerfile
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json ./
COPY src ./src
RUN npm run build

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
USER node
EXPOSE 3000
CMD ["node", "dist/server.mjs"]
```

### Build, Inspect, and Verify

```bash
# Build the multi-stage image
docker build -t container-lab:1.0 .

# Inspect image size and layer history
docker images container-lab:1.0
docker history container-lab:1.0

# Run with memory & PID limits, init reaper, and loopback-only port binding
docker run -d --name lab-run \
  --init \
  --memory=128m \
  --cpus=0.5 \
  --pids-limit=64 \
  --read-only \
  -p 127.0.0.1:4085:3000 \
  container-lab:1.0

# Query the running container
curl -s http://127.0.0.1:4085/

# Verify graceful SIGTERM stop takes < 1 second (not 10s Docker timeout!)
time docker stop lab-run
docker logs lab-run
docker rm lab-run
```

Expected `curl` output:

```json
{"pid":7,"uid":1000,"gid":1000,"hostname":"a8f3d91c4e21","nodeVersion":"v24.x.x"}
```

Look closely at those fields:
- `"uid":1000` confirms the process is running as the unprivileged `node` user—not `root` (`uid: 0`).
- `"pid":7` (instead of `1`) confirms `--init` injected `tini` as PID 1 to reap zombie processes and forward `SIGTERM` cleanly.
- `--read-only` mounted the container's root filesystem completely read-only so no runtime code can tamper with `dist/server.mjs`.
- `time docker stop lab-run` finished in under `0.5s` (proving `SIGTERM` worked rather than waiting for Docker's 10-second `SIGKILL` timeout).

---

## Common Mistakes and Production Failure Scenarios

| Mistake | Symptom | Prevention |
| :--- | :--- | :--- |
| Using `:latest` tags (`FROM node:latest`, `image: postgres:latest`) | Builds silently break months later when a major version releases | Pin explicit major/distro tags (`node:24-bookworm-slim`, `postgres:17-alpine`) or immutable SHA-256 digests (`@sha256:...`) |
| Missing `.dockerignore` | `docker build` sends 500 MB of host `node_modules` and bakes `.env` secrets into image layers | Always maintain a strict `.dockerignore` excluding `.env*`, `.git`, `node_modules`, and `dist` |
| Publishing DB ports as `"5432:5432"` on a VPS | Docker bypasses UFW and exposes PostgreSQL directly to the public internet! | Omit `ports:` for internal services, or explicitly bind loopback `"127.0.0.1:56432:5432"` in local development |
| Putting secrets inside `ENV` or `ARG` in `Dockerfile` | Anyone running `docker history` or `docker inspect` can read the secret in plaintext | Pass secrets exclusively at runtime via environment files, orchestrator secret mounts, or KMS |
| Using `CMD npm start` | Every `docker stop` stalls for 10 full seconds before `SIGKILL` aborts active requests | Use exec form `CMD ["node", "dist/main.js"]` plus `--init` (`init: true` in Compose) |

---

## Exercises and Knowledge Checks

1. **Layer Cache Benchmark**: Add a comment line to `src/server.mjs` inside `container-lab/` and re-run `docker build -t container-lab:1.1 .`. Inspect the BuildKit output and identify which steps reported `CACHED` versus re-executing.
2. **OOM Exit Code Verification**: Run a one-off container with `--memory=64m` that allocates a 100 MB `Buffer` (`docker run --memory=64m node:24-bookworm-slim node -e "Buffer.alloc(100 * 1024 * 1024).fill(1)"`). Run `echo $?` immediately afterward. Confirm the exit code is `137` (`128 + 9`) and explain why.
3. **Read-Only Root Verification**: While `lab-run` is running with `--read-only`, run `docker exec lab-run sh -c "touch /app/hacked"`. Verify the kernel rejects it with `Read-only file system`.
4. **Network Isolation Design**: In a three-container Compose stack (`caddy`, `api`, `db`), which container(s) should publish host ports `80` and `443`, and why should `api` and `db` publish **zero** host ports in production?

---

::::exercise{id="ex-m11-container-layer" type="predict-output" title="Predict the image effect of copying package manifests and installing dependencies before copying frequently edited source. Explain what invalidates the dependency layer."}
**Your task.** Docker reuses a layer when its instruction and inputs remain unchanged.

**Constraints.** Use only concepts introduced in this lesson. Keep the example isolated and state the assumption behind your answer.

**Acceptance criteria.** Your response includes a reproducible check, the expected result, and one limitation of the chosen approach.

:::hint{title="Start with the invariant"}
Write down which state or behavior must remain true when the request is repeated or a dependency fails.
:::

:::hint{title="Choose one observable check"}
Turn the invariant into an assertion, query result, route status, or measured plan that another learner can reproduce.
:::

:::solution
Copy the package manifest and lockfile before application source. A source-only change can reuse the installed dependency layer, while a manifest or lockfile change invalidates it. Build twice and compare the dependency step. A mutable base tag or changed build arguments can still invalidate other layers.

**Trade-off.** The reference answer assumes the scale and failure model stated in the prompt. Different workloads can justify another design if the same invariant is verified.

**Verification.** Complete the task in the lesson’s existing lab or test file, run its stated command, and compare the observed result with the acceptance criteria.
:::
::::

::::exercise{id="ex-m11-compose-ports" type="design-challenge" title="Choose which production ports to publish"}
**Your task.** A deployment contains Caddy, the API, and PostgreSQL. Decide which host ports each service publishes and explain how the API reaches PostgreSQL.

**Constraints.** Only public HTTP and HTTPS traffic should enter from the internet. Keep database access available to the API.

**Acceptance criteria.** Identify the public service, the private service network, and one check that confirms the database port is not publicly reachable.

:::hint{title="Separate public and service networks"}
Publish host ports only on the edge proxy. Containers on one private network can still reach each other by service name.
:::

:::hint{title="Check from outside the host"}
Inspect published port mappings and attempt a connection to the database port from another machine.
:::

:::solution
Publish ports 80 and 443 on Caddy. Put Caddy and the API on an application network, then put the API and PostgreSQL on a private data network. Publish no host port for either the API or database. The API connects to the PostgreSQL service name and container port 5432. Inspect docker compose port output and confirm an external connection to the host’s database port fails.

**Trade-off.** Host-local administration needs a controlled tunnel or private network path. Publishing the port for convenience would widen the reachable surface.
:::
::::

## References and Further Reading

- [Docker Documentation: Multi-Stage Builds](https://docs.docker.com/build/building/multi-stage/)
- [Docker Documentation: Compose Networking](https://docs.docker.com/compose/how-tos/networking/)
- [Linux `namespaces(7)` Manual Page](https://man7.org/linux/man-pages/man7/namespaces.7.html)
- [Linux `cgroups(7)` Manual Page](https://man7.org/linux/man-pages/man7/cgroups.7.html)
- [OCI Image Format Specification](https://github.com/opencontainers/image-spec)
