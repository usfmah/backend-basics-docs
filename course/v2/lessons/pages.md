## A list is a representation too

Suppose Acme has three pending records and two indexed ones. Filtering for pending and asking for page size two should report three matches, two results and another page. Counting after slicing would lose the information the Next button needs.

## Follow the collection

Save `flow-lab/pages.mjs` and run `node pages.mjs` with Node 24.

```js
const states = ['pending','indexed','pending','indexed','pending']
const matches = states.filter(s => s === 'pending')
const limit = 2, offset = 0
const data = matches.slice(offset, offset + limit)
console.log(matches.length, data.length, offset + data.length < matches.length)
```

Expect `3 2 true`. Slice excludes its upper bound. A new row inserted at the front between page requests shifts offsets. For a busy feed, request records after a stable pair such as last modification time and ID, with an explicit rule for ties. Mutable timestamps can still move rows.

## Complete the in-memory API

In the DocuFlow project, add listByWorkspace to the store. Scope before filtering. In the controller accept only known status values, decimal limit 1–100 and offset 0–100000. Reject fractions, negatives and repeated parameters. Serialize the result, hash that representation and quote the digest as an ETag. When the client returns that exact validator in If-None-Match, send 304 without a body. The simple comparison in the lab handles a single exact tag. HTTP also defines lists, wildcard and weak matching.

Keep private responses out of shared caches. Require revalidation for sensitive reads. A hash identifies a version for comparison. Anyone holding one still needs authorization.

Implement the tests shown in the panel. Run from `docuflow-lab` with the dependencies installed in the Nest lesson.

```bash
npm test
PORT=3300 npm start
```

In another terminal run the following while the server is listening.

```bash
base=http://127.0.0.1:3300/api/v1/workspaces/acme/documents
curl -i -H 'Content-Type: application/json' -d '{"title":"Rent","mimeType":"text/plain"}' "$base"
curl -i "$base?limit=1"
```

Expect 201 then 200 with one record. Repeat the GET with `-H 'If-None-Match: "VALUE"'` using the digest from that GET. Expect 304. Restart and list again. Why is the result empty? The Map belonged to the previous process. Stop the listener before continuing.
