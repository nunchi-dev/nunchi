import { describe, expect, it } from 'vitest';
import { sha256, sha256Hex, toHex } from '../../../src/collectors/_shared/sha256.js';

/** WebCrypto as the reference implementation (Node and browsers expose it). */
async function reference(data: Uint8Array<ArrayBuffer>): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(length);
  for (let offset = 0; offset < length; offset += 65536) {
    crypto.getRandomValues(data.subarray(offset, Math.min(length, offset + 65536)));
  }
  return data;
}

describe('sha256 (blob content addresses)', () => {
  it('matches the FIPS 180-4 test vectors', () => {
    expect(toHex(sha256(new Uint8Array()))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(toHex(sha256(new TextEncoder().encode('abc')))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('agrees with WebCrypto across block boundaries', async () => {
    for (const length of [1, 55, 56, 63, 64, 65, 119, 120, 1000, 20_000, 100_000]) {
      const data = randomBytes(length);
      expect(toHex(sha256(data)), `length ${length}`).toBe(await reference(data));
    }
  });

  it('gives the same address through WebCrypto and the pure fallback', async () => {
    const data = randomBytes(4096);
    expect(await sha256Hex(data)).toBe(toHex(sha256(data)));
  });
});
