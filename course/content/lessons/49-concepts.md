## Learning Objectives

By the end of this Concepts lesson, you will be able to:

1. Explain the **four reasons single-PUT uploads fail** for large files (5 GB hard API cap, all-or-nothing network failure, single-TCP congestion-window throughput cap, and poor progress/pause UX).
2. Trace the **three-call multipart upload protocol** (`CreateMultipartUpload`, parallel `UploadPart` returning per-part ETags, and metadata-only `CompleteMultipartUpload`) plus `AbortMultipartUpload` lifecycle cleanup.
3. Compute dynamic part sizes respecting the **10,000-part hard cap** and **16–64 MB retry granularity sweet spot**, and avoid the **multipart ETag MD5 trap** using native `CRC32C`/`SHA-256` checksums.
4. Architect **pre-signed resumable multipart uploads** (batched URL signing, 4–6 parallel browser PUTs, lazy `File.slice()`, exposed `ETag` CORS header, and `ListParts` resume).
5. Design scalable **download architectures** without proxying through backend servers—comparing public/CDN-fronted private buckets (with content-addressed keys) against pre-signed GET cache busting (hour-snapping vs. CDN signed URLs/cookies).
6. Apply **HTTP Range requests** (`206 Partial Content`, `Content-Range`, `416 Range Not Satisfiable`) for seeking, resumable/parallel downloads, and magic-byte sniffing, explain **HLS/DASH segmented streaming**, and evaluate the three object storage **cost dimensions** (storage, operations, egress).

---

## Core Concepts & Terminology

> [!INSTRUCTOR]
> **Source Attribution:** Every definition and concept sequence in this section is derived directly from Sriniously's original lecture (*24. Object Storage - Everything You Need to Know: Part - 2*, `00:00:00`–`00:49:37`). Timestamps link each idea back to the original transcript.

| Term | Instructor's Definition | Timestamp |
|---|---|---|
| **Multipart Upload** | A three-step object storage protocol (`CreateMultipartUpload`, parallel `UploadPart`, `CompleteMultipartUpload`) that splits large files into independently retriable chunks assembled via metadata. | `00:04:32` |
| **Retry Granularity** | The unit of data (one part) that must be re-uploaded if a network error occurs; 16–64 MB balances the 10,000-part limit against cheap retries. | `00:10:57` |
| **AbortMultipartUpload Lifecycle Rule** | A bucket-level policy (recommended at 7 days) that automatically deletes incomplete staged multipart parts to prevent invisible billing leaks. | `00:15:41` |
| **Content-Addressed Key** | An object key derived from the hash of the file's contents so the URL automatically changes when content changes, enabling long CDN `Cache-Control` headers. | `00:28:21` |
| **Egress** | Outbound network data transferred out of a cloud provider's storage or infrastructure to users, often the dominant cost component for download-heavy apps. | `00:30:44` |
| **HTTP Range Request (`206` / `Content-Range` / `416`)** | Standard HTTP mechanism requesting a specific byte slice of an object, returning `206 Partial Content` with a `Content-Range` header (or `416 Range Not Satisfiable` if invalid). | `00:32:51` |
| **Segmented Streaming (HLS / DASH) & Adaptive Bitrate** | Transcoding video into multiple qualities chopped into short segments indexed by a manifest file so players dynamically switch bitrates based on measured download speed. | `00:40:07` |

---

## Detailed Explanation (Instructor's Original Sequence)

### 1. Why Single `PUT` Fails for Large Files (`00:00:00` – `00:04:29`)

Pre-signed single POST/PUT works great for avatars and small PDFs, but fails on multi-gigabyte datasets, database dumps, or videos for **four reasons**:
1. **5 GB hard API limit (`00:00:18`):** Object stores reject any single `PUT` above 5 GB.
2. **All-or-nothing reliability (`00:01:10`):** Losing Wi-Fi at 4.8 GB forces restarting from byte `0`.
3. **Single-TCP throughput ceiling (`00:02:24`):** One TCP connection's congestion window and RTT/packet-loss behavior can cap a 200–500 Mbps link to ~30 Mbps.
4. **No pause/resume or accurate progress (`00:04:07`).**

