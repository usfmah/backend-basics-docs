## The result arrives later

A file read can take much longer than adding two numbers. Node can start a read and let other work run. A Promise represents a pending result that eventually fulfills with a value or rejects with a reason. Ignoring it can hide a failure until after the caller believes a document was accepted.

## Track the order

Save `promises.mjs` in `flow-lab`. Run `node promises.mjs` on Node 24. Leave `no-invoice-here.txt` absent.

```js
import { readFile } from 'node:fs/promises'
async function inspect(path) {
  try {
    const text = await readFile(path, 'utf8')
    return text.length
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing'
    throw error
  }
}
const pending = inspect('no-invoice-here.txt')
console.log('started')
console.log(await pending)
```

Expect `started` then `missing`. An async function always returns a promise. The first await suspends that function, letting the caller assign pending. The second awaits the returned promise. A rejected read resumes inside catch. The error code distinguishes absence from permission failure. Throwing sends unexpected failures back to the caller.

## Decide what may overlap

In DocuFlow, reading two independent objects can overlap. Recording successful verification must wait for the corresponding read. `Promise.all([inspect('a'), inspect('b')])` keeps results in input order. If one rejects, the combined promise rejects and the other operation may still finish.

Change the path to `plan.txt` and predict the number including the newline. Then run two independent reads with Promise.all and print the results. Why avoid starting a million reads together? Each pending request consumes resources. A worker pool can cap how many remain active.
