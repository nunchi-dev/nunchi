import { describe, expect, it } from 'vitest';
import { ownScript, sameSite, siteOf } from '../../src/core/site.ts';

const PAGE = 'https://www.shop.example.co.uk/cart';

describe('site helpers', () => {
  it('reads the site of a blob: URL from the origin inside it', () => {
    expect(siteOf('blob:https://cdn.frames.example/1a2b')).toBe('frames.example');
    expect(siteOf('blob:null/1a2b')).toBeUndefined();
    expect(sameSite('blob:https://img.shop.example.co.uk/1a2b', PAGE)).toBe(true);
  });

  // Review finding extension-docs-r2-5.
  it('counts documents that take their origin from the page as its own code', () => {
    for (const url of ['about:srcdoc', 'about:blank', 'about:blank#frame', 'ABOUT:SRCDOC']) {
      expect(ownScript(url, PAGE), url).toBe(true);
    }
    expect(ownScript('https://static.shop.example.co.uk/app.js', PAGE)).toBe(true);
    expect(ownScript('https://widget.frames.example/challenge.html', PAGE)).toBe(false);
    expect(ownScript('about:blankish', PAGE)).toBe(false);
    expect(ownScript('data:text/html,<script>1</script>', PAGE)).toBe(false);
  });
});
