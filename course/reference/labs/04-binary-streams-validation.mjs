import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';

export const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MiB

export class PayloadTooLargeError extends Error {
  constructor(maxBytes, receivedBytes) {
    super(`Stream exceeded maximum allowed size of ${maxBytes} bytes (saw ${receivedBytes})`);
    this.name = 'PayloadTooLargeError';
    this.code = 'PAYLOAD_TOO_LARGE';
    this.maxBytes = maxBytes;
    this.receivedBytes = receivedBytes;
  }
}

export class ValidationError extends Error {
  constructor(message, code = 'VALIDATION_ERROR') {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
  }
}

/**
 * Streaming Transform that computes SHA-256 digest and enforces a strict byte cap
 * without buffering the entire payload in memory.
 */
export function createHashingByteLimitStream(maxBytes = DEFAULT_MAX_UPLOAD_BYTES) {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError('maxBytes must be a positive integer');
  }

  const hash = createHash('sha256');
  let bytesRead = 0;
  let digestHex = null;

  const stream = new Transform({
    transform(chunk, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytesRead += buf.length;
      if (bytesRead > maxBytes) {
        callback(new PayloadTooLargeError(maxBytes, bytesRead));
        return;
      }
      hash.update(buf);
      callback(null, buf);
    },
    flush(callback) {
      digestHex = hash.digest('hex');
      callback();
    },
  });

  Object.defineProperties(stream, {
    bytesRead: { get: () => bytesRead },
    digestHex: { get: () => digestHex },
  });

  return stream;
}

const PDF_MAGIC = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]); // "%PDF-"

/**
 * Validates that raw bytes begin with the PDF magic header (`%PDF-1.` or `%PDF-2.`).
 * Never trust filenames or client-supplied Content-Type headers alone.
 */
export function validatePdfHeader(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (bytes.length < 8) {
    throw new ValidationError('PDF payload is too short to contain a valid header', 'INVALID_PDF');
  }
  if (!bytes.subarray(0, 5).equals(PDF_MAGIC)) {
    throw new ValidationError('Missing %PDF- magic-byte signature', 'INVALID_PDF');
  }
  const versionSlice = bytes.subarray(5, 8).toString('ascii');
  if (!/^[12]\.[0-7]$/.test(versionSlice)) {
    throw new ValidationError(`Unsupported PDF header version "${versionSlice}"`, 'INVALID_PDF');
  }
  return { valid: true, version: versionSlice };
}

const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

/**
 * Strictly validates UTF-8 plain-text bytes:
 * - Rejects empty payloads and payloads over maxBytes
 * - Rejects NUL bytes (0x00), which PostgreSQL text columns disallow
 * - Rejects invalid UTF-8 sequences via fatal TextDecoder
 */
export function validateUtf8Text(input, maxBytes = DEFAULT_MAX_UPLOAD_BYTES) {
  const bytes =
    input instanceof Uint8Array ? input : Buffer.from(input);

  if (bytes.byteLength === 0) {
    throw new ValidationError('Text payload must not be empty', 'EMPTY_TEXT');
  }
  if (bytes.byteLength > maxBytes) {
    throw new PayloadTooLargeError(maxBytes, bytes.byteLength);
  }
  if (bytes.includes(0x00)) {
    throw new ValidationError('Text payload must not contain NUL (0x00) bytes', 'NULL_BYTE');
  }

  try {
    return strictUtf8Decoder.decode(bytes);
  } catch {
    throw new ValidationError('Payload contains invalid UTF-8 byte sequences', 'INVALID_UTF8');
  }
}
