## Prerequisites and Learning Objectives

Before starting this lesson, make sure you have completed [JWTs, Access and Refresh Tokens, and API Keys](/lesson/jwt-refresh-api-keys) and [Stateful Sessions, Cookies, and Opaque Bearer Tokens](/lesson/sessions-cookies-bearer-tokens).

By the end of this lesson, you will be able to:

- Distinguish **delegated authorization (OAuth 2.0)** from **federated authentication (OpenID Connect / OIDC)** and explain why raw OAuth 2.0 alone is not an authentication protocol.
- Identify the four OAuth 2.0 roles (**Resource Owner**, **Client**, **Authorization Server**, **Resource Server**) and separate front-channel browser redirects from back-channel server-to-server exchanges.
- Trace every step of the **Authorization Code Flow with PKCE** (`code_verifier` and `code_challenge = BASE64URL(SHA-256(code_verifier))`) and explain why legacy Implicit and Password grants are deprecated.
- Defend against **login CSRF**, **authorization code interception**, **open redirects**, and **token replay** using `state`, `nonce`, PKCE, and exact `redirect_uri` matching.
- Verify an **OpenID Connect ID Token** against a provider's **JWKS (JSON Web Key Set)** and decide when to use OAuth 2.0 / OIDC versus first-party sessions.

---

## The Motivating Engineering Problem

::::visualization{id="trace-oauth-pkce" kind="auth" title="OAuth authorization code with PKCE across trust boundaries"}
::::

Before OAuth 2.0 existed, if a new scheduling app wanted to import your Google Calendar events or a document importer wanted to pull files from your GitHub repositories, it asked for something terrifying: **"Enter your Google email and Google password right here."**

That anti-pattern—called the **password anti-pattern**—broke every principle of least privilege:
1. The third-party app now possessed your master password and could read your private emails, delete repositories, or change your account recovery settings.
2. You could not revoke the third-party app's access without changing your master password everywhere.
3. If the third-party app was breached, attackers gained full access to your Google or GitHub account.

**OAuth 2.0** solved this by introducing **delegated authorization**: a way for a user to grant a third-party application *limited, revocable, scoped access* (such as `calendar.readonly`) to an API without ever sharing their password with that application.

Shortly afterward, developers realized they also wanted **"Sign in with Google / GitHub / Okta"** so users wouldn't need to invent yet another password for every SaaS tool. Because OAuth 2.0 only defines *authorization* (getting an access token to call an API) and does not standardize *who the user is*, **OpenID Connect (OIDC)** was layered cleanly on top of OAuth 2.0 to provide standardized cryptographic identity assertions (**ID tokens**).

---

## The Four Roles and Two Channels

OAuth 2.0 defines four distinct actors. Mixing them up is the primary cause of confused implementations:

| Role | What It Represents | Real-World Example |
| :--- | :--- | :--- |
| **Resource Owner** | The human user who owns the data and grants consent. | Alice, sitting at her browser. |
| **Client** | The application requesting access on the user's behalf. | DocuFlow (or a mobile app / third-party SaaS). |
| **Authorization Server (IdP)** | Verifies the user's identity, displays the consent screen, and mints authorization codes and tokens. | Google Accounts (`accounts.google.com`), Okta, GitHub OAuth. |
| **Resource Server** | The API holding protected data that accepts access tokens issued by the Authorization Server. | Google Drive API (`www.googleapis.com`), GitHub API. |

Equally important is the split between **two network channels**:
- **Front Channel (Browser Redirects):** Passes through the user's browser URL bar, browser history, extensions, and `Referer` headers. **Treat the front channel as observable and tamperable.** Never transmit access tokens directly over the front channel.
- **Back Channel (Server-to-Server HTTPS):** A direct TLS POST request from the Client backend to the Authorization Server's `/token` endpoint. The browser never sees the response, allowing confidential secrets (`client_secret`) and high-value tokens to be exchanged safely.

---

## Authorization Code Flow with PKCE (The Modern Standard)

The **Authorization Code Flow with PKCE (Proof Key for Code Exchange, RFC 7636)** is the single canonical flow recommended for **all** OAuth 2.0 / OIDC clients today—both confidential server-side backends and public mobile/SPA apps. (The legacy *Implicit Flow*, which returned access tokens directly in `#access_token=...` URL fragments, and the *Resource Owner Password Credentials* grant are deprecated in OAuth 2.1.)

