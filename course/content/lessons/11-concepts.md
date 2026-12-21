## Learning Objectives

By the end of this Concepts lesson, you will be able to:

1. Explain how **HTTP methods** (the *"what"* / action intent) and **URL route paths** (the *"where"* / target resource) combine into a **composite routing key** mapping incoming requests to server-side handlers.
2. Distinguish **static routes** from **dynamic routes** using path/route parameters (`:id`) and explain why extracted path parameters are always represented as **strings**.
3. Use **query parameters** (`?key=value`) properly with `GET` requests to pass metadata such as search queries, pagination, filtering, and sorting—and design clean **pagination metadata** responses.
4. Structure **nested routes** to express hierarchical parent-child resource relationships where every intermediate prefix remains semantically valid.
5. Apply **URL route versioning** (`/api/v1/...` -> `/api/v2/...`) and deprecation windows to ship breaking response changes safely across heterogeneous clients.
6. Place a **catch-all wildcard route** (`/*`) at the end of route matching to return user-friendly `404` responses for unmatched endpoints.

---

## Core Concepts & Terminology

> [!INSTRUCTOR]
> **Source Attribution:** Every definition, routing pattern, and Burp Suite example in this section is derived directly from Sriniously's original lecture (*6. What is Routing in Backend? How Requests Find Their Way Home*, `00:00:00`–`00:24:03`). Timestamps link each idea back to the original transcript.

| Term | Instructor's Definition | Timestamp |
|---|---|---|
| **Routing** | Mapping incoming URL paths and parameters (together with HTTP methods) to a specific server-side handler; expresses the **"where"** of a request (while the HTTP method expresses the **"what"**). | `00:00:35`, `00:01:55` |
| **Resource** | The target entity or collection referenced by a route (e.g., `books` in `/api/books`) on which an operation is performed. | `00:02:44` |
| **Static Route** | A constant route string containing no variable parameters (e.g., `/api/books`) that consistently maps to the same handler. | `00:04:43` |
| **Dynamic Route** | A route containing one or more variable placeholders (conventionally prefixed with a colon, e.g., `/api/users/:id`) to extract values from URL path segments. | `00:05:23`, `00:06:27` |
| **Path / Route Parameter** | A dynamic value placed directly after a forward slash as part of the URL path itself to identify a specific resource. | `00:08:48` |
| **Query Parameter** | Key-value pairs appended after a `?` in a URL (e.g., `/api/books?page=2`) used primarily with `GET` requests to pass metadata such as search terms, pagination, filtering, and sorting. | `00:10:18`, `00:14:20` |
| **Nested Route** | A multi-level URL combining static and dynamic segments (e.g., `/api/users/:userId/posts/:postId`) to express hierarchical parent-child relationships. | `00:15:09` |
| **Route Versioning** | Prefixing API paths with a version identifier (`/api/v1/products`, `/api/v2/products`) to serve multiple response structures concurrently during breaking schema migrations. | `00:19:26` |
| **Catch-All (Wildcard) Route** | A fallback route (`/*`) placed at the **end** of route definitions to intercept any unmatched request and return a user-friendly not-found response. | `00:22:21`, `00:22:51` |

---

## Detailed Explanation (Instructor's Original Sequence)

### 1. Routing = "Where" + HTTP Method = "What" (`00:00:00` – `00:04:34`)

In [Lesson 09 — Concepts](/lesson/09-concepts), HTTP methods established the **intent** (*"what"* you want to do—fetch, create, update, delete). Routing establishes the **destination** (*"where"*—which **resource** on the server should handle that action, `00:00:35` – `00:02:44`).

**Method + Path Composite Route Key (`00:03:19` – `00:04:34`):**
Why don't `GET /api/books` (fetch all books) and `POST /api/books` (create a book) collide even though they share the exact same URL path? Because servers match the **composite key of `(HTTP Method, Route Path)`**, dispatching each pair to its own distinct handler (`00:04:01`).

