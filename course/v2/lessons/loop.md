## One slow callback affects other people

The runtime includes the JavaScript engine, memory management, built-in APIs and an event loop that schedules callbacks. JavaScript normally runs one callback at a time on the main thread. The OS can watch sockets while a pool of threads handles work such as many filesystem operations. When results are ready, the main thread still has to run your code.

## Measure a delayed timer

Save `loop.mjs` in `flow-lab`. Run `node loop.mjs` with Node 24. The short busy loop is a local experiment only.

```js
const start = performance.now()
setTimeout(() => console.log('timer', Math.floor(performance.now() - start)), 5)
Promise.resolve().then(() => console.log('promise'))
while (performance.now() - start < 40) {}
console.log('finished')
```

Expect finished, promise, then timer with roughly 40 milliseconds or more. The callback passed to `then` runs in a microtask after the current synchronous stack unwinds. The requested five milliseconds sets an eligibility threshold. It cannot interrupt running JavaScript.

## Choose where work belongs

Delete the loop and repeat. The timer should usually arrive much sooner. A busy machine makes exact timing assertions fragile. Would declaring the loop's function async solve the stall? It still runs synchronously until a suspension point. Even repeated microtasks can starve other callbacks.

DocuFlow can wait for object storage without occupying its main thread. A CPU-heavy parser needs a different plan. Split bounded work into chunks, use a worker thread, or run a separate process for stronger isolation. Each option introduces scheduling and data-transfer costs. Before deciding, compare the health endpoint's latency with and without concurrent parsing.
