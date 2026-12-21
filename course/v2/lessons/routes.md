## Name the resource before choosing a method

Acme wants to create an invoice record before its bytes arrive. Its metadata is useful on its own. Give the collection a stable path, `/api/v1/workspaces/acme/documents`. Add a document ID to name one member. The workspace selects a scope. It provides no evidence of membership.

REST treats a resource and the representation sent over the network separately. A database row might include a storage key. A JSON response can expose only the title, ID, workspace, media type, processing status and modification time. Select those fields explicitly.

## Read a URL

In `flow-lab/routes.mjs` run this with `node routes.mjs` on Node 24.

```js
const base = 'http://127.0.0.1:3300'
const url = new URL('/api/v1/workspaces/acme/documents?limit=2', base)
console.log(url.pathname.split('/').at(-2))
console.log(typeof url.searchParams.get('limit'))
```

Expect acme and string. The slash separates path segments while the question mark introduces query options. A real router matches named segments. Avoid hand-parsing arbitrary client paths by index.

## Design the controller

In `docuflow-lab/src/documents` create DocumentsModule, DocumentsController and DocumentsStore. Register the store as an injectable provider and the controller in the module. Import that module in AppModule. Use the following contract while implementing the next two lessons.

| Request | Observable result |
| --- | --- |
| POST collection | 201 and a Location pointing at the new pending record |
| GET member | 200 with JSON or 404 in the wrong scope |
| PATCH member | 200 with the renamed record |
| DELETE member | 204 without a body |
| HEAD member | Headers without a response body |

Store pending records by a server-generated UUID. Scope every lookup including deletes. Start a new API version only for incompatible promises such as changing the type of an ID. Adding an optional field usually costs less.

## Reason about a lost response

Simulate two POSTs with the same title in your design. A uniqueness rule can produce 409 on the second. It cannot tell a genuine retry from a different attempt. An idempotency key would bind a client operation to its request and saved result in one transaction. Which method here can produce different status codes on retries while leaving the same state? DELETE can return 204 then 404. Idempotency concerns the intended effect.
