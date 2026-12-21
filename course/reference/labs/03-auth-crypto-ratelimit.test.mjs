import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PRODUCTION_SCRYPT_PARAMS,
  TEST_SCRYPT_PARAMS,
  getScryptParams,
  hashPassword,
  verifyPassword,
  SessionStore,
  signWebhook,
  verifyWebhook,
  TokenBucketLimiter,
} from './03-auth-crypto-ratelimit.mjs';

describe('Lab 03: Auth, Cryptography, and Rate Limiting', () => {
  it('selects production vs test scrypt parameters correctly', () => {
    assert.equal(getScryptParams('production'), PRODUCTION_SCRYPT_PARAMS);
    assert.equal(getScryptParams('test'), TEST_SCRYPT_PARAMS);
    assert.equal(PRODUCTION_SCRYPT_PARAMS.N, 131_072);
    assert.equal(TEST_SCRYPT_PARAMS.N, 16_384);
  });

  it('hashes and verifies passwords with unique random salts and constant-time comparison', async () => {
    const first = await hashPassword('correct-horse-battery-staple', TEST_SCRYPT_PARAMS);
    const second = await hashPassword('correct-horse-battery-staple', TEST_SCRYPT_PARAMS);

    assert.notEqual(first.salt, second.salt, 'each hash must use a fresh random salt');
    assert.equal(first.hash.equals(second.hash), false);

    assert.equal(
      await verifyPassword('correct-horse-battery-staple', first, TEST_SCRYPT_PARAMS),
      true,
    );
    assert.equal(
      await verifyPassword('wrong-password-attempt', first, TEST_SCRYPT_PARAMS),
      false,
    );
    assert.equal(
      await verifyPassword('any-password', null, TEST_SCRYPT_PARAMS),
      false,
    );
  });

  it('issues opaque SHA-256 digested sessions with expiry and immediate revocation', () => {
    let clock = 1_000_000;
    const store = new SessionStore({ now: () => clock });

    const { token, digest } = store.issue('user_42', 60_000);
    assert.notEqual(token, digest);
    assert.match(token, /^[a-f0-9]{64}$/);
    assert.match(digest, /^[a-f0-9]{64}$/);

    const active = store.authenticate(token);
    assert.equal(active?.userId, 'user_42');
    // Presenting the stored digest instead of the raw token must fail
    assert.equal(store.authenticate(digest), null);

    // Revocation takes effect immediately
    assert.equal(store.revoke(token), true);
    assert.equal(store.authenticate(token), null);

    // Expiry invalidates untouched tokens
    const expiring = store.issue('user_99', 5_000);
    clock += 5_001;
    assert.equal(store.authenticate(expiring.token), null);
  });

  it('verifies HMAC-SHA256 webhook signatures and blocks replay / tampering', () => {
    const secret = 'whsec_0123456789abcdef0123456789abcdef';
    const rawBody = JSON.stringify({ event: 'document.indexed', documentId: 'doc_1' });
    const nowSec = 1_750_000_000;
    const signatureHex = signWebhook({ secret, rawBody, timestampSec: nowSec });

    assert.deepEqual(
      verifyWebhook({ secret, rawBody, signatureHex, timestampSec: nowSec, nowSec }),
      { valid: true },
    );

    // Tampered payload
    assert.deepEqual(
      verifyWebhook({
        secret,
        rawBody: rawBody.replace('doc_1', 'doc_2'),
        signatureHex,
        timestampSec: nowSec,
        nowSec,
      }),
      { valid: false, reason: 'signature_mismatch' },
    );

    // Replayed outside 5-minute window
    assert.deepEqual(
      verifyWebhook({
        secret,
        rawBody,
        signatureHex,
        timestampSec: nowSec - 301,
        nowSec,
      }),
      { valid: false, reason: 'timestamp_outside_window' },
    );
  });

  it('enforces burst capacity and continuous token refill in TokenBucketLimiter', () => {
    let clock = 10_000;
    const limiter = new TokenBucketLimiter({
      capacity: 3,
      refillPerSec: 1,
      now: () => clock,
    });

    assert.equal(limiter.consume('ip:1').allowed, true);
    assert.equal(limiter.consume('ip:1').allowed, true);
    assert.equal(limiter.consume('ip:1').allowed, true);

    const denied = limiter.consume('ip:1');
    assert.equal(denied.allowed, false);
    assert.equal(denied.retryAfterMs, 1000);

    // Independent keys do not interfere
    assert.equal(limiter.consume('ip:2').allowed, true);

    // Advance 1.5 seconds -> 1.5 tokens refilled -> 1 request allowed
    clock += 1500;
    const allowedAgain = limiter.consume('ip:1');
    assert.equal(allowedAgain.allowed, true);
    assert.equal(allowedAgain.remaining, 0);
  });
});