```mermaid
sequenceDiagram
    participant Browser as User Agent (Browser)
    participant Client as Client Backend (DocuFlow)
    participant AuthZ as Authorization Server (IdP)

    Browser->>Client: 1. GET /auth/login/google
    Client->>Client: 2. Generate state, nonce, code_verifier and compute code_challenge
    Client->>Browser: 3. 302 Redirect to IdP /authorize (client_id, redirect_uri, scope, state, nonce, code_challenge, S256) + HttpOnly state cookie
    Browser->>AuthZ: 4. User logs in at IdP and approves scopes
    AuthZ->>Browser: 5. 302 Redirect to DocuFlow /auth/callback?code=AUTH_CODE&state=STATE
    Browser->>Client: 6. GET /auth/callback?code=AUTH_CODE&state=STATE + Cookie
    Client->>Client: 7. Verify state matches HttpOnly cookie (blocks Login CSRF)
    Client->>AuthZ: 8. Back-channel POST /token (code, redirect_uri, client_id, client_secret, code_verifier)
    AuthZ->>AuthZ: 9. Verify SHA256(code_verifier) equals stored code_challenge
    AuthZ-->>Client: 10. 200 OK { access_token, id_token, refresh_token }
    Client->>Client: 11. Verify ID Token signature via JWKS + iss + aud + exp + nonce
    Client-->>Browser: 12. Mint DocuFlow first-party session + 302 to /app
```

### Why Every Single Parameter Exists

Let's examine the exact attack each parameter stops:

1. **Why a short-lived `code` instead of returning tokens directly?**
   The authorization `code` sent through the browser URL is single-use and expires in ~30–60 seconds. By itself, a stolen `code` is useless unless the attacker *also* knows both the `code_verifier` (and for confidential clients, the `client_secret`) on the back channel.
2. **What PKCE (`code_verifier` + `code_challenge`) prevents:**
   Suppose malware on a mobile device or a malicious browser extension intercepts the redirect URL `?code=xyz` before your app handles it. Before starting the flow, your app generated a high-entropy random string (`code_verifier`, 43–128 characters) and kept it locally, sending only its one-way hash `code_challenge = base64url(SHA-256(code_verifier))` to `/authorize`. When redeeming `code` at `/token`, the Authorization Server computes `SHA-256(code_verifier)` and checks that it matches the `code_challenge` bound to that `code`. Because the attacker only saw the hash and the code—never the `code_verifier`—their redemption attempt fails!
3. **What `state` prevents (Login CSRF):**
   Suppose an attacker initiates an OAuth login under the *attacker's* Google account, pauses right before the `/auth/callback?code=ATTACKER_CODE` redirect, and tricks a victim into clicking that callback URL. Without `state`, the victim's browser redeems the attacker's code and becomes logged into the **attacker's account**! Any sensitive documents the victim subsequently uploads go straight into the attacker's workspace. Binding a random 256-bit `state` parameter to an `HttpOnly`, `SameSite=Lax` cookie before redirecting—and comparing `query.state` against the cookie using `timingSafeEqual` on callback—completely blocks Login CSRF.
4. **What strict `redirect_uri` matching prevents:**
   If an Authorization Server allows prefix matching or wildcards on `redirect_uri` (e.g., `https://docuflow.example/*`), an attacker who finds an open redirect anywhere on `docuflow.example` can trick the IdP into redirecting the authorization `code` to `https://evil.test`. Authorization Servers MUST enforce **exact byte-for-byte string matching** against pre-registered redirect URIs.

---

## OpenID Connect (OIDC): ID Tokens, `nonce`, and JWKS

OAuth 2.0 issues an **Access Token**, which is intended for the **Resource Server** (e.g., Google Drive API). Your Client app should treat third-party OAuth access tokens as opaque strings—they may not even be JWTs!

When you add `scope=openid email profile`, the Authorization Server switches into **OpenID Connect** mode and returns an **ID Token** alongside the access token. An ID Token is **always a signed JWT** intended specifically for *your Client* (`aud === YOUR_CLIENT_ID`).

A typical OIDC ID Token payload looks like this:

```json
{
  "iss": "https://accounts.google.com",
  "sub": "109876543210987654321",
  "aud": "docuflow-web-client-id",
  "exp": 1797868500,
  "iat": 1797864900,
  "nonce": "f9a1c3e5b7d20486192a3c4e5f6a7b8c",
  "email": "alice@acme.example",
  "email_verified": true,
  "name": "Alice Chen"
}
```