### 2. The Three-Call Multipart Protocol (`00:04:30` – `00:08:15`)

```mermaid
sequenceDiagram
    participant C as Client (4-6 Parallel PUTs)
    participant API as Backend API
    participant S3 as Object Storage

    C->>API: POST /uploads/init (fileSize, mimeType)
    API->>S3: 1. CreateMultipartUpload → returns UploadId
    API-->>C: UploadId + PartSize + Batch of Pre-Signed Part URLs
    par Parallel UploadPart (lazy File.slice())
        C->>S3: 2. PUT Part 1 → returns ETag 1
        C->>S3: 2. PUT Part 2 → returns ETag 2
        C->>S3: 2. PUT Part N → returns ETag N
    end
    C->>API: POST /uploads/complete (UploadId, [{partNumber, etag}...])
    API->>S3: 3. CompleteMultipartUpload (fast metadata-only assembly!)
    API->>S3: HEAD Object (verify authoritative size)
    API-->>C: 200 OK (DB status = READY + enqueue processing event)
```

1. **`CreateMultipartUpload` (`00:04:30`):** Creates a hidden staging area and returns an `UploadId`. Until committed, `GET` returns `404`.
2. **`UploadPart` (`00:05:50`):** Parts upload independently in parallel and in any order; each returns an `ETag` and can be retried individually on failure.
3. **`CompleteMultipartUpload` (`00:06:55` – `00:07:38`):** Passes the ordered `(PartNumber, ETag)` list. Completing even a 50 GB object takes constant low time because the metadata plane simply stitches **part pointers**—it does **not** physically concatenate 50 GB on disk!

### 3. Part Sizing, The Multipart ETag Trap & Invisible Billing Leaks (`00:08:16` – `00:16:23`)

- **Dynamic Part Sizing (`00:08:16` – `00:10:57`):** S3 enforces a **10,000-part hard limit** (and a 5 MB minimum for every part except the last). Hardcoding 5 MB caps uploads at 50 GB—uploading a 60 GB file transfers 50 GB before crashing at part `10,001`! Instead, compute dynamically:
  $$\text{partSize} = \max\left(\text{floor},\ \left\lceil \frac{\text{fileSize}}{10{,}000} \right\rceil\right)$$
  Choose a **16–64 MB floor** (`16–32 MB` supports 160–320 GB files while keeping mobile retry granularity cheap).
- **The Multipart ETag Trap (`00:11:45` – `00:13:39`):** A single-PUT `ETag` is the object's MD5, but a multipart `ETag` is `MD5(concatenated binary part MD5s) + "-<partCount>"` (e.g., `...a4f-42`). Comparing a full-file MD5 against a multipart `ETag` **always fails**. Use S3 native checksums (**`CRC32C`** or **`SHA-256`**) or store a client-computed `SHA-256` in user metadata and verify in a background worker (which also unlocks deduplication).
- **Abandoned Multipart Billing Leaks (`00:13:41` – `00:15:41`):** Incomplete multipart uploads **never appear** in standard S3 console object lists, yet you are billed monthly for every staged byte forever! In Sriniously's AWS CLI `list-multipart-uploads` demo, 3 hidden abandoned uploads (~460 MB) lurked invisibly beside 1 visible 184 MB object. **Mandatory day-one rule:** configure a bucket lifecycle policy to **`AbortIncompleteMultipartUpload` after 7 days**.

### 4. Production Browser Pre-Signed Multipart & Resumable Uploads (`00:16:24` – `00:25:00`)

