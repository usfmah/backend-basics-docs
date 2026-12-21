# Recovery and scope

The remote exposed gh-pages at 58ac4e9. Local platform/dist and public HTML identify index-B2dpNEAI.js and index-BevJ0nRL.css. Commit 933d0f0 preserves the matching source tree, including course/content/course-index.json with per-lesson objectives, original dependencies, timing and pairing. No transcript dump is needed to build. Vite embeds Markdown as raw strings, React renders GFM and diagrams, and hash routing works under the project base. V1 tracked IDs locally. The archive remains historical, including incomplete exercises. Use V2 for executable work.

| Original pairs | Disposition |
| --- | --- |
| 01–08 | Keep Acme and Globex, move shell, JS, HTTP and tests before scaffolding. |
| 09–14 | Preserve workspace routes and conditional reads. Reject malformed numbers and implicit entity serialization. |
| 15–22 | Move validation before persistence and identity. Client PATCH spread could change workspace or processing state. Avoid reflected CORS and demo passwords. |
| 23–30 | SQL first. Install no TypeORM, BullMQ or Elasticsearch until the alternative solves a measured need. Move bytes before extraction. |
| 31–40 | Keep shutdown, configuration and diagnostics. Lesson 40 and testing material reference Jest. Use Vitest against compiled ESM to retain decorator metadata. |
| 41–52 | Measure before scaling. Lesson 48 uses minio/minio:latest, unavailable in our Docker pull. HEAD alone cannot verify content. Test S3 calls against an emulator, verify real provider separately. |
| 53–62 | Start assertions in phase zero. Require external HTTPS probe and recovery drill beyond Compose. |

Docuflow main cb5f0c4 (also a separate older master branch) contains Nest 12, NodeNext .js imports, src/health and src/documents, a seeded Map, pagination and ETags. No auth, database, storage, jobs or production pipeline. Local npm ci and build succeeded. npm test found zero specs and test/app.e2e-spec.ts expected a removed Hello World route (404). The README describes a generic scaffold. A TypeScript body annotation cannot enforce a DTO at runtime. See the inventory for original fence languages and tasks. No claim that historical snippets run.
