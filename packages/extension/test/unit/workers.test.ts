import { describe, expect, it } from 'vitest';
import { startedWorkers } from '../../src/core/workers.ts';
import { locate } from '../../src/main-world/instrument/workers.ts';

describe('startedWorkers', () => {
  it('counts recorded starts and those beyond the limits', () => {
    const events = [
      { kind: 'worker.start' },
      { kind: 'canvas.readback' },
      { kind: 'worker.start' },
    ] as const;
    expect(startedWorkers(events, undefined)).toBe(2);
    expect(
      startedWorkers(events, {
        'worker.start Worker': 3,
        'canvas.readback HTMLCanvasElement.toDataURL': 9,
        'worker.start SharedWorker': -1,
        'worker.start Worklet.addModule': 'many',
      }),
    ).toBe(5);
  });
});

describe('locate', () => {
  const base = 'https://shop.example/a/page.html';
  it('keeps the address of a script with one of its own, without the fragment', () => {
    expect(locate('w.js#x', base)).toEqual({ scheme: 'https', url: 'https://shop.example/a/w.js' });
    expect(locate('http://cdn.example/w.js?v=1', base)).toEqual({
      scheme: 'http',
      url: 'http://cdn.example/w.js?v=1',
    });
  });
  it('keeps only the scheme of blob, data and other scripts', () => {
    expect(locate('blob:https://shop.example/1234', base)).toEqual({ scheme: 'blob' });
    expect(locate('data:text/javascript,1', base)).toEqual({ scheme: 'data' });
    expect(locate('javascript:1', base)).toEqual({ scheme: 'other' });
    expect(locate('http://[', base)).toBeUndefined();
  });
});