```mermaid
flowchart TD
    REQ["Incoming Request\n(Method + URL Path + Query)"]
    R1{"Matches Static Route?\ne.g., GET /api/books"}
    R2{"Matches Dynamic / Nested Route?\ne.g., GET /api/users/:userId/posts/:postId"}
    R3{"Matches Versioned Route?\ne.g., GET /api/v1/products"}
    FALL["Trailing Catch-All Route (/*)\nReturn clean 404 Not Found"]

    REQ --> R1
    R1 -->|"Yes"| H1["Static Handler"]
    R1 -->|"No"| R2
    R2 -->|"Yes"| H2["Dynamic / Nested Handler\n(extract :params as strings)"]
    R2 -->|"No"| R3
    R3 -->|"Yes"| H3["Versioned Handler (v1 / v2)"]
    R3 -->|"No"| FALL
```

### 2. Static Routes vs. Dynamic Routes (`00:04:35` – `00:09:08`)

- **Static Routes (`00:04:35` – `00:05:22`):** Constant strings with no variable parts—such as `GET /api/books`.
- **Dynamic Routes (`00:05:23` – `00:09:08`):** Use the industry-standard **colon (`:`) syntax** across Java, Python, Node.js, Go, and Rust (`00:06:27`):
  ```text
  r.get("/api/users/:id", handler)
  ```
  When a client requests `GET /api/users/123`, the router extracts `id = "123"`.

> [!IMPORTANT]
> **String Coercion Rule (`00:07:59`):** Every value extracted from a URL path segment is **always a string**—even when it looks like an integer (`"123"`) or contains special characters. Your server must explicitly validate and convert types when numeric IDs are needed.

### 3. Query Parameters & Pagination Metadata (`00:09:09` – `00:15:08`)

Because `GET` requests in REST APIs do not carry a request body, how should a client send search terms, page numbers, filters, or sort orders? Stuffing arbitrary inputs into path parameters (like `/api/search/some-value`) breaks REST semantics and hurts maintainability (`00:10:47` – `00:11:51`).

Instead, append **query parameters** after `?` (`00:10:15` – `00:12:05`):
- `GET /api/search?query=some+value`
- `GET /api/books?page=2`

For **pagination (`00:12:31` – `00:14:07`)**, Sriniously demonstrates returning a bounded chunk of items (e.g., default `limit: 20`) inside a `data` array paired with pagination metadata (`total`, `currentPage`, `totalPages`, `limit`) so clients can calculate and request subsequent pages cleanly.

### 4. Nested Routing (`00:15:09` – `00:18:53`)

Nested routes express **hierarchical parent-child relationships** semantically—and notice how every intermediate prefix is itself a meaningful route (`00:16:35`):
1. `GET /api/users` -> all users
2. `GET /api/users/123` -> user `123`
3. `GET /api/users/123/posts` -> all posts belonging to user `123`
4. `GET /api/users/123/posts/456` -> post `456` belonging to user `123`

### 5. Route Versioning & Deprecation (`00:18:54` – `00:22:18`)

Suppose your existing web app consumes `GET /api/v1/products`, which returns `{ id, name, price }`. Now your company launches a new mobile app (React Native, Android, or Flutter) that needs `name` renamed to `title` (`00:19:49` – `00:20:32`). Changing the existing endpoint in place would immediately crash the live web app.

**Solution:**
1. Introduce `GET /api/v2/products` returning `{ id, title, price }`.
2. Keep `GET /api/v1/products` running concurrently while publishing a **deprecation notice** giving existing clients a safe migration window (`00:21:27`).
3. Retire `v1` only after traffic has migrated off it.

### 6. Catch-All (Wildcard) Route (`00:22:19` – `00:24:03`)

If a client requests an unmapped endpoint like `GET /api/v3/products`, an unhandled route returns an unhelpful default/null response (`00:22:33`). Registering a **catch-all wildcard route (`/*`) at the very end** of your route table (`00:22:51`) intercepts every unmatched request and returns a clean, user-friendly `404 Not Found` response.

---

## Deep Technical Explanation

> [!EXTENSION]
> **Course Extension (Beyond the Video):** Route precedence pitfalls and how **NestJS** implements versioned, multi-tenant nested routing for **DocuFlow**.

