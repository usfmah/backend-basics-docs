## Prerequisites and Learning Objectives

This lesson builds directly on [Processes, Threads, and CPU-Bound vs I/O-Bound Work](/lesson/processes-threads-io) and [What Backend Engineering Is and Client-Server Architecture](/lesson/what-is-backend). You should already understand that each running backend server is an OS process with its own virtual address space and file descriptor table.

By the end of this lesson, you will be able to:

- Explain how a process's volatile **RAM** (stack, heap, RSS) differs from non-volatile **persistent storage** (SSD/NVMe/HDD).
- Trace the complete path of a `write()` system call through the operating system **page cache** to physical storage, and explain why `write()` returning does **not** guarantee durability.
- Explain what `fsync` / `fdatasync` does, why it is orders of magnitude slower than buffered writes, and how backend storage engines balance throughput with durability.
- Describe how Unix-like **file systems** organize data using **inodes**, directory entries, and **file descriptors**.
- Prevent data corruption during crashes using the **write-temp, fsync, atomic rename** pattern and understand why databases rely on **append-only write-ahead logs (WAL)**.

---

## The Engineering Problem: The Server Crashed After Saying "Saved!"

Consider a common failure in early backend systems. A server receives a request to update a workspace configuration stored in `workspace.json`. The code opens `workspace.json`, truncates it to zero bytes, writes the new 4 KB JSON string, closes the file, and returns `200 OK` to the client.

Two hundred milliseconds later, the virtual machine loses power or the kernel panics. When the server boots back up, `workspace.json` is either:
- **Completely empty** (0 bytes)—the truncate happened before the new bytes reached disk; or
- **Half-written corrupted JSON** (a **torn write**)—only the first 2 KB reached disk, so `JSON.parse()` crashes on startup; or
- **Reverted to old data**—even though the server already told the client `200 OK`, the new bytes were sitting in RAM and vanished on power loss.

To build reliable backends—and to later appreciate what PostgreSQL and object storage actually guarantee for you—you need to understand the physical and operating-system layers between a variable in your code and bits stored safely on non-volatile media.

---

## Volatile Process Memory vs. Non-Volatile Storage

When your backend process runs, its memory layout is split into distinct regions inside its virtual address space:

- **Code (Text) Segment**: Compiled machine instructions or bytecode.
- **Call Stack**: Fast, LIFO memory per thread storing function call frames and primitive local variables. Reclaimed automatically when a function returns.
- **Heap**: Dynamically allocated memory holding objects, strings, buffers, arrays, and maps. In managed runtimes like Node.js (V8), Java, or Go, a **Garbage Collector (GC)** periodically scans the heap and frees unreachable objects.
- **Off-Heap / Native Buffers**: Memory allocated directly by C/C++ libraries or raw binary `Buffer` instances outside the garbage-collected object graph.

When monitoring a live backend process on Linux, two metrics matter most:

- **Heap Used**: Memory actively occupied by live application objects.
- **RSS (Resident Set Size)**: Total physical RAM pages currently mapped into the process (code + stack + heap + native buffers + shared libraries). If a container's RSS exceeds its memory limit (for example, 512 MB), the Linux **OOM (Out-Of-Memory) Killer** terminates the process immediately with signal `SIGKILL`—no cleanup handlers run.

Crucially, **all RAM is volatile**. DRAM cells require continuous electrical refresh; the instant power disappears or the process exits, every byte in RAM is gone. Durable persistence requires writing bytes to **non-volatile storage**:

- **HDD (Hard Disk Drive)**: Spinning magnetic platters with mechanical read/write heads. Random access takes 5–10 ms because the head must physically seek; sequential streaming is much faster.
- **SSD / NVMe (Solid-State Drive)**: Flash memory cells with no moving parts. Random reads take 20–100 microseconds, though internal flash controllers still organize writes into fixed-size pages (typically 4 KB–16 KB) and erase blocks.

---

## The OS Page Cache and the Illusion of Instant Disk Writes

