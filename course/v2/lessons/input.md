## A type annotation cannot inspect JSON

The network carries bytes. A JSON parser turns them into values. A valid JSON number still fails a title contract. A data transfer object (DTO) describes the allowed fields crossing this boundary. Runtime validation must enforce that description before a method calls a string operation or writes a row.

## Reduce an unknown value

Save `flow-lab/input.mjs`. Run `node input.mjs` with Node 24.

```js
import assert from 'node:assert/strict'
function rename(body) {
  if (!body || typeof body.title !== 'string' ||
      Object.keys(body).length !== 1 || !body.title.trim()) {
    throw new Error('invalid rename')
  }
  return { title: body.title.trim() }
}
assert.deepEqual(rename(JSON.parse('{"title":" A "}')), { title: 'A' })
assert.throws(() => rename({ title: 4 }))
assert.throws(() => rename({ title: 'A', workspaceId: 'globex' }))
console.log('accepted one field')
```

Expect the final message. Short-circuit evaluation stops on the first true condition. Reading trim is safe only after the type check. Returning a new object constrains the update even if another caller later adds fields.

## Put rejection before mutation

Add a helper to `src/documents/documents.controller.ts`. Accept a trimmed nonblank title with a raw limit of 160 UTF-16 code units. Allow `mimeType` only at creation and require `text/plain`. Throw BadRequestException for invalid shapes. The controller translates failures into HTTP responses. Reserve status transitions and workspace ownership for server code. Never spread a request into the stored record.

An explicit helper makes a small contract easy to audit. Larger applications often centralize validation in a pipe. Middleware can add correlation information before route handling, but a general logging middleware should avoid recording credentials or request bodies.

## Check the failure mode

Add a Supertest assertion for PATCH with a valid title plus workspaceId. Expect 400 and verify the original record remains accessible to Acme. A 500 on a numeric title usually means a method ran before checking the type. Would trimming a string remove SQL injection risk? No. Keep data separate from SQL syntax using parameters in the repository.