Sriniously demonstrates a live **2 GB upload (125 x 16 MB parts, concurrency = 5)** (`00:22:28`) and highlights four essential production rules:
1. **Batch-sign part URLs (`00:19:24`):** Sign e.g. 100 part URLs at a time—never 10,000 in one multi-megabyte JSON response.
2. **Cap parallel browser PUTs at 4–6 (`00:19:54`):** Higher concurrency causes bandwidth contention across TCP streams.
3. **Use lazy `File.slice()` (`00:20:18`):** Slices a multi-GB file without loading it into browser RAM (memory stays bounded to `partSize × concurrency`).
4. **Expose `ETag` in bucket CORS (`00:21:05`):** Without `ExposeHeaders: ["ETag"]`, browser JS cannot read part ETags and `CompleteMultipartUpload` is impossible.
5. **Resumability via `ListParts` (`00:21:28`):** If the user refreshes mid-upload, the backend calls `ListParts` for the saved `UploadId`, discovers which part numbers already landed, and signs URLs **only for missing parts**.

### 5. Download Patterns & Pre-Signed GET Cache Busting (`00:25:01` – `00:32:50`)

**Rule #1 (`00:25:01`):** Never proxy file downloads through your backend API—it ties up app workers, doubles bandwidth bills, and adds latency.

- **Pattern 1 — Public or Private Bucket Behind a CDN (`00:27:46` – `00:28:21`):** Use **content-addressed keys** (hash of file bytes) with long `Cache-Control: public, max-age=31536000, immutable`.
- **Pattern 2 — Pre-Signed GET URLs & The Cache-Busting Trap (`00:29:03` – `00:32:10`):** Every pre-signed GET URL includes a unique timestamp and signature query string—causing CDNs to treat every request as a brand-new cache key (**0% cache hit rate**, 100% origin egress cost!).
  - *Cheap fix:* **Snap expiry timestamps to the next hour** so requests within that hour share an identical signed URL.
  - *Proper scale fix:* Use **CDN Signed URLs** or **CDN Signed Cookies** (ideal for HLS video playlists fetching hundreds of segments without backend signing per segment).

### 6. HTTP Range Requests, HLS/DASH & Cost Model (`00:32:51` – `00:49:37`)

