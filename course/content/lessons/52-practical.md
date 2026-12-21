## What We Are Building in This Lesson & Why

**Where We Left Off:** In [Lessons 48](/lesson/48-practical) and [50](/lesson/50-practical), you built a real MinIO/S3 file upload pipeline, and back in [Lesson 28 — Practical](/lesson/28-practical), you built a BullMQ worker that processes documents asynchronously (`QUEUED -> PROCESSING -> INDEXED`).

Right now, though, once a user uploads a big PDF, how does the frontend show a live progress bar? Without real-time push, the browser would have to spam `GET /documents/:id` every second—wasting CPU, bandwidth, and database queries!

In [Lesson 51 — Concepts](/lesson/51-concepts), Sriniously introduced **Server-Sent Events (SSE)**: a clean, standard HTTP stream where the server pushes updates down to the browser as they happen—plus **heartbeats**, **`Last-Event-ID` catch-up replay**, and **Redis Pub/Sub fan-out** so it still works when you run multiple DocuFlow servers!

Today, we will build DocuFlow's **Live Document Ingestion Progress Stream** (`GET /api/v1/workspaces/:workspaceId/documents/:id/events`):
1. **Publish Progress Events + Short Replay History:** Whenever the API or a BullMQ worker updates a document's progress, it saves a numbered event in Redis (for 1 hour) and broadcasts it over Redis Pub/Sub.
2. **Fan-Out Across Every API Server (`DocumentEventsBusService`):** Each DocuFlow server keeps one dedicated Redis subscriber connection so an event emitted by a BullMQ worker (or API Instance 2) instantly reaches a browser connected to API Instance 1.
3. **Stream Live Frames with NestJS `@Sse()`:** Expose an authenticated SSE endpoint that replays any missed events via `Last-Event-ID`, streams live `document.progress` frames, sends a 15-second heartbeat, and cleans up cleanly when the user closes their tab.

---

## Plain-English Primer: SSE, RxJS `Observable`, `Last-Event-ID` & Redis Pub/Sub

If you have never used Server-Sent Events or RxJS before, don't let the names intimidate you—here are the 4 ideas in plain English:

1. **NestJS `@Sse()` & RxJS `Observable`:**
   - A normal `@Get()` handler returns a **`Promise`**—it sends **one** JSON answer and closes the connection.
   - An **`@Sse()`** handler returns an **RxJS `Observable<MessageEvent>`**—think of an `Observable` as a **conveyor belt that pushes multiple messages over time** on the same open HTTP connection!
   - Every time your code calls `observer.next({ id, type, data })`, NestJS automatically formats it as a standard SSE frame (`id: 1\nevent: document.progress\ndata: {...}\n\n`) and flushes it straight to the client.
   - When the user closes their browser tab, NestJS automatically runs the **cleanup function** you return from `new Observable((observer) => { ... return () => cleanup(); })`. That is where we clear timers and remove listeners so our server never leaks memory!
2. **`Last-Event-ID` Catch-Up Replay:** What if the user's laptop sleeps for 5 seconds while events `2` and `3` happen? The browser's built-in `EventSource` automatically reconnects and sends a header: `Last-Event-ID: 1`. Our server checks our Redis history list, immediately sends events `2` and `3`, and then continues streaming live!
3. **Heartbeats:** Load balancers and proxies (like Nginx) often close "quiet" HTTP connections after 60 seconds. Sending a tiny `heartbeat` event every 15 seconds keeps the pipe open and helps detect dead connections.
4. **Dedicated Redis Subscriber Rule:** In Redis, once a connection runs `SUBSCRIBE` or `PSUBSCRIBE`, it enters "listen-only mode" and can no longer run normal commands like `GET` or `INCR`. That's why we call `this.redis.duplicate()` to create a **separate** subscriber connection!