### Mandatory ID Token Verification Checklist

Before trusting an ID Token to sign a user into DocuFlow, your backend MUST check **all six invariants**:

1. **Signature via JWKS:** Fetch the provider's OpenID Discovery document (`/.well-known/openid-configuration`), locate `jwks_uri`, retrieve the public keys (caching them in memory and refreshing on unknown `kid`), and verify the asymmetric signature (`RS256` or `EdDSA`) matching `header.kid`.
2. **`iss` (Issuer):** Matches the exact expected IdP issuer URL (`https://accounts.google.com`).
3. **`aud` (Audience):** Equals your own `client_id` (stops an attacker from taking an ID token issued for *their* malicious app and replaying it against DocuFlow!).
4. **`exp` (Expiration):** Strictly in the future (`exp > nowSec`).
5. **`nonce`:** Matches the random `nonce` you stored in the user's pre-login session cookie (stops ID token replay attacks).
6. **Account Linking Identity Key:** Link accounts using the immutable pair `(iss, sub)`—**never** trust mutable `email` alone unless `email_verified === true` and you explicitly handle account-linking policies. If Bob registers `alice@acme.example` on an IdP that doesn't verify emails, auto-linking solely by email would let Bob hijack Alice's DocuFlow account!

---

## When to Use OAuth 2.0 / OIDC vs. First-Party Sessions

Notice the crucial final step (Step 12) in our sequence diagram above: **even when you use OIDC ("Sign in with Google / Okta") to authenticate a user, your backend immediately creates its own first-party DocuFlow session!**

Why?
- Google's ID token is a short-lived authentication *proof* of the login event, not your application's session mechanism.
- Keeping your own DocuFlow session in PostgreSQL (from [Stateful Sessions, Cookies, and Opaque Bearer Tokens](/lesson/sessions-cookies-bearer-tokens)) lets you attach DocuFlow workspace roles, enforce your own session TTL, and revoke a user's DocuFlow access instantaneously without depending on Google's session lifetime.

| Need | Right Tool |
| :--- | :--- |
| Users log into your SaaS directly with email + password | First-party `scrypt` + stateful sessions (Lessons 36 & 37) |
| Enterprise customers want SSO via Okta, Entra ID, or Google Workspace | OIDC Authorization Code + PKCE -> mint first-party session |
| Your backend needs to import files from a user's Google Drive or GitHub repo | OAuth 2.0 Authorization Code + PKCE -> encrypt & store delegated refresh token for API calls |
| Automated server-to-server integration calling your API | Scoped prefix-indexed API keys (Lesson 38) or OAuth 2.0 Client Credentials flow |

---

## Executable Local Experiment: PKCE Challenge/Verifier + OIDC Callback Validation

Let's run a standalone Node.js 24 simulation of the entire OAuth 2.0 + OIDC Authorization Code + PKCE handshake, including `code_challenge` verification, `state` CSRF defense, `nonce` checking, and JWKS-style asymmetric ID token validation.

**Filename:** `oauth2-pkce-oidc-lab.mjs`
**Dependencies:** Node.js 24 built-ins only (`node:crypto`, `node:assert/strict`)

**Assembly guide for `oauth2-pkce-oidc-lab.mjs`.** Start with an empty file at this path. Keep the pieces in order, including your answers. Each piece is partial. Append it at the end of the preceding one, preserving indentation and open scopes. The first piece includes the initial imports, if any. Use the full listing only to compare your result.

**1 · Construct a local issuer with test keys and a registry of clients.**

```js part=build-oauth2-oidc-fundamentals-oauth2-pkce-oidc-lab-mjs
import {
  randomBytes,
  createHash,
  timingSafeEqual,
  generateKeyPairSync,
  sign,
  verify,
} from 'node:crypto';
import assert from 'node:assert/strict';

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sha256B64url = (str) => createHash('sha256').update(str, 'ascii').digest('base64url');

// --- Simulated Authorization Server (IdP) ---
class MockOidcProvider {
  constructor() {
    this.issuer = 'https://idp.example.test';
    this.kid = 'idp-ed25519-2026';
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    this.jwks = new Map([[this.kid, publicKey]]);
    this.privateKey = privateKey;
    this.registeredClients = new Map([
      [
        'docuflow-client',
        {
          clientSecret: 'super-secret-backchannel-key',
          redirectUris: new Set(['https://docuflow.example/auth/callback']),
        },
      ],
    ]);
    this.pendingCodes = new Map();
  }
```

