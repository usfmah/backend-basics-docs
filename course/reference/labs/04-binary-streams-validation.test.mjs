import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  createHashingByteLimitStream,
  PayloadTooLargeError,
  ValidationError,
  validatePdfHeader,
  validateUtf8Text,
} from './04-binary-streams-validation.mjs';

describe('Lab 04: Binary Streams, Hashing, and Content Validation', () => {
  it('computes streaming SHA-256 digest and byte count within limits', async () => {
    const chunks = [Buffer.from('Hello, '), Buffer.from('DocuFlow '), Buffer.from('streams!')];
    const expected = Buffer.concat(chunks);
    const expectedHash = createHash('sha256').update(expected).digest('hex');

    const hasher = createHashingByteLimitStream(64);
    const received = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        received.push(chunk);
        cb();
      },
    });

    await pipeline(Readable.from(chunks), hasher, sink);

    assert.equal(hasher.bytesRead, expected.length);
    assert.equal(hasher.digestHex, expectedHash);
    assert.equal(Buffer.concat(received).equals(expected), true);
  });

  it('aborts the stream immediately when payload exceeds maxBytes', async () => {
    const source = Readable.from([
      Buffer.alloc(10, 0x61),
      Buffer.alloc(10, 0x62),
      Buffer.alloc(10, 0x63),
    ]);
    const limiter = createHashingByteLimitStream(16);
    const sink = new Writable({ write(_c, _e, cb) { cb(); } });

    await assert.rejects(
      () => pipeline(source, limiter, sink),
      (err) => err instanceof PayloadTooLargeError && err.maxBytes === 16,
    );
    assert.equal(limiter.digestHex, null);
  });

  it('validates real %PDF- magic headers and rejects spoofed binaries', () => {
    const validPdf = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii');
    assert.deepEqual(validatePdfHeader(validPdf), { valid: true, version: '1.7' });

    const spoofedPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.throws(
      () => validatePdfHeader(spoofedPng),
      (err) => err instanceof ValidationError && err.code === 'INVALID_PDF',
    );

    const truncated = Buffer.from('%PDF-');
    assert.throws(
      () => validatePdfHeader(truncated),
      (err) => err instanceof ValidationError && err.code === 'INVALID_PDF',
    );
  });

  it('decodes valid UTF-8 text and rejects invalid UTF-8 sequences and NUL bytes', () => {
    const valid = Buffer.from('Café résumé — 東京 — 📄', 'utf8');
    assert.equal(validateUtf8Text(valid), 'Café résumé — 東京 — 📄');

    // Invalid UTF-8 lead byte (0xff) and truncated multi-byte sequence (0xe2 0x82)
    assert.throws(
      () => validateUtf8Text(Buffer.from([0x68, 0x69, 0xff, 0x21])),
      (err) => err instanceof ValidationError && err.code === 'INVALID_UTF8',
    );
    assert.throws(
      () => validateUtf8Text(Buffer.from([0xe2, 0x82])),
      (err) => err instanceof ValidationError && err.code === 'INVALID_UTF8',
    );

    // Embedded NUL byte
    assert.throws(
      () => validateUtf8Text(Buffer.from([0x41, 0x00, 0x42])),
      (err) => err instanceof ValidationError && err.code === 'NULL_BYTE',
    );

    // Empty payload
    assert.throws(
      () => validateUtf8Text(Buffer.alloc(0)),
      (err) => err instanceof ValidationError && err.code === 'EMPTY_TEXT',
    );
  });
});
