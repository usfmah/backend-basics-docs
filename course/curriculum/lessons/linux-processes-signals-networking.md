## Prerequisites and Learning Objectives

This lesson opens **Module 11 — Production Engineering**. It builds directly on [Processes, Threads, and CPU-Bound vs I/O-Bound Work](/lesson/processes-threads-io), [IP Addresses, Ports, Sockets, and DNS Resolution](/lesson/networking-ip-sockets-dns), [Health Checks, Graceful Shutdown, and SLOs](/lesson/health-checks-shutdown-slos), and [DocuFlow Scaling Lab: Load Testing, Profiling, and Bottleneck Diagnosis](/lesson/docuflow-load-testing-bottlenecks).

When you run `npm run start` on your laptop, you are shielded from the operating system: you press `Ctrl+C` to stop the server, you are logged in as your own user, and only one client hits `127.0.0.1:3000`. In production, your Node.js process runs unattended on a Linux server for months, handles thousands of concurrent TCP sockets, receives kernel signals during deployments, and survives crashes only if a supervisor restarts it safely.

By the end of this lesson, you will be able to:

- Explain the Linux process hierarchy (**PID**, **PPID**, **process groups**), how **orphan** and **zombie** processes form, and why **PID 1** must reap orphaned children.
- Distinguish POSIX signals (`SIGTERM`, `SIGINT`, `SIGHUP`, `SIGKILL`, `SIGQUIT`) and trace what the Linux kernel does when each signal arrives.
- Explain **file descriptors**, why every TCP connection and open file consumes one, and how `ulimit -n` causes `EMFILE` socket exhaustion under load.
- Inspect live processes, listening ports, open file descriptors, and service logs using `ps`, `ss`, `lsof`, and `journalctl`.
- Harden a Linux host with a **least-privilege service user** and a stateful host firewall (`ufw` / `nftables`).
- Write a production **systemd** unit file with graceful shutdown timeouts, restart backoff, memory limits, and filesystem sandboxing.
- Run a local Node.js lab demonstrating signal handling, graceful socket draining, and live `/proc/self/fd` file-descriptor inspection.

---

## The Engineering Problem: Why "Just Running `node dist/main.js` in SSH" Fails in Production

Imagine deploying DocuFlow to a brand-new Linux virtual machine by opening an SSH terminal and running:

```bash
node dist/main.js &
```

Within 24 hours, five distinct operational failures will take your service offline:

1. **Terminal hangup kills the server**: The moment your SSH session disconnects, the kernel sends `SIGHUP` (hangup) to the shell's process group, terminating `node` immediately.
2. **Uncaught crash means permanent downtime**: If an unexpected native module fault or out-of-memory error crashes the process at 3:00 AM, nothing restarts it.
3. **File descriptor exhaustion (`EMFILE`)**: Under a traffic spike, default soft limits (`ulimit -n 1024`) run out of file descriptors. New clients fail with `EMFILE: too many open files`, and even opening a log file or DNS socket fails.
4. **Root compromise blast radius**: Running as `root` (UID 0) so the server can bind port `443` means a single path-traversal or command-injection bug gives an attacker full control over `/etc/shadow`, SSH keys, and database backups.
5. **Unreaped children and abrupt shutdown**: If the server spawns helper processes (such as a PDF tool or backup child) without reaping them, the process table fills with **zombie** entries; if an orchestrator kills the process with `SIGKILL` instead of waiting for `SIGTERM` cleanup, in-flight uploads and database transactions abort mid-flight.

Production Linux operations eliminate all five failure modes through disciplined process supervision, signal semantics, resource accounting, and least-privilege isolation.

---

## The Linux Process Model: PIDs, Process Trees, Orphans, and Zombies

Every running program on Linux is a **process** tracked in the kernel's process table with a unique integer **PID** (Process ID) and a **PPID** (Parent Process ID). Processes form a strict tree rooted at **PID 1** (on modern Linux distributions, `systemd`).

