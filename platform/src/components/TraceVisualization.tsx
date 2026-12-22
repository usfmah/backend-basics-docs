import { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Pause, Play, RotateCcw } from 'lucide-react';

type Step = { from: number; to: number; label: string; detail: string; data: string; state?: string; failure?: boolean };
type Scenario = { name: string; note: string; nodes: string[]; steps: Step[] };

const s = (from: number, to: number, label: string, detail: string, data = '', state = '', failure = false): Step => ({ from, to, label, detail, data, state, failure });
const define = (nodes: string[], note: string, steps: Step[]): Scenario => ({ name: '', nodes, note, steps });

const traces: Record<string, Scenario[]> = {
  backend: [
    { ...define(['Client device', 'Public network', 'Backend system', 'Authoritative data'], 'Conceptual model only: no framework, language, database, DNS, or HTTP details are required yet. The backend receives a request from an environment it cannot control and owns the rules and shared facts.', [
      s(0,1,'Client expresses intent','The client asks to buy an item and quantity. It may also send dishonest extra fields.','itemId=book-101 · quantity=2'),
      s(1,2,'Request crosses trust boundary','Bytes arrive from outside the organization’s control. Client claims are inputs to check, not proof of price, role, or identity.','untrusted request → server'),
      s(2,3,'Backend checks authoritative facts','The backend applies rules and asks shared durable storage for current price and stock.','price=2500¢ · stock=10'),
      s(3,2,'Backend computes accepted result','Server-owned values determine the total. A successful state change must preserve inventory and order invariants.','total=5000¢ · stock=8'),
      s(2,0,'Return outcome','The backend reports a success or a safe rejection. The client displays the result but does not become the source of truth.','created order · authoritative total'),
    ]), name: 'Valid intent and server-owned facts' },
    { ...define(['Client device', 'Public network', 'Backend system', 'Authoritative data'], 'The attacker can skip or modify the official interface. The server must enforce business rules on every request, even when the normal screen hides an invalid action.', [
      s(0,1,'Send a tampered request','Client claims a one-cent total and admin role, then tries a negative quantity.','total=1¢ · role=admin · quantity=-5'),
      s(1,2,'Untrusted bytes arrive','The network carries the request but does not certify that the official interface created it.','custom client / edited request'),
      s(2,2,'Reject invalid intent','Backend validates quantity and resolves caller role from trusted identity state; it ignores client price and role fields.','400 invalid quantity · no mutation','rejected',true),
      s(2,0,'Return a safe error','No order is created and authoritative stock remains unchanged.','error response · stock unchanged','no write',true),
    ]), name: 'Tampering and rejected request' },
  ],
  http: [
    { ...define(['Browser', 'DNS', 'TCP + TLS', 'Proxy', 'API', 'Database'], 'A realistic HTTPS request. DNS and handshake are shown only for a cold connection; reuse the open connection on subsequent requests.', [
      s(0,1,'Resolve hostname','The browser checks its DNS cache first. Only a cache miss needs a resolver lookup.','api.example → 203.0.113.8','DNS answer cached: 60 s'),
      s(0,2,'Establish secure connection','TCP establishes an ordered byte stream; TLS authenticates the server and negotiates traffic keys.','TCP SYN → SYN-ACK → ACK; TLS 1.3'),
      s(0,3,'Send HTTP request','The request carries method, path, headers, and possibly a body over the established connection.','GET /documents/42 · Authorization: Bearer …'),
      s(3,4,'Forward to application','The reverse proxy applies edge policy and forwards the request to a healthy application instance.','X-Forwarded-For · upstream connection'),
      s(4,5,'Read authoritative state','The application routes the request, checks access, and asks PostgreSQL for the document.','SELECT … WHERE id = $1'),
      s(5,4,'Return database result','The database returns rows; the application still decides what may be disclosed.','row: document 42 · status 200'),
      s(4,3,'Construct HTTP response','The app serializes the result and chooses the status and response headers.','200 OK · application/json'),
      s(3,0,'Return response bytes','The proxy sends the response on the connection. The browser can reuse it for another request.','Content-Length · Cache-Control','Connection remains open'),
    ]), name: 'Cold connection' },
    { ...define(['Browser', 'DNS', 'TCP + TLS', 'Proxy', 'API', 'Database'], 'Warm-connection scenario: resolver and TLS work are already represented by cached DNS and a pooled keep-alive connection.', [
      s(0,3,'Reuse existing connection','The browser reuses an open HTTP connection, so no new DNS lookup, TCP handshake, or TLS handshake occurs.','HTTP/1.1 keep-alive · existing socket','DNS + TLS reused'),
      s(3,4,'Route request','The proxy chooses a healthy upstream application process.','request id: req-7f2'),
      s(4,5,'Query data','The application performs an authorized parameterized lookup.','SELECT … WHERE id = $1'),
      s(5,4,'Database reply','A row or empty result returns to the application.','one row'),
      s(4,3,'HTTP response','The application serializes the result and status.','200 OK · application/json'),
      s(3,0,'Deliver response','Response travels back over the already established connection.','connection reusable','Keep-alive'),
    ]), name: 'Warm keep-alive connection' },
    { ...define(['Browser', 'DNS', 'TCP + TLS', 'Proxy', 'API', 'Database'], 'Failure scenario: edge authentication rejects the request. The database is never contacted.', [
      s(0,3,'Reuse connection','DNS and TLS were completed earlier; the browser sends a request on the open connection.','DELETE /documents/42'),
      s(3,3,'Reject at edge policy','A configured rate limit or access rule rejects before forwarding upstream.','429 Too Many Requests','API + DB untouched',true),
      s(3,0,'Return error response','The proxy returns a bounded error response with retry guidance where appropriate.','Retry-After: 2 · JSON error','429',true),
    ]), name: 'Proxy rejects request' },
  ],
  network: [
    { ...define(['Client process', 'Client socket', 'Network', 'Server socket', 'Server process'], 'A TCP connection is identified by a protocol and endpoint pair. The listening socket accepts connections; each accepted connection gets a separate socket.', [
      s(0,1,'Create endpoint','The client asks its operating system for a TCP socket.','socket(AF_INET, SOCK_STREAM)'),
      s(1,3,'Three-way handshake','SYN, SYN-ACK, then ACK synchronize initial sequence numbers and establish connection state.','SYN → SYN-ACK → ACK','Connected'),
      s(3,4,'Accept connection','The server accepts a new connected socket distinct from its listening socket.','client:ephemeral → server:443'),
      s(0,4,'Exchange stream bytes','TCP exposes ordered bytes, not application message boundaries.','GET /health\r\n…'),
      s(4,0,'Acknowledge and reply','Acknowledgements confirm received sequence ranges; the application protocol defines the response.','HTTP/1.1 200 OK'),
      s(1,3,'Close connection','FIN/ACK teardown is orderly; a reset can terminate abruptly.','FIN → ACK → FIN → ACK','Closed'),
    ]), name: 'TCP connection lifecycle' },
    { ...define(['Sender', 'Transport', 'Network', 'Receiver', 'Application'], 'TCP retransmits missing sequence ranges and delivers a byte stream in order. UDP preserves datagram boundaries but supplies no delivery or ordering guarantee.', [
      s(0,2,'Send segment 1','The sender assigns sequence numbers to a byte range.','seq 1000–1499'),
      s(0,2,'Send segment 2','A later segment is sent; this simulation drops it in transit.','seq 1500–1999','segment 2 lost',true),
      s(2,3,'Deliver segment 3','The receiver can buffer later bytes but cannot expose a gap as a complete ordered stream.','seq 2000–2499','waiting for 1500'),
      s(3,0,'ACK indicates gap','The ACK communicates the next expected sequence number.','ACK 1500'),
      s(0,2,'Retransmit missing range','Timeout or duplicate acknowledgements cause retransmission; latency and congestion influence timing.','retransmit seq 1500–1999','recovered'),
      s(3,4,'Reassemble ordered bytes','Once the gap arrives, the receiver exposes contiguous stream bytes to the application.','1000–2499 delivered in order','complete'),
    ]), name: 'TCP packet loss and retransmission' },
    { ...define(['Sender', 'UDP socket', 'Network', 'Receiver', 'Application'], 'UDP sends independent datagrams. A lost datagram is not retransmitted by UDP; an application protocol may add its own recovery.', [
      s(0,1,'Create datagram','Sender chooses destination address and port.','UDP · 203.0.113.8:9000'),
      s(1,2,'Send datagram A','UDP adds a header and checksum, without a connection handshake.','message A · 24 bytes'),
      s(2,3,'Deliver datagram A','Receiver gets one message boundary if the datagram arrives.','message A received'),
      s(1,2,'Send datagram B','A second datagram is dropped. UDP itself sends no acknowledgement or retransmission.','message B · dropped','loss is silent',true),
      s(3,4,'Application observes gap','The receiver only knows about loss if the application expects sequence numbers or deadlines.','A received; B absent','no transport retry'),
    ]), name: 'UDP datagram loss' },
  ],
  eventloop: [
    { ...define(['Request A', 'JS call stack', 'I/O + timer queues', 'Request B', 'Response'], 'JavaScript callbacks run to completion on the main thread. Async I/O lets the loop serve another request while the operating system waits; it does not make CPU work parallel.', [
      s(0,1,'Run request A callback','A callback enters the single JavaScript call stack.','validate request A'),
      s(1,2,'Start asynchronous I/O','The runtime registers a network operation and returns control; the OS handles socket readiness.','await database.query()','A waiting on I/O'),
      s(3,1,'Run request B','While A waits, the loop can run B’s ready callback.','GET /health · 1 ms'),
      s(2,1,'I/O completion callback','When the database replies, the continuation becomes runnable.','query completed · 18 ms'),
      s(1,4,'Resume request A','The continuation runs when the stack is available and creates the response.','200 OK · request A'),
    ]), name: 'Asynchronous I/O' },
    { ...define(['Request A', 'JS call stack', 'Timer / microtasks', 'Request B', 'Response'], 'A synchronous CPU loop blocks all JavaScript callbacks in this process. Promise microtasks also run on the JavaScript thread; they are not background workers.', [
      s(0,1,'Enter CPU-heavy function','A synchronous computation occupies the JavaScript thread.','hash 500 MB synchronously'),
      s(1,1,'Event loop cannot dispatch','Request B and an expired timer wait because the only JS call stack is busy.','busy for 200 ms','B delayed'),
      s(3,2,'Request B waits','The request has arrived, but its handler cannot run yet.','health check queued','latency grows',true),
      s(1,2,'Return from CPU work','Only after the function returns can queued callbacks be considered.','timer now overdue'),
      s(2,3,'Dispatch queued callbacks','Callbacks resume in runtime-defined queue/phase order; exact ordering depends on how they were scheduled.','event-loop lag ≈ 200 ms','recovered'),
    ]), name: 'Blocking CPU work' },
    { ...define(['JavaScript callback', 'Call stack', 'nextTick queue', 'Promise queue', 'Event-loop phases'], 'Shown from within a running Node callback: after that callback returns, Node drains the nextTick queue before Promise microtasks, then proceeds to event-loop work. Top-level ordering can differ between CommonJS and ES modules, so this is deliberately scoped to a callback.', [
      s(0,1,'Run current callback','Synchronous statements execute to completion before queued work begins.','console.log("sync")'),
      s(1,2,'Queue nextTick work','Scheduling does not preempt the callback currently on the stack.','process.nextTick(onTick)'),
      s(1,3,'Queue Promise reaction','Promise reactions use the microtask queue and run on the JavaScript thread.','Promise.resolve().then(onPromise)'),
      s(1,1,'Return from callback','The current stack is empty, so Node can drain its callback queues.','callback returned'),
      s(2,1,'Drain nextTick queue','Node runs nextTick callbacks before proceeding to Promise microtasks at this callback boundary.','nextTick callback'),
      s(3,1,'Drain Promise microtasks','Promise reactions run before the loop proceeds to timers or I/O polling.','Promise reaction'),
      s(4,0,'Resume event-loop work','A microtask that continually queues more microtasks can delay I/O; use a real yield for long work.','timer / I/O callback can run'),
    ]), name: 'nextTick and Promise queue ordering' },
    { ...define(['API process', 'Main JS thread', 'Worker thread', 'Shared resources'], 'A worker thread can run CPU-bound JavaScript on another thread. It has its own V8 isolate and event loop; message passing has overhead, and mutable JS objects are not automatically shared.', [
      s(0,1,'Receive CPU-heavy request','Main thread validates input and decides work is suitable for offload.','hashing / document parsing'),
      s(1,2,'Send bounded task','Worker receives a message or transferable data. Unbounded worker creation can exhaust memory and CPU.','worker pool · task T17'),
      s(2,2,'Compute in parallel','Worker executes CPU work independently while the main event loop can serve I/O.','CPU task running','main thread remains available'),
      s(0,1,'Serve unrelated request','Main thread processes a health request while worker continues.','GET /health · 200'),
      s(2,1,'Return result message','Message serialization or transfer costs time; cancellation and worker failures need policy.','task T17 complete'),
      s(1,0,'Construct response','Main thread applies the result and responds.','202 / result available'),
    ]), name: 'Worker thread offload' },
  ],
  nest: [
    { ...define(['HTTP adapter', 'Middleware', 'Guard', 'Pipe', 'Controller', 'Service / DB'], 'NestJS composes request processing around a route handler. The precise adapter and global/controller/route scopes affect the full ordering; this trace shows the common request path.', [
      s(0,1,'Receive request','The adapter parses transport details and invokes middleware.','POST /documents'),
      s(1,2,'Run guard','Authentication and authorization decide whether this execution context may proceed.','session valid · role editor'),
      s(2,3,'Transform and validate','Pipes transform parameters and reject invalid DTO values before controller code.','title: string · valid'),
      s(3,4,'Invoke controller','Controller maps the HTTP contract to an application operation.','createDocument(dto)'),
      s(4,5,'Run service operation','The service enforces domain rules and coordinates repository work.','INSERT document'),
      s(5,0,'Serialize response','Interceptors may wrap/transform success; adapter sends status, headers, and body.','201 Created'),
    ]), name: 'Successful request' },
    { ...define(['HTTP adapter', 'Middleware', 'Guard', 'Pipe', 'Controller', 'Exception filter'], 'The guard rejects before pipes and controllers run. Nest converts the thrown HTTP exception into a response through the applicable exception filter.', [
      s(0,1,'Request enters middleware','Middleware can inspect or enrich the request before route execution.','POST /documents'),
      s(1,2,'Guard checks access','No active session is found, so the guard throws UnauthorizedException.','session missing','rejected',true),
      s(2,5,'Exception filter formats failure','The route handler and validation pipe are not entered. The filter maps the exception to an HTTP response.','401 · { statusCode, message }','controller not called',true),
      s(5,0,'Send unauthorized response','The adapter serializes the error contract.','401 Unauthorized','done',true),
    ]), name: 'Guard rejection' },
    { ...define(['Module graph', 'Container', 'Token registry', 'Provider instance'], 'Nest modules declare providers and exports. During bootstrap, the container resolves dependency tokens and creates provider instances according to scope.', [
      s(0,1,'Read module metadata','Imports, providers, and exports form a directed dependency graph.','DocumentsModule imports DatabaseModule'),
      s(1,2,'Register tokens','Provider classes or explicit tokens are associated with construction definitions.','DOCUMENT_REPOSITORY → PgRepository'),
      s(2,3,'Resolve constructor dependencies','The container recursively resolves required tokens and checks module visibility.','DocumentsService(Database, Repository)'),
      s(3,1,'Reuse scoped provider','Default singleton providers are reused within their application context.','one service instance','resolved'),
    ]), name: 'Dependency injection resolution' },
  ],
  database: [
    { ...define(['Transaction A', 'Lock manager', 'Database rows', 'Transaction B'], 'This is a simplified row-locking view. PostgreSQL MVCC visibility also depends on tuple versions, snapshots, and isolation level.', [
      s(0,2,'A reads balance','At READ COMMITTED, this statement sees a committed snapshot as of statement start.','balance = 100'),
      s(3,2,'B reads balance','B can read the committed row while A has not committed its write.','balance = 100'),
      s(0,1,'A updates row','A creates an uncommitted new value and holds a row-level lock.','balance = 70','A holds row lock'),
      s(3,1,'B tries to update','B’s conflicting write waits for A to commit or roll back.','set balance = 80','B waiting'),
      s(0,2,'A commits','A’s new version becomes committed and visible to later statements.','balance = 70','committed'),
      s(3,2,'B continues with new row','Under READ COMMITTED, B’s update rechecks the row and applies its operation according to SQL semantics.','depends on UPDATE expression','lock released'),
    ]), name: 'Concurrent row updates' },
    { ...define(['Transaction A', 'Lock manager', 'Database rows', 'Transaction B'], 'Deadlocks can arise when transactions acquire locks in different orders. PostgreSQL detects a cycle, aborts one participant, and releases its locks.', [
      s(0,2,'A locks row X','Transaction A acquires a row lock on X.','lock X'),
      s(3,2,'B locks row Y','Transaction B acquires a row lock on Y.','lock Y'),
      s(0,1,'A requests row Y','A waits because B owns Y.','A → Y','A waits'),
      s(3,1,'B requests row X','B waits because A owns X. The wait-for graph now has a cycle.','B → X','deadlock cycle',true),
      s(1,3,'Database aborts one','Deadlock detector selects a victim; application should retry only when the operation is safe to retry.','SQLSTATE 40P01','B rolled back',true),
      s(0,2,'Survivor proceeds','Victim rollback releases locks, allowing the other transaction to continue.','commit','lock released'),
    ]), name: 'Deadlock detection' },
    { ...define(['Query planner', 'B-tree root', 'B-tree leaf', 'Heap page', 'Result'], 'Simplified index lookup: a B-tree narrows the key range, then PostgreSQL may visit the heap to check visibility and fetch columns not covered by the index. Real page layouts and caching are omitted.', [
      s(0,1,'Choose an index path','Planner estimates costs from statistics and query predicates; an index is not automatically cheaper for every query.','WHERE document_id = 42'),
      s(1,2,'Traverse internal keys','Each internal page directs the search toward a child page.','root separator → child'),
      s(2,3,'Find matching index entry','Leaf entry identifies a tuple location; stale/dead entries and visibility still matter.','key=42 → TID (page 18, slot 4)'),
      s(3,4,'Check heap tuple visibility','Heap visit checks snapshot visibility and retrieves requested columns when the index cannot satisfy them.','visible tuple → document row'),
      s(4,0,'Return rows','Index-only scans can avoid heap visits when visibility-map and column conditions allow it.','1 row · actual plan varies'),
    ]), name: 'B-tree index lookup' },
    { ...define(['Transaction', 'Constraint check', 'Database rows', 'Client'], 'Unique and foreign-key constraints are enforced by the database under concurrency. A rejected statement does not create a committed partial row; transaction error state may require rollback or savepoint recovery.', [
      s(3,0,'Submit duplicate key','Application validation can race, so the database constraint is the final authority.','INSERT email=learner@example.test'),
      s(0,1,'Check unique constraint','PostgreSQL detects that another committed or concurrent row owns the unique key.','unique index conflict'),
      s(1,0,'Reject the write','Statement reports a constraint error. Do not translate every SQL error into success.','SQLSTATE 23505','rejected',true),
      s(0,2,'Preserve committed state','No duplicate row becomes committed. In an explicit transaction, later commands fail until rollback or savepoint recovery.','one existing row remains','rolled back',true),
      s(2,3,'Return domain response','Map the known constraint to a safe conflict response without exposing SQL details.','409 Conflict'),
    ]), name: 'Constraint violation' },
    { ...define(['HTTP requests', 'Pool queue', 'Bounded connections', 'PostgreSQL'], 'A pool bounds database connections. When all clients are busy, callers wait or time out; increasing pool size without budgeting across all application instances can exhaust PostgreSQL.', [
      s(0,1,'Requests arrive together','A burst of requests needs database work.','12 requests · pool max 3'),
      s(1,2,'Three requests borrow clients','Pool grants only its configured number of active connections.','A, B, C active · 9 waiting','capacity reached'),
      s(1,1,'Other requests wait','Queueing adds latency and should be bounded by a connection timeout.','waiters: 9 · timeout: 2 s'),
      s(2,3,'Queries execute','PostgreSQL handles work on the borrowed connections.','3 active sessions'),
      s(3,2,'Clients return to pool','Always release clients in finally blocks, including after query or rollback errors.','3 slots available','released'),
      s(2,1,'Next waiters proceed','Pool hands slots to queued callers. Fleet-wide max must fit DB connection budget.','next 3 requests admitted'),
    ]), name: 'Pool backpressure' },
  ],
  auth: [
    { ...define(['Client', 'API', 'Identity / policy', 'Session store'], 'Session-based example. The cookie carries an opaque random token; the server stores only a hash and checks expiry and authorization on each protected request.', [
      s(0,1,'Submit credentials','Credentials travel only over authenticated TLS; never include real credentials in this simulation.','email + placeholder password'),
      s(1,2,'Verify password','The server loads the user and verifies the candidate against a slow password hash.','constant-time library verification'),
      s(2,3,'Create session record','Generate high-entropy token, hash it, store expiry, and return opaque token in a secure cookie.','HttpOnly · Secure · SameSite'),
      s(0,1,'Call protected route','Browser automatically sends the cookie under its cookie rules.','GET /documents/42'),
      s(1,3,'Look up session','Hash supplied token and find an unexpired, non-revoked record.','session hash lookup'),
      s(3,2,'Authorize resource','Authentication gives identity; policy checks role and tenant/resource membership separately.','workspace role = editor'),
      s(2,0,'Return protected result','Only authorized data is serialized. Logout revokes the session record.','200 OK · document metadata'),
    ]), name: 'Session authentication' },
    { ...define(['Browser', 'API', 'Policy', 'Protected data'], 'Failure scenario: a valid identity does not imply permission. The policy layer rejects a cross-tenant request before returning data.', [
      s(0,1,'Send authenticated request','A valid session identifies the caller.','GET /workspaces/acme/documents/42'),
      s(1,2,'Resolve membership','The API checks membership for the workspace in the URL and the requested document.','caller belongs to globex'),
      s(2,1,'Reject unauthorized tenant','A route parameter is input, not proof of access. Do not query or disclose another tenant’s row.','403 or deliberately uniform 404','denied',true),
      s(1,0,'Return safe error','The response avoids leaking whether an inaccessible resource exists.','error contract · no document body','no data returned',true),
    ]), name: 'Cross-tenant rejection' },
    { ...define(['Browser client', 'Authorization server', 'API server', 'Resource data'], 'OAuth authorization-code example with PKCE. The browser uses a one-time code; the API validates issuer, audience, expiry, and signature before authorizing a resource. No real account or credential is used.', [
      s(0,1,'Begin authorization','Client creates state and a PKCE verifier, then sends only its derived challenge on the front channel.','state=random · code_challenge=S256(verifier)'),
      s(1,0,'Return one-time code','After the user authorizes, the authorization server redirects with a short-lived code and state.','code=example · state matches'),
      s(0,2,'Exchange code server-side','Client sends code, exact redirect URI, and verifier over the back channel.','POST /token · verifier not in browser URL'),
      s(2,1,'Validate client and challenge','Authorization server checks code use, redirect URI, expiry, and PKCE proof.','one-time code · verifier matches'),
      s(1,2,'Issue scoped token','Issuer creates an access token with bounded audience, scope, and expiry.','aud=docuflow-api · scope=documents:read'),
      s(2,3,'Verify and authorize','Resource API validates token claims and separately checks resource/tenant policy.','signature + iss + aud + exp'),
      s(3,0,'Return permitted data','Only the requested authorized resource is returned; ID token and access token have distinct audiences and purposes.','200 OK · no secrets shown'),
    ]), name: 'OAuth code with PKCE' },
    { ...define(['Client', 'API', 'Token verifier', 'Refresh store'], 'JWTs are signed, not encrypted. This model omits cryptographic bytes but shows mandatory claim validation and a server-side refresh-token rotation record.', [
      s(0,1,'Send access token','Client sends a short-lived bearer token over TLS.','Authorization: Bearer <redacted>'),
      s(1,2,'Verify token and claims','Verifier allowlists algorithms and checks signature, issuer, audience, expiry, and required claims.','signature ✓ · iss ✓ · aud ✓ · exp ✓'),
      s(2,1,'Reject expired access token','Expired or invalid access tokens do not reach protected handlers.','401 Unauthorized','expired',true),
      s(0,1,'Request refresh','Client presents refresh credential to the refresh endpoint, not the resource API.','refresh token <redacted>'),
      s(1,3,'Rotate and persist family','Server atomically consumes the old refresh token and stores a new hash; reuse signals compromise.','old revoked · replacement issued'),
      s(3,0,'Return replacement','Return new short-lived access token and protected refresh cookie according to client type.','access token · exp 5 min','rotated'),
    ]), name: 'JWT verification and refresh rotation' },
    { ...define(['Browser app', 'CORS policy', 'API route', 'Browser decision'], 'CORS is a browser-enforced cross-origin policy. It is not authentication and does not stop curl or another server from sending a request.', [
      s(0,1,'Browser sends preflight','A non-simple cross-origin request may trigger OPTIONS before the actual request.','Origin · Access-Control-Request-Method: PATCH'),
      s(1,2,'Check explicit policy','Server checks origin, method, and requested headers against an allowlist.','origin=https://app.example'),
      s(2,3,'Return preflight policy','Response states which origin/method/headers may proceed; credentialed CORS cannot use wildcard origin.','204 · allow-origin · allow-credentials'),
      s(0,2,'Send actual request','Browser sends the real request only if preflight policy passes; the API still authenticates and authorizes it.','PATCH /documents/42'),
      s(2,3,'Browser exposes response','CORS controls whether browser script may read the response; it does not decide the caller’s business permission.','response readable by allowed origin'),
    ]), name: 'CORS preflight' },
    { ...define(['Victim browser', 'Attacker site', 'Cookie rules', 'API CSRF check'], 'CSRF exploits ambient browser credentials. SameSite cookies, anti-CSRF tokens, and Origin/Referer checks are defense choices; XSS changes the threat model.', [
      s(1,0,'Attacker site induces action','A malicious page attempts to submit a state-changing cross-site request.','POST /transfer'),
      s(0,2,'Browser applies cookie rules','Cookie may be attached depending on SameSite, Secure, and request context.','session cookie may accompany request'),
      s(2,3,'API checks request intent','Validate anti-CSRF token and/or origin policy for cookie-authenticated state changes.','token missing · origin untrusted'),
      s(3,2,'Reject cross-site action','Without a valid intent proof, the API does not perform the mutation.','403 Forbidden','blocked',true),
      s(3,0,'Return safe error','A browser restriction alone is not the server-side authorization check.','no state change'),
    ]), name: 'CSRF defense' },
    { ...define(['Client requests', 'Rate limiter', 'API route', 'Shared counter store'], 'A token bucket allows bursts up to capacity while bounding sustained rate. Multi-instance deployments need shared or consistently partitioned state; limit keys must respect tenant/user privacy.', [
      s(0,1,'Request reaches limiter','Key by a trusted identity or carefully chosen network identifier, not arbitrary user input.','user-42 · bucket capacity 5'),
      s(1,3,'Read/refill bucket','Elapsed time replenishes tokens up to capacity. Distributed updates need atomic semantics.','tokens: 2 → 3'),
      s(1,2,'Consume one token','Allowed requests continue to application routing.','tokens: 2'),
      s(0,1,'Burst exhausts capacity','When no token remains, the limiter rejects before expensive downstream work.','tokens: 0'),
      s(1,0,'Return bounded retry signal','Respond with 429 and a sensible Retry-After; avoid exposing sensitive key details.','429 · Retry-After: 1','limited',true),
    ]), name: 'Rate limiting' },
  ],
  cache: [
    { ...define(['API', 'Cache', 'Database', 'Client'], 'Cache-aside keeps the database authoritative. TTL bounds stale data but does not eliminate invalidation races or stampedes.', [
      s(0,1,'Check cache','The API derives a key containing all authorization-relevant dimensions.','doc:tenant-7:42'),
      s(1,0,'Cache miss','No value exists, so the API must load the source of truth.','MISS','miss'),
      s(0,2,'Read database','The API performs a tenant-scoped query.','SELECT … WHERE tenant_id = $1'),
      s(2,0,'Populate cache','Store a bounded copy with TTL; define what happens on serialization or cache failure.','value · TTL 30 s'),
      s(0,3,'Return result','Client response is correct whether cache is available or bypassed.','200 OK'),
      s(0,1,'Next request hits','Before expiry, the same authorized key returns cached data.','HIT · age 2 s','hit'),
    ]), name: 'Cache-aside' },
    { ...define(['Many requests', 'Cache', 'Database', 'Refresh owner'], 'When one hot key expires, many callers can stampede the database. Single-flight, jitter, stale-while-revalidate, or bounded refresh concurrency can reduce the burst.', [
      s(1,1,'Hot key expires','A popular cache entry crosses its TTL boundary.','key: catalog:popular','expired',true),
      s(0,2,'Concurrent misses','Many callers miss together and issue duplicate reads.','120 requests → 120 SELECTs','database surge',true),
      s(0,3,'Elect refresh owner','A coordination mechanism allows one caller to refresh; correctness must survive owner failure.','single-flight lease'),
      s(3,2,'Load source once','Owner reads the authoritative database and publishes a new entry.','one SELECT'),
      s(2,1,'Republish with jitter','A TTL spread avoids synchronized expiry across many keys.','TTL 30 s ± jitter','recovered'),
      s(1,0,'Serve waiting requests','Waiters use the fresh result or an explicitly acceptable stale value.','reduced origin load'),
    ]), name: 'Cache stampede' },
  ],
  queue: [
    { ...define(['API producer', 'Durable queue', 'Worker', 'Database / storage'], 'A lease lets abandoned work become available after a worker crash. Acknowledgement must follow durable effects, and idempotency handles redelivery.', [
      s(0,1,'Publish job intent','The API commits durable intent and returns without waiting for expensive extraction.','extract document 42 · job J7'),
      s(1,2,'Worker claims lease','Claim atomically with owner and lease expiry; competing workers must not own it simultaneously.','lease owner W1 · until t+30s'),
      s(2,3,'Perform idempotent work','Write result using a stable job/document key so repeated attempts do not duplicate effects.','extraction version 1'),
      s(2,2,'Worker crashes before ack','Lease expires; queue cannot know whether external effects completed.','no acknowledgement','lease stale',true),
      s(1,2,'Another worker reclaims','After expiry, W2 claims and safely repeats or observes completed idempotent work.','attempt 2 · owner W2'),
      s(2,1,'Acknowledge success','Ack only after durable output is committed; retries eventually move persistent failures to DLQ.','job complete','acknowledged'),
    ]), name: 'Worker crash and lease recovery' },
    { ...define(['API transaction', 'PostgreSQL outbox', 'Relay', 'Message broker / worker'], 'The application writes business state and an outbox row in one PostgreSQL transaction. A relay may publish more than once, so consumers remain idempotent.', [
      s(0,1,'Write business change and intent','Both document status and outbox event are committed in the same transaction.','BEGIN · UPDATE document · INSERT outbox'),
      s(1,0,'Commit both or neither','A rollback leaves no publishable event; a commit leaves a durable row for later relay.','atomic database commit','durable intent'),
      s(2,1,'Claim unpublished event','Relay claims a bounded batch and records lease/attempt metadata.','FOR UPDATE SKIP LOCKED'),
      s(2,3,'Publish event','Network failure can leave publish outcome uncertain; delivery is normally at least once.','event id: evt-19'),
      s(3,2,'Acknowledge publication','Relay marks published only after broker acknowledgement. A crash before marking can cause duplicate publish.','ack received · update outbox'),
      s(3,0,'Apply idempotently','Worker deduplicates by stable event/job key and commits its effects before acknowledgement.','event evt-19 applied once'),
    ]), name: 'Transactional outbox relay' },
  ],
  storage: [
    { ...define(['Browser', 'API', 'Object storage', 'Database', 'Worker'], 'The API authorizes and signs a bounded upload. Object storage receives bytes directly; metadata and verification still require an application workflow.', [
      s(0,1,'Request upload permission','Client sends metadata and intent, never an arbitrary storage credential.','filename · claimed size · content type'),
      s(1,3,'Reserve metadata and quota','API verifies tenant quota and creates an upload record in a pending state.','upload U9 · pending'),
      s(1,2,'Issue short-lived signed URL','Signature limits method, key, expiry, and sometimes content constraints.','PUT · object key · expires in 5 min'),
      s(0,2,'Upload bytes directly','Browser sends file bytes to storage using the scoped URL.','PDF bytes · 4.2 MB'),
      s(2,1,'Verify completion','Storage response or callback is not sufficient by itself; verify object key, size, and expected state.','HEAD object · checksum'),
      s(1,3,'Commit ready metadata','Persist verified size and status; enqueue extraction through durable intent.','status uploaded'),
      s(3,4,'Process asynchronously','Worker reads the stored object and writes extracted text/index state.','job J10','processing'),
    ]), name: 'Presigned upload flow' },
  ],
  scaling: [
    { ...define(['Client', 'Load balancer', 'API A', 'API B', 'Shared DB'], 'Stateless application instances can serve any request because durable identity and business state live in shared stores. Health checks and connection limits still matter.', [
      s(0,1,'Request enters fleet','Load balancer selects a healthy target using configured policy.','GET /documents/42'),
      s(1,2,'Choose API A','Instance A handles the request; it keeps no unique durable session state.','instance A'),
      s(2,4,'Read shared state','A checks shared session and database state.','session valid · row found'),
      s(4,2,'Build response','A returns the result. A later request may go to another instance.','200 OK'),
      s(0,1,'Next request selects B','Round-robin or another policy may choose a different healthy instance.','GET /documents/43'),
      s(1,3,'Choose API B','B can serve because authoritative state is shared.','instance B · same tenant policy'),
      s(3,4,'Read shared state','Database pooling and capacity must grow with the fleet, not per instance without bounds.','pool budget applies'),
    ]), name: 'Stateless application fleet' },
  ],
  realtime: [
    { ...define(['Browser', 'API', 'Event stream', 'Worker'], 'SSE is a server-to-client HTTP stream. The browser can reconnect; event IDs and replay retention define whether missed updates can be recovered.', [
      s(0,1,'Open event stream','Browser makes an HTTP request with Accept: text/event-stream.','GET /events'),
      s(1,2,'Establish stream','API keeps response open and emits framed text events.','200 · text/event-stream'),
      s(3,1,'Job status changes','Worker publishes durable state change or an outbox event.','job J7 → complete'),
      s(1,2,'Send event','API sends event ID and payload, then flushes.','id: 84 · event: job.updated'),
      s(2,0,'Browser updates view','Client applies event idempotently and may reconnect after disconnect.','Last-Event-ID: 84'),
    ]), name: 'Server-Sent Events' },
  ],
  production: [
    { ...define(['CI', 'Registry', 'Load balancer', 'Old + new API', 'Database'], 'A rolling deployment keeps capacity while replacing instances. Readiness, backward-compatible schema changes, and graceful shutdown determine whether requests survive.', [
      s(0,1,'Build and verify artifact','CI runs checks and builds an immutable image.','tests · image sha256:…'),
      s(1,3,'Start new instance','New version starts beside old instances; liveness alone is not readiness.','v2 booting'),
      s(3,4,'Check dependencies','Readiness confirms the instance can safely receive traffic.','DB reachable · migrations compatible'),
      s(2,3,'Shift traffic gradually','Balancer adds the ready instance and drains an old target.','v2 receives traffic'),
      s(3,3,'Graceful shutdown','Old instance stops accepting new work and allows in-flight requests to finish within a deadline.','SIGTERM · drain'),
      s(3,2,'Observe and rollback if needed','Metrics and health signals gate rollout; rollback must match schema compatibility.','error rate stable','complete'),
    ]), name: 'Rolling deployment' },
  ],
};

