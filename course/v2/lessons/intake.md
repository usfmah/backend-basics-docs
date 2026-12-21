## Can a clerk complete the whole job?

A storage test can pass while the public route still returns the wrong shape. Exercise the actual HTTP listener as a client. Keep the server and client in separate terminals. Use only synthetic data. The program creates one fresh document per run and leaves it for inspection.

## Set up the fixture

Use your DocuFlow project through the [events milestone](/lesson/events), Node 24, Docker Compose and Bash. In the server terminal run these from the project root. If you already created alex, skip the three lines starting with read, INITIAL_PASSWORD and unset and reuse that disposable password.

```bash
docker compose up -d --wait
source local.sh
node migrate.mjs
npm test
read -rs INITIAL_PASSWORD
INITIAL_PASSWORD="$INITIAL_PASSWORD" node invite.mjs alex acme writer
unset INITIAL_PASSWORD
PORT=3300 npm start
```

The test suite prepares the emulator bucket. Type at least fifteen characters at the silent password prompt. If an earlier server is still listening, stop it before launching this one.

## Write the client

Save the following as `flow-lab/intake.mjs`. First write through the create call and inspect the response. Then add the cross-workspace denial and upload. Finish with polling, search and download. A failed assertion should stop the exercise at the first unexpected response.

```js
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
const origin = 'http://127.0.0.1:3300'
let token
async function call(method, path, expected, body) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = 'Bearer ' + token
  const response = await fetch(origin + path, {
    method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(5000)
  })
  assert.equal(response.status, expected, method + ' ' + path + ' returned ' + response.status)
  if (expected !== 204) return response.json()
}
token = (await call('POST', '/sessions', 201, {
  login: 'alex', password: process.env.LAB_PASSWORD
})).token
try {
  const root = '/api/v1/workspaces/acme'
  const collection = root + '/documents'
  const title = randomUUID()
  const { id } = await call('POST', collection, 201, { title, mimeType: 'text/plain' })
  const item = collection + '/' + id
  await call('GET', item.replace('/acme/', '/globex/'), 403)
  const text = 'lantern ' + title.replaceAll('-', '')
  await call('PUT', item + '/content', 200, { text })
  await call('PUT', item + '/content', 200, { text })
  for (let i = 0; i < 30; i++) {
    const { status } = await call('GET', item, 200)
    if (status === 'INDEXED') break
    assert.notEqual(status, 'FAILED')
    await sleep(500)
  }
  assert.equal((await call('GET', item, 200)).status, 'INDEXED')
  const matches = await call('GET', root + '/search?q=' + text.split(' ')[1], 200)
  assert.ok(matches.some(row => row.id === id))
  const { url } = await call('GET', item + '/download', 200)
  const download = await fetch(url, { signal: AbortSignal.timeout(5000) })
  assert.equal(download.status, 200)
  assert.equal(await download.text(), text)
  console.log('Verified', id)
} finally {
  await call('DELETE', '/sessions', 204)
}
```

In the client terminal from flow-lab run the following. Enter the same password. Keep the signed URL separate from the normal API helper so you never forward an API credential to storage.

```bash
read -rs LAB_PASSWORD
LAB_PASSWORD="$LAB_PASSWORD" node intake.mjs
unset LAB_PASSWORD
```

Expect Verified and a document ID. A 401 at login suggests a missing fixture or password mismatch. If the job remains queued, check the worker process, its database connection and the oldest due time. A failed download after successful indexing points to the signing endpoint, object availability or expiry.

## Change one assumption

Replace the second upload with different text and change its expected status to 409. The downloaded bytes should still match the original. Why can a successful upload precede an empty search result? Acceptance records durable work. The search query deliberately includes only indexed documents.