> [!TIP]
> **Read the Official Docs (5–10 minutes):**
> - [NestJS Docs — Server-Sent Events (`@Sse()` & `MessageEvent`)](https://docs.nestjs.com/techniques/server-sent-events)
> - [MDN Web Docs — Using Server-Sent Events (`EventSource` & `Last-Event-ID`)](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events)
> - [Redis Docs — Pub/Sub](https://redis.io/docs/latest/develop/interact/pubsub/)
> - [RxJS Docs — `Observable` Overview](https://rxjs.dev/guide/observable)

---

## Requirements & Expected Behavior

1. **SSE Endpoint (`GET /api/v1/workspaces/:workspaceId/documents/:id/events`):**
   - Protected by workspace authorization (`WorkspaceAuthGuard` + document ownership check).
   - Streams `Content-Type: text/event-stream` with `id` (monotonic sequence `1, 2, 3...`), `event: document.progress`, and JSON `data: { seq, documentId, workspaceId, status, progress, message, timestamp }`.
2. **Multi-Instance Fan-Out:**
   - With two DocuFlow instances (`:3001` and `:3002`), an SSE client connected to `:3001` receives progress updates triggered on `:3002` (or from a separate BullMQ worker) in `< 50 ms`.
3. **`Last-Event-ID` Replay (Zero Gaps, Zero Duplicates):**
   - Reconnecting with `Last-Event-ID: 1` replays events `2, 3, ...` from Redis history without repeating `1` and without missing live events published during replay.
4. **Heartbeats & Leak-Free Cleanup:**
   - Sends a `heartbeat` event every 15 seconds.
   - Disconnecting a client clears the heartbeat interval and removes its local listener (`listenerCount === 0`).

---

## Step-by-Step Implementation Guidance

### Step 1 — Build `DocumentEventsBusService` (Redis Pub/Sub + Replay Buffer)

Create `src/realtime/document-events-bus.service.ts`. Notice how it creates a dedicated `subscriber = this.redis.duplicate()` on startup and cleans it up on shutdown:

```typescript
// src/realtime/document-events-bus.service.ts
import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import type Redis from 'ioredis';
import { InjectRedis } from '../redis/redis.constants';

export interface DocumentProgressEvent {
  seq: number;
  documentId: string;
  workspaceId: string;
  status: string;
  progress: number;
  message: string;
  timestamp: string;
}

@Injectable()
export class DocumentEventsBusService implements OnModuleInit, OnModuleDestroy {
  private subscriber!: Redis;
  private readonly localEmitter = new EventEmitter();

  constructor(@InjectRedis() private readonly redis: Redis) {
    // Allow many concurrent local SSE streams without Node MaxListeners warnings
    this.localEmitter.setMaxListeners(0);
  }

  async onModuleInit(): Promise<void> {
    // Dedicated subscriber connection so normal Redis commands keep working!
    this.subscriber = this.redis.duplicate();
    await this.subscriber.psubscribe('docuflow:doc:*:events');

    this.subscriber.on('pmessage', (_pattern, channel, message) => {
      try {
        const event = JSON.parse(message) as DocumentProgressEvent;
        this.localEmitter.emit(channel, event);
      } catch {
        // Ignore malformed payloads
      }
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.subscriber?.quit();
  }

  private channelFor(documentId: string): string {
    return `docuflow:doc:${documentId}:events`;
  }

  private historyKeyFor(documentId: string): string {
    return `docuflow:doc:${documentId}:history`;
  }

  private seqKeyFor(documentId: string): string {
    return `docuflow:doc:${documentId}:seq`;
  }

  /** Called by API services or BullMQ workers whenever ingestion moves forward */
  async publishProgress(
    payload: Omit<DocumentProgressEvent, 'seq' | 'timestamp'>,
  ): Promise<DocumentProgressEvent> {
    const seq = await this.redis.incr(this.seqKeyFor(payload.documentId));
    const event: DocumentProgressEvent = {
      ...payload,
      seq,
      timestamp: new Date().toISOString(),
    };

    const serialized = JSON.stringify(event);
    const historyKey = this.historyKeyFor(payload.documentId);

    // 1. Save in a 1-hour Redis list so reconnecting clients can catch up
    await this.redis
      .multi()
      .rpush(historyKey, serialized)
      .expire(historyKey, 3600)
      .expire(this.seqKeyFor(payload.documentId), 3600)
      .exec();

    // 2. Broadcast live to ALL DocuFlow API instances
    await this.redis.publish(this.channelFor(payload.documentId), serialized);
    return event;
  }

  /** Fetch all events with seq > lastEventId for catch-up replay */
  async getEventsSince(
    documentId: string,
    lastEventId: number,
  ): Promise<DocumentProgressEvent[]> {
    const raw = await this.redis.lrange(this.historyKeyFor(documentId), 0, -1);
    return raw
      .map((item) => JSON.parse(item) as DocumentProgressEvent)
      .filter((ev) => ev.seq > lastEventId);
  }

  /** Subscribe a local SSE client; returns a clean unsubscribe function */
  subscribeLocal(
    documentId: string,
    listener: (event: DocumentProgressEvent) => void,
  ): () => void {
    const channel = this.channelFor(documentId);
    this.localEmitter.on(channel, listener);
    return () => {
      this.localEmitter.off(channel, listener);
    };
  }
}
```

### Step 2 — Worked Example (Line-by-Line): Build the NestJS `@Sse()` Controller

Now let's walk through `src/realtime/document-events.controller.ts` line by line so you see how `Observable<MessageEvent>`, `Last-Event-ID`, heartbeats, and cleanup work together:

```typescript
// src/realtime/document-events.controller.ts
import {
  Controller,
  Headers,
  MessageEvent,
  Param,
  Sse,
  UseGuards,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { WorkspaceAuthGuard } from '../auth/workspace-auth.guard';
import { DocumentsService } from '../documents/documents.service';
import { DocumentEventsBusService } from './document-events-bus.service';

@Controller('api/v1/workspaces/:workspaceId/documents')
@UseGuards(WorkspaceAuthGuard)
export class DocumentEventsController {
  constructor(
    private readonly documentsService: DocumentsService,
    private readonly eventsBus: DocumentEventsBusService,
  ) {}

  @Sse(':id/events')
  async streamProgress(
    @Param('workspaceId') workspaceId: string,
    @Param('id') documentId: string,
    @Headers('last-event-id') lastEventIdHeader?: string,
  ): Promise<Observable<MessageEvent>> {
    // 1. Verify the caller actually owns this document before opening the stream
    await this.documentsService.findVerifiedDocument(workspaceId, documentId);
    const lastSeenSeq = Number.parseInt(lastEventIdHeader ?? '0', 10) || 0;

    return new Observable<MessageEvent>((observer) => {
      let highestSentSeq = lastSeenSeq;

      // 2. Subscribe to LIVE events first so nothing slips through during replay
      const unsubscribe = this.eventsBus.subscribeLocal(documentId, (ev) => {
        if (ev.seq <= highestSentSeq) return; // Deduplicate overlap
        highestSentSeq = ev.seq;
        observer.next({
          id: String(ev.seq),
          type: 'document.progress',
          data: ev,
        });
      });

      // 3. Replay any missed events strictly newer than Last-Event-ID
      this.eventsBus
        .getEventsSince(documentId, lastSeenSeq)
        .then((missed) => {
          for (const ev of missed) {
            if (ev.seq <= highestSentSeq) continue;
            highestSentSeq = ev.seq;
            observer.next({
              id: String(ev.seq),
              type: 'document.progress',
              data: ev,
            });
          }
        })
        .catch((err) => observer.error(err));

      // 4. Send a lightweight heartbeat every 15s so proxies don't close idle streams
      const heartbeatTimer = setInterval(() => {
        observer.next({
          type: 'heartbeat',
          data: { ts: new Date().toISOString() },
        });
      }, 15_000);

      // 5. Teardown runs automatically when the client disconnects!
      return () => {
        clearInterval(heartbeatTimer);
        unsubscribe();
      };
    });
  }
}
```

**Line-by-line walkthrough of two subtle tricks here:**
- **Why subscribe (Step 2) *before* replaying history (Step 3)?** If you replayed first and subscribed second, a live event arriving during that 2-millisecond gap would be lost forever! Subscribing first and tracking `highestSentSeq` guarantees zero gaps *and* zero duplicate frames.
- **Why `return () => { clearInterval(...); unsubscribe(); }`?** When a user hits `Ctrl+C` in `curl` or closes their browser tab, NestJS unsubscribes from the `Observable`, which immediately runs this teardown function so neither the timer nor the listener leaks.

### Step 3 — Now Your Turn: Emit Progress Events from Your BullMQ Worker

Open your BullMQ document ingestion processor (from Lesson 28 & Lesson 46) and inject `DocumentEventsBusService`. Call `await this.eventsBus.publishProgress(...)` at each stage of processing:

1. **Upload completed (in `DocumentsService`):** `{ status: 'QUEUED', progress: 5, message: 'Queued for processing' }`
2. **Worker picks up job:** `{ status: 'PROCESSING', progress: 15, message: 'Downloading PDF from object storage' }`
3. **CPU worker finishes SHA-256 + text extraction:** `{ status: 'PROCESSING', progress: 65, message: 'Text extracted; indexing into Elasticsearch' }`
4. **Indexing succeeds:** `{ status: 'INDEXED', progress: 100, message: 'Document ready for search' }`
5. **Unrecoverable error:** `{ status: 'FAILED', progress: 100, message: 'Extraction failed' }`

Register `DocumentEventsBusService` and `DocumentEventsController` inside a `RealtimeModule` and import it in `AppModule`.

---

## Exercises & Independent Challenges

### Exercise 1 — Prove Multi-Instance Redis Pub/Sub Fan-Out
Start two DocuFlow API servers (`PORT=3001` and `PORT=3002`) pointing at the same Redis container:
1. Open an SSE stream on **Instance 1** (`http://localhost:3001/api/v1/workspaces/<ws>/documents/<doc>/events`).
2. Complete an upload or trigger a status update on **Instance 2** (`http://localhost:3002/...`).
3. Watch the `document.progress` frame appear instantly on Instance 1's stream!

### Exercise 2 — Prove Zero Listener Leaks on Disconnect
Temporarily log `this.localEmitter.listenerCount(channel)` inside `subscribeLocal` (on both subscribe and unsubscribe). Open 5 concurrent `curl -N` SSE streams to the same document, then press `Ctrl+C` on all 5—confirm the listener count returns strictly to `0`.

---

## Testing & Verification Instructions

```bash
# 1. Stream live SSE events (-N disables curl buffering so frames print immediately!)
curl -N -H "Authorization: Bearer <jwt>" \
  -H "Accept: text/event-stream" \
  http://localhost:3001/api/v1/workspaces/<ws>/documents/<doc>/events

# Expected output as ingestion progresses:
# id: 1
# event: document.progress
# data: {"seq":1,"documentId":"...","status":"QUEUED","progress":5,...}
#
# id: 2
# event: document.progress
# data: {"seq":2,"documentId":"...","status":"PROCESSING","progress":65,...}
#
# event: heartbeat
# data: {"ts":"..."}

# 2. Simulate reconnect with Last-Event-ID: 1 (expect immediate replay of id: 2, 3... without repeating 1!)
curl -N -H "Authorization: Bearer <jwt>" \
  -H "Accept: text/event-stream" \
  -H "Last-Event-ID: 1" \
  http://localhost:3001/api/v1/workspaces/<ws>/documents/<doc>/events
```

---

## Acceptance Criteria

- [ ] `DocumentEventsBusService` uses a dedicated `redis.duplicate()` subscriber (`psubscribe`) and stores sequenced events in a 1-hour TTL Redis list for replay.
- [ ] `GET /api/v1/workspaces/:workspaceId/documents/:id/events` uses NestJS `@Sse()` returning an RxJS `Observable<MessageEvent>` protected by workspace authorization.
- [ ] Sending `Last-Event-ID: N` immediately replays all events with `seq > N` with zero gaps and zero duplicates.
- [ ] Events published by Instance 2 (or a separate BullMQ worker) arrive in real time on an SSE client connected to Instance 1.
- [ ] 15-second heartbeats keep streams alive, and client disconnect cleanly clears the timer and drops `listenerCount` back to `0`.
- [ ] I read [NestJS Server-Sent Events](https://docs.nestjs.com/techniques/server-sent-events) and [Redis Pub/Sub](https://redis.io/docs/latest/develop/interact/pubsub/) and committed my work.