export interface TraceVisualizationProps { id: string; kind: string; title: string }
export function TraceVisualization({ id, kind, title }: TraceVisualizationProps) {
  const scenarios = traces[kind] ?? traces.http;
  const [scenarioIndex, setScenarioIndex] = useState(0);
  const [stepIndex, setStepIndex] = useState(-1);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [latencyMs, setLatencyMs] = useState(40);
  const [actorProgress, setActorProgress] = useState({ A: 0, B: 0 });
  const scenario = scenarios[scenarioIndex] ?? scenarios[0];
  const step = scenario.steps[stepIndex];
  const reducedMotion = useMemo(() => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches, []);

  useEffect(() => {
    if (!playing) return undefined;
    const timer = window.setInterval(() => setStepIndex((current) => {
      if (current + 1 >= scenario.steps.length) { setPlaying(false); return current; }
      return current + 1;
    }), reducedMotion ? 1200 : 1600 / speed);
    return () => window.clearInterval(timer);
  }, [playing, scenario.steps.length, speed, reducedMotion]);

  const restart = () => { setPlaying(false); setStepIndex(-1); setActorProgress({ A: 0, B: 0 }); };
  const chooseScenario = (value: string) => { setPlaying(false); setScenarioIndex(Number(value)); setStepIndex(-1); setActorProgress({ A: 0, B: 0 }); };
  const advanceTransaction = (transaction: 'A' | 'B') => {
    setPlaying(false);
    const actorIndex = transaction === 'A' ? 0 : 3;
    const steps = scenario.steps.map((item, index) => ({ item, index })).filter(({ item }) => item.from === actorIndex);
    const next = steps[actorProgress[transaction]];
    if (next) {
      setStepIndex(next.index);
      setActorProgress((previous) => ({ ...previous, [transaction]: previous[transaction] + 1 }));
    }
  };
  const previousStep = () => {
    setPlaying(false);
    if (stepIndex >= 0 && kind === 'database') {
      const actor = scenario.steps[stepIndex].from === 0 ? 'A' : scenario.steps[stepIndex].from === 3 ? 'B' : null;
      if (actor) setActorProgress((progress) => ({ ...progress, [actor]: Math.max(0, progress[actor] - 1) }));
    }
    setStepIndex((current) => Math.max(-1, current - 1));
  };
  const active = step ? [step.from, step.to] : [];
  const direction = step ? (step.to >= step.from ? 'forward' : 'return') : 'forward';

  return <section className="trace-card" data-visualization-id={id} data-visualization-kind={kind} aria-label={title}>
    <header className="trace-header"><div><span className="trace-kicker">Interactive system trace</span><h3>{title}</h3></div>
      {scenarios.length > 1 && <label className="trace-scenario">Scenario <select aria-label="Visualization scenario" value={scenarioIndex} onChange={(e) => chooseScenario(e.target.value)}>{scenarios.map((item, index) => <option key={index} value={index}>{item.name}</option>)}</select></label>}
    </header>
    <p className="trace-note">{scenario.note}</p>
    <div className="trace-stage" role="img" aria-label={step ? `Step ${stepIndex + 1}: ${scenario.nodes[step.from]} to ${scenario.nodes[step.to]}, ${step.label}` : 'Trace idle. Advance to observe the first operation.'}>
      <div className="trace-nodes">{scenario.nodes.map((node, index) => <div key={node} className={`trace-node ${active.includes(index) ? 'is-active' : ''} ${step?.failure && active.includes(index) ? 'is-failure' : ''}`}><span className="trace-node-index">{index + 1}</span><strong>{node}</strong>{step?.to === index && <span className="trace-active-label">{direction === 'return' ? 'Receiving' : 'Active'}</span>}</div>)}</div>
      <div className={`trace-packet ${step ? 'is-visible' : ''} ${direction} ${step?.failure ? 'is-failure' : ''}`} style={step ? { left: `${8 + ((step.from + step.to) / 2 / Math.max(1, scenario.nodes.length - 1)) * 84}%` } : undefined} aria-hidden="true">{step?.label ?? 'Ready to trace'}</div>
    </div>
    <div className={`trace-explanation ${step?.failure ? 'trace-error' : ''}`} aria-live="polite" aria-atomic="true">
      <div className="trace-step-meta"><strong>{step ? `Step ${stepIndex + 1} of ${scenario.steps.length}` : 'Ready'}</strong>{step?.state && <span className="trace-state">State: {step.state}</span>}</div>
      <p>{step?.detail ?? 'Use Next Step to move through the system. Pause and inspect any operation; playback never locks the controls.'}</p>
      {step?.data && <code className="trace-data">{step.data}</code>}
      {(kind === 'http' || kind === 'network') && <div className="trace-latency"><label htmlFor={`trace-latency-${id}`}>Simulated one-way network latency: <strong>{latencyMs} ms</strong></label><input id={`trace-latency-${id}`} type="range" min="10" max="300" step="10" value={latencyMs} onChange={(event) => setLatencyMs(Number(event.target.value))}/><span>A simple round trip adds about {latencyMs * 2} ms of network delay before processing. This is a model input, not a live measurement.</span></div>}
    </div>
    <div className="trace-controls" role="group" aria-label="Trace controls">
      {kind === 'database' && scenario.nodes[0] === 'Transaction A' && <div className="trace-actor-controls" role="group" aria-label="Advance database transactions independently"><span>Transactions:</span><button type="button" onClick={() => advanceTransaction('A')} disabled={actorProgress.A >= scenario.steps.filter((item) => item.from === 0).length}>Advance A ({actorProgress.A})</button><button type="button" onClick={() => advanceTransaction('B')} disabled={actorProgress.B >= scenario.steps.filter((item) => item.from === 3).length}>Advance B ({actorProgress.B})</button></div>}
      <button type="button" onClick={() => setPlaying((value) => !value)} aria-label={playing ? 'Pause trace' : 'Play trace'}>{playing ? <Pause size={15}/> : <Play size={15}/>} {playing ? 'Pause' : 'Play'}</button>
      <button type="button" onClick={previousStep} disabled={stepIndex < 0}><ChevronLeft size={15}/> Previous Step</button>
      <button type="button" onClick={() => setStepIndex((value) => Math.min(scenario.steps.length - 1, value + 1))} disabled={stepIndex >= scenario.steps.length - 1}>Next Step <ChevronRight size={15}/></button>
      <button type="button" onClick={restart}><RotateCcw size={14}/> Restart</button>
      <label className="trace-speed">Speed <select aria-label="Animation speed" value={speed} onChange={(e) => setSpeed(Number(e.target.value))}><option value="0.7">Slow</option><option value="1">Normal</option><option value="1.7">Fast</option></select></label>
    </div>
  </section>;
}
