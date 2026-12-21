## When the last invoice vanishes

A program is a set of instructions on disk. A process is a running instance with an operating system identifier, open resources and its own virtual address space. A thread is a path of execution through that process. Threads in one process can share memory. Starting another copy of Node normally gives you a separate heap, the memory holding JavaScript objects.

## Run the same program twice

In a fresh `flow-lab` directory or the one from phase zero, save `process.mjs`. Run `node process.mjs` twice in the same terminal with Node 24.

```js
import { appendFile, readFile } from 'node:fs/promises'
const docs = []
docs.push('invoice')
await appendFile('seen.log', 'invoice\n')
const history = await readFile('seen.log', 'utf8')
console.log(process.pid, docs.length, history.trim().split('\n').length)
```

On a clean run expect a process ID followed by `1 1`, then an ID followed by `1 2`. Appending creates the file if necessary. The array starts empty each time. The OS translates a file path to storage and may cache writes in memory. A completed append alone gives no multi-file transaction or promise of surviving sudden power loss.

## Test your assumptions

Run from the parent directory using `node flow-lab/process.mjs`. A separate log appears there because relative data paths use the working directory. A permissions error means the process cannot write to that location. Use a directory you own.

Sketch what happens if two DocuFlow processes each hold a Map and a load balancer sends the create request to one and the read to the other. Can both be healthy while a user gets a missing invoice? Yes. Shared durable state will solve this class of disagreement. Writing one local file per machine would still split the history.