Inspect the boundary between private signing material and published verification keys. All identities and credentials here belong to the in-process fixture. Real deployments should use a maintained OIDC client.

**2 · Bind an authorization decision to a registered redirect and a short-lived code.**

```js part=build-oauth2-oidc-fundamentals-oauth2-pkce-oidc-lab-mjs
  authorize({ clientId, redirectUri, state, nonce, codeChallenge, codeChallengeMethod, user }) {
    const client = this.registeredClients.get(clientId);
    if (!client || !client.redirectUris.has(redirectUri)) {
      throw new Error('Invalid client_id or unregistered redirect_uri');
    }
    if (codeChallengeMethod !== 'S256' || !codeChallenge) {
      throw new Error('PKCE S256 is required');
    }
    const code = randomBytes(24).toString('base64url');
    this.pendingCodes.set(code, {
      clientId,
      redirectUri,
      nonce,
      codeChallenge,
      user,
      expiresAt: Date.now() + 60_000,
    });
    return { redirectTo: `${redirectUri}?code=${code}&state=${state}`, code, state };
  }
```

Reject an unfamiliar destination before issuing a code. Check the stored fields against those needed at exchange. The browser carries the code back without needing the backend secret.

**3 · Consume the code and validate the exchanging client and verifier.**

```js part=build-oauth2-oidc-fundamentals-oauth2-pkce-oidc-lab-mjs
  exchangeToken({ code, clientId, clientSecret, redirectUri, codeVerifier }) {
    const record = this.pendingCodes.get(code);
    // Authorization codes are strictly single-use
    this.pendingCodes.delete(code);

    if (!record || record.expiresAt <= Date.now()) {
      throw new Error('Invalid or expired authorization code');
    }
    const client = this.registeredClients.get(clientId);
    if (!client || client.clientSecret !== clientSecret || record.clientId !== clientId) {
      throw new Error('Client authentication failed');
    }
    if (record.redirectUri !== redirectUri) {
      throw new Error('redirect_uri mismatch');
    }

    // PKCE verification: SHA-256(code_verifier) must match stored code_challenge
    const computedChallenge = sha256B64url(codeVerifier);
    if (
      computedChallenge.length !== record.codeChallenge.length ||
      !timingSafeEqual(Buffer.from(computedChallenge), Buffer.from(record.codeChallenge))
    ) {
      throw new Error('PKCE code_verifier mismatch — possible code interception');
    }
```

Inspect when the record disappears. This mock consumes even a failed attempt. A real provider needs atomic consumption across workers. Check that the original verifier stays with the client until exchange.

**4 · Issue a signed identity assertion with a bounded lifetime.**

```js part=build-oauth2-oidc-fundamentals-oauth2-pkce-oidc-lab-mjs
    const nowSec = Math.floor(Date.now() / 1000);
    const header = { alg: 'EdDSA', typ: 'JWT', kid: this.kid };
    const payload = {
      iss: this.issuer,
      sub: record.user.sub,
      aud: clientId,
      iat: nowSec,
      exp: nowSec + 300,
      nonce: record.nonce,
      email: record.user.email,
      email_verified: true,
    };
    const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
    const sig = sign(null, Buffer.from(signingInput, 'utf8'), this.privateKey).toString('base64url');
    return {
      access_token: randomBytes(24).toString('base64url'),
      id_token: `${signingInput}.${sig}`,
    };
  }
}
```

Inspect the distinct issuer, audience and nonce values. Signing confirms the origin of claims under a trusted key. A recipient must still check that the claims apply to this login.

**5 · Prepare fresh login state and model the browser redirect.**

