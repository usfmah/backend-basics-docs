## When a worker returns too late

A worker claims attempt one, pauses for 70 seconds and loses its one-minute lease. Attempt two succeeds. If attempt one now records a failure by document ID alone it overwrites the newer success. A fencing check compares the claimant's attempt with the current value before accepting a result.

## Reproduce the stale write

Save `flow-lab/recovery.mjs` and run `node recovery.mjs` on Node 24.

```js
import assert from 'node:assert/strict'
const job = { attempt: 2, state: 'PROCESSING' }
function finish(attempt, state) {
  if (job.attempt !== attempt || job.state !== 'PROCESSING') return false
  job.state = state
  return true
}
assert.equal(finish(2, 'INDEXED'), true)
assert.equal(finish(1, 'FAILED'), false)
console.log(job.state)
```

Expect INDEXED. The check and write share one synchronous turn here. Across processes they must share one conditional SQL update. Reading the state in one query and writing it in another reopens the race.

## Make retries finite

Add migration 004, `src/work.ts` and the Worker provider in AppModule. Update the object adapter so only an empty object key can transition to QUEUED. Recheck the winning record if a concurrent request won. The worker claims one due row, fetches and verifies bytes, and saves searchable text only if the attempt still owns the row.

```bash
source local.sh
node migrate.mjs
npm test
```

Expect five passing tests including an injected transient error. The test advances due time directly, then starts two claimants. Exactly one should acquire the job. Live polling is disabled during tests to keep control of scheduling.

Failures wait two then four seconds before the next read. After three failed reads, FAILED acts as a dead-letter state. With several workers add randomized jitter to reduce synchronized retries. Repeated work is possible under at-least-once processing. Idempotence makes identical completions safe.

## Practice recovery

Make the injected reader fail on every attempt. Move due into the past between runs and assert FAILED. Inspect the stored key and storage service before manually requeuing with attempts reset. Why avoid automatic infinite retries? A permanently missing object would occupy capacity needed by valid work.
