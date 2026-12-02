import { describe, expect, it } from 'vitest';
import {
  classifyHost,
  classifyIceServerUrl,
  classifyUrl,
  isLocalTarget,
} from '../../src/core/address.ts';

describe('classifyHost', () => {
  it.each([
    ['localhost', 'loopback'],
    ['api.localhost', 'loopback'],
    ['127.0.0.1', 'loopback'],
    ['127.5.6.7', 'loopback'],
    ['::1', 'loopback'],
    ['[::1]', 'loopback'],
    ['::ffff:7f00:1', 'loopback'],
    ['0.0.0.0', 'unspecified'],
    ['::', 'unspecified'],
    ['10.1.2.3', 'private'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['192.168.0.1', 'private'],
    ['fd12:3456::1', 'private'],
    ['router.home.arpa', 'private'],
    ['nas.internal', 'private'],
    ['printer', 'private'],
    ['169.254.10.20', 'link-local'],
    ['fe80::1', 'link-local'],
    ['printer.local', 'mdns'],
    ['172.32.0.1', 'public'],
    ['8.8.8.8', 'public'],
    ['100.64.0.1', 'private'],
    ['100.127.255.254', 'private'],
    ['100.63.255.255', 'public'],
    ['100.128.0.1', 'public'],
    ['2001:db8::1', 'public'],
    ['shop.example', 'public'],
  ])('%s is %s', (host, expected) => {
    expect(classifyHost(host)).toBe(expected);
  });

  it('treats only public as non-local', () => {
    expect(isLocalTarget('public')).toBe(false);
    for (const target of ['loopback', 'private', 'link-local', 'mdns', 'unspecified'] as const) {
      expect(isLocalTarget(target)).toBe(true);
    }
  });
});

describe('classifyUrl', () => {
  it('normalizes the URL parser forms of IPv4 addresses', () => {
    expect(classifyUrl('http://2130706433/')?.target).toBe('loopback');
    expect(classifyUrl('http://0x7f.1/')?.host).toBe('127.0.0.1');
  });

  it('resolves relative URLs against a base and keeps the port', () => {
    expect(classifyUrl('/api', 'https://shop.example/a')).toMatchObject({
      url: 'https://shop.example/api',
      host: 'shop.example',
      target: 'public',
    });
    expect(classifyUrl('ws://[::1]:8080/socket')).toMatchObject({ host: '::1', port: '8080' });
  });

  it('ignores schemes that do not reach a host', () => {
    expect(classifyUrl('data:text/plain,hi')).toBeUndefined();
    expect(classifyUrl('blob:https://shop.example/1')).toBeUndefined();
    expect(classifyUrl('not a url')).toBeUndefined();
  });
});

describe('classifyIceServerUrl', () => {
  it('parses STUN and TURN URLs', () => {
    expect(classifyIceServerUrl('stun:stun.l.example:19302')).toMatchObject({
      scheme: 'stun',
      host: 'stun.l.example',
      port: '19302',
      target: 'public',
    });
    expect(classifyIceServerUrl('turn:127.0.0.1:3478?transport=udp')?.target).toBe('loopback');
    // IPv4 shorthand, seen in the wild as `stun:0`.
    expect(classifyIceServerUrl('stun:0')).toMatchObject({
      host: '0.0.0.0',
      target: 'unspecified',
    });
    expect(classifyIceServerUrl('turn:2130706433:3478')).toMatchObject({
      host: '127.0.0.1',
      port: '3478',
      target: 'loopback',
    });
    expect(classifyIceServerUrl('STUN:Stun.Example.ORG')?.host).toBe('stun.example.org');
    expect(classifyIceServerUrl('stun:[::1]:3478')?.host).toBe('::1');
    expect(classifyIceServerUrl('https://example.com')).toBeUndefined();
  });
});