```js part=build-oauth2-oidc-fundamentals-oauth2-pkce-oidc-lab-mjs
// --- Client Backend (DocuFlow) ---
const idp = new MockOidcProvider();
const CLIENT_ID = 'docuflow-client';
const CLIENT_SECRET = 'super-secret-backchannel-key';
const REDIRECT_URI = 'https://docuflow.example/auth/callback';

// Step 1: Client initiates login and stores ephemeral cookie state
const loginCookie = {
  state: randomBytes(32).toString('hex'),
  nonce: randomBytes(32).toString('hex'),
  codeVerifier: randomBytes(32).toString('base64url'), // 43 chars
};
const codeChallenge = sha256B64url(loginCookie.codeVerifier);

// Step 2: Browser authenticates at IdP
const authResponse = idp.authorize({
  clientId: CLIENT_ID,
  redirectUri: REDIRECT_URI,
  state: loginCookie.state,
  nonce: loginCookie.nonce,
  codeChallenge,
  codeChallengeMethod: 'S256',
  user: { sub: 'idp_usr_42', email: 'alice@acme.example' },
});
console.log('IdP redirected browser to:', authResponse.redirectTo.slice(0, 65) + '...');
```

The state correlates the browser request, the nonce binds the ID token and the verifier binds code redemption. Compare successive runs. None of these values should carry over.

**6 · Use a separate mock exchange to exercise verifier rejection.**

```js part=build-oauth2-oidc-fundamentals-oauth2-pkce-oidc-lab-mjs
// Attack test A: Attacker intercepts code and tries to redeem with a guessed code_verifier
const stolenFlow = idp.authorize({
  clientId: CLIENT_ID,
  redirectUri: REDIRECT_URI,
  state: loginCookie.state,
  nonce: loginCookie.nonce,
  codeChallenge,
  codeChallengeMethod: 'S256',
  user: { sub: 'idp_usr_42', email: 'alice@acme.example' },
});
assert.throws(
  () =>
    idp.exchangeToken({
      code: stolenFlow.code,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: REDIRECT_URI,
      codeVerifier: 'attacker-guessed-verifier',
    }),
  /PKCE code_verifier mismatch/
);
console.log('Attack A (code interception without code_verifier) blocked by PKCE.');
```

Check that the failure occurs at the intended validation and leaves the legitimate fixture available. A consumed test code cannot be reused as the positive control.

**7 · Verify the provider refuses a redirect outside the registration.**

```js part=build-oauth2-oidc-fundamentals-oauth2-pkce-oidc-lab-mjs
// Attack test B: Unregistered redirect_uri (open redirect attempt)
assert.throws(
  () =>
    idp.authorize({
      clientId: CLIENT_ID,
      redirectUri: 'https://docuflow.example/auth/callback/../../evil',
      state: loginCookie.state,
      nonce: loginCookie.nonce,
      codeChallenge,
      codeChallengeMethod: 'S256',
      user: { sub: 'idp_usr_42', email: 'alice@acme.example' },
    }),
  /unregistered redirect_uri/
);
console.log('Attack B (redirect_uri manipulation) blocked by exact matching.');
```

Compare the callback string with the registered value. A valid client ID by itself cannot authorize a new destination. Inspect whether a code was issued.

::::exercise{id="build-oauth2-oidc-fundamentals-oauth2-pkce-oidc-lab-mjs-8" type="your-turn" title="Complete the callback on the backend"}

Continue `oauth2-pkce-oidc-lab.mjs` at the current insertion point. Compare authResponse.state with loginCookie.state, then exchange the returned code using CLIENT_ID, CLIENT_SECRET, REDIRECT_URI and the saved verifier. Keep the result in tokens.

:::hint
The mock generates equal-length hex state strings. Reject malformed lengths before timingSafeEqual in a real callback.
:::

:::hint
Use idp.exchangeToken with code, clientId, clientSecret, redirectUri and codeVerifier.
:::

:::solution
```js part=build-oauth2-oidc-fundamentals-oauth2-pkce-oidc-lab-mjs
// Step 3: Legitimate callback verifies state, exchanges code, verifies ID Token
assert.ok(
  timingSafeEqual(Buffer.from(authResponse.state), Buffer.from(loginCookie.state)),
  'State mismatch'
);
const tokens = idp.exchangeToken({
  code: authResponse.code,
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  redirectUri: REDIRECT_URI,
  codeVerifier: loginCookie.codeVerifier,
});
```

A mismatched state should stop execution before exchange. Try replacing the expected state with another equal-length random fixture and verify the assertion fails. Restore the original to reach token validation.
:::
::::

**9 · Verify the issued identity before using its subject.**

