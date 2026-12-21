## Locate the delay

A user reports that upload took five seconds. A log records a discrete event. A metric aggregates numbers over time. A trace links timed operations, called spans, across components. A request ID joins events for one request, while a trace can show the parent request waiting on an object-store child span.

## Compute a useful signal

Save `flow-lab/signals.mjs` and run `node signals.mjs` with Node 24.

```js
const requests = [{ms: 10, code: 200}, {ms: 990, code: 503}]
const failures = requests.filter(r => r.code >= 500).length
console.log(failures / requests.length)
console.log(requests.reduce((sum,r) => sum + r.ms, 0) / requests.length)
```

Expect 0.5 and 500. Neither request took 500 ms. The average hides the slow request. Keep latency buckets to estimate percentiles and report sample size. A service-level indicator measures a user outcome. An objective might require 99.9% successful eligible requests across 30 days. Define eligible traffic before evaluating it.

## Instrument DocuFlow

Plan `src/runtime.ts` as shared configuration for tests and production. Assign X-Request-ID before routing. On response finish emit one JSON event containing method, duration, status and ID. Avoid bodies, tokens and signed URLs. Use low-cardinality route templates for metrics. A distinct time series per request ID grows without bound.

Health answers whether the process can respond. Readiness probes PostgreSQL with a bounded query. The reference counters reset on restart, include probes and count finished responses only. A separate worker signal should track oldest queued age. Add distributed tracing when you need a breakdown across boundaries. The included request ID alone cannot provide that.

## Diagnose a failure

Draw a timeline with 15 ms validation, 800 ms object read and 20 ms SQL execution in sequence. What improvement follows from halving SQL time? Only 10 ms. Verify the spans are sequential before summing them. For parallel spans examine the longest dependent path.
