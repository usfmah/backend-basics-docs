## Give the stream a grammar

How does a server distinguish a request for health from one for invoices? HTTP defines methods, targets, headers and message bodies. In HTTP/1.1 a request begins with a line such as `GET /health HTTP/1.1`. Header lines describe the request. A blank line ends the headers. Rules including Content-Length or chunked encoding determine where a body ends.

```mermaid
sequenceDiagram
  participant C as Client
  participant S as DocuFlow
  C->>S: TCP connection
  C->>S: GET /health
  S-->>C: 200 and JSON
```

On a public HTTPS connection, TLS normally runs before HTTP over TCP. It authenticates the server certificate against the hostname and a trusted issuer and protects message confidentiality and integrity in transit. It does not decide which workspace the user can read. HTTP/3 uses QUIC over UDP instead of this TCP sequence.

## Implement the exchange

Save `http.mjs` in `flow-lab` and run `node http.mjs` on Node 24.

```js
import { createServer } from 'node:http'
import { once } from 'node:events'
import assert from 'node:assert/strict'
const server = createServer((req, res) => {
  const found = req.method === 'GET' && req.url === '/health'
  res.writeHead(found ? 200 : 404, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ status: found ? 'ok' : 'missing' }))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const base = 'http://127.0.0.1:' + server.address().port
  const response = await fetch(base + '/health')
  assert.equal(response.status, 200)
  console.log(await response.json())
  assert.equal((await fetch(base + '/lost')).status, 404)
} finally { server.close() }
```

Expect an object with status `ok`. Node parses bytes and calls your handler once per request. The first argument carries input, the second writes the response. JSON.stringify serializes a value to text. The client parses that text back into a value. A 404 still fulfills the fetch promise, so check the status explicitly.

## Find the routing bug

Change the first URL to `/health?probe=1`. The assertion fails because the raw URL includes the query. Compare the pathname from `new URL(req.url, 'http://localhost')` instead. Why close in finally? An assertion can throw and leave a listener running. Carry both the successful probe and the missing-route case into DocuFlow.