If every `write()` syscall waited for physical flash or magnetic platters to commit bytes, general-purpose programs would feel sluggish. To bridge the massive speed gap between RAM (~100 ns) and storage (~50 µs to 10 ms), the operating system kernel interposes a **page cache** in physical RAM.

```mermaid
flowchart LR
    APP["Backend Process (User Mode RAM)"] -->|"1. write() syscall (fast copy)"| PC["OS Page Cache (Kernel RAM - Dirty Pages)"]
    PC -->|"2. Background Kernel Flush (seconds later)"| CTRL["Disk Controller Cache"]
    PC -.->|"fsync() forces immediate flush"| CTRL
    CTRL -->|"3. Physical Commit"| DISK["Non-Volatile Media (NVMe / SSD / HDD)"]
```

Here is what actually happens when your code calls `fs.writeFile()` or a C `write()` syscall:

1. Your process copies bytes from its user-mode buffer into kernel RAM inside the **OS page cache**.
2. The kernel marks those 4 KB memory pages as **dirty** (meaning RAM is newer than disk) and **immediately returns success** to your application.
3. Later—often 5 to 30 seconds later, or when dirty memory exceeds a kernel threshold—background kernel threads flush dirty pages to the disk device in large sequential batches.
4. When your process (or *another* process) reads the same file soon after, the kernel serves the bytes straight from the page cache at RAM speed without touching the disk.

### Why `write()` Returning Does Not Mean "Durable"

Notice the subtle difference between two kinds of crashes:

- **Application process crash (`SIGKILL` / uncaught exception)**: If your Node.js process crashes, the OS kernel is still alive! Dirty pages already handed to the kernel's page cache *will* still be flushed to disk.
- **OS kernel panic or sudden power loss**: Both user RAM and the kernel page cache disappear instantly. Any dirty pages not yet flushed to non-volatile media are lost forever—even if your program already received success from `write()` and sent `200 OK` to the user.

### Forcing Durability with `fsync()` and `fdatasync()`

To guarantee durability across power loss, POSIX operating systems provide two explicit system calls:

- **`fsync(fd)`**: Blocks until the OS flushes all dirty data pages *and* modified file metadata (such as file size and timestamps) for that file descriptor all the way through the disk controller to durable storage.
- **`fdatasync(fd)`**: Flushes dirty data pages and only the metadata strictly required to read that data back (such as file size), skipping non-essential metadata updates like access time—making it slightly faster when appending or overwriting fixed-size files.

There is one more subtlety that catches even experienced engineers: **`fsync()` on a file only persists the file's contents, not the directory entry that names it!** When you create a new file or rename a file, you must also call `fsync()` on the **parent directory** so the filename-to-inode link survives a power failure.

---

## How File Systems Work: Inodes, Directory Entries, and File Descriptors

On Linux and macOS (and conceptually similarly on Windows NTFS), a file does *not* store its name inside the file itself. Instead, the file system separates **names** from **file metadata and data blocks**:

```mermaid
flowchart LR
    FD["Process File Descriptor Table (fd 3 -> Open File Description)"] --> INODE["Inode #849201 (Size, Permissions, Owner, Timestamps, Block Pointers)"]
    DIR["Directory Entry ('config.json' -> Inode #849201)"] --> INODE
    INODE --> B1["Disk Block 1042 (4 KB)"]
    INODE --> B2["Disk Block 1043 (4 KB)"]
    INODE --> B3["Disk Block 1089 (4 KB)"]
```

1. **Inode (Index Node)**: A fixed-size kernel data structure identified by an integer (`ino`). It holds the file's byte size, permissions, owner UID/GID, modification timestamps, link count, and pointers to the actual 4 KB data blocks on disk. Notice what is missing: **the filename**.
2. **Directory Entry (dentry)**: A directory is simply a special mapping table linking human-readable names (`"config.json"`) to inode numbers (`849201`). Two different filenames can point to the exact same inode (hard links).
3. **File Descriptor (fd)**: When your process opens a file, the kernel creates an entry in your process's file descriptor table tracking the current read/write byte offset and access mode, pointing to that inode.

### Why This Mental Model Matters in Backend Engineering

