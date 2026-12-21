## What does localhost identify?

A client initiates communication. A server waits for it. They are roles, so both can run on the same machine. DNS maps a name to records such as IP addresses. The OS can also resolve names through a local hosts file. An IP address helps route packets to a machine. A port helps its network stack deliver traffic to a listening program.

TCP creates an ordered byte stream between endpoints. The client sends SYN, the listener replies SYN-ACK and the client acknowledges it. TCP handles lost segments by retransmitting. It has no knowledge of invoice boundaries. A socket is a program's handle to a network endpoint.

## Connect two sockets

Save `network.mjs` in `flow-lab` and run `node network.mjs` with Node 24. Everything stays on the loopback interface.

```js
import { createServer, connect } from 'node:net'
import { once } from 'node:events'
import { lookup } from 'node:dns/promises'
console.log((await lookup('localhost')).address)
const server = createServer(socket => socket.end('ok'))
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const socket = connect(server.address().port, '127.0.0.1')
let result = ''
for await (const part of socket) result += part.toString()
console.log(result)
server.close()
```

Expect a local address such as `::1` or `127.0.0.1` followed by `ok`. Port zero asks the OS to choose a free port. The client reads until the peer ends the stream. One write may arrive over several reads. This ASCII example avoids the problem of splitting a multibyte character.

## Diagnose the layer

Log the selected port and repeat the run. Why might it change? The OS allocates an available port each time. Try connecting to the old port after shutdown on your own machine. A refused connection usually means no listener there. A name resolution error occurs earlier. For DocuFlow use an explicit loopback address so a client choosing IPv6 cannot accidentally miss an IPv4-only listener.
