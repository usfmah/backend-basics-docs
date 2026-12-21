# Curriculum Code Dump and Active Learning Audit

## Scope and result

The audit covered all 92 canonical lessons in `course/curriculum/lessons/`, including conceptual experiments, application code, SQL, configuration, and tests. Before the refactor, 90 lessons contained an instructional code block over 40 lines; the largest measured block was 505 lines, and the set contained 158 oversized blocks. Explanatory prose and source code were counted separately because source volume does not measure teaching depth.

The final structural validator passes on all 92 lessons. It flags any instructional block over 40 lines, excluding Mermaid and explicitly collapsed complete implementations. The current count is zero oversized instructional blocks. It validates exercise structure, unique IDs, hints and solutions, internal routes, prerequisites, code language labels, and assembled reference consistency. Current course-wide counts are 293,143 prose words, 162,896 code words, 251 interactive exercises, and 158 optional complete implementation disclosures.

## Refactoring method

Large demonstrations are split at responsibility boundaries. Each sequence labels its destination file and whether it is an append or replacement, then gives context before and after the code. Exercises are placed near the concepts they use and have progressive hints, a hidden answer, explanation, and verification guidance. Complete files are optional disclosures. Where complete references are stored in `course/reference/`, validation checks their assembly against the instructional fragments.

The website smoke suite covers all 92 routes and the exercise interactions. The automated reference suite passes six standalone lab suites (22 tests). Strict TypeScript compilation, OpenAPI validation, and SQL migration checks pass. See [the progress matrix](progress-matrix.md) for lesson-level coverage.

## Original priority ranking

This ranking records the largest files found before refactoring and explains why practical implementation lessons were prioritized. Line counts are baseline measurements, not current instructional block sizes.

| Lesson | Baseline max block | Why prioritized |
|---|---:|---|
| `docuflow-openapi-integration-journey` | 505 lines | Long practical path with API contract and end-to-end verification |
| `docuflow-production-tests-hardening` | 449 lines | Security, concurrency, and failure test suite |
| `docuflow-quotas-downloads-cleanup` | 315 lines | Cross-layer quota, object integrity, and cleanup behavior |
| `minimal-http-server` | 260 lines | Foundational executable HTTP implementation |
| `docuflow-job-leasing-workers` | 257 lines | Durable worker lease and crash recovery implementation |
| `failure-reproduction-reliability-testing` | 244 lines | Conceptual testing demonstrations |
| `docuflow-shutdown-config-resilience` | 236 lines | Runtime lifecycle and configuration behavior |
| `idempotency-etags-contracts` | 236 lines | HTTP correctness and concurrent request behavior |
| `docuflow-pdf-extraction-pipeline` | 230 lines | Extraction service, worker, and integration test |
| `openapi-contracts` | 224 lines | Contract and code generation demonstration |
