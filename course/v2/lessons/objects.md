## Keep ownership and bytes together logically

Local disk is simple until a second instance needs the same file. A database can store bytes transactionally but large objects increase backup and query costs. An object store maps a bucket and key to bytes. DocuFlow keeps searchable metadata in PostgreSQL and stores the text under a workspace, document ID and content digest. A user-provided filename never selects the key.

```mermaid
flowchart LR
  A[Writer] --> B[Membership guard]
  B --> C[Check record]
  C --> D[Put and read back]
  D --> E[Compare digest]
  E --> F[Commit key and queue]
```

## Add the storage adapter

In `docuflow-lab` add the S3 service in compose.yaml, local.sh exports and migration 003. Implement `src/objects.ts` and the two controller methods in the panel. Use the locally bound Moto emulator only with fake credentials. It speaks the S3 protocol but cannot establish that production IAM permissions work.

```bash
npm install @aws-sdk/client-s3@3.1194.0 @aws-sdk/s3-request-presigner@3.1194.0
docker compose up -d --wait
source local.sh
node migrate.mjs
npm test
```

Expect five tests. The upload test creates the local bucket, creates a pending record and sends `{"text":"brass lantern"}` to PUT on its content path. It downloads the signed URL and compares actual bytes. If the emulator is still starting, check `docker compose logs s3` and rerun the test after it listens.

## Follow a duplicate

PutObject writes the bounded payload. GetObject reads it back and the server checks the digest before a conditional SQL update records the key. A successful HEAD alone tells you metadata, leaving the payload unchecked. Repeat the same upload and expect success. Different content after acceptance should give 409. A failed SQL update can strand an object. A lifecycle job must reconcile unreferenced keys after a grace period.

A presigned GET delegates a narrow read for 60 seconds. Issue it only after authorization, avoid logging the URL and keep the bucket private. A direct presigned upload would need its own constrained staging key, size policy and verification step before promotion.

## Verify a denial

Change the workspace in the download test. Expect 403 before signing. Would revoking membership invalidate a URL already issued? Usually it remains usable until its signature or signing credentials expire. Shorten the lifetime or proxy reads if immediate revocation is essential.
