/**
 * Egress decisions (review finding radar-1): every connection is decided on the address it goes
 * to, not on the name the page used.
 */

import { networkInterfaces } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  canonicalAddress,
  DEFAULT_EGRESS,
  decideEgress,
  type EgressPolicy,
  exemptionFor,
  isPublicAddress,
  kernelLocalAddresses,
  OWN_ADDRESS,
  ownAddressGuard,
  parseDenied,
  systemResolver,
  withDeniedAddresses,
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
      addresses: ['93.184.215.14'],
    });
    // A name with local and public records is only reached on the public one.
    expect(await decideEgress(policy, 'mixed.test', 443)).toEqual({
      ok: true,
      addresses: ['93.184.215.14'],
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
      addresses: ['127.0.0.1'],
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

// Review finding radar-r2-1: the crawler host's own public addresses.
describe("this machine's own addresses", () => {
  const interfaces = () =>
    ({
      eth0: [
        { address: '95.217.10.20', family: 'IPv4', internal: false },
        { address: '2a01:4f8:c17:1234::1', family: 'IPv6', internal: false },
      ],
    }) as unknown as ReturnType<typeof networkInterfaces>;
  const own = ownAddressGuard([], interfaces);
  const hosted: EgressPolicy = {
    resolve: async (host) =>
      host === 'self.test' ? ['2a01:4f8:c17:1234::1'] : ['95.217.10.20', '93.184.215.14'],
    allowLocal: () => false,
    denies: own,
  };

  it('compares every spelling of an address', () => {
    expect(canonicalAddress('[2A01:4F8:C17:1234:0:0:0:1]')).toBe('2a01:4f8:c17:1234::1');
    expect(canonicalAddress('fe80::1%eth0')).toBe('fe80::1');
    expect(canonicalAddress('::ffff:95.217.10.20')).toBe('95.217.10.20');
    expect(own('::ffff:5fd9:a14')).toBe(true);
    expect(own('2A01:4F8:C17:1234::1')).toBe(true);
    expect(own('93.184.215.14')).toBe(false);
  });

  it('refuses them although they are public', async () => {
    expect(isPublicAddress('95.217.10.20')).toBe(true);
    expect(await decideEgress(hosted, '95.217.10.20', 8080)).toEqual({
      ok: false,
      reason: 'blocked',
      address: '95.217.10.20',
      target: OWN_ADDRESS,
    });
    expect(await decideEgress(hosted, '[2a01:4f8:c17:1234::1]', 2375)).toMatchObject({
      ok: false,
      target: OWN_ADDRESS,
    });
    expect(await decideEgress(hosted, 'self.test', 443)).toMatchObject({ ok: false });
    // A name with this machine's address and another public one is reached on the other only.
    expect(await decideEgress(hosted, 'mixed.test', 443)).toEqual({
      ok: true,
      addresses: ['93.184.215.14'],
    });
  });

  it('refuses addresses the operator names too', async () => {
    const named = withDeniedAddresses(hosted, ['93.184.215.14']);
    expect(await decideEgress(named, 'mixed.test', 443)).toMatchObject({ ok: false });
  });

  // Review round 3 of radar-r2-1.
  it('refuses the NAT64 and 6to4 forms of an IPv4 address it refuses', async () => {
    const forms = [
      '64:ff9b::5fd9:a14',
      '64:ff9b::95.217.10.20',
      '[64:FF9B:0:0:0:0:5FD9:0A14]',
      '2002:5fd9:a14::1',
      '2002:5fd9:0a14:1234::99',
    ];
    for (const form of forms) {
      expect(own(form), form).toBe(true);
      expect(await decideEgress(hosted, form, 8080), form).toMatchObject({
        ok: false,
        target: OWN_ADDRESS,
      });
    }
    const router = withDeniedAddresses(policy, ['203.0.114.7']);
    expect(await decideEgress(router, '[64:ff9b::cb00:7207]', 80)).toMatchObject({ ok: false });
    expect(await decideEgress(router, '[2002:cb00:7207::1]', 80)).toMatchObject({ ok: false });
    expect(await decideEgress(router, '[2002:cb00:7208::1]', 80)).toMatchObject({ ok: true });
    // An operator who names a 6to4 address also refuses the IPv4 address it carries.
    const sixToFour = withDeniedAddresses(policy, ['2002:cb00:7207::1']);
    expect(await decideEgress(sixToFour, '203.0.114.7', 80)).toMatchObject({ ok: false });
    // A 6to4 address of a local IPv4 address is not public either.
    expect(isPublicAddress('2002:c0a8:101::1')).toBe(false);
    expect(isPublicAddress('2002:7f00:1::1')).toBe(false);
    expect(isPublicAddress('2002:5db8:d70e::1')).toBe(true);
  });

  it('reads the interface list for every decision', async () => {
    const current: { address: string; family: string; internal: boolean }[] = [];
    const guard = ownAddressGuard(
      [],
      () => ({ eth0: current }) as unknown as ReturnType<typeof networkInterfaces>,
    );
    const changing: EgressPolicy = { ...policy, denies: guard };
    expect(await decideEgress(changing, '198.51.99.4', 80)).toMatchObject({ ok: true });
    // A VPN comes up, or a new temporary IPv6 address: refused at once, not after a cache expires.
    current.push({ address: '198.51.99.4', family: 'IPv4', internal: false });
    expect(await decideEgress(changing, '198.51.99.4', 80)).toMatchObject({
      ok: false,
      target: OWN_ADDRESS,
    });
  });

  it("covers the addresses of this test machine's interfaces by default", () => {
    const addresses = Object.values(networkInterfaces()).flatMap((list) =>
      (list ?? []).map((info) => info.address),
    );
    expect(addresses.length).toBeGreaterThan(0);
    for (const address of addresses) expect(DEFAULT_EGRESS.denies?.(address), address).toBe(true);
  });
});

// Review finding radar-r2-6: an exempted target is reached on any of its addresses.
it('offers every address of an exempted local target, in order', async () => {
  const local = withExemptions({ resolve: systemResolver, allowLocal: () => false }, [
    exemptionFor('http://localhost:5173/'),
  ]);
  expect(await decideEgress(local, 'localhost', 5173)).toEqual({
    ok: true,
    addresses: ['127.0.0.1', '::1'],
  });
});

// Review finding radar-r2-1, round 4: what /proc shows in the reviewer's network namespaces.
const FIB_TRIE = `Main:
  +-- 0.0.0.0/0 3 0 5
     |-- 10.0.0.0
        /24 link UNICAST
Local:
  +-- 0.0.0.0/0 3 0 5
     +-- 1.1.1.0/24 2 0 2
        |-- 1.1.1.0
           /24 host LOCAL
     |-- 5.9.1.2
        /32 host LOCAL
     |-- 5.9.1.255
        /32 link BROADCAST
     |-- 9.9.9.9
        /32 host LOCAL
     +-- 127.0.0.0/8 2 0 2
        |-- 127.0.0.1
           /32 host LOCAL
`;
// An AnyIP prefix (`ip -6 route add local 2a01:4f8:77::/64 dev lo`) and an ordinary route.
const IPV6_ROUTE = `2a0104f8007700000000000000000000 40 00000000000000000000000000000000 00 00000000000000000000000000000000 00000000 00000001 00000000 80200001       lo
2a0104f8000900000000000000000000 40 00000000000000000000000000000000 00 00000000000000000000000000000000 00000100 00000001 00000000 00000001     eth0
`;
// An address on an interface that is down.
const IF_INET6 = `2a0104f8000100020000000000000005 05 40 00 80   dummy0
`;

const proc: Record<string, string> = {
  '/proc/net/fib_trie': FIB_TRIE,
  '/proc/net/ipv6_route': IPV6_ROUTE,
  '/proc/net/if_inet6': IF_INET6,
};
const onlyLoopback = () =>
  ({
    lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
  }) as unknown as ReturnType<typeof networkInterfaces>;

describe('what the kernel delivers to this machine (radar-r2-1, round 4)', () => {
  it("refuses addresses Node's interface list leaves out", async () => {
    const guard = ownAddressGuard([], onlyLoopback, () =>
      kernelLocalAddresses((path) => proc[path]),
    );
    const kernel: EgressPolicy = { ...policy, denies: guard };
    for (const address of [
      // On a dummy interface that is down (kube-proxy in IPVS mode).
      '9.9.9.9',
      // On a NIC that is up without a carrier.
      '5.9.1.2',
      // In an AnyIP route.
      '1.1.1.77',
      // Its other spellings.
      '::ffff:9.9.9.9',
      '64:ff9b::909:909',
      '2002:909:909::1',
      // IPv6: in a local route, and on an interface that is down.
      '2a01:4f8:77::1234',
      '2a01:4f8:1:2::5',
    ]) {
      expect(await decideEgress(kernel, address, 80), address).toMatchObject({
        ok: false,
        target: OWN_ADDRESS,
      });
    }
    for (const address of ['8.8.8.8', '5.9.1.3', '2a01:4f8:9::5']) {
      expect(await decideEgress(kernel, address, 80), address).toMatchObject({ ok: true });
    }
  });

  it('reads nothing where /proc cannot be read', () => {
    expect(kernelLocalAddresses(() => undefined)).toBeUndefined();
    const guard = ownAddressGuard([], onlyLoopback, () => undefined);
    expect(guard('9.9.9.9')).toBe(false);
  });
});

describe('addresses and prefixes the operator denies', () => {
  it('takes prefixes for addresses that change within one', async () => {
    const denied = withDeniedAddresses(policy, ['203.0.113.0/24', '2001:db8:1::/48', '192.0.2.7']);
    for (const address of ['203.0.113.9', '64:ff9b::cb00:7109', '2001:db8:1:2::5', '192.0.2.7']) {
      expect(denied.denies?.(address), address).toBe(true);
    }
    for (const address of ['203.0.114.9', '2001:db8:2::5', '192.0.2.8']) {
      expect(denied.denies?.(address), address).toBe(false);
    }
  });

  it('reads an address or a prefix, and nothing else', () => {
    expect(parseDenied('203.0.113.7')).toEqual({ address: '203.0.113.7' });
    for (const value of ['2001:DB8:1::/48', '[2001:db8:1::]/48']) {
      expect(parseDenied(value), value).toEqual({ address: '2001:db8:1::', prefix: 48 });
    }
    for (const value of ['203.0.113.0/33', '2001:db8::/129', 'host.example', '10.0.0.1/x', '']) {
      expect(parseDenied(value), value).toBeUndefined();
    }
  });
});
