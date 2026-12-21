## Why a lookup returns someone else's change

An object groups named fields. A variable holding an object gives you a reference to it. Putting that value in a collection still points to the same object. A clerk previewing a rename could accidentally change the authoritative title.

## Make the mistake observable

Save `records.mjs` in `flow-lab` and run `node records.mjs` on Node 24. The assertion library ships with Node.

```js
import assert from 'node:assert/strict'
const row = { id: 'd1', title: 'Rent', workspaceId: 'acme' }
const items = new Map()
items.set(row.id, row)
const preview = { ...items.get('d1'), title: 'Lease' }
assert.equal(preview.title, 'Lease')
assert.equal(items.get('d1').title, 'Rent')
assert.equal(items.get('d2'), undefined)
console.log(items.size)
```

Expect `1`. An assertion compares the actual result on the left with an expected value. A mismatch throws an error and stops this program. `get` returns `undefined` for a missing key. The spread copies top-level fields into a new object, then the last title wins. Nested objects remain shared.

An array preserves a sequence and makes a whole-list filter straightforward. A Map supports direct key lookup without scanning every title in your own code. A Set keeps only unique values, useful for allowed statuses. A queue removes the oldest waiting item first. Choosing a Map alone gives no ordering by modification time.

## Protect a workspace

Replace the preview line with `const preview = items.get('d1')` followed by `preview.title = 'Lease'`. The second assertion now fails. Restore the copy. Implement `find(workspaceId, id)` that returns a copy only when the workspace matches. Assert that Globex looking up d1 gets undefined.

Would a Map keyed only by title solve duplicate detection? Two tenants may both use Rent. Enforce uniqueness within a workspace, and remember that setting the same Map key twice replaces the previous value.
