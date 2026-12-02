import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BlobSink, BlobTooLargeError } from '../../src/core/blobs.js';
import { envDigest, readEnvSummary } from '../../src/core/env-summary.js';
import type { EnvSummary } from '../../src/core/payload.js';
import { sha256Hex, sha256HexSync, utf8 } from '../../src/core/sha256.js';
import { randomBytes, uuidv7 } from '../../src/core/uuid.js';
import { SDK_VERSION } from '../../src/core/version.js';

const nodeSha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

describe('sha256', () => {
  it('matches the FIPS 180-4 test vectors', () => {
    expect(sha256HexSync(utf8(''))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256HexSync(utf8('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256HexSync(utf8('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'))).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
  });

  it('agrees with node:crypto across block boundaries', () => {
    for (const length of [1, 55, 56, 63, 64, 65, 119, 120, 1000, 70_000]) {
      const data = new Uint8Array(length).map((_, i) => (i * 31 + length) % 256);
      expect(sha256HexSync(data), `length ${length}`).toBe(nodeSha(data));
    }
  });

  it('uses WebCrypto when present and falls back when it fails', async () => {
    const data = utf8('nunchi');
    expect(await sha256Hex(data)).toBe(nodeSha(data));
    const broken = { digest: () => Promise.reject(new Error('no subtle')) };
    expect(await sha256Hex(data, broken)).toBe(nodeSha(data));
    expect(await sha256Hex(data, undefined)).toBe(nodeSha(data));
  });
});

describe('uuidv7', () => {
  it('encodes the millisecond timestamp, version 7 and the RFC 9562 variant', () => {
    const id = uuidv7(0x0192f4a17b3c, new Uint8Array(10).fill(0xff));
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(id.startsWith('0192f4a1-7b3c-7')).toBe(true);
    expect(id).toBe('0192f4a1-7b3c-7fff-bfff-ffffffffffff');
  });

  it('sorts by creation time and differs between calls', () => {
    const early = uuidv7(1_700_000_000_000);
    const late = uuidv7(1_700_000_000_001);
    expect(early < late).toBe(true);
    expect(uuidv7()).not.toBe(uuidv7());
  });

  it('draws random bytes from crypto.getRandomValues, or Math.random without it', () => {
    expect(randomBytes(16)).toHaveLength(16);
    expect(randomBytes(4, {})).toHaveLength(4);
  });
});

describe('environment summary and envDigest', () => {
  it('reproduces the envDigest of the plan-request example', async () => {
    const example = JSON.parse(
      readFileSync(
        new URL('../../../../schemas/examples/plan-request.example.json', import.meta.url),
        'utf8',
      ),
    ) as { env: EnvSummary; envDigest: string };
    expect(await envDigest(example.env)).toBe(example.envDigest);
  });

  it('reads the low-cost summary and leaves volatile values out', () => {
    const summary = readEnvSummary({
      navigator: {
        userAgent: 'UA',
        platform: 'Win32',
        languages: ['ko-KR', 'en-US'],
        hardwareConcurrency: 8,
        userAgentData: { brands: [{ brand: 'Chromium', version: '143' }] },
      },
      screen: { width: 1920, height: 1080, colorDepth: 24, availWidth: 1920 },
      devicePixelRatio: 1.25,
      innerWidth: 1000,
      Intl,
    });
    expect(summary).toMatchObject({
      userAgent: 'UA',
      uaBrands: ['Chromium/143'],
      platform: 'Win32',
      languages: ['ko-KR', 'en-US'],
      screen: [1920, 1080, 24],
      devicePixelRatio: 1.25,
      hardwareConcurrency: 8,
    });
    expect(Object.keys(summary).sort()).toEqual([
      'devicePixelRatio',
      'hardwareConcurrency',
      'languages',
      'platform',
      'screen',
      'timeZone',
      'uaBrands',
      'userAgent',
    ]);
  });

  it('stays valid against the schema when values are missing or oversized', () => {
    const summary = readEnvSummary({
      navigator: { userAgent: 'x'.repeat(5000), language: 'fr' },
      devicePixelRatio: 0,
    });
    expect(summary.userAgent).toHaveLength(1024);
    expect(summary.languages).toEqual(['fr']);
    expect(summary.screen).toEqual([0, 0, 0]);
    expect(summary.devicePixelRatio).toBe(1);
    expect(summary.hardwareConcurrency).toBe(0);
    expect(summary.uaBrands).toBeUndefined();
  });
});

describe('BlobSink', () => {
  it('keys blobs by the SHA-256 of their bytes and stores each content once', async () => {
    const sink = new BlobSink();
    const bytes = utf8('pixels');
    const ref = await sink.add({ mediaType: 'image/png', data: bytes });
    expect(ref).toBe(nodeSha(bytes));
    expect(await sink.add({ mediaType: 'image/png', data: bytes.slice().buffer })).toBe(ref);
    expect(sink.list()).toHaveLength(1);
    expect(sink.list([ref, 'missing'])).toHaveLength(1);
  });

  it('copies the bytes so later writes cannot change stored evidence', async () => {
    const sink = new BlobSink();
    const bytes = new Uint8Array([1, 2, 3]);
    const ref = await sink.add({ mediaType: 'application/octet-stream', data: bytes });
    bytes[0] = 9;
    expect([...(sink.get(ref)?.data ?? [])]).toEqual([1, 2, 3]);
  });

  it('rejects blobs above the size limit', async () => {
    const sink = new BlobSink(4);
    await expect(sink.add({ mediaType: 'x/y', data: new Uint8Array(5) })).rejects.toBeInstanceOf(
      BlobTooLargeError,
    );
  });
});

describe('SDK version', () => {
  it('matches package.json', () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as {
      version: string;
    };
    expect(SDK_VERSION).toBe(pkg.version);
  });
});
