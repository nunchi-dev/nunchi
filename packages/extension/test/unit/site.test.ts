import { describe, expect, it } from 'vitest';
import {
  coarseSiteOf,
  inheritsOrigin,
  isTupleOrigin,
  ownScript,
  sameSite,
  siteOf,
} from '../../src/core/site.ts';

const PAGE = 'https://www.shop.example.co.uk/cart';

describe('site helpers', () => {
  // Review finding radar-2, fifth round: customers of one host are different parties.
  it('tells the customers of a shared host apart, as browsers do', () => {
    for (const host of ['github.io', 'blogspot.com', 'cloudfront.net', 'vercel.app']) {
      expect(siteOf(`https://a.${host}/`), host).toBe(`a.${host}`);
      expect(sameSite(`https://a.${host}/`, `https://b.${host}/fp.js`), host).toBe(false);
      expect(sameSite(`https://a.${host}/`, `https://x.a.${host}/app.js`), host).toBe(true);
      expect(ownScript(`https://b.${host}/fp.js`, `https://a.${host}/`), host).toBe(false);
      expect(coarseSiteOf(`https://a.${host}/`), host).toBe(host);
    }
    expect(siteOf('https://github.io/')).toBe('github.io');
  });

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

  // Issue #64: a blank or srcdoc document is whose origin it has.
  it('gives code in a blank or srcdoc document to the site of its origin', () => {
    for (const url of ['about:srcdoc', 'about:blank']) {
      expect(inheritsOrigin(url), url).toBe(true);
      expect(ownScript(url, PAGE, 'https://www.shop.example.co.uk'), url).toBe(true);
      expect(ownScript(url, PAGE, 'https://static.shop.example.co.uk:8443'), url).toBe(true);
      expect(ownScript(url, PAGE, 'https://widget.frames.example'), url).toBe(false);
      // Opaque: a sandboxed frame, whose maker cannot be told.
      expect(ownScript(url, PAGE, 'null'), url).toBe(false);
    }
    expect(inheritsOrigin('https://www.shop.example.co.uk/about:blank')).toBe(false);
    // The origin says nothing of code with a URL of its own.
    expect(
      ownScript('https://widget.frames.example/w.js', PAGE, 'https://www.shop.example.co.uk'),
    ).toBe(false);
    expect(isTupleOrigin('https://a.example')).toBe(true);
    expect(isTupleOrigin('http://[::1]:8080')).toBe(true);
    expect(isTupleOrigin('null')).toBe(false);
    expect(isTupleOrigin('https://a.example/path')).toBe(false);
    expect(isTupleOrigin('about:blank')).toBe(false);
  });
});
