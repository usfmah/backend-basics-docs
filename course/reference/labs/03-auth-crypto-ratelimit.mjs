import {
  createHash,
  createHmac,
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
} from 'node:crypto';

/**
 * Production scrypt parameters matching the DocuFlow security blueprint:
 * N = 2^17 (131072), r = 8, p = 1 (~128 MiB memory hardness).
 */
export const PRODUCTION_SCRYPT_PARAMS = Object.freeze({
  N: 131_072,
  r: 8,
  p: 1,
  keylen: 64,
  maxmem: 160 * 1024 * 1024,
});

/**
 * Lighter scrypt parameters for fast unit tests (N = 2^14 = 16384).
 * Never use in production password storage.
 */
export const TEST_SCRYPT_PARAMS = Object.freeze({
  N: 16_384,
  r: 8,
  p: 1,
  keylen: 64,
  maxmem: 32 * 1024 * 1024,
});

export function getScryptParams(env = process.env.NODE_ENV) {
  return env === 'test' ? TEST_SCRYPT_PARAMS : PRODUCTION_SCRYPT_PARAMS;
}

function deriveScrypt(password, saltHex, params) {
  return new Promise((resolve, reject) => {
    scryptCallback(
      password,
      saltHex,
      params.keylen,
      { N: params.N, r: params.r, p: params.p, maxmem: params.maxmem },
      (err, derivedKey) => (err ? reject(err) : resolve(derivedKey)),
    );
  });
}

export async function hashPassword(password, params = PRODUCTION_SCRYPT_PARAMS) {
  if (typeof password !== 'string' || password.length === 0 || password.length > 256) {
    throw new RangeError('Password must be a non-empty string of at most 256 characters');
  }
  const salt = randomBytes(32).toString('hex');
  const hash = await deriveScrypt(password, salt, params);
  return { salt, hash };
}

export async function verifyPassword(
  password,
  stored,
  params = PRODUCTION_SCRYPT_PARAMS,
) {
  if (typeof password !== 'string' || password.length > 256) {
    return false;
  }
  // Always run scrypt even when the account does not exist to equalize timing.
  const salt = stored?.salt ?? randomBytes(32).toString('hex');
  const candidate = await deriveScrypt(password, salt, params);
  if (!stored?.hash || stored.hash.length !== candidate.length) {
    return false;
  }
  return timingSafeEqual(stored.hash, candidate);
}

/**
 * Opaque bearer session tokens:
 * - Client receives 32 random bytes as 64 hex chars.
 * - Server stores ONLY the SHA-256 digest so a read-only DB leak cannot hijack sessions.
 */
export function generateOpaqueToken() {
  return randomBytes(32).toString('hex');
}

export function digestSessionToken(rawToken) {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export class SessionStore {
  #sessions = new Map();
  #now;

  constructor({ now = () => Date.now() } = {}) {
    this.#now = now;
  }

  issue(userId, ttlMs = 3_600_000) {
    const token = generateOpaqueToken();
    const digest = digestSessionToken(token);
    this.#sessions.set(digest, {
      userId,
      expiresAt: this.#now() + ttlMs,
    });
    return { token, digest };
  }

  authenticate(rawToken) {
    if (typeof rawToken !== 'string' || !/^[a-f0-9]{64}$/.test(rawToken)) {
      return null;
    }
    const digest = digestSessionToken(rawToken);
    const session = this.#sessions.get(digest);
    if (!session) return null;
    if (session.expiresAt <= this.#now()) {
      this.#sessions.delete(digest);
      return null;
    }
    return { userId: session.userId, expiresAt: session.expiresAt };
  }

  revoke(rawToken) {
    if (typeof rawToken !== 'string') return false;
    return this.#sessions.delete(digestSessionToken(rawToken));
  }
}

/**
 * HMAC-SHA256 webhook signing & verification with timestamp replay protection.
 * Canonical signed input: `${timestampSec}.${rawBody}`
 */
export function signWebhook({ secret, rawBody, timestampSec }) {
  const signedInput = `${timestampSec}.${rawBody}`;
  return createHmac('sha256', secret).update(signedInput, 'utf8').digest('hex');
}

export function verifyWebhook({
  secret,
  rawBody,
  signatureHex,
  timestampSec,
  nowSec = Math.floor(Date.now() / 1000),
  maxSkewSec = 300,
}) {
  if (
    typeof secret !== 'string' ||
    typeof rawBody !== 'string' ||
    typeof signatureHex !== 'string' ||
    !Number.isInteger(timestampSec)
  ) {
    return { valid: false, reason: 'invalid_inputs' };
  }

  if (Math.abs(nowSec - timestampSec) > maxSkewSec) {
    return { valid: false, reason: 'timestamp_outside_window' };
  }

  if (!/^[a-f0-9]{64}$/i.test(signatureHex)) {
    return { valid: false, reason: 'malformed_signature' };
  }

  const expectedHex = signWebhook({ secret, rawBody, timestampSec });
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(signatureHex, 'hex');

  if (
    expectedBuf.length !== providedBuf.length ||
    !timingSafeEqual(expectedBuf, providedBuf)
  ) {
    return { valid: false, reason: 'signature_mismatch' };
  }

  return { valid: true };
}

/**
 * In-memory Token Bucket rate limiter with continuous refill.
 */
export class TokenBucketLimiter {
  #buckets = new Map();
  #capacity;
  #refillPerSec;
  #now;

  constructor({ capacity, refillPerSec, now = () => Date.now() }) {
    if (capacity <= 0 || refillPerSec <= 0) {
      throw new RangeError('capacity and refillPerSec must be positive');
    }
    this.#capacity = capacity;
    this.#refillPerSec = refillPerSec;
    this.#now = now;
  }

  consume(key, cost = 1) {
    const currentTime = this.#now();
    let bucket = this.#buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.#capacity, lastRefillMs: currentTime };
      this.#buckets.set(key, bucket);
    }

    const elapsedSec = Math.max(0, (currentTime - bucket.lastRefillMs) / 1000);
    bucket.tokens = Math.min(
      this.#capacity,
      bucket.tokens + elapsedSec * this.#refillPerSec,
    );
    bucket.lastRefillMs = currentTime;

    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens),
        retryAfterMs: 0,
      };
    }

    const deficit = cost - bucket.tokens;
    const retryAfterMs = Math.ceil((deficit / this.#refillPerSec) * 1000);
    return {
      allowed: false,
      remaining: 0,
      retryAfterMs,
    };
  }
}
