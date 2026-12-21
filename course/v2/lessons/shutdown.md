## Give every wait an owner

A client disconnects after two seconds. The server may still be writing to storage. A timeout bounds how long one participant waits. Cancellation asks work to stop. Neither guarantees an external write was undone.

## Cancel a pending wait

Save `flow-lab/shutdown.mjs` and run `node shutdown.mjs` with Node 24.

```js
import { setTimeout as delay } from 'node:timers/promises'
const controller = new AbortController()
const timer = setTimeout(() => controller.abort(), 20)
try {
  await delay(500, null, { signal: controller.signal })
} catch (error) {
  if (error.name !== 'AbortError') throw error
  console.log('cancelled')
} finally { clearTimeout(timer) }
```

Expect cancelled. Only an API that observes the signal can react. Allocate one overall deadline and spend what remains on bounded attempts. Avoid nested retry loops. A circuit breaker opens after repeated failures to fail fast, allows a limited half-open probe after cooldown and closes after recovery. A low-volume service may learn more from simple timeouts and alerts first.

## Drain the service

In `docuflow-lab` add runtime.ts, update main.ts, the health controller and shared test setup. Enable Nest shutdown hooks so the worker clears its interval, waits for pending work and lets the pool close. Validate DATABASE_URL and bucket configuration before serving. Keep secrets outside the image. HTTP header and body receipt timeouts do not impose a deadline on handler execution.

```bash
source local.sh
npm test
PORT=3300 npm start
```

Expect seven passing tests. In a second terminal run `curl -i http://127.0.0.1:3300/health/ready`. Find the X-Request-ID in the first terminal's JSON log. Press Ctrl+C there and confirm the listener closes.

## Test a harder shutdown

In a disposable instance send SIGTERM to the Node process during processing. Verify that a completed job stays indexed or that an unfinished lease can be reclaimed after expiry. What happens on SIGKILL? No JavaScript cleanup runs. Durability depends on the database and recovery path. Give orchestrators enough grace time and drain new traffic before termination.
