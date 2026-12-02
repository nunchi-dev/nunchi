/**
 * Egress decisions (review finding radar-1): every connection is decided on the address it goes
 * to, not on the name the page used.
 */

import { describe, expect, it } from 'vitest';
import {
  decideEgress,
  type EgressPolicy,
  exemptionFor,
  isPublicAddress,
  systemResolver,
  withExemptions,
} from '../../src/egress.ts';

const records: Record<string, string[]> = {
  'public.test': ['93.184.215.14'],
  'rebind.test': ['127.0.0.1'],
  'metadata.test': ['169.254.169.254'],
  'mixed.test': ['10.0.0.5', '93.184.215.14'],
  'cgnat.test': ['100.100.100.100'],
  'v6.test': ['::1'],
};

const policy: EgressPolicy = {
  resolve: async (host) => {
    const found = records[host];
    if (!found) throw new Error(`ENOTFOUND ${host}`);
    return found;
  },
  allowLocal: () => false,
};

describe('isPublicAddress', () => {
  it('rejects loopback, private, link-local, shared and reserved ranges', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '192.168.0.1',
      '169.254.169.254',
      '100.64.0.1',
      '100.127.255.254',
      '0.0.0.0',
      '198.18.0.1',
      '224.0.0.1',
      '255.255.255.255',
      '::1',
      '::',
      'fe80::1',
      'fd00::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '64:ff9b::7f00:1',
      '64:ff9b::10.0.0.1',
      'not-an-address',
    ]) {
      expect(isPublicAddress(address), address).toBe(false);
    }
  });

  it('accepts global addresses', () => {
    for (const address of [
      '93.184.215.14',
      '100.63.255.255',
      '100.128.0.1',
      '8.8.8.8',
      '2606:4700::1111',
      '::ffff:8.8.8.8',
      '64:ff9b::808:808',
      '[2606:4700::1111]',
    ]) {
      expect(isPublicAddress(address), address).toBe(true);
    }
  });
});

describe('decideEgress', () => {
  it('connects to a public address of the name', async () => {
    expect(await decideEgress(policy, 'public.test', 443)).toEqual({
      ok: true,
      address: '93.184.215.14',
    });
    // A name with local and public records is only reached on the public one.
    expect(await decideEgress(policy, 'mixed.test', 443)).toEqual({
      ok: true,
      address: '93.184.215.14',
    });
  });

  it('refuses names and literals that lead to local addresses', async () => {
    expect(await decideEgress(policy, 'rebind.test', 80)).toEqual({
      ok: false,
      reason: 'blocked',
      address: '127.0.0.1',
      target: 'loopback',
    });
    expect(await decideEgress(policy, 'metadata.test', 80)).toMatchObject({
      ok: false,
      target: 'link-local',
    });
    expect(await decideEgress(policy, 'cgnat.test', 80)).toMatchObject({
      ok: false,
      target: 'private',
    });
    expect(await decideEgress(policy, 'v6.test', 80)).toMatchObject({ ok: false });
    expect(await decideEgress(policy, '127.0.0.1', 8787)).toMatchObject({
      ok: false,
      reason: 'blocked',
    });
    expect(await decideEgress(policy, '[::1]', 8787)).toMatchObject({ ok: false });
    expect(await decideEgress(policy, 'unknown.test', 80)).toMatchObject({
      ok: false,
      reason: 'unresolved',
    });
  });

  it('allows exactly the exempted host and port of a local target', async () => {
    const exempted = withExemptions(policy, [exemptionFor('http://rebind.test:8080/')]);
    expect(await decideEgress(exempted, 'rebind.test', 8080)).toEqual({
      ok: true,
      address: '127.0.0.1',
    });
    expect(await decideEgress(exempted, 'REBIND.test.', 8080)).toMatchObject({ ok: true });
    expect(await decideEgress(exempted, 'rebind.test', 8081)).toMatchObject({ ok: false });
    expect(await decideEgress(exempted, '127.0.0.1', 8080)).toMatchObject({ ok: false });
    expect(exemptionFor('https://[::1]/')).toEqual({ host: '[::1]', port: 443 });
  });

  it('resolves localhost names to loopback without DNS', async () => {
    expect(await systemResolver('localhost')).toEqual(['127.0.0.1', '::1']);
    expect(await systemResolver('app.localhost')).toEqual(['127.0.0.1', '::1']);
  });
});
