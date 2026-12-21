import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export class CircuitOpenError extends Error {
  constructor(retryAfterMs) {
    super(`Circuit breaker is OPEN; retry after ${retryAfterMs}ms`);
    this.name = 'CircuitOpenError';
    this.code = 'CIRCUIT_OPEN';
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Three-state Circuit Breaker (CLOSED -> OPEN -> HALF_OPEN -> CLOSED/OPEN).
 */
export class CircuitBreaker {
  #state = 'CLOSED';
  #consecutiveFailures = 0;
  #openedAtMs = 0;
  #halfOpenInFlight = false;
  #failureThreshold;
  #resetTimeoutMs;
  #now;

  constructor({
    failureThreshold = 3,
    resetTimeoutMs = 10_000,
    now = () => Date.now(),
  } = {}) {
    if (failureThreshold < 1 || resetTimeoutMs <= 0) {
      throw new RangeError('failureThreshold >= 1 and resetTimeoutMs > 0 required');
    }
    this.#failureThreshold = failureThreshold;
    this.#resetTimeoutMs = resetTimeoutMs;
    this.#now = now;
  }

  get state() {
    if (
      this.#state === 'OPEN' &&
      this.#now() - this.#openedAtMs >= this.#resetTimeoutMs
    ) {
      return 'HALF_OPEN';
    }
    return this.#state;
  }

  async execute(fn) {
    const currentState = this.state;

    if (currentState === 'OPEN') {
      const remaining = Math.max(
        0,
        this.#resetTimeoutMs - (this.#now() - this.#openedAtMs),
      );
      throw new CircuitOpenError(remaining);
    }

    if (currentState === 'HALF_OPEN') {
      if (this.#halfOpenInFlight) {
        throw new CircuitOpenError(this.#resetTimeoutMs);
      }
      this.#state = 'HALF_OPEN';
      this.#halfOpenInFlight = true;
    }

    try {
      const result = await fn();
      this.#onSuccess();
      return result;
    } catch (err) {
      this.#onFailure();
      throw err;
    } finally {
      this.#halfOpenInFlight = false;
    }
  }

  #onSuccess() {
    this.#consecutiveFailures = 0;
    this.#state = 'CLOSED';
  }

  #onFailure() {
    if (this.#state === 'HALF_OPEN') {
      this.#state = 'OPEN';
      this.#openedAtMs = this.#now();
      return;
    }

    this.#consecutiveFailures += 1;
    if (this.#consecutiveFailures >= this.#failureThreshold) {
      this.#state = 'OPEN';
      this.#openedAtMs = this.#now();
    }
  }
}

/**
 * Computes capped exponential backoff with full jitter:
 * delay in [0, min(maxDelayMs, baseDelayMs * 2^(attempt - 1))].
 */
export function computeBackoffWithJitter({
  attempt,
  baseDelayMs = 100,
  maxDelayMs = 10_000,
  random = Math.random,
}) {
  const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
  return Math.floor(random() * ceiling);
}

export async function retryWithBackoff(
  fn,
  {
    maxAttempts = 4,
    baseDelayMs = 50,
    maxDelayMs = 2_000,
    shouldRetry = () => true,
    random = Math.random,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (attempt === maxAttempts || !shouldRetry(err)) {
        throw err;
      }
      const delayMs = computeBackoffWithJitter({
        attempt,
        baseDelayMs,
        maxDelayMs,
        random,
      });
      await sleep(delayMs);
    }
  }
  throw lastError;
}

/**
 * AsyncLocalStorage-based request context for automatic request-ID propagation
 * across arbitrary async boundaries without manual parameter threading.
 */
const requestStorage = new AsyncLocalStorage();

export function runWithRequestContext(context, fn) {
  const store = {
    requestId: context?.requestId ?? `req_${randomUUID()}`,
    workspaceId: context?.workspaceId ?? null,
  };
  return requestStorage.run(store, fn);
}

export function getRequestContext() {
  return requestStorage.getStore() ?? null;
}

export function createStructuredLogger(sink = (line) => console.log(line)) {
  return {
    log(level, event, fields = {}) {
      const ctx = getRequestContext();
      const record = {
        timestamp: new Date().toISOString(),
        level,
        event,
        requestId: ctx?.requestId ?? null,
        workspaceId: ctx?.workspaceId ?? null,
        ...fields,
      };
      sink(JSON.stringify(record));
      return record;
    },
  };
}