New processes are created via `fork()` / `clone()` (duplicating the parent) followed by `execve()` (replacing the child's memory image with a new executable). When a child process finishes running via `exit(code)`, the kernel frees its memory pages and closes its file descriptors, **but it does not immediately delete the child's entry from the process table**. Why? Because the parent process might call `waitpid()` later to inspect the child's exit code and CPU usage statistics.

```mermaid
flowchart TD
    PID1["PID 1 (systemd init)"] --> SSH["PID 812 (sshd)"]
    PID1 --> SVC["PID 1420 (node dist/main.js)"]
    SVC -->|"fork + exec"| CHILD1["PID 1495 (pdf helper running)"]
    SVC -->|"child exits, parent ignores waitpid"| ZOMBIE["PID 1502 (defunct ZOMBIE entry)"]
    ORPHAN_PARENT["PID 1600 (short-lived parent exits)"] -.->|"kernel reparents child to PID 1"| PID1
    PID1 -->|"reaps via waitpid"| ORPHAN["PID 1601 (adopted orphan process)"]
```

This lifecycle produces two important edge cases:

- **Zombie process (`Z` / `<defunct>`)**: A child process that has already terminated, yet its parent is still alive and has not called `waitpid()` to collect its exit status. A zombie consumes **zero RAM and zero CPU**, but it still occupies a slot in the kernel's finite PID table (`/proc/sys/kernel/pid_max`). You **cannot** kill a zombie with `kill -9` because it is already dead—you must either fix the parent to reap it or terminate the parent (which causes PID 1 to adopt and reap the zombie).
- **Orphan process**: A child process whose parent terminated before the child finished. The Linux kernel immediately reparents orphans to **PID 1** (or the nearest subreaper). A real init system like `systemd` runs a dedicated reaping loop that calls `waitpid()` on every adopted child as soon as it exits.

> **Why this matters for containers (preview of Lesson 85):** Inside a Docker container, your application often runs as **PID 1**. Unlike `systemd`, the Node.js runtime does not automatically reap arbitrary orphaned grandchildren and does not register default termination handlers for `SIGTERM` when running as PID 1. Understanding PID 1 semantics now explains why container init shims (`docker run --init` / `tini`) exist.

---

## POSIX Signals: How the Kernel Talks to Your Backend

A **signal** is an asynchronous software interrupt delivered by the Linux kernel to a process (or an entire process group). Signals are how operators, `systemd`, container runtimes, and the kernel itself instruct your backend to shut down, reload configuration, or stop immediately.

| Signal | Number (Linux x86_64) | Can Be Caught / Ignored? | Default Action | Production Role |
| :--- | :--- | :--- | :--- | :--- |
| `SIGHUP` | `1` | Yes | Terminate | Sent when controlling terminal closes; daemons like Nginx/Caddy trap it to reload config without dropping sockets |
| `SIGINT` | `2` | Yes | Terminate | Sent by interactive keyboard interrupt (`Ctrl+C`) |
| `SIGQUIT` | `3` | Yes | Terminate + Core dump | Interactive `Ctrl+\`; diagnostic dump |
| `SIGKILL` | `9` | **No (kernel enforces)** | Immediate termination | Last-resort kill when a process ignores `SIGTERM` past its grace timeout; no `finally` blocks or socket closes run |
| `SIGTERM` | `15` | Yes | Terminate | Standard polite shutdown request sent by `systemd stop`, `docker stop`, and Kubernetes pod eviction |
| `SIGPIPE` | `13` | Yes | Terminate | Writing to a closed pipe or socket; Node.js ignores `SIGPIPE` internally and surfaces `EPIPE` errors instead |

### What Actually Happens During Graceful Shutdown

When an operator runs `systemctl stop docuflow` (or triggers a rolling deployment):

1. `systemd` sends **`SIGTERM`** (`15`) to the main DocuFlow process.
2. Node.js invokes the registered `process.on('SIGTERM', ...)` listener.
3. DocuFlow flips its readiness state to `draining` (so `/health/ready` returns `503` and the reverse proxy stops routing new requests to this instance), stops accepting new TCP connections (`server.close()`), waits for in-flight HTTP requests and active background jobs to finish, closes PostgreSQL and Redis pools, and exits cleanly with status code **`0`**.
4. `systemd` waits up to `TimeoutStopSec` (for example, `30s`). If the process still has not exited after `30s`, `systemd` escalates to **`SIGKILL`** (`9`), forcibly reclaiming the process without cleanup.

Never trap `SIGTERM` and forget to close idle HTTP keep-alive sockets or active timers (`setInterval`), or your server will hang for the entire `TimeoutStopSec` window on every single deploy before getting `SIGKILL`ed!

---

## File Descriptors and Socket Exhaustion (`ulimit -n`)

In Unix and Linux, **"everything is a file"**. When a process opens a regular file on disk, creates a TCP listening socket, accepts a client TCP connection, opens a pipe, or creates an `epoll` event-loop instance (which `libuv` inside Node.js relies on), the kernel returns a small non-negative integer called a **file descriptor (FD)**.

Every process starts with three standard file descriptors:

- `0` (`stdin`): standard input
- `1` (`stdout`): standard output (where DocuFlow writes JSON logs)
- `2` (`stderr`): standard error

Every subsequent resource increments from `3` upward. Suppose DocuFlow handles 800 concurrent HTTP requests (including 300 long-lived SSE streams), holds 20 PostgreSQL pool connections, 4 Redis connections, 10 S3 keep-alive sockets, plus internal `libuv` pipes and open files. That single Node.js process needs **over 850 open file descriptors simultaneously**—dangerously close to Linux's historical default soft limit of **`1024`**!

```mermaid
flowchart LR
    PROC["Node.js Process (PID 1420)"] --> FDTABLE["Kernel Per-Process FD Table (limit: ulimit -n)"]
    FDTABLE --> FD0["FD 0, 1, 2 (stdin / stdout / stderr)"]
    FDTABLE --> FD3["FD 3 (epoll instance for libuv)"]
    FDTABLE --> FD4["FD 4 (TCP Listen Socket 0.0.0.0:3000)"]
    FDTABLE --> FD5["FD 5..24 (PostgreSQL + Redis Pool Sockets)"]
    FDTABLE --> FD25["FD 25..950 (Client HTTP & SSE Sockets)"]
    FDTABLE -.->|"FD count reaches soft limit"| ERR["accept() / open() returns -1 (EMFILE)"]
```

Linux enforces file descriptor limits at two scopes:

1. **Per-process limits** (`RLIMIT_NOFILE`): Checked via `ulimit -Sn` (soft limit, which the process itself can raise up to the hard limit) and `ulimit -Hn` (hard limit, configurable by `root` or `LimitNOFILE=65536` in `systemd`).
2. **System-wide kernel limit**: `/proc/sys/fs/file-max` (typically hundreds of thousands or millions on modern kernels).

If your backend leaks sockets (for example, opening HTTP connections without consuming response bodies or creating a new `pg.Pool` per request) or keeps `LimitNOFILE=1024` under high concurrency, the kernel rejects new `accept()` calls with **`EMFILE`**. In production, set `LimitNOFILE=65536` on both your reverse proxy and your backend service unit.

---

## Essential Linux Diagnostic Commands

When an incident happens on a live Linux host, you need four sharp diagnostic tools in muscle memory:

### 1. Inspecting Processes and Resource Usage (`ps`)

```bash
# View process tree, PID, PPID, user, state, CPU, and RSS memory
ps -eo pid,ppid,user,stat,pcpu,pmem,rss,cmd --forest | grep -E "PID|node|caddy|postgres"
```

Key `STAT` codes: `S` (interruptible sleep—normal for an idle I/O event loop), `R` (running on CPU), `D` (uninterruptible disk I/O sleep), `Z` (zombie).

### 2. Inspecting Listening Ports and TCP Socket States (`ss`)

`ss` (Socket Statistics) replaces legacy `netstat` and reads directly from kernel netlink sockets, making it fast even with 100,000 open connections:

```bash
# List all listening TCP/UDP sockets with numeric ports and owning processes
sudo ss -tulnp

# Count active TCP connections grouped by state (ESTABLISHED, TIME-WAIT, CLOSE-WAIT)
ss -tan | awk 'NR>1 {states[$1]++} END {for (s in states) print s, states[s]}'
```

Watch specifically for **`CLOSE-WAIT`** sockets accumulating over time: `CLOSE-WAIT` means the remote peer already closed its end of the TCP connection, yet *your* application has not called `socket.close()`—the classic signature of an application socket leak.

### 3. Inspecting Open File Descriptors (`lsof` and `/proc`)

```bash
# Inspect every open file and socket held by PID 1420
sudo lsof -p 1420

# Fast, zero-overhead count of open FDs using Linux procfs
ls -1 /proc/1420/fd | wc -l

# Inspect exact resource limits of a running process
cat /proc/1420/limits | grep "Max open files"
```

### 4. Reading Service Logs (`journalctl`)

Services managed by `systemd` automatically capture `stdout` and `stderr` into the structured systemd journal (with automatic log rotation so logs never fill the root disk):

```bash
# Follow live logs for the docuflow service
sudo journalctl -u docuflow.service -f

# Show errors from the last 30 minutes without wrapping lines
sudo journalctl -u docuflow.service --since "30 minutes ago" --no-pager
```

---

## Host Security: Least-Privilege Service Users and Firewalls

Before placing any service on a public Linux server, enforce two foundational host boundaries:

### 1. Dedicated Non-Login System User

Never run DocuFlow as `root` or as your personal `ubuntu`/`admin` SSH account. Create a dedicated system user with no interactive login shell and no home directory privileges:

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin docuflow
sudo mkdir -p /opt/docuflow
sudo chown -R docuflow:docuflow /opt/docuflow
```

Because `docuflow` is an unprivileged user (UID < 1000, not UID 0):
- It cannot bind privileged ports `< 1024` (nor does it need to—DocuFlow listens on `127.0.0.1:3000`, while Caddy or Nginx handles `80`/`443`).
- It cannot read `/etc/shadow`, modify system binaries, or access other services' secret files (which should be `chmod 600` owned by their respective service user or `root`).

### 2. Default-Deny Host Firewall (`ufw` / `nftables`)

Every Linux kernel includes **Netfilter** (`nftables` in modern kernels). **UFW** (Uncomplicated Firewall) provides a clean, auditable interface over `nftables`. The rule for a production web host is **default-deny inbound, allow outbound**:

```bash
# Default policies: drop unsolicited inbound packets, allow outbound calls (S3, Managed PG, ACME)
sudo ufw default deny incoming
sudo ufw default allow outgoing

# Allow SSH (rate-limited to slow brute-force scans) BEFORE enabling UFW!
sudo ufw limit 22/tcp comment 'SSH rate-limited'

# Allow public HTTP (for ACME challenges + HTTPS redirect) and HTTPS
sudo ufw allow 80/tcp comment 'HTTP'
sudo ufw allow 443/tcp comment 'HTTPS'

# Enable firewall and verify active rules
sudo ufw enable
sudo ufw status verbose
```

Notice what is **not** allowed: port `3000` (DocuFlow), port `5432` (PostgreSQL), and port `6379` (Redis). Even if someone misconfigures a service to bind `0.0.0.0:3000`, the host firewall drops external packets at the kernel network stack before they reach the application.

> **Docker & UFW Warning:** By default, Docker inserts its own `iptables`/`nftables` forwarding rules that **bypass** UFW when you publish ports with `-p 3000:3000`! Always bind internal container ports explicitly to loopback (`127.0.0.1:3000:3000`) or keep internal services unexposed on a private Docker bridge network—a rule we enforce in [Containers, Docker Layers, Multi-Stage Builds, and Container Networking](/lesson/containers-docker-multistage).

---

## Supervising Services with `systemd`

When you deploy a Node.js backend directly on a Linux VM (or supervise Docker Compose itself on boot), **`systemd`** is the process supervisor built into virtually every modern Linux distribution (Ubuntu, Debian, RHEL, Amazon Linux).

Below is a hardened `systemd` unit file at `/etc/systemd/system/docuflow.service`:

**Build `linux-processes-signals-networking-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 2 · Description=DocuFlow Backend API and Worker.** Add this immediately after the preceding part in `linux-processes-signals-networking-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```text part=guided-linux-processes-signals-networking-0227
[Unit]
Description=DocuFlow Backend API and Worker
Documentation=https://docuflow.internal/runbooks/service
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=docuflow
Group=docuflow
WorkingDirectory=/opt/docuflow
EnvironmentFile=/etc/docuflow/docuflow.env
ExecStart=/usr/bin/node /opt/docuflow/dist/main.js

# Graceful shutdown: send SIGTERM, wait up to 30s before escalating to SIGKILL
KillMode=mixed
KillSignal=SIGTERM
TimeoutStopSec=30

# Automatic crash recovery with rate-limiting to avoid tight crash loops
Restart=on-failure
RestartSec=3s
StartLimitIntervalSec=60s
StartLimitBurst=5

# Resource limits: prevent FD exhaustion and OOM killing the whole host
LimitNOFILE=65536
MemoryHigh=768M
MemoryMax=1G

```

**Check this part.** Description=DocuFlow Backend API and Worker Documentation=https://docuflow.internal/runbooks/service Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-linux-processes-signals-networking-0227-practice-1" type="testing-challenge" title="Verify the failure boundary in linux-processes-signals-networking-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `linux-processes-signals-networking-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 2 · Kernel-level filesystem & privilege hardening.** Add this immediately after the preceding part in `linux-processes-signals-networking-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```text part=guided-linux-processes-signals-networking-0227
# Kernel-level filesystem & privilege hardening
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/tmp/docuflow

# Route stdout/stderr directly to systemd journal
StandardOutput=journal
StandardError=journal
SyslogIdentifier=docuflow

[Install]
WantedBy=multi-user.target
```

**Check this part.** Kernel-level filesystem & privilege hardening ReadWritePaths=/var/tmp/docuflow Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-linux-processes-signals-networking-0227" file="linux-processes-signals-networking-lab.mjs" title="Complete linux-processes-signals-networking-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```text
[Unit]
Description=DocuFlow Backend API and Worker
Documentation=https://docuflow.internal/runbooks/service
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=docuflow
Group=docuflow
WorkingDirectory=/opt/docuflow
EnvironmentFile=/etc/docuflow/docuflow.env
ExecStart=/usr/bin/node /opt/docuflow/dist/main.js

# Graceful shutdown: send SIGTERM, wait up to 30s before escalating to SIGKILL
KillMode=mixed
KillSignal=SIGTERM
TimeoutStopSec=30

# Automatic crash recovery with rate-limiting to avoid tight crash loops
Restart=on-failure
RestartSec=3s
StartLimitIntervalSec=60s
StartLimitBurst=5

# Resource limits: prevent FD exhaustion and OOM killing the whole host
LimitNOFILE=65536
MemoryHigh=768M
MemoryMax=1G

# Kernel-level filesystem & privilege hardening
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/tmp/docuflow

# Route stdout/stderr directly to systemd journal
StandardOutput=journal
StandardError=journal
SyslogIdentifier=docuflow

[Install]
WantedBy=multi-user.target
```
::::
Let's examine the most important directives:

- **`After=network-online.target`**: Waits until host networking interfaces are actually configured before starting DocuFlow (otherwise early DNS lookups for Managed PostgreSQL fail on reboot).
- **`EnvironmentFile=/etc/docuflow/docuflow.env`**: Loads secrets from a root-owned `chmod 640` file outside the application code directory so secrets never appear in `ps aux` command-line arguments.
- **`KillMode=mixed` + `KillSignal=SIGTERM` + `TimeoutStopSec=30`**: Sends `SIGTERM` to the main Node.js PID so it can drain cleanly; if any stray child processes remain after 30 seconds, `systemd` cleans up the entire control group (`cgroup`) with `SIGKILL`.
- **`Restart=on-failure` + `StartLimitBurst=5`**: Automatically restarts the app on non-zero exits (crashes), while stopping after 5 failures in 60 seconds so a broken config doesn't burn 100% CPU spinning forever.
- **`MemoryHigh=768M` / `MemoryMax=1G`**: Uses Linux **cgroups** to throttle memory allocation above 768 MB and OOM-kill *only* DocuFlow at 1 GB—protecting SSH and PostgreSQL on the same host.
- **`NoNewPrivileges=true` + `ProtectSystem=strict`**: Mounts the entire OS root filesystem read-only for this process (except explicitly listed `ReadWritePaths`) and forbids gaining elevated privileges via `setuid` binaries.

Activating and managing the unit:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now docuflow.service
sudo systemctl status docuflow.service
```

---

## Executable Local Experiment: Signal Handling and Live File Descriptor Inspection

Let's prove how Linux PIDs, POSIX signals, and file descriptors behave in real time using pure Node.js 24 built-ins—no external packages required.

- **Filename**: `linux-signals-fd-lab.mjs`
- **Dependencies**: Node.js 24 built-ins only (`node:http`, `node:fs`, `node:process`)
- **Command**: `node linux-signals-fd-lab.mjs`

**Build `linux-processes-signals-networking-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 5 · linux-signals-fd-lab.mjs.** Add this immediately after the preceding part in `linux-processes-signals-networking-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-linux-processes-signals-networking-0301
// linux-signals-fd-lab.mjs
import http from 'node:http';
import fs from 'node:fs';
import process from 'node:process';

const PORT = Number(process.env.PORT ?? 4084);
let isShuttingDown = false;
let inFlightRequests = 0;

function countOpenFds() {
  // On Linux, /proc/self/fd lists every open file descriptor for this PID.
  if (fs.existsSync('/proc/self/fd')) {
    return fs.readdirSync('/proc/self/fd').length;
  }
  return null;
}

const server = http.createServer((req, res) => {
  if (req.url === '/health/ready') {
    if (isShuttingDown) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'draining', inFlightRequests }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ready', pid: process.pid, openFds: countOpenFds() }));
    return;
  }

```

**Check this part.** import http from 'node:http'; import fs from 'node:fs'; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-linux-processes-signals-networking-0301-practice-1" type="testing-challenge" title="Verify the failure boundary in linux-processes-signals-networking-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `linux-processes-signals-networking-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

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

**Part 2 of 5 · if (req.url === '/slow') {.** Add this immediately after the preceding part in `linux-processes-signals-networking-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-linux-processes-signals-networking-0301
  if (req.url === '/slow') {
    inFlightRequests += 1;
    console.log(
      JSON.stringify({
        event: 'request_start',
        path: '/slow',
        inFlightRequests,
        openFds: countOpenFds(),
      }),
    );

    const timer = setTimeout(() => {
      inFlightRequests -= 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, finishedDuringShutdown: isShuttingDown }));
    }, 3000);

    req.on('close', () => {
      if (!res.writableEnded) {
        clearTimeout(timer);
        inFlightRequests -= 1;
      }
    });
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not Found' }));
});

```

**Check this part.** if (req.url === '/slow') { const timer = setTimeout(() => { Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 5 · Prevent hung keep-alive connections from stalling shutdown indefinitely.** Add this immediately after the preceding part in `linux-processes-signals-networking-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-linux-processes-signals-networking-0301
// Prevent hung keep-alive connections from stalling shutdown indefinitely
server.keepAliveTimeout = 5000;
server.headersTimeout = 6000;

function initiateGracefulShutdown(signal) {
  if (isShuttingDown) {
    console.log(JSON.stringify({ event: 'signal_ignored_already_draining', signal }));
    return;
  }
  isShuttingDown = true;

  console.log(
    JSON.stringify({
      event: 'shutdown_started',
      signal,
      pid: process.pid,
      ppid: process.ppid,
      inFlightRequests,
      openFds: countOpenFds(),
    }),
  );

```

**Check this part.** Prevent hung keep-alive connections from stalling shutdown indefinitely server.keepAliveTimeout = 5000; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-linux-processes-signals-networking-0301-practice-2" type="testing-challenge" title="Verify the failure boundary in linux-processes-signals-networking-lab.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `linux-processes-signals-networking-lab.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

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

**Part 4 of 5 · Stop accepting new TCP connections and close idle keep-alive sockets.** Add this immediately after the preceding part in `linux-processes-signals-networking-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-linux-processes-signals-networking-0301
  // Stop accepting new TCP connections and close idle keep-alive sockets
  server.close((err) => {
    console.log(
      JSON.stringify({
        event: 'shutdown_complete',
        error: err ? err.message : null,
        openFds: countOpenFds(),
      }),
    );
    process.exit(err ? 1 : 0);
  });

  // Node.js 18.2+ closes idle keep-alive sockets immediately while preserving active requests
  server.closeIdleConnections();

  // Hard fallback timeout matching TimeoutStopSec safety margin
  setTimeout(() => {
    console.error(JSON.stringify({ event: 'shutdown_forced_timeout', inFlightRequests }));
    server.closeAllConnections();
    process.exit(1);
  }, 10000).unref();
}

process.on('SIGTERM', () => initiateGracefulShutdown('SIGTERM'));
process.on('SIGINT', () => initiateGracefulShutdown('SIGINT'));

```

**Check this part.** Stop accepting new TCP connections and close idle keep-alive sockets event: 'shutdown_complete', Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 5 of 5 · server.listen(PORT, '127.0.0.1', () => {.** Add this immediately after the preceding part in `linux-processes-signals-networking-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-linux-processes-signals-networking-0301
server.listen(PORT, '127.0.0.1', () => {
  console.log(
    JSON.stringify({
      event: 'server_started',
      pid: process.pid,
      ppid: process.ppid,
      address: `http://127.0.0.1:${PORT}`,
      openFds: countOpenFds(),
    }),
  );
});
```

**Check this part.** server.listen(PORT, '127.0.0.1', () => { address: `http://127.0.0.1:${PORT}`, Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-linux-processes-signals-networking-0301" file="linux-processes-signals-networking-lab.mjs" title="Complete linux-processes-signals-networking-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// linux-signals-fd-lab.mjs
import http from 'node:http';
import fs from 'node:fs';
import process from 'node:process';

const PORT = Number(process.env.PORT ?? 4084);
let isShuttingDown = false;
let inFlightRequests = 0;

function countOpenFds() {
  // On Linux, /proc/self/fd lists every open file descriptor for this PID.
  if (fs.existsSync('/proc/self/fd')) {
    return fs.readdirSync('/proc/self/fd').length;
  }
  return null;
}

const server = http.createServer((req, res) => {
  if (req.url === '/health/ready') {
    if (isShuttingDown) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'draining', inFlightRequests }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ready', pid: process.pid, openFds: countOpenFds() }));
    return;
  }

  if (req.url === '/slow') {
    inFlightRequests += 1;
    console.log(
      JSON.stringify({
        event: 'request_start',
        path: '/slow',
        inFlightRequests,
        openFds: countOpenFds(),
      }),
    );

    const timer = setTimeout(() => {
      inFlightRequests -= 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, finishedDuringShutdown: isShuttingDown }));
    }, 3000);

    req.on('close', () => {
      if (!res.writableEnded) {
        clearTimeout(timer);
        inFlightRequests -= 1;
      }
    });
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not Found' }));
});

// Prevent hung keep-alive connections from stalling shutdown indefinitely
server.keepAliveTimeout = 5000;
server.headersTimeout = 6000;

function initiateGracefulShutdown(signal) {
  if (isShuttingDown) {
    console.log(JSON.stringify({ event: 'signal_ignored_already_draining', signal }));
    return;
  }
  isShuttingDown = true;

  console.log(
    JSON.stringify({
      event: 'shutdown_started',
      signal,
      pid: process.pid,
      ppid: process.ppid,
      inFlightRequests,
      openFds: countOpenFds(),
    }),
  );

  // Stop accepting new TCP connections and close idle keep-alive sockets
  server.close((err) => {
    console.log(
      JSON.stringify({
        event: 'shutdown_complete',
        error: err ? err.message : null,
        openFds: countOpenFds(),
      }),
    );
    process.exit(err ? 1 : 0);
  });

  // Node.js 18.2+ closes idle keep-alive sockets immediately while preserving active requests
  server.closeIdleConnections();

  // Hard fallback timeout matching TimeoutStopSec safety margin
  setTimeout(() => {
    console.error(JSON.stringify({ event: 'shutdown_forced_timeout', inFlightRequests }));
    server.closeAllConnections();
    process.exit(1);
  }, 10000).unref();
}

process.on('SIGTERM', () => initiateGracefulShutdown('SIGTERM'));
process.on('SIGINT', () => initiateGracefulShutdown('SIGINT'));

server.listen(PORT, '127.0.0.1', () => {
  console.log(
    JSON.stringify({
      event: 'server_started',
      pid: process.pid,
      ppid: process.ppid,
      address: `http://127.0.0.1:${PORT}`,
      openFds: countOpenFds(),
    }),
  );
});
```
::::
### Running and Observing the Experiment

Open **Terminal 1** and start the server:

```bash
node linux-signals-fd-lab.mjs
```

Expected output:

```json
{"event":"server_started","pid":24180,"ppid":24102,"address":"http://127.0.0.1:4084","openFds":17}
```

Now open **Terminal 2** and test three things simultaneously—a live `/slow` request, a `SIGTERM` signal, and a `/health/ready` check during shutdown (replace `24180` with your printed PID):

```bash
# 1. Start a 3-second request in the background
curl -s http://127.0.0.1:4084/slow &
CURL_PID=$!

# 2. Wait 0.5s so the request is actively in flight, then send SIGTERM
sleep 0.5
kill -TERM 24180

# 3. Wait for the in-flight curl request to finish cleanly
wait "$CURL_PID"
echo ""
```

Expected output in **Terminal 2**:

```json
{"ok":true,"finishedDuringShutdown":true}
```

Expected output in **Terminal 1**:

```text
{"event":"request_start","path":"/slow","inFlightRequests":1,"openFds":18}
{"event":"shutdown_started","signal":"SIGTERM","pid":24180,"ppid":24102,"inFlightRequests":1,"openFds":18}
{"event":"shutdown_complete","error":null,"openFds":17}
```

Notice three crucial observations:
1. `openFds` jumped from `17` to `18` while the client TCP socket was open, and dropped back to `17` once closed.
2. Even though `SIGTERM` arrived 500 ms into the 3-second request, the server **refused new connections** while allowing the active `/slow` request to complete cleanly (`"finishedDuringShutdown":true`).
3. `server.closeIdleConnections()` closed any lingering HTTP/1.1 keep-alive connections so the server exited immediately the millisecond the active request finished—instead of hanging for 5+ seconds.

---

## Common Mistakes and Production Failure Scenarios

| Mistake | What Goes Wrong in Production | Fix |
| :--- | :--- | :--- |
| Running `npm start` as `ExecStart` in `systemd` or `CMD` in Docker | `npm` spawns a child `node` process; `SIGTERM` hits `npm` and often fails to forward cleanly, causing 30-second hangs and `SIGKILL` | Run `/usr/bin/node /opt/docuflow/dist/main.js` directly so the supervisor signals Node directly |
| Leaving `LimitNOFILE` at default `1024` | Under traffic bursts or SSE fan-out, `accept()` fails with `EMFILE` and health checks time out | Configure `LimitNOFILE=65536` in `systemd` and verify via `/proc/<pid>/limits` |
| Binding backend services to `0.0.0.0` without a firewall | Direct external traffic bypasses your reverse proxy's TLS, rate limiting, and `X-Forwarded-For` sanitization | Bind app to `127.0.0.1:3000` on single-host setups and enforce `ufw default deny incoming` |
| Enabling `ufw` before allowing port `22/tcp` | You immediately lock yourself out of your remote Linux server over SSH | Always run `ufw allow 22/tcp` (or `ufw limit 22/tcp`) *before* `ufw enable` |
| Missing `server.closeIdleConnections()` during shutdown | Browsers and proxies hold idle HTTP keep-alive sockets open for 60s, blocking `server.close()` until `SIGKILL` kills the process | Call `server.closeIdleConnections()` inside the `SIGTERM` handler after `server.close()` |

---

## Exercises and Knowledge Checks

1. **FD Pressure Test**: Modify `linux-signals-fd-lab.mjs` to open 20 parallel `curl -s http://127.0.0.1:4084/slow` requests at once. Record the peak `openFds` count and inspect `ss -tan | grep 4084` while those 20 requests are in flight. Explain why the socket count returns to baseline after 3 seconds.
2. **`SIGKILL` Contrast**: Re-run the Terminal 2 experiment, replacing `kill -TERM <pid>` with `kill -KILL <pid>`. Observe the exact `curl` exit error (`Empty reply from server`) and explain why no `shutdown_started` log line appeared.
3. **Unit File Audit**: Review the `systemd` unit file above. Which directive prevents an attacker who exploits a Node.js RCE from overwriting `/usr/bin/node`? Which directive prevents a memory leak in DocuFlow from crashing PostgreSQL on the same machine?
4. **Zombie Diagnosis**: A production host shows 400 processes in state `Z` (`<defunct>`) in `ps aux`. Why does `sudo kill -9 <zombie_pid>` have zero effect, and what should you actually investigate?

---

## References and Further Reading

- [Operating Systems: Three Easy Pieces (OSTEP) — Virtualization & Processes](https://pages.cs.wisc.edu/~remzi/OSTEP/)
- [UC Berkeley CS162: Operating Systems and Systems Programming](https://cs162.org/)
- [Linux `signal(7)` Manual Page](https://man7.org/linux/man-pages/man7/signal.7.html)
- [systemd.exec(5) Sandboxing and Resource Directives](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)
- [Node.js `http.Server.closeIdleConnections()` API Reference](https://nodejs.org/api/http.html#servercloseidleconnections)
