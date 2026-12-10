import { describe, expect, it } from 'vitest';
import {
  decodeDataUrl,
  emitBlob,
  float32LE,
  MEDIA_TYPE,
} from '../../../src/collectors/_shared/blob.js';
import { sha256, toHex } from '../../../src/collectors/_shared/sha256.js';
import type { CollectContext } from '../../../src/core/types.js';
import { fakeEnvironment } from '../../fake-env.js';
import { testContext } from './context.js';

describe('blob encoding (evidence-bundle formats)', () => {
  it('writes float32 samples little-endian regardless of platform order', () => {
    const samples = Float32Array.from([0, 1, -0.5, Number.NEGATIVE_INFINITY, 1e-40]);
    const bytes = float32LE(samples);
    const view = new DataView(bytes.buffer);
    expect(bytes.byteLength).toBe(20);
    for (let i = 0; i < samples.length; i++) {
      expect(view.getFloat32(i * 4, true)).toBe(samples[i]);
    }
  });

  it('decodes base64 and percent-encoded data URLs', () => {
    const png = decodeDataUrl('data:image/png;base64,iVBORw0KGgo=');
    expect(png?.mediaType).toBe('image/png');
    expect([...(png?.data ?? [])]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(decodeDataUrl('data:,')?.data.byteLength).toBe(0);
    expect(new TextDecoder().decode(decodeDataUrl('data:text/plain,a%20b')?.data)).toBe('a b');
    expect(decodeDataUrl('https://example.com')).toBeNull();
  });

  it('attaches blobs through ctx.attachBlob and keeps the SHA-256 ref', async () => {
    const ctx = testContext({});
    const data = float32LE(Float32Array.from([0.25, -0.25]));
    const info = await emitBlob(ctx, MEDIA_TYPE.pcmF32le, data);
    expect(info).toEqual({
      sha256: toHex(sha256(data)),
      bytes: 8,
      mediaType: 'application/vnd.nunchi.pcm-f32le',
    });
    expect(ctx.sunk).toHaveLength(1);
    expect([...(ctx.sunk[0]?.data ?? [])]).toEqual([...data]);
  });

  it('computes the address itself when the context has no attachBlob', async () => {
    // A context of a core without attachBlob: the runtime's CollectContext always has one, so
    // this partial context is cast.
    const ctx = {
      env: fakeEnvironment({}),
      context: 'window' as const,
      consentTier: 'T1' as const,
      signal: new AbortController().signal,
    } as unknown as CollectContext;
    const info = await emitBlob(ctx, MEDIA_TYPE.rgba8, new Uint8Array(4));
    expect(info.bytes).toBe(4);
    expect(info.sha256).toMatch(/^[a-f0-9]{64}$/);
  });
});
