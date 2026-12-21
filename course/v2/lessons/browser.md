## Why a browser behaves differently from curl

A browser assigns a page an origin made of scheme, host and port. Cross-origin resource sharing (CORS) lets a server tell the browser which other origins may read responses. Some requests first trigger an OPTIONS preflight to check permitted methods and headers. Other requests can reach the server even when the response cannot be read by the page.

## Compare origins exactly

Save `flow-lab/browser.mjs` and run `node browser.mjs` with Node 24.

```js
const allowed = new Set(['https://portal.example'])
for (const input of ['https://portal.example/a', 'https://portal.example:8443/a']) {
  const origin = new URL(input).origin
  console.log(origin, allowed.has(origin))
}
```

Expect true for the default HTTPS port and false for 8443. Paths do not distinguish origins. In production reject unapproved origins if enabling credentialed cross-origin access. A client outside the browser can supply its own headers. Continue authenticating every request.

## Choose how to carry the credential

Cookies matching their scope may be attached automatically. HttpOnly limits JavaScript access, Secure requires secure transport and SameSite restricts some cross-site inclusion. Cross-site request forgery (CSRF) exploits automatically sent credentials to initiate an unwanted action. For a cookie-based variant validate origins, require anti-CSRF tokens on unsafe methods and keep reads free of side effects.

DocuFlow's terminal client explicitly sets Authorization. Keep tokens out of URLs and logs. The backend has no need for permissive cross-origin access. A script injection in a trusted page can still act as the user. Treat untrusted titles as text. Use query parameters for SQL values and allowlists for identifiers.

## Exercise a resource limit

Inspect the counters in the [membership checkpoint](/lesson/access). Predict the response to a third concurrent derivation and the 31st attempt within a window. Both yield 429. Add a test with a controlled clock to cross the reset time. Why is the per-process limit insufficient across three replicas? Each has independent counters. Use shared throttling and edge controls for public exposure, with separate budgets for accounts and sources to avoid one user consuming all capacity.