- **HTTP Range Requests (`00:32:51` – `00:38:47`):** Sending `Range: bytes=0-99` to object storage returns **`206 Partial Content`** with `Content-Range: bytes 0-99/1048576` (or **`416 Range Not Satisfiable`** if out of bounds). Unlocks video seeking, resumable downloads, parallel multi-connection downloads, and **magic-byte sniffing** (Sriniously's Docker MinIO demo pipes bytes `0-7` into `xxd` to identify a PNG header without downloading the file, `00:37:10` – `00:37:50`).
- **HLS / DASH Adaptive Streaming (`00:39:04` – `00:42:47`):** Transcode video into multiple bitrates, slice into short segments, and write a manifest file; all files are ordinary objects served via CDN. Use managed video platforms (**Mux, Bunny CDN**) unless video is your core product.
- **Object Storage Cost Model (`00:43:18` – `00:46:22`):** Three dimensions—**Storage** (GB/month), **API Operations** (writes `PUT`/`DELETE` cost **~10x more** than `GET` reads), and **Egress** (outbound bandwidth—why **Cloudflare R2's** zero-egress model is transformative for download-heavy apps). Remember: **set metadata at write time**, because updating metadata later requires rewriting the object (`00:46:18`).

---

## Deep Technical Explanation

> [!EXTENSION]
> **Course Extension (Beyond the Video):** Why DocuFlow combines **magic-byte Range reads** with **multipart resumability** for large enterprise PDF bundles.

Enterprise DocuFlow tenants routinely upload 200 MB–2 GB scanned legal bundles. Two subtle production details matter when implementing this in NestJS:

1. **Verifying Real File Type via `Range: bytes=0-7`:** Never trust a client's declared `Content-Type: application/pdf` alone—a malicious user can upload an HTML/JS payload or executable labeled `application/pdf`. In DocuFlow's preview or verification step, fetching just the first **5–8 bytes** via `GetObjectCommand({ Bucket, Key, Range: 'bytes=0-7' })` lets you verify the authentic PDF magic header (`%PDF-`, hex `25 50 44 46 2D`) in milliseconds without downloading a 500 MB blob into Node.js RAM.
2. **Forwarding HTTP `Range` Safely:** When DocuFlow serves a partial document preview (`GET /api/v1/workspaces/:workspaceId/documents/:id/preview`), either redirect (`302`) to a short-lived pre-signed GET URL (best for scale—zero backend bandwidth) or, when an API gateway/auth header is strictly required on the preview endpoint, validate the `Range` header, pass `Range` straight into `GetObjectCommand`, and pipe the S3 readable stream with `206 Partial Content`, `Accept-Ranges: bytes`, and `Content-Range`—handling `InvalidRange` cleanly with `416 Range Not Satisfiable`.

---

## Common Misconceptions

1. **"Hardcoding 5 MB parts is fine for all multipart uploads."**
   At 5 MB/part, S3's 10,000-part cap hard-fails at 50 GB—after wasting hours uploading the first 50 GB. Always compute part size dynamically (`00:08:41`).
2. **"If I see 0 objects in the S3 console, my storage bill will be $0."**
   Abandoned multipart uploads are invisible in standard bucket listings and console views yet accrue monthly storage charges indefinitely unless you configure an `AbortIncompleteMultipartUpload` lifecycle rule (`00:13:41`).
3. **"Comparing `md5(file)` with S3's `ETag` verifies multipart integrity."**
   Multipart ETags are a hash of part hashes suffixed with `-<partCount>`, never the full-file MD5. Use `CRC32C` or `SHA-256` checksums instead (`00:11:45`).
4. **"Pre-signed GET URLs automatically benefit from my CDN."**
   Per-request timestamps and signatures produce unique cache keys and a **0% CDN hit rate** unless you snap expiries or switch to CDN signed URLs/cookies (`00:29:51`).

---

## Connections to Previous & Upcoming Lessons

- **Previous Lessons:**
  - [Lesson 47 — Concepts](/lesson/47-concepts) & [Lesson 48 — Practical](/lesson/48-practical): Established object storage internals, key design, pre-signed POST policies, and two-phase `HEAD Object` verification.
  - [Lesson 45 — Concepts](/lesson/45-concepts): Explains why 4–6 parallel `UploadPart` requests saturate bandwidth without overwhelming single-TCP congestion windows.
- **Immediate Practical Pair ([Lesson 50 — Practical Application](/lesson/50-practical)):** You will add resumable multipart uploads (`init`, batched signing, `ListParts` resume, `complete`), a 7-day bucket abort lifecycle rule + orphan reaper job, and HTTP Range `206`/`416` partial document preview + magic-byte PDF verification to DocuFlow.
- **Upcoming Concepts:**
  - [Lesson 51 — Concepts](/lesson/51-concepts) introduces **Real-Time Backends (Polling, SSE, WebSockets, Redis Pub/Sub)**—the final piece of the upload-to-live-UI pipeline previewed at `00:16:38`.

---

## Knowledge Check

1. **Dynamic Part Sizing:** A DocuFlow customer uploads a **250 GB** archive. Using Sriniously's formula with a 16 MB floor and S3's 10,000-part limit, what minimum part size must your backend assign?
2. **Invisible Billing Leak:** Your S3 console shows 2 GB of stored documents, yet your AWS bill charges for 450 GB. What hidden object storage artifact is almost certainly responsible, what AWS CLI command reveals it, and what lifecycle rule prevents it permanently?
3. **CORS Pitfall:** Your browser multipart upload successfully uploads all 20 parts (`200 OK` on every `PUT`), yet `CompleteMultipartUpload` fails because every part's `ETag` is `null` in JavaScript. What single bucket CORS field is missing?
4. **Range Sniffing:** How does an HTTP `Range: bytes=0-7` request verify whether a 1 GB file is genuinely a PDF or PNG without downloading the entire object?