```js part=build-oauth2-oidc-fundamentals-oauth2-pkce-oidc-lab-mjs
// Verify ID Token signature via JWKS + claims
const [hdrB64, payB64, sigB64] = tokens.id_token.split('.');
const hdr = JSON.parse(Buffer.from(hdrB64, 'base64url').toString('utf8'));
const claims = JSON.parse(Buffer.from(payB64, 'base64url').toString('utf8'));
assert.equal(hdr.alg, 'EdDSA');
const pubKey = idp.jwks.get(hdr.kid);
assert.ok(verify(null, Buffer.from(`${hdrB64}.${payB64}`), pubKey, Buffer.from(sigB64, 'base64url')));
assert.equal(claims.iss, idp.issuer);
assert.equal(claims.aud, CLIENT_ID);
assert.equal(claims.nonce, loginCookie.nonce);
assert.ok(claims.exp > Math.floor(Date.now() / 1000));

console.log('Verified OIDC identity:', { iss: claims.iss, sub: claims.sub, email: claims.email });
```

Pin the algorithm and trusted issuer key set, then check audience, nonce and expiry. A decoded payload is still untrusted before these checks. Inspect the final issuer and subject together.

::::exercise{id="build-oauth2-oidc-fundamentals-oauth2-pkce-oidc-lab-mjs-10" type="testing-challenge" title="Verify one-time redemption"}

Continue `oauth2-pkce-oidc-lab.mjs` at the current insertion point. Repeat the exact successful exchange inside assert.throws and require an invalid or expired authorization code error. Keep all client fields identical.

:::hint
Use the previously consumed authResponse.code.
:::

:::hint
Match the rejection message so a typo in the client ID cannot pass this test accidentally.
:::

:::solution
```js part=build-oauth2-oidc-fundamentals-oauth2-pkce-oidc-lab-mjs
// Step 4: Verify authorization code replay fails
assert.throws(
  () =>
    idp.exchangeToken({
      code: authResponse.code,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: REDIRECT_URI,
      codeVerifier: loginCookie.codeVerifier,
    }),
  /Invalid or expired authorization code/
);
console.log('Single-use authorization code replay rejected.');
```

Only consumption changed between calls. The second must fail even though all credentials are correct. Run the lab again with a fresh login to show new codes still work.
:::
::::

