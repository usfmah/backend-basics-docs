import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CircuitBreaker,
  CircuitOpenError,
  computeBackoffWithJitter,
  retryWithBackoff,
  runWithRequestContext,
  getRequestContext,
  createStructuredLogger,
} from './06-circuit-breaker-context.mjs';

describe('Lab 06: Circuit Breaker, Backoff with Jitter, and Request Context', () => {
  it('transitions CLOSED -> OPEN -> HALF_OPEN -> CLOSED and re-opens on probe failure', async () => {
    let clock = 1_000;
    const breaker = new CircuitBreaker({
      failureThreshold: 2,
      resetTimeoutMs: 5_000,
      now: () => clock,
    });

    assert.equal(breaker.state, 'CLOSED');

    // Two consecutive failures trip the breaker to OPEN
    await assert.rejects(() => breaker.execute(async () => { throw new Error('fail 1'); }));
    assert.equal(breaker.state, 'CLOSED');
    await assert.rejects(() => breaker.execute(async () => { throw new Error('fail 2'); }));
    assert.equal(breaker.state, 'OPEN');

    // Fast-fail while OPEN without calling upstream
    let upstreamCalled = false;
    await assert.rejects(
      () =>
        breaker.execute(async () => {
          upstreamCalled = true;
          return 'ok';
        }),
      (err) => err instanceof CircuitOpenError && err.retryAfterMs === 5_000,
    );
    assert.equal(upstreamCalled, false);

    // Advance past reset timeout -> HALF_OPEN probe fails -> immediately re-opens
    clock += 5_000;
    assert.equal(breaker.state, 'HALF_OPEN');
    await assert.rejects(() => breaker.execute(async () => { throw new Error('probe fail'); }));
    assert.equal(breaker.state, 'OPEN');

    // Advance past reset timeout again -> HALF_OPEN probe succeeds -> CLOSED
    clock += 5_000;
    assert.equal(breaker.state, 'HALF_OPEN');
    const value = await breaker.execute(async () => 'upstream-healthy');
    assert.equal(value, 'upstream-healthy');
    assert.equal(breaker.state, 'CLOSED');
  });

  it('retries transient failures using capped exponential backoff with jitter', async () => {
    assert.equal(
      computeBackoffWithJitter({
        attempt: 1,
        baseDelayMs: 100,
        maxDelayMs: 1000,
        random: () => 0.5,
      }),
      50,
    );
    assert.equal(
      computeBackoffWithJitter({
        attempt: 6,
        baseDelayMs: 100,
        maxDelayMs: 1000,
        random: () => 0.99,
      }),
      990,
    );

    const slept = [];
    let attempts = 0;

    const result = await retryWithBackoff(
      async () => {
        attempts++;
        if (attempts < 3) throw new Error('transient');
        return 'done';
      },
      {
        maxAttempts: 4,
        baseDelayMs: 100,
        maxDelayMs: 1_000,
        random: () => 0.5,
        sleep: async (ms) => {
          slept.push(ms);
        },
      },
    );

    assert.equal(result, 'done');
    assert.equal(attempts, 3);
    assert.deepEqual(slept, [50, 100]);
  });

  it('propagates requestId cleanly across concurrent interleaved async flows', async () => {
    const emitted = [];
    const logger = createStructuredLogger((line) => emitted.push(JSON.parse(line)));

    const simulateRequest = (requestId, workspaceId, delayMs) =>
      runWithRequestContext({ requestId, workspaceId }, async () => {
        logger.log('info', 'request_started');
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        const inner = getRequestContext();
        logger.log('info', 'request_finished');
        return inner;
      });

    const [ctxA, ctxB] = await Promise.all([
      simulateRequest('req_alpha', 'ws_1', 30),
      simulateRequest('req_beta', 'ws_2', 10),
    ]);

    assert.deepEqual(ctxA, { requestId: 'req_alpha', workspaceId: 'ws_1' });
    assert.deepEqual(ctxB, { requestId: 'req_beta', workspaceId: 'ws_2' });

    const alphaLogs = emitted.filter((e) => e.requestId === 'req_alpha');
    const betaLogs = emitted.filter((e) => e.requestId === 'req_beta');
    assert.equal(alphaLogs.length, 2);
    assert.equal(betaLogs.length, 2);
    assert.ok(alphaLogs.every((e) => e.workspaceId === 'ws_1'));
    assert.ok(betaLogs.every((e) => e.workspaceId === 'ws_2'));
    assert.equal(getRequestContext(), null);
  });
});
