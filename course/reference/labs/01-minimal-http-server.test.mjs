import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createMinimalServer, MAX_BODY_BYTES } from './01-minimal-http-server.mjs';

function sendRawRequest({ port, method, path, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            json: text ? JSON.parse(text) : null,
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

describe('Lab 01: Minimal HTTP Server', () => {
  let server;
  let baseUrl;
  let port;

  beforeEach(async () => {
    ({ server } = createMinimalServer());
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('serves GET /health and rejects unsupported methods with 405', async () => {
    const ok = await fetch(`${baseUrl}/health`);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { status: 'ok', itemCount: 0 });

    const wrongMethod = await fetch(`${baseUrl}/health`, { method: 'POST' });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'GET');
  });

  it('supports full /items CRUD lifecycle', async () => {
    const createRes = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Architecture Notes' }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.match(created.id, /^item_/);
    assert.equal(created.title, 'Architecture Notes');
    assert.equal(createRes.headers.get('location'), `/items/${created.id}`);

    const listRes = await fetch(`${baseUrl}/items`);
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.items.length, 1);
    assert.equal(listBody.items[0].id, created.id);

    const getRes = await fetch(`${baseUrl}/items/${created.id}`);
    assert.equal(getRes.status, 200);
    assert.equal((await getRes.json()).title, 'Architecture Notes');

    const patchRes = await fetch(`${baseUrl}/items/${created.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ title: 'Updated Architecture Notes' }),
    });
    assert.equal(patchRes.status, 200);
    assert.equal((await patchRes.json()).title, 'Updated Architecture Notes');

    const deleteRes = await fetch(`${baseUrl}/items/${created.id}`, {
      method: 'DELETE',
    });
    assert.equal(deleteRes.status, 204);

    const missingRes = await fetch(`${baseUrl}/items/${created.id}`);
    assert.equal(missingRes.status, 404);
  });

  it('enforces 415, 400, 404, 405, and 413 error semantics', async () => {
    // 415 Unsupported Media Type
    const wrongType = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'title=plain',
    });
    assert.equal(wrongType.status, 415);

    // 400 Malformed JSON
    const badJson = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"title":',
    });
    assert.equal(badJson.status, 400);

    // 400 Empty title
    const emptyTitle = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '   ' }),
    });
    assert.equal(emptyTitle.status, 400);

    // 404 Unknown route
    const unknownRoute = await fetch(`${baseUrl}/does-not-exist`);
    assert.equal(unknownRoute.status, 404);

    // 405 Method Not Allowed on /items
    const badCollectionMethod = await fetch(`${baseUrl}/items`, {
      method: 'DELETE',
    });
    assert.equal(badCollectionMethod.status, 405);
    assert.equal(badCollectionMethod.headers.get('allow'), 'GET, POST');

    // 413 Payload Too Large (via Content-Length and chunked transfer)
    const oversizedPayload = JSON.stringify({
      title: 'a'.repeat(MAX_BODY_BYTES + 100),
    });
    const tooLargeDeclared = await sendRawRequest({
      port,
      method: 'POST',
      path: '/items',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(oversizedPayload)),
      },
      body: oversizedPayload,
    });
    assert.equal(tooLargeDeclared.status, 413);

    const tooLargeChunked = await sendRawRequest({
      port,
      method: 'POST',
      path: '/items',
      headers: {
        'content-type': 'application/json',
        'transfer-encoding': 'chunked',
      },
      body: oversizedPayload,
    });
    assert.equal(tooLargeChunked.status, 413);
  });
});
