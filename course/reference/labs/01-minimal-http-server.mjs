import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const MAX_BODY_BYTES = 16 * 1024; // 16 KiB

class HttpError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = payload === undefined ? '' : JSON.stringify(payload);
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  };
  res.writeHead(status, headers);
  res.end(body);
}

function sendNoContent(res, extraHeaders = {}) {
  res.writeHead(204, extraHeaders);
  res.end();
}

function assertJsonContentType(req) {
  const raw = req.headers['content-type'] ?? '';
  const mediaType = raw.split(';', 1)[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw new HttpError(415, 'Content-Type must be application/json');
  }
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  assertJsonContentType(req);

  const declaredLength = req.headers['content-length'];
  if (declaredLength !== undefined) {
    const parsedLength = Number(declaredLength);
    if (!Number.isFinite(parsedLength) || parsedLength < 0) {
      return Promise.reject(new HttpError(400, 'Invalid Content-Length header'));
    }
    if (parsedLength > maxBytes) {
      // Drain the request so the keep-alive connection can close cleanly after 413.
      req.resume();
      return Promise.reject(
        new HttpError(413, `Request body exceeds ${maxBytes} bytes`),
      );
    }
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        // Keep consuming the body without buffering it. Pausing here can leave
        // the client connection open and make graceful server shutdown hang.
        fail(new HttpError(413, `Request body exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (totalBytes === 0) {
        reject(new HttpError(400, 'Request body is required'));
        return;
      }
      try {
        const rawText = Buffer.concat(chunks).toString('utf8');
        resolve(JSON.parse(rawText));
      } catch {
        reject(new HttpError(400, 'Malformed JSON body'));
      }
    });

    req.on('error', (err) => fail(err));
  });
}

function validateItemTitle(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Body must be a JSON object');
  }
  if (typeof body.title !== 'string') {
    throw new HttpError(400, 'Field "title" must be a string');
  }
  const trimmed = body.title.trim();
  if (trimmed.length < 1 || trimmed.length > 160) {
    throw new HttpError(400, 'Field "title" must be 1 to 160 non-empty characters');
  }
  return trimmed;
}

export function createMinimalServer({ maxBodyBytes = MAX_BODY_BYTES } = {}) {
  /** @type {Map<string, { id: string, title: string, createdAt: string, updatedAt: string }>} */
  const items = new Map();

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      if (pathname === '/health') {
        if (method !== 'GET') {
          throw new HttpError(405, 'Method Not Allowed', { allow: 'GET' });
        }
        sendJson(res, 200, { status: 'ok', itemCount: items.size });
        return;
      }

      if (pathname === '/items') {
        if (method === 'GET') {
          sendJson(res, 200, { items: Array.from(items.values()) });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req, maxBodyBytes);
          const title = validateItemTitle(body);
          const now = new Date().toISOString();
          const item = {
            id: `item_${randomUUID()}`,
            title,
            createdAt: now,
            updatedAt: now,
          };
          items.set(item.id, item);
          sendJson(res, 201, item, { location: `/items/${item.id}` });
          return;
        }
        throw new HttpError(405, 'Method Not Allowed', { allow: 'GET, POST' });
      }

      const itemMatch = /^\/items\/([^/]+)$/.exec(pathname);
      if (itemMatch) {
        const id = decodeURIComponent(itemMatch[1]);

        if (!['GET', 'PATCH', 'DELETE'].includes(method)) {
          throw new HttpError(405, 'Method Not Allowed', {
            allow: 'GET, PATCH, DELETE',
          });
        }

        const existing = items.get(id);
        if (!existing) {
          throw new HttpError(404, `Item "${id}" not found`);
        }

        if (method === 'GET') {
          sendJson(res, 200, existing);
          return;
        }

        if (method === 'PATCH') {
          const body = await readJsonBody(req, maxBodyBytes);
          const title = validateItemTitle(body);
          const updated = {
            ...existing,
            title,
            updatedAt: new Date().toISOString(),
          };
          items.set(id, updated);
          sendJson(res, 200, updated);
          return;
        }

        if (method === 'DELETE') {
          items.delete(id);
          sendNoContent(res);
          return;
        }
      }

      throw new HttpError(404, 'Route not found');
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message }, err.headers);
        return;
      }
      sendJson(res, 500, { error: 'Internal Server Error' });
    }
  });

  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;

  return { server, items };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PORT ?? 3000);
  const { server } = createMinimalServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`Minimal HTTP server listening on http://127.0.0.1:${port}`);
  });
}
