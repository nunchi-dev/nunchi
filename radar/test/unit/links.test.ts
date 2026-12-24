/** The linked pages Radar takes from a home page (`--pages`). */

import { describe, expect, it } from 'vitest';
import {
  directivesSayNofollow,
  headerSaysNofollow,
  MAX_LINK_LENGTH,
  MAX_LINKS_READ,
  pickLinks,
} from '../../src/links.ts';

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

  it('visits each page once, and not the home page again', () => {
    expect(
      pickLinks(
        [
          'https://www.shop.example/index.html',
          'https://www.shop.example/?ref=nav',
          'https://www.shop.example/a',
          'https://www.shop.example/a?sort=price',
          'https://www.shop.example/a/index.php',
          'https://www.shop.example/a/',
          'https://www.shop.example/b',
        ],
        HOME,
        5,
      ),
    ).toEqual([
      'https://www.shop.example/a',
      'https://www.shop.example/a/index.php',
      'https://www.shop.example/b',
    ]);
  });

  it('skips links that name an account or shopping action', () => {
    expect(
      pickLinks(
        [
          'https://www.shop.example/logout',
          'https://www.shop.example/account/sign-out',
          'https://www.shop.example/user/LogIn',
          'https://www.shop.example/signup',
          'https://www.shop.example/register',
          'https://www.shop.example/password/reset',
          'https://www.shop.example/account/delete',
          'https://www.shop.example/newsletter?action=unsubscribe',
          'https://www.shop.example/cart',
          'https://www.shop.example/checkout/step1',
          'https://www.shop.example/a?x=%6Cogout',
          'https://www.shop.example/users/sign_out',
          'https://www.shop.example/users/sign_in',
          'https://www.shop.example/log_out',
          'https://www.shop.example/account/deleteAccount',
          'https://www.shop.example/myCart',
          'https://www.shop.example/sessions/destroy',
          'https://www.shop.example/carts',
          'https://www.shop.example/logins/new',
          'https://www.shop.example/news',
          'https://www.shop.example/cartier',
        ],
        HOME,
        5,
      ),
    ).toEqual(['https://www.shop.example/news', 'https://www.shop.example/cartier']);
  });

  it("tells pages at the site's root apart by their query, but not by tracking parameters", () => {
    expect(
      pickLinks(
        [
          'https://www.shop.example/?utm_source=nav&ref=x',
          'https://www.shop.example/?PHPSESSID=abc',
          'https://www.shop.example/?sid=1',
          'https://www.shop.example/?p=2',
          'https://www.shop.example/?p=2&utm_medium=web',
          'https://www.shop.example/index.php?page=about',
          'https://www.shop.example/?b=2&a=1',
          'https://www.shop.example/?a=1&b=2',
          'https://www.shop.example/item?id=1',
          'https://www.shop.example/item?id=2',
        ],
        HOME,
        9,
      ),
    ).toEqual([
      'https://www.shop.example/?p=2',
      'https://www.shop.example/index.php?page=about',
      'https://www.shop.example/?b=2&a=1',
      'https://www.shop.example/item?id=1',
    ]);
  });
});

describe('headerSaysNofollow', () => {
  it('reads nofollow and none for all robots or for Radar', () => {
    expect(headerSaysNofollow('nofollow')).toBe(true);
    expect(headerSaysNofollow('noindex, nofollow')).toBe(true);
    expect(headerSaysNofollow('none')).toBe(true);
    expect(headerSaysNofollow('NunchiRadar: nofollow')).toBe(true);
    expect(headerSaysNofollow('noindex\nnunchiradar: none')).toBe(true);
  });

  it('ignores other directives and lines for other robots', () => {
    expect(headerSaysNofollow(undefined)).toBe(false);
    expect(headerSaysNofollow('')).toBe(false);
    expect(headerSaysNofollow('noindex, noarchive')).toBe(false);
    expect(headerSaysNofollow('googlebot: nofollow')).toBe(false);
    expect(headerSaysNofollow('unavailable_after: 25 Jun 2010 15:00:00 PST')).toBe(false);
    expect(headerSaysNofollow('max-image-preview: none')).toBe(false);
    expect(headerSaysNofollow('noindex, max-image-preview:none, max-snippet: 20')).toBe(false);
    // A robot's name applies up to the next one.
    expect(headerSaysNofollow('NunchiRadar: noindex, otherbot: nofollow')).toBe(false);
    expect(headerSaysNofollow('otherbot: noindex, NunchiRadar: nofollow')).toBe(true);
    expect(headerSaysNofollow('noindex nofollow')).toBe(true);
  });
});

describe('directivesSayNofollow', () => {
  it('reads nofollow and none as directives, not as the value of another one', () => {
    expect(directivesSayNofollow('noindex, nofollow')).toBe(true);
    expect(directivesSayNofollow(' NONE ')).toBe(true);
    expect(directivesSayNofollow('nunchiradar: nofollow')).toBe(true);
    expect(directivesSayNofollow('max-image-preview:none')).toBe(false);
    expect(directivesSayNofollow('index, follow, max-image-preview: none')).toBe(false);
    expect(directivesSayNofollow('nofollowing')).toBe(false);
    // Apart by spaces only, as some pages write them.
    expect(directivesSayNofollow('noindex nofollow')).toBe(true);
    expect(directivesSayNofollow('NOINDEX NOFOLLOW')).toBe(true);
    expect(directivesSayNofollow('max-image-preview: none noindex')).toBe(false);
    expect(directivesSayNofollow('max-image-preview: none nofollow')).toBe(true);
  });
});