::::complete-implementation{id="build-oauth2-oidc-fundamentals-oauth2-pkce-oidc-lab-mjs" file="oauth2-pkce-oidc-lab.mjs" title="oauth2-pkce-oidc-lab.mjs" assembled="true"}
```js
import {
  randomBytes,
  createHash,
  timingSafeEqual,
  generateKeyPairSync,
  sign,
  verify,
} from 'node:crypto';
import assert from 'node:assert/strict';

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sha256B64url = (str) => createHash('sha256').update(str, 'ascii').digest('base64url');

// --- Simulated Authorization Server (IdP) ---
class MockOidcProvider {
  constructor() {
    this.issuer = 'https://idp.example.test';
    this.kid = 'idp-ed25519-2026';
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    this.jwks = new Map([[this.kid, publicKey]]);
    this.privateKey = privateKey;
    this.registeredClients = new Map([
      [
        'docuflow-client',
        {
          clientSecret: 'super-secret-backchannel-key',
          redirectUris: new Set(['https://docuflow.example/auth/callback']),
        },
      ],
    ]);
    this.pendingCodes = new Map();
  }
  authorize({ clientId, redirectUri, state, nonce, codeChallenge, codeChallengeMethod, user }) {
    const client = this.registeredClients.get(clientId);
    if (!client || !client.redirectUris.has(redirectUri)) {
      throw new Error('Invalid client_id or unregistered redirect_uri');
    }
    if (codeChallengeMethod !== 'S256' || !codeChallenge) {
      throw new Error('PKCE S256 is required');
    }
    const code = randomBytes(24).toString('base64url');
    this.pendingCodes.set(code, {
      clientId,
      redirectUri,
      nonce,
      codeChallenge,
      user,
      expiresAt: Date.now() + 60_000,
    });
    return { redirectTo: `${redirectUri}?code=${code}&state=${state}`, code, state };
  }
  exchangeToken({ code, clientId, clientSecret, redirectUri, codeVerifier }) {
    const record = this.pendingCodes.get(code);
    // Authorization codes are strictly single-use
    this.pendingCodes.delete(code);

    if (!record || record.expiresAt <= Date.now()) {
      throw new Error('Invalid or expired authorization code');
    }
    const client = this.registeredClients.get(clientId);
    if (!client || client.clientSecret !== clientSecret || record.clientId !== clientId) {
      throw new Error('Client authentication failed');
    }
    if (record.redirectUri !== redirectUri) {
      throw new Error('redirect_uri mismatch');
    }

    // PKCE verification: SHA-256(code_verifier) must match stored code_challenge
    const computedChallenge = sha256B64url(codeVerifier);
    if (
      computedChallenge.length !== record.codeChallenge.length ||
      !timingSafeEqual(Buffer.from(computedChallenge), Buffer.from(record.codeChallenge))
    ) {
      throw new Error('PKCE code_verifier mismatch — possible code interception');
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const header = { alg: 'EdDSA', typ: 'JWT', kid: this.kid };
    const payload = {
      iss: this.issuer,
      sub: record.user.sub,
      aud: clientId,
      iat: nowSec,
      exp: nowSec + 300,
      nonce: record.nonce,
      email: record.user.email,
      email_verified: true,
    };
    const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
    const sig = sign(null, Buffer.from(signingInput, 'utf8'), this.privateKey).toString('base64url');
    return {
      access_token: randomBytes(24).toString('base64url'),
      id_token: `${signingInput}.${sig}`,
    };
  }
}
// --- Client Backend (DocuFlow) ---
const idp = new MockOidcProvider();
const CLIENT_ID = 'docuflow-client';
const CLIENT_SECRET = 'super-secret-backchannel-key';
const REDIRECT_URI = 'https://docuflow.example/auth/callback';

// Step 1: Client initiates login and stores ephemeral cookie state
const loginCookie = {
  state: randomBytes(32).toString('hex'),
  nonce: randomBytes(32).toString('hex'),
  codeVerifier: randomBytes(32).toString('base64url'), // 43 chars
};
const codeChallenge = sha256B64url(loginCookie.codeVerifier);

// Step 2: Browser authenticates at IdP
const authResponse = idp.authorize({
  clientId: CLIENT_ID,
  redirectUri: REDIRECT_URI,
  state: loginCookie.state,
  nonce: loginCookie.nonce,
  codeChallenge,
  codeChallengeMethod: 'S256',
  user: { sub: 'idp_usr_42', email: 'alice@acme.example' },
});
console.log('IdP redirected browser to:', authResponse.redirectTo.slice(0, 65) + '...');
// Attack test A: Attacker intercepts code and tries to redeem with a guessed code_verifier
const stolenFlow = idp.authorize({
  clientId: CLIENT_ID,
  redirectUri: REDIRECT_URI,
  state: loginCookie.state,
  nonce: loginCookie.nonce,
  codeChallenge,
  codeChallengeMethod: 'S256',
  user: { sub: 'idp_usr_42', email: 'alice@acme.example' },
});
assert.throws(
  () =>
    idp.exchangeToken({
      code: stolenFlow.code,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: REDIRECT_URI,
      codeVerifier: 'attacker-guessed-verifier',
    }),
  /PKCE code_verifier mismatch/
);
console.log('Attack A (code interception without code_verifier) blocked by PKCE.');
// Attack test B: Unregistered redirect_uri (open redirect attempt)
assert.throws(
  () =>
    idp.authorize({
      clientId: CLIENT_ID,
      redirectUri: 'https://docuflow.example/auth/callback/../../evil',
      state: loginCookie.state,
      nonce: loginCookie.nonce,
      codeChallenge,
      codeChallengeMethod: 'S256',
      user: { sub: 'idp_usr_42', email: 'alice@acme.example' },
    }),
  /unregistered redirect_uri/
);
console.log('Attack B (redirect_uri manipulation) blocked by exact matching.');
// Step 3: Legitimate callback verifies state, exchanges code, verifies ID Token
assert.ok(
  timingSafeEqual(Buffer.from(authResponse.state), Buffer.from(loginCookie.state)),
  'State mismatch'
);
const tokens = idp.exchangeToken({
  code: authResponse.code,
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  redirectUri: REDIRECT_URI,
  codeVerifier: loginCookie.codeVerifier,
});
// Verify ID Token signature via JWKS + claims
const [hdrB64, payB64, sigB64] = tokens.id_token.split('.');
const hdr = JSON.parse(Buffer.from(hdrB64, 'base64url').toString('utf8'));
const claims = JSON.parse(Buffer.from(payB64, 'base64url').toString('utf8'));
assert.equal(hdr.alg, 'EdDSA');
const pubKey = idp.jwks.get(hdr.kid);
assert.ok(verify(null, Buffer.from(`${hdrB64}.${payB64}`), pubKey, Buffer.from(sigB64, 'base64url')));
assert.equal(claims.iss, idp.issuer);
assert.equal(claims.aud, CLIENT_ID);
assert.equal(claims.nonce, loginCookie.nonce);
assert.ok(claims.exp > Math.floor(Date.now() / 1000));

console.log('Verified OIDC identity:', { iss: claims.iss, sub: claims.sub, email: claims.email });
// Step 4: Verify authorization code replay fails
assert.throws(
  () =>
    idp.exchangeToken({
      code: authResponse.code,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: REDIRECT_URI,
      codeVerifier: loginCookie.codeVerifier,
    }),
  /Invalid or expired authorization code/
);
console.log('Single-use authorization code replay rejected.');
```
::::

