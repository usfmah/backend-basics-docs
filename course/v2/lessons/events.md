## Two consumers, two delivery contracts

The clerk wants the current status. Accounting wants to act once on every indexed event, even if its service was offline. A server-sent event (SSE) keeps one HTTP response open and sends text frames separated by blank lines. A webhook is a new outbound HTTP request. Losing an intermediate snapshot may be fine for the clerk. Losing the accounting event is different.

## Verify the exact payload

Save `flow-lab/events.mjs` and run `node events.mjs` with Node 24.

```js
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto'
const key = randomBytes(32)
const sign = bytes => createHmac('sha256', key).update(bytes).digest()
const raw = '{"id":"e1","type":"document.indexed"}'
const signature = sign(raw)
console.log(timingSafeEqual(sign(raw), signature))
console.log(timingSafeEqual(sign(raw + ' '), signature))
```

Expect true then false. An HMAC lets two parties sharing a secret authenticate bytes. Verify length before comparing a decoded signature and compute over the original body before parsing. Verification alone permits replay. Insert the event ID and the receiver's business change in one transaction with a unique constraint on the event ID.

## Wire both paths

In `docuflow-lab` add migration 006, delivery.ts and the changes in work.ts and discovery.ts. The trigger inserts a delivery inside the transaction that indexes the document. A poller claims unsent rows for one operator-configured workspace and HTTPS destination. It disables redirects and caps attempts. Keep the destination under operator control, restrict egress and never accept arbitrary customer URLs into this implementation.

```bash
source local.sh
node migrate.mjs
npm test
```

Expect nine tests. One opens a real event stream, reads a frame and cancels. The other substitutes a receiver returning 503 then 204. Confirm identical event IDs. Configure no live destination for this drill. A worker crash after a remote success but before recording sent can cause another delivery.

## Check the stream contract

Each subscriber polls PostgreSQL once per second with a fresh session and membership check. The stream closes after about a minute. Reconnect and read the latest state. For a terminal use curl with -N and a bearer header. Native browser EventSource cannot set a custom Authorization header. A streaming fetch client can.

Estimate queries per second for 500 open streams. Roughly 500 before other traffic, less if calls overlap and are skipped. Consider shared fan-out only when measurements justify it. Keep an authorized initial read so missed notifications cannot permanently hide the current state.