### Static-Before-Dynamic & Catch-All-Last Precedence

Routers evaluate patterns in registration order (or radix-tree specificity). Consider what happens if you register these two routes in the wrong order inside a single controller:

```typescript
// WRONG ORDER: ':documentId' swallows '/stats' as documentId = "stats"!
@Get(':documentId') getOne() {}
@Get('stats')       getStats() {}

// RIGHT ORDER: Static route first, dynamic route second
@Get('stats')       getStats() {}
@Get(':documentId') getOne() {}
```

The exact same precedence rule applies to a **catch-all (`*`) route**: in NestJS, routes are registered in the order modules appear in `AppModule`'s `imports: [...]` array. Therefore, a `FallbackModule` containing `@All('*')` **must be imported last** in `AppModule`, otherwise it would swallow every valid API endpoint!

### Multi-Tenant Scoping via Nested Routes in DocuFlow

In DocuFlow, every document belongs to a tenant **Workspace**. Modeling that hierarchy directly in the URL—`/api/v1/workspaces/:workspaceId/documents/:documentId`—gives us:
1. **Self-documenting URLs** matching Sriniously's semantic readability principle (`00:16:35`).
2. **Explicit tenant scoping** on every single request (which our RBAC Guards in Arc 2 Lesson 16 will verify against the authenticated user's workspace membership).

---

## Common Misconceptions

1. **"Numeric IDs in `:id` arrive as numbers in JavaScript/TypeScript."**
   False—path parameters and query parameters are **always strings** (`00:07:59`). Writing `limit + 10` on `"20"` produces `"2010"` unless you explicitly parse and bound integers.
2. **"You can just rename JSON fields in `v1` if you tell the frontend team in Slack."**
   Mobile apps (iOS/Android) and third-party API integrations cannot be force-updated instantaneously. URL versioning (`v1` -> `v2`) with a deprecation window is essential to avoid breaking live clients (`00:20:25`).
3. **"A catch-all route can be declared anywhere in the router."**
   If registered before real routes, `/*` intercepts *every* request and breaks your entire API (`00:22:51`).

---

## Connections to Previous & Upcoming Lessons

- **Previous Lessons:**
  - [Lesson 09 — Concepts](/lesson/09-concepts) introduced HTTP methods and request/response anatomy.
  - [Lesson 10 — Practical Application](/lesson/10-practical) implemented flat `/documents` endpoints with CORS, status codes, `HEAD`, and `ETag`/`304`.
- **Immediate Practical Pair ([Lesson 12 — Practical Application](/lesson/12-practical)):** You will upgrade DocuFlow to **versioned multi-tenant nested routing** (`/api/v1/workspaces/:workspaceId/documents`), add **query-parameter filtering & pagination** (`?status=&limit=&offset=`), and register a trailing **catch-all `404` route**.
- **Upcoming Concepts:**
  - [Lesson 13 — Concepts](/lesson/13-concepts) (*Original Lesson 07*) dives into **Serialization & Deserialization** and strict JSON wire contracts.
  - **Original Lesson 11** (*Complete REST API Design*) expands pagination, filtering, sorting, and idempotency keys into production REST standards.

---

## Knowledge Check

Test your understanding before moving to the Practical Application lesson:

1. **Composite Keys:** Explain why `GET /api/v1/workspaces/acme/documents` and `POST /api/v1/workspaces/acme/documents` never conflict inside a backend router (`00:04:01`).
2. **Path vs. Query Parameters:** You need an endpoint to fetch page 3 of `INDEXED` documents inside workspace `acme`, showing 10 per page. Which values belong in **path parameters** and which belong in **query parameters**? Why?
3. **Precedence Bug:** A teammate adds a catch-all `@All('*')` controller and imports it *first* in `AppModule`. What happens when a client calls `GET /health` or `GET /api/v1/workspaces/acme/documents`?
4. **API Evolution:** Your DocuFlow `v1` endpoint returns `mimeType`, and a new partner integration requires a breaking rename to `contentType`. Walk through the three-step versioning and deprecation workflow from `00:19:49` – `00:21:33`.