- **Deleting an open file does not immediately free disk space**: When you run `unlink("app.log")` (deleting a giant 20 GB log file) while your backend process still holds an open file descriptor to it, the directory entry disappears so `ls` no longer sees the file, *yet the inode and its 20 GB of disk blocks remain allocated until the process closes that file descriptor or restarts!* Every backend engineer eventually debugs a "100% full disk with no visible large files" incident caused by a deleted-but-still-open log file.
- **Open file descriptor limits**: Because network sockets *also* consume file descriptors ("everything is a file" in Unix), a process that forgets to call `close()` on file handles eventually hits the OS limit (`EMFILE: too many open files`) and can no longer accept incoming HTTP connections!

---

## Crash-Consistency Patterns: Atomic Rename and Append-Only Logs

Now return to our opening failure: how do you update `workspace.json` so that a reader or a recovering server after a sudden crash sees *either* the complete old version *or* the complete new version—never an empty or half-written file?

### Pattern 1: Write-Temp, `fsync`, Atomic `rename`

Because directories map names to inode numbers, the POSIX `rename(oldPath, newPath)` syscall (within the same filesystem/mount point) is **atomic**: the kernel swaps the directory entry to point from the old inode to the new inode in a single indivisible step.

The safe file-replacement algorithm has four mandatory steps:

1. **Write to a sibling temporary file** in the *same directory* (same mount point), such as `workspace.json.tmp.<pid>.<random>`.
2. **Call `fsync()` on the temporary file** so all new data blocks are durable on disk before the swap.
3. **Call `rename(tmpPath, targetPath)`** to atomically point `workspace.json` to the new inode. Any process already reading the old `workspace.json` continues reading the complete old inode undisturbed; any new reader immediately sees the complete new inode.
4. **Call `fsync()` on the parent directory** so the updated directory entry itself is durable.

### Pattern 2: Append-Only Write-Ahead Logs (WAL)

Atomic rename works beautifully for small configuration files or immutable uploaded blobs, but imagine rewriting a 50 GB file from scratch every time a single user updates one row! That would be impossibly slow.

Instead, real databases (including PostgreSQL, which we will study in [Why Databases Exist, the Relational Model, and SQL Foundations](/lesson/why-databases-relational-model)) use an **append-only Write-Ahead Log (WAL)**:
- Rather than overwriting data pages in place, the storage engine appends a small, checksummed change record to the end of a sequential log file and calls `fsync()` on the log.
- Sequential appends are dramatically faster than random disk writes, and because existing bytes are never overwritten, a crash mid-append simply leaves a single truncated record at the tail of the log—detectable by its checksum and safely discarded on recovery.

---

## Executable Local Experiment: Page Cache Speed vs. `fsync`, Inode Swaps, and Process Memory

**Optional early experiment.** This lab uses Node.js filesystem APIs before the dedicated JavaScript/TypeScript transition lesson. If Node.js is unfamiliar, follow the persistence, page-cache, and durability reasoning without implementing the lab. Return after [JavaScript and TypeScript Transition Guide for Programmers](/lesson/js-ts-for-programmers); the experiment is not a progression gate.

Let's run a hands-on experiment using **Node.js 24 built-ins only** inside a temporary directory. This script demonstrates three concrete OS behaviors right on your disk:

1. **Process RAM inspection**: Prints live `rss` and `heapUsed` from `process.memoryUsage()`.
2. **Buffered Writes (Page Cache) vs. Durable `fsync()` Writes**: Writes 50 small records without `fsync` (hitting the OS page cache) and then writes 50 records with `fileHandle.sync()` (`fsync`), comparing their latency.
3. **In-Place Overwrite vs. Atomic Write-Temp-Sync-Rename**: Inspects the real filesystem **inode number** (`stat.ino`) before and after both operations—proving that atomic rename swaps to a brand-new inode while in-place overwrite mutates the same inode.

Save this file as `persistence-durability-lab.mjs`:

**Assembly guide for `persistence-durability-lab.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Prepare a temporary filesystem experiment with a monotonic clock and memory formatter.**

```js part=build-memory-persistence-filesystems-persistence-durability-lab-mjs
// Filename: persistence-durability-lab.mjs
// Dependencies: Node.js 24 built-ins only
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

function formatMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
```

Use the OS temp root so timing and inode observations refer to that filesystem. An in-memory mount can be fast even when you request synchronization. Inspect the printed directory before interpreting results.

**2 · Write a replacement next to the target and flush its contents before publication.**

```js part=build-memory-persistence-filesystems-persistence-durability-lab-mjs
// Atomic write-temp -> fsync -> rename -> fsync(dir)
async function atomicWriteFile(targetPath, content) {
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.tmp.${process.pid}.${Date.now()}`);

  const handle = await fs.open(tmpPath, 'w');
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync(); // Flush file bytes + metadata to non-volatile storage
  } finally {
    await handle.close();
  }
```

The original name still resolves to the old file if writing fails. Finally closes the descriptor. This assumes one writer and a private directory. For concurrent creation use exclusive opens and handle collisions.

::::exercise{id="build-memory-persistence-filesystems-persistence-durability-lab-mjs-3" type="your-turn" title="Publish the replacement and request directory persistence"}

Continue `persistence-durability-lab.mjs` at the current insertion point. Finish atomicWriteFile. Rename tmpPath over targetPath and sync the parent dir through a read handle. Close it even on failure. Report when durability is uncertain.

:::hint
Use fs.rename before opening the directory. The file and directory have separate metadata.
:::

:::hint
Nest try/finally inside a catch. A failed directory sync comes after readers can see the replacement.
:::

:::solution
```js part=build-memory-persistence-filesystems-persistence-durability-lab-mjs
  await fs.rename(tmpPath, targetPath); // Atomic inode pointer swap in directory

  // Flush parent directory metadata (supported on Linux/macOS; ignored on platforms that forbid dir fsync)
  try {
    const dirHandle = await fs.open(dir, 'r');
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch (error) {
    console.warn("Directory durability uncertain", error.code);
  }
}
```

A rename changes which file a fresh open sees. A directory sync asks storage to retain the name change across a crash. A warning allows this lab to continue on unsupported systems. A durable service must surface uncertainty to the caller. Check for version 3 below even if a warning appears.
:::
::::

**4 · Isolate files and sample memory before allocating the records.**

```js part=build-memory-persistence-filesystems-persistence-durability-lab-mjs
const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'backend-fs-lab-'));
console.log(`Working directory: ${workDir}\n`);

try {
  // 1. Inspect volatile process RAM
  const mem = process.memoryUsage();
  console.log('[1. Volatile Process Memory]');
  console.log(`  RSS (Total physical RAM mapped) : ${formatMB(mem.rss)}`);
  console.log(`  V8 Heap Used (Live JS objects)  : ${formatMB(mem.heapUsed)}\n`);
```

RSS includes resident memory outside the managed heap. Check the units before comparing. The surrounding try remains open so cleanup can run after any later failure.

**5 · Time fifty appends to establish a buffered baseline.**

```js part=build-memory-persistence-filesystems-persistence-durability-lab-mjs
  // 2. Compare buffered page-cache writes vs fsync-durable writes
  const RECORD = JSON.stringify({ event: 'document.created', ts: Date.now(), pad: 'x'.repeat(512) }) + '\n';
  const COUNT = 50;

  const bufferedPath = path.join(workDir, 'buffered.log');
  const bufferedHandle = await fs.open(bufferedPath, 'a');
  const t1 = performance.now();
  for (let i = 0; i < COUNT; i++) {
    await bufferedHandle.write(RECORD);
  }
  const bufferedMs = performance.now() - t1;
  await bufferedHandle.close();
```

Awaiting writes keeps one operation in flight. Completion can mean the OS accepted bytes in cache. Inspect that the close occurs outside the measured loop. For production, close in finally even if a write fails.

::::exercise{id="build-memory-persistence-filesystems-persistence-durability-lab-mjs-6" type="your-turn" title="Measure the cost of a stronger acknowledgement"}

Continue `persistence-durability-lab.mjs` at the current insertion point. Repeat the timed loop using durable.log. Sync each record before submitting another. Report total time and per-record means for both loops and the ratio.

:::hint
Use the same COUNT, RECORD and append mode for both measurements.
:::

:::hint
Call sync on the handle inside the loop. Guard division by a near-zero baseline.
:::

:::solution
```js part=build-memory-persistence-filesystems-persistence-durability-lab-mjs
  const durablePath = path.join(workDir, 'durable.log');
  const durableHandle = await fs.open(durablePath, 'a');
  const t2 = performance.now();
  for (let i = 0; i < COUNT; i++) {
    await durableHandle.write(RECORD);
    await durableHandle.sync(); // Force commit to storage on every record
  }
  const durableMs = performance.now() - t2;
  await durableHandle.close();

  console.log(`[2. Buffered Page Cache vs. fsync() x${COUNT} writes]`);
  console.log(`  Buffered (OS Page Cache only) : ${bufferedMs.toFixed(2)} ms (${(bufferedMs / COUNT).toFixed(3)} ms/op)`);
  console.log(`  Durable (fsync per write)     : ${durableMs.toFixed(2)} ms (${(durableMs / COUNT).toFixed(3)} ms/op)`);
  console.log(`  Slowdown factor               : ${(durableMs / Math.max(bufferedMs, 0.01)).toFixed(1)}x\n`);
```

A sync at the end would measure one batch commit. Per-record sync reduces the amount of acknowledged work exposed to a crash, at a throughput cost. Run twice and compare the number of sync calls even if the timing order changes.
:::
::::

**7 · Use inode identity to distinguish overwrite from replacement and remove the scratch directory.**

```js part=build-memory-persistence-filesystems-persistence-durability-lab-mjs
  // 3. Observe inode behavior: in-place overwrite vs atomic rename
  const configPath = path.join(workDir, 'workspace.json');
  await fs.writeFile(configPath, JSON.stringify({ version: 1 }), 'utf8');
  const statInitial = await fs.stat(configPath);

  // Dangerous in-place overwrite (mutates existing inode; vulnerable to torn writes)
  await fs.writeFile(configPath, JSON.stringify({ version: 2 }), 'utf8');
  const statAfterOverwrite = await fs.stat(configPath);

  // Safe atomic replacement (creates new inode, syncs it, swaps directory entry)
  await atomicWriteFile(configPath, JSON.stringify({ version: 3 }));
  const statAfterAtomic = await fs.stat(configPath);

  console.log('[3. Inode Identity Inspection]');
  console.log(`  Initial inode                 : ${statInitial.ino}`);
  console.log(`  After in-place writeFile()    : ${statAfterOverwrite.ino} (same inode: ${statInitial.ino === statAfterOverwrite.ino})`);
  console.log(`  After atomicWriteFile()       : ${statAfterAtomic.ino} (new inode swapped: ${statInitial.ino !== statAfterAtomic.ino})`);
  console.log(`  Final file contents           : ${await fs.readFile(configPath, 'utf8')}`);
} finally {
  await fs.rm(workDir, { recursive: true, force: true });
}
```

Compare all three stat snapshots. A fresh open should see version 3. Different file identity demonstrates a name change on ordinary Unix filesystems. It cannot demonstrate survival after power loss.

::::complete-implementation{id="build-memory-persistence-filesystems-persistence-durability-lab-mjs" file="persistence-durability-lab.mjs" title="persistence-durability-lab.mjs" assembled="true"}
```js
// Filename: persistence-durability-lab.mjs
// Dependencies: Node.js 24 built-ins only
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

function formatMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
// Atomic write-temp -> fsync -> rename -> fsync(dir)
async function atomicWriteFile(targetPath, content) {
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.tmp.${process.pid}.${Date.now()}`);

  const handle = await fs.open(tmpPath, 'w');
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync(); // Flush file bytes + metadata to non-volatile storage
  } finally {
    await handle.close();
  }
  await fs.rename(tmpPath, targetPath); // Atomic inode pointer swap in directory

  // Flush parent directory metadata (supported on Linux/macOS; ignored on platforms that forbid dir fsync)
  try {
    const dirHandle = await fs.open(dir, 'r');
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch (error) {
    console.warn("Directory durability uncertain", error.code);
  }
}
const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'backend-fs-lab-'));
console.log(`Working directory: ${workDir}\n`);

