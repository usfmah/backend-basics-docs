## Prove identity once

A password is a secret people may reuse. Storing it directly makes a database leak immediately dangerous. A password verifier is the result of a deliberately expensive derivation. A fresh random salt per user lets equal passwords produce different stored results. Keep the salt beside the verifier. The salt need not be secret.

## Calculate a verifier locally

Save `flow-lab/login.mjs` and run `node login.mjs` using Node 24. The input below is synthetic. This example consumes roughly 128 MiB plus overhead per active derivation.

```js
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
const derive = promisify(scrypt)
const salt = randomBytes(32)
const options = { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 ** 2 }
const check = value => derive(value, salt, 64, options)
const saved = await check('example only')
console.log(timingSafeEqual(saved, await check('example only')))
console.log(timingSafeEqual(saved, await check('different')))
```

Expect true then false. N, r and p control work and memory. maxmem is the library's ceiling. A parameter error can mean that ceiling is too low. The comparison accepts equal-length buffers. It does not make the rest of the login route constant time. Use a dummy derivation for an unknown user and the same failure message for both cases.

## Issue a session in DocuFlow

Plan migration 002 with users, memberships and sessions. In `src/identity.ts` use the asynchronous function above. After success return a fresh random token once. Store its SHA-256 digest, account and expiration. A high-entropy generated token can use a fast digest because it is not chosen from memorable phrases. Each request supplies the original as a bearer credential. Anyone holding it can use it. Delete the digest on logout.

A signed JWT carries claims that a recipient can verify with a trusted key. Enforce algorithm, issuer, audience and expiry. Its payload is usually readable. Immediate role changes still require fresh information. An API key typically names an integration and should have scopes, rotation and revocation. DocuFlow uses database sessions for immediate revocation.

## Budget the check

Estimate the memory needed for eight simultaneous password checks. Roughly one GiB before application overhead. Why limit active checks as well as requests per minute? A burst can exhaust memory inside a single second.
