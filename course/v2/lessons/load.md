## Measure a bottleneck before buying another server

Throughput counts completed operations per unit time. Latency measures how long each one waited. Concurrency counts unfinished operations. Raising concurrency can increase throughput until one resource saturates. Further requests then queue, increasing latency.

## Run a bounded local probe

Start DocuFlow from `docuflow-lab` with `source local.sh` then `PORT=3300 npm start`. In another terminal save `flow-lab/load.mjs` and run `node load.mjs` on Node 24 against your own loopback listener.

```js
import assert from 'node:assert/strict'
for (const width of [1, 4]) {
  const times = []
  const start = performance.now()
  async function client() {
    for (let i = 0; i < 40 / width; i++) {
      const before = performance.now()
      const r = await fetch('http://127.0.0.1:3300/health/ready',
                            {signal: AbortSignal.timeout(3000)})
      assert.equal(r.status, 200)
      await r.text()
      times.push(performance.now() - before)
    }
  }
  await Promise.all(Array.from({ length: width }, client))
  times.sort((a,b) => a-b)
  console.log(width, times.length, times[37], 40000 / (performance.now()-start))
}
```

Expect two lines starting with 1 40 and 4 40. The next numbers are nearest-rank p95 milliseconds and requests per second. Index 37 selects observation 38 of 40. Repeat after warmup. A refused connection means the listener is absent or the port differs. This tiny readiness probe says little about S3 throughput.

## Interpret the result

Measure a representative workload before tuning. Collect a CPU sample profile with `PORT=3300 node --cpu-prof dist/main.js` after stopping the old listener. Run the probe and stop with Ctrl+C. A .cpuprofile file records sampled stacks. Idle CPU with slow queries suggests examining database waits. High CPU in parsing suggests limiting work or moving it off the request path.

Adding instances multiplies database pool limits. Five ten-connection pools may use fifty sessions. During a network partition an instance may be alive yet unable to confirm membership. Fail closed. A lagging read replica may lack a recent change, so route read-after-write decisions to the primary.

## Check a synchronization claim

Can a JavaScript mutex in process A protect process B? No. Use a shared database constraint, lock or conditional update. For the next run write down the workload, errors, warmup and queue depth so the comparison is reproducible.