try {
  // 1. Inspect volatile process RAM
  const mem = process.memoryUsage();
  console.log('[1. Volatile Process Memory]');
  console.log(`  RSS (Total physical RAM mapped) : ${formatMB(mem.rss)}`);
  console.log(`  V8 Heap Used (Live JS objects)  : ${formatMB(mem.heapUsed)}\n`);
  // 2. Compare buffered page-cache writes vs fsync-durable writes
  const RECORD = JSON.stringify({ event: 'document.created', ts: Date.now(), pad: 'x'.repeat(512) }) + '\n';
  const COUNT = 50;

  const bufferedPath = path.join(workDir, 'buffered.log');
  const bufferedHandle = await fs.open(bufferedPath, 'a');
  const t1 = performance.now();
  for (let i = 0; i < COUNT; i++) {
    await bufferedHandle.write(RECORD);
  }
  const bufferedMs = performance.now() - t1;
  await bufferedHandle.close();
  const durablePath = path.join(workDir, 'durable.log');
  const durableHandle = await fs.open(durablePath, 'a');
  const t2 = performance.now();
  for (let i = 0; i < COUNT; i++) {
    await durableHandle.write(RECORD);
    await durableHandle.sync(); // Force commit to storage on every record
  }
  const durableMs = performance.now() - t2;
  await durableHandle.close();

  console.log(`[2. Buffered Page Cache vs. fsync() x${COUNT} writes]`);
  console.log(`  Buffered (OS Page Cache only) : ${bufferedMs.toFixed(2)} ms (${(bufferedMs / COUNT).toFixed(3)} ms/op)`);
  console.log(`  Durable (fsync per write)     : ${durableMs.toFixed(2)} ms (${(durableMs / COUNT).toFixed(3)} ms/op)`);
  console.log(`  Slowdown factor               : ${(durableMs / Math.max(bufferedMs, 0.01)).toFixed(1)}x\n`);
  // 3. Observe inode behavior: in-place overwrite vs atomic rename
  const configPath = path.join(workDir, 'workspace.json');
  await fs.writeFile(configPath, JSON.stringify({ version: 1 }), 'utf8');
  const statInitial = await fs.stat(configPath);

  // Dangerous in-place overwrite (mutates existing inode; vulnerable to torn writes)
  await fs.writeFile(configPath, JSON.stringify({ version: 2 }), 'utf8');
  const statAfterOverwrite = await fs.stat(configPath);

  // Safe atomic replacement (creates new inode, syncs it, swaps directory entry)
  await atomicWriteFile(configPath, JSON.stringify({ version: 3 }));
  const statAfterAtomic = await fs.stat(configPath);

  console.log('[3. Inode Identity Inspection]');
  console.log(`  Initial inode                 : ${statInitial.ino}`);
  console.log(`  After in-place writeFile()    : ${statAfterOverwrite.ino} (same inode: ${statInitial.ino === statAfterOverwrite.ino})`);
  console.log(`  After atomicWriteFile()       : ${statAfterAtomic.ino} (new inode swapped: ${statInitial.ino !== statAfterAtomic.ino})`);
  console.log(`  Final file contents           : ${await fs.readFile(configPath, 'utf8')}`);
} finally {
  await fs.rm(workDir, { recursive: true, force: true });
}
```
::::

Run the experiment:

```bash
node persistence-durability-lab.mjs
```

Expected output shape (exact timings and inode numbers depend on your storage hardware and OS filesystem):

```text
Working directory: /tmp/backend-fs-lab-k9X2a1

