## Characters do not specify storage cost

A byte contains eight bits. A file is a sequence of bytes. Text becomes bytes through an encoding such as UTF-8. A Buffer is Node's byte container. Streams let you handle pieces incrementally so an entire file need not occupy memory at once.

## Split one character across reads

Save `flow-lab/bytes.mjs` and run `node bytes.mjs` with Node 24.

```js
import { Readable } from 'node:stream'
const data = Buffer.from('A€')
console.log('A€'.length, data.length)
const chunks = Readable.from([data.subarray(0, 2), data.subarray(2)])
const decoder = new TextDecoder('utf-8', { fatal: true })
let result = ''
for await (const part of chunks) result += decoder.decode(part, { stream: true })
console.log(result + decoder.decode())
```

Expect `2 4` and A€. The first chunk ends inside the three-byte euro sign. Streaming mode retains unfinished bytes. The last decode flushes the decoder. Drop the second chunk and flush again. Fatal decoding rejects truncated input.

## Place limits before buffering

DocuFlow starts with a JSON field for short text. Limit the decoded content to 65,536 UTF-8 bytes and cap the entire request at the parser and proxy as well. Escaping can make the JSON larger than the text. The smaller applicable limit wins. Binary PDFs require a different protocol and parser.

Multipart form data uses boundary markers and headers to separate fields and files in one HTTP body. Stream the file part to a bounded destination. Backpressure means a slow destination asks an upstream producer to pause. S3 multipart upload instead accepts numbered parts in separate requests and assembles them at completion. Abort abandoned uploads to bound costs.

## Design a quota

Two 40 KiB uploads simultaneously check a workspace with 60 KiB free. Why can both appear valid? The reads race. Reserve bytes with a conditional database update before accepting data, finalize the reservation after verification and expire abandoned reservations. The reference service limits each document only. Add a test for the combined limit before implementing a tenant storage budget.