**Command:**

```bash
node oauth2-pkce-oidc-lab.mjs
```

**Expected Output:**

```text
IdP redirected browser to: https://docuflow.example/auth/callback?code=K8v3...
Attack A (code interception without code_verifier) blocked by PKCE.
Attack B (redirect_uri manipulation) blocked by exact matching.
Verified OIDC identity: {
  iss: 'https://idp.example.test',
  sub: 'idp_usr_42',
  email: 'alice@acme.example'
}
Single-use authorization code replay rejected.
```

---

## Common Mistakes and Production Failure Scenarios

1. **Skipping `state` verification because "we already use PKCE."** PKCE protects against authorization code interception, while `state` protects against Login CSRF. While PKCE partially mitigates certain cross-site injection vectors when `code_verifier` is bound to the victim's session cookie, using both `state` (and `nonce` for OIDC) provides defense-in-depth and explicit CSRF verification.
2. **Using an Access Token to authenticate users directly without verifying `aud`.** In classic OAuth 2.0 bugs ("confused deputy"), an app accepts any Google Access Token sent by a mobile client and calls `/userinfo` to log that user in. An attacker takes an Access Token legitimately granted to *their* malicious trivia app, sends it to your API, and logs into the victim's account! Always verify an **ID token** whose `aud` explicitly equals **your** `client_id`, or perform the Authorization Code exchange on your own backend.
3. **Auto-merging accounts by unverified email.** Linking an OIDC login to an existing password account based purely on `email` when `email_verified` is `false` (or from an IdP that lets users edit emails freely) allows pre-hijacking attacks. Always require `email_verified === true` and persist `(provider, provider_subject)` in a dedicated `user_identities` table.
4. **Hardcoding a single static JWKS public key.** Identity providers rotate signing keys periodically (sometimes urgently during an incident). If your backend hardcodes a PEM file instead of dynamically refreshing `jwks_uri` (with caching and rate-limited refresh on cache miss), every single user login will suddenly break when the IdP rotates keys.

---

## Exercises and Knowledge Checks

1. **Trace the Confused Deputy attack:** Explain in 3–4 sentences why checking `aud === YOUR_CLIENT_ID` on an OIDC ID Token stops an attacker from reusing a valid Google ID token minted for a different application.
2. **Account Linking Schema:** Design a PostgreSQL table `oauth_identities` that allows one `users` row to link multiple external providers (e.g., Google and GitHub) while preventing two different users from claiming the same `(provider, subject)` pair. What `UNIQUE` constraint is required?
3. **Lab Extension:** Modify `oauth2-pkce-oidc-lab.mjs` to simulate an attacker tampering with the `nonce` claim inside a newly minted ID token from another session, and assert that DocuFlow rejects the login.
4. **Protocol Selection:** A startup asks whether they should implement an OAuth 2.0 Authorization Server from scratch just so their own React frontend can talk to their own NestJS backend. What is your engineering recommendation, and why?

---

## References and Further Reading

- [The Copenhagen Book — OAuth](https://thecopenhagenbook.com/oauth)
- [RFC 6749: The OAuth 2.0 Authorization Framework](https://datatracker.ietf.org/doc/html/rfc6749)
- [RFC 7636: Proof Key for Code Exchange (PKCE)](https://datatracker.ietf.org/doc/html/rfc7636)
- [OpenID Connect Core 1.0 Specification](https://openid.net/specs/openid-connect-core-1_0.html)
- [OWASP OAuth 2.0 Security Cheat Sheet](https://cheatsheetseries.owasp.org/)