[1. Volatile Process Memory]
  RSS (Total physical RAM mapped) : 44.12 MB
  V8 Heap Used (Live JS objects)  : 5.84 MB

[2. Buffered Page Cache vs. fsync() x50 writes]
  Buffered (OS Page Cache only) : 1.45 ms (0.029 ms/op)
  Durable (fsync per write)     : 148.60 ms (2.972 ms/op)
  Slowdown factor               : 102.5x

[3. Inode Identity Inspection]
  Initial inode                 : 10948321
  After in-place writeFile()    : 10948321 (same inode: true)
  After atomicWriteFile()       : 10948324 (new inode swapped: true)
  Final file contents           : {"version":3}
```

### Technical Analysis of What You Observed

- **Why `fsync` is 10x–200x slower**: Buffered writes merely copied 50 small strings into kernel RAM—taking roughly 1–2 milliseconds total. Calling `handle.sync()` forced the kernel to flush each write all the way through the storage stack before moving to the next write. This explains why high-throughput databases use **group commit**: batching multiple concurrent transactions into a single `fsync()` call so durability stays strong without paying one physical flush per query.
- **Why the inode changed only on `atomicWriteFile()`**: Standard `fs.writeFile()` opened the existing inode (`10948321`), truncated it, and rewrote bytes in place—creating a crash window where readers could see an empty or half-written file. `atomicWriteFile()` allocated a brand-new inode (`10948324`), flushed its bytes durably, and atomically pointed `"workspace.json"` to `10948324`.

---

## Common Mistakes and Production Failure Scenarios

1. **Calling `rename()` Across Different Filesystems (`EXDEV`)**: If you write your temporary file in `/tmp` (often a RAM-backed `tmpfs` mount) and try to `rename()` it into `/var/data/uploads` (an SSD disk mount), the OS rejects the call with `EXDEV: cross-device link not permitted`. Always place temporary files in the *same directory* as the target file.
2. **Storing Uploaded Files on Ephemeral Container Disks**: In cloud deployments, container filesystems are wiped every time a container restarts or scales. Persistent binary files belong in dedicated object storage (like S3), and structured state belongs in a managed database.
3. **Reading Huge Files Entirely Into RAM (`fs.readFile`)**: If 50 users simultaneously upload 100 MB files and your server loads each file completely into memory with `fs.readFile()`, your process spikes by 5 GB of RAM and gets killed by the OOM killer. Large files must be processed as **streams** in small fixed-size chunks (covered in Module 6).
4. **Leaking File Descriptors**: Opening files with `fs.open()` without a `try { ... } finally { await handle.close(); }` block leaks file descriptors on every error until the server crashes with `EMFILE`.

---

## Exercises and Knowledge Checks

1. **Durability Failure Analysis**: A logging library buffers audit records in an in-memory array inside Node.js and flushes them with `fs.appendFile()` every 10 seconds without calling `fsync()`. Contrast what data is lost if (a) the Node.js process crashes with an uncaught exception vs. (b) the server loses electrical power.
2. **Simulate Group Commit**: Modify `persistence-durability-lab.mjs` to add a third test that writes all 50 records to `group-commit.log` and calls `handle.sync()` *once* at the end of the batch (or once every 10 records). Measure the latency and explain the trade-off between per-write `fsync` and batched `fsync`.
3. **Open File Descriptor Reasoning**: Why does `df -h` (disk free space) sometimes report 100% full even after an engineer deletes a 30 GB log file with `rm`? What two steps resolve the issue safely?

---

## Summary and Next Steps

RAM is fast and volatile; disks are slower and durable. The operating system bridges this gap with the **page cache**, which makes normal `write()` calls fast at the cost of delaying true durability until `fsync()`. Understanding **inodes**, **file descriptors**, **atomic renames**, and **append-only logs** explains both how to avoid file corruption and why production backends rely on databases and object storage rather than ad-hoc flat files.

Next, we step off the single machine and onto the network in [IP Addresses, Ports, Sockets, and DNS Resolution](/lesson/networking-ip-sockets-dns).

---

## References and Further Reading

- [Operating Systems: Three Easy Pieces (OSTEP) — Persistence Chapters](https://pages.cs.wisc.edu/~remzi/OSTEP/)
- [Node.js File System Documentation (`node:fs/promises`)](https://nodejs.org/api/fs.html)
- [Linux Programmer's Manual: `fsync(2)` and `rename(2)`](https://man7.org/linux/man-pages/man2/fsync.2.html)
