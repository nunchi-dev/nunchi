import { readProp } from './read.js';
import { sha256HexSync, utf8 } from './sha256.js';

/** `count` random bytes from `crypto.getRandomValues` (available in insecure contexts too). */
export function randomBytes(count: number, scope: object = globalThis): Uint8Array {
  const bytes = new Uint8Array(count);
  const crypto = readProp(scope, 'crypto');
  const getRandomValues = readProp(crypto, 'getRandomValues');
  if (typeof getRandomValues === 'function') {
    (getRandomValues as (array: Uint8Array) => Uint8Array).call(crypto, bytes);
  } else {
    for (let i = 0; i < count; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return bytes;
}

/**
 * UUID version 7 (RFC 9562): 48-bit Unix time in milliseconds, then random bits. Used for
 * `payloadId`, so ids sort by creation time.
 */
export function uuidv7(nowMs: number = Date.now(), random: Uint8Array = randomBytes(10)): string {
  const bytes = new Uint8Array(16);
  let time = Math.max(0, Math.floor(nowMs));
  for (let i = 5; i >= 0; i--) {
    bytes[i] = time % 256;
    time = Math.floor(time / 256);
  }
  bytes[6] = 0x70 | ((random[0] ?? 0) & 0x0f);
  bytes[7] = random[1] ?? 0;
  bytes[8] = 0x80 | ((random[2] ?? 0) & 0x3f);
  for (let i = 9; i < 16; i++) bytes[i] = random[i - 6] ?? 0;
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The payload id of a payload's copy moved to a new session, derived from the original id: a
 * UUID version 7 with the original's 48-bit time and the other bits from SHA-256 of
 * `nunchi:moved:<original id>`. Every page or tab that moves the same kept payload (a duplicated
 * tab holds a copy of sessionStorage) sends it under the same id, so ingest stores it once
 * (review sdk-core-r4-3).
 */
export function movedPayloadId(originalId: string): string {
  const time = originalId.replace(/-/g, '').slice(0, 12).padEnd(12, '0');
  const digest = sha256HexSync(utf8(`nunchi:moved:${originalId}`));
  const bytes = new Uint8Array(10);
  for (let i = 0; i < 10; i++) bytes[i] = Number.parseInt(digest.slice(i * 2, i * 2 + 2), 16);
  const ms = Number.parseInt(time, 16);
  return uuidv7(Number.isFinite(ms) ? ms : 0, bytes);
}

/** Short random id for tab ownership and in-page bookkeeping (not an identifier of the visitor). */
export function randomId(scope: object = globalThis): string {
  let out = '';
  for (const byte of randomBytes(8, scope)) out += byte.toString(16).padStart(2, '0');
  return out;
}
