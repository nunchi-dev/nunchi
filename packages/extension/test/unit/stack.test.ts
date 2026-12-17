import { describe, expect, it } from 'vitest';
import { firstPageFrame, formatFrame, parseStack } from '../../src/core/stack.ts';

const SELF = 'chrome-extension://abcdefghijklmnop/main-world.js';

describe('parseStack (V8)', () => {
  const stack = [
    'Error',
    `    at Recorder.attribute (${SELF}:10:5)`,
    `    at Object.apply (${SELF}:20:7)`,
    '    at collect (https://cdn.tracker.example/fp.js:1:2345)',
    '    at https://shop.example/:12:9',
    '    at new Probe (https://cdn.tracker.example/fp.js:3:4)',
    '    at async run (https://cdn.tracker.example/fp.js:5:6)',
    '    at Array.forEach (<anonymous>)',
  ].join('\n');

  it('parses named, anonymous, constructor and async frames', () => {
    expect(parseStack(stack)).toEqual([
      { fn: 'Recorder.attribute', url: SELF, line: 10, col: 5 },
      { fn: 'Object.apply', url: SELF, line: 20, col: 7 },
      { fn: 'collect', url: 'https://cdn.tracker.example/fp.js', line: 1, col: 2345 },
      { url: 'https://shop.example/', line: 12, col: 9 },
      { fn: 'new Probe', url: 'https://cdn.tracker.example/fp.js', line: 3, col: 4 },
      { fn: 'run', url: 'https://cdn.tracker.example/fp.js', line: 5, col: 6 },
    ]);
  });

  it('skips the observer and other extensions', () => {
    const frames = parseStack(
      `${stack}\n    at x (moz-extension://other/ext.js:1:1)`.replace(
        'at collect',
        'at hook (chrome-extension://otherextension/x.js:1:1)\n    at collect',
      ),
    );
    expect(firstPageFrame(frames, [SELF])?.url).toBe('https://cdn.tracker.example/fp.js');
  });

  it('attributes eval code to the script that created it', () => {
    const frames = parseStack(
      '    at eval (eval at load (https://cdn.tracker.example/loader.js:7:13), <anonymous>:1:20)\n' +
        '    at eval (eval at outer (eval at inner (https://a.example/x.js:2:3)), <anonymous>:1:1)',
    );
    expect(frames).toEqual([
      { fn: 'eval', url: 'https://cdn.tracker.example/loader.js', line: 7, col: 13 },
      { fn: 'eval', url: 'https://a.example/x.js', line: 2, col: 3 },
    ]);
  });

  it('keeps sourceURL names such as the Radar observer', () => {
    expect(parseStack('    at Object.apply (nunchi-observer.js:1:2)')[0]?.url).toBe(
      'nunchi-observer.js',
    );
  });
});

describe('parseStack (SpiderMonkey)', () => {
  it('parses frames, eval and Function code', () => {
    const stack = [
      'attribute@moz-extension://1234/main-world.js:10:5',
      'collect@https://cdn.tracker.example/fp.js:1:2345',
      '@https://shop.example/:12:9',
      'probe@https://cdn.tracker.example/loader.js line 7 > eval:1:20',
      '@https://a.example/x.js line 2 > Function:1:1',
      'nested@https://b.example/y.js line 3 > eval line 1 > eval:1:1',
      '@about:blank line 1 > injectedScript:1:26',
      '@https://cdn.example/t.js line 4 > injectedScript:1:1',
      '',
    ].join('\n');
    expect(parseStack(stack)).toEqual([
      { fn: 'attribute', url: 'moz-extension://1234/main-world.js', line: 10, col: 5 },
      { fn: 'collect', url: 'https://cdn.tracker.example/fp.js', line: 1, col: 2345 },
      { url: 'https://shop.example/', line: 12, col: 9 },
      { fn: 'probe', url: 'https://cdn.tracker.example/loader.js', line: 7 },
      { url: 'https://a.example/x.js', line: 2 },
      { fn: 'nested', url: 'https://b.example/y.js', line: 3 },
      { url: 'about:blank', line: 1 },
      { url: 'https://cdn.example/t.js', line: 4 },
    ]);
    expect(firstPageFrame(parseStack(stack), [])?.fn).toBe('collect');
  });
});

describe('formatFrame', () => {
  it('formats with and without a function name', () => {
    expect(formatFrame({ fn: 'f', url: 'https://a/b.js', line: 1, col: 2 })).toBe(
      'f (https://a/b.js:1:2)',
    );
    expect(formatFrame({ url: 'https://a/b.js', line: 1 })).toBe('https://a/b.js:1');
  });
});
