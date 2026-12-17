/** The linked pages Radar takes from a home page (`--pages`). */

import { describe, expect, it } from 'vitest';
import { MAX_LINK_LENGTH, MAX_LINKS_READ, pickLinks } from '../../src/links.ts';

const HOME = 'https://www.shop.example/';

describe('pickLinks', () => {
  it('takes distinct same-site page links in order, without fragments or the page itself', () => {
    expect(
      pickLinks(
        [
          'https://www.shop.example/',
          'https://www.shop.example/#top',
          'https://www.shop.example/a',
          'https://help.shop.example/faq',
          'https://www.shop.example/a#section',
          'http://www.shop.example/b?x=1',
          'https://cdn.other.example/c',
          'https://www.shop.example/d',
        ],
        HOME,
        3,
      ),
    ).toEqual([
      'https://www.shop.example/a',
      'https://help.shop.example/faq',
      'http://www.shop.example/b?x=1',
    ]);
  });

  it('takes nothing the page could use to send Radar elsewhere or to a file', () => {
    expect(
      pickLinks(
        [
          'javascript:alert(1)',
          'mailto:a@shop.example',
          'data:text/html,x',
          'file:///etc/passwd',
          'https://user:pw@www.shop.example/a',
          'https://www.shop.example/report.pdf',
          'https://www.shop.example/photo.JPG',
          'https://www.shop.example.attacker.test/',
          `https://www.shop.example/${'x'.repeat(MAX_LINK_LENGTH)}`,
          'not a url',
          42,
          { href: 'https://www.shop.example/o' },
          'https://www.shop.example/ok',
        ],
        HOME,
        5,
      ),
    ).toEqual(['https://www.shop.example/ok']);
  });

  it('reads only a bounded list, and nothing from what is not a list', () => {
    const many = Array.from({ length: MAX_LINKS_READ }, () => 'https://cdn.other.example/');
    expect(pickLinks([...many, 'https://www.shop.example/late'], HOME, 1)).toEqual([]);
    expect(pickLinks('https://www.shop.example/a', HOME, 1)).toEqual([]);
    expect(pickLinks(undefined, HOME, 1)).toEqual([]);
    expect(pickLinks(['https://www.shop.example/a'], HOME, 0)).toEqual([]);
  });

  it('judges the site by the page Radar reached', () => {
    expect(
      pickLinks(
        ['https://shop.example/a', 'https://www.old.example/b'],
        'https://shop.example/',
        2,
      ),
    ).toEqual(['https://shop.example/a']);
  });
});
