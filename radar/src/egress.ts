/**
 * Where crawl traffic may go. Every connection the crawler makes (the browser through the
 * filtering proxy, robots.txt and redirect pre-flights directly) resolves the host name itself and
 * connects only to an address that is reachable on the public internet and is not one of this
 * machine's own, so redirects, names that resolve to local addresses, the machine's own public
 * addresses and WebRTC-over-TCP cannot reach the operator's machine or network.
 *
 * The exception is an explicitly allowed host and port: the target of a local-only crawl and the
 * self-test's synthetic web.
 */

import { lookup } from 'node:dns/promises';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { networkInterfaces } from 'node:os';
import { classifyHost } from '@nunchi/extension/core';

/** Ranges that are not globally reachable (IANA IPv4 and IPv6 special-purpose registries). */
const NON_PUBLIC = (() => {
  const list = new BlockList();
  const v4: [string, number][] = [
    ['0.0.0.0', 8], // "this network"
    ['10.0.0.0', 8], // private
    ['100.64.0.0', 10], // shared address space (carrier-grade NAT, overlay networks)
    ['127.0.0.0', 8], // loopback
    ['169.254.0.0', 16], // link-local, including cloud metadata services
    ['172.16.0.0', 12], // private
    ['192.0.0.0', 24], // IETF protocol assignments
    ['192.0.2.0', 24], // documentation
    ['192.88.99.0', 24], // 6to4 relay anycast (deprecated)
    ['192.168.0.0', 16], // private
    ['198.18.0.0', 15], // benchmarking
    ['198.51.100.0', 24], // documentation
    ['203.0.113.0', 24], // documentation
    ['224.0.0.0', 4], // multicast
    ['240.0.0.0', 4], // reserved, including broadcast
  ];
  for (const [network, prefix] of v4) list.addSubnet(network, prefix, 'ipv4');
  const v6: [string, number][] = [
    ['::', 128], // unspecified
    ['::1', 128], // loopback
    ['64:ff9b:1::', 48], // local-use NAT64
    ['100::', 64], // discard-only
    ['2001:db8::', 32], // documentation
    ['fc00::', 7], // unique local
    ['fe80::', 10], // link-local
    ['ff00::', 8], // multicast
  ];
  for (const [network, prefix] of v6) list.addSubnet(network, prefix, 'ipv6');
  return list;
})();

/** NAT64 well-known prefix (RFC 6052): the last 32 bits are an IPv4 address. */
const NAT64 = subnet('64:ff9b::', 96);
/** 6to4 (RFC 3056): the 32 bits after the prefix are the IPv4 address of the site's router. */
const SIX_TO_FOUR = subnet('2002::', 16);

function subnet(network: string, prefix: number): BlockList {
  const list = new BlockList();
  list.addSubnet(network, prefix, 'ipv6');
  return list;
}

export function isPublicAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '');
  const family = isIP(bare);
  if (family === 0) return false;
  // BlockList checks IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) against the IPv4 rules.
  if (NON_PUBLIC.check(bare, family === 4 ? 'ipv4' : 'ipv6')) return false;
  // A NAT64 or 6to4 address reaches the IPv4 address it carries, on networks that route them.
  const embedded = family === 6 ? embeddedIpv4(bare) : undefined;
  return embedded === undefined || isPublicAddress(embedded);
}

/**
 * The IPv4 address a NAT64 (64:ff9b::/96) or 6to4 (2002::/16) address carries; undefined for
 * other addresses.
 */
export function embeddedIpv4(address: string): string | undefined {
  const bare = address.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (isIP(bare) !== 6) return undefined;
  const groups = expandIpv6(bare);
  if (!groups) return undefined;
  const nat64 = NAT64.check(bare, 'ipv6');
  if (!nat64 && !SIX_TO_FOUR.check(bare, 'ipv6')) return undefined;
  const [high = 0, low = 0] = nat64 ? groups.slice(6) : groups.slice(1, 3);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

/** The eight 16-bit groups of an IPv6 address, the dotted IPv4 tail included. */
function expandIpv6(address: string): number[] | undefined {
  let text = address.toLowerCase();
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', tail] = text.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  const missing = 8 - left.length - right.length;
  if (tail === undefined ? missing !== 0 : missing < 1) return undefined;
  const groups = [...left, ...Array<string>(tail === undefined ? 0 : missing).fill('0'), ...right];
  const values = groups.map((g) => Number.parseInt(g, 16));
  return values.every((v) => Number.isInteger(v) && v >= 0 && v <= 0xffff) ? values : undefined;
}

/** Network class of a non-public address for logs: loopback, private, link-local, ... */
export function addressClass(address: string): string {
  const target = classifyHost(address);
  return target === 'public' ? 'reserved' : target;
}

export type Resolver = (host: string) => Promise<string[]>;

/** The system resolver; `localhost` names resolve to loopback without asking DNS (RFC 6761). */
export const systemResolver: Resolver = async (host) => {
  const name = host.toLowerCase().replace(/\.$/, '');
  if (name === 'localhost' || name.endsWith('.localhost')) return ['127.0.0.1', '::1'];
  const results = await lookup(name, { all: true, verbatim: true });
  return results.map((r) => r.address);
};

export interface EgressPolicy {
  resolve: Resolver;
  /** Host and port allowed even on a non-public address. */
  allowLocal: (host: string, port: number) => boolean;
  /**
   * Public addresses that are still off limits: this machine's own (a connection to one of them
   * never leaves the machine) and any the operator names, such as a router's public address.
   */
  denies?: (address: string) => boolean;
}

export type EgressDecision =
  /** The addresses the crawler may connect to, in the order to try them. */
  | { ok: true; addresses: string[] }
  | { ok: false; reason: 'blocked'; address: string; target: string }
  | { ok: false; reason: 'unresolved'; error: string };

/**
 * A `lookup` for Node's sockets that answers with exactly the decided addresses, in order. With
 * `autoSelectFamily` Node tries each one in turn, so a local target that listens only on `::1`
 * is still reached when `localhost` also resolves to 127.0.0.1.
 */
export function pinnedLookup(addresses: readonly string[]): LookupFunction {
  const entries = addresses.map((address) => ({ address, family: isIP(address) }));
  return (_hostname, options, callback) => {
    if ((options as { all?: boolean }).all) {
      (callback as (error: null, all: { address: string; family: number }[]) => void)(
        null,
        entries,
      );
      return;
    }
    const first = entries[0];
    if (!first) {
      callback(new Error('no address') as NodeJS.ErrnoException, '', 0);
      return;
    }
    callback(null, first.address, first.family);
  };
}

/** A host name as sockets take it: no IPv6 brackets. */
export function socketHost(host: string): string {
  return host.replace(/^\[|\]$/g, '');
}

/** Network class logged for an address of this machine. */
export const OWN_ADDRESS = 'this-machine';

/**
 * The spellings under which a connection to `address` reaches a host: the address in its
 * canonical form, and the IPv4 address a NAT64 or 6to4 address carries.
 */
export function addressForms(address: string): string[] {
  const canonical = canonicalAddress(address);
  const embedded = embeddedIpv4(canonical);
  return embedded === undefined ? [canonical] : [canonical, embedded];
}

/** One spelling per address: no brackets or zone, lowercase, IPv4-mapped IPv6 as IPv4. */
export function canonicalAddress(address: string): string {
  let bare = address
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
    .toLowerCase();
  if (isIP(bare) !== 6) return bare;
  try {
    bare = new URL(`http://[${bare}]/`).hostname.slice(1, -1);
  } catch {
    return bare;
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(bare);
  if (!mapped) return bare;
  const high = Number.parseInt(mapped[1] ?? '0', 16);
  const low = Number.parseInt(mapped[2] ?? '0', 16);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

/**
 * True for this machine's own addresses and for `extra` ones, in any spelling, including the
 * NAT64 and 6to4 forms of an IPv4 address. The interface list is read for every decision, since
 * addresses come and go (DHCP, SLAAC privacy addresses, a VPN coming up).
 */
export function ownAddressGuard(
  extra: readonly string[] = [],
  read: () => ReturnType<typeof networkInterfaces> = networkInterfaces,
): (address: string) => boolean {
  const named = extra.flatMap(addressForms);
  return (address) => {
    const own = new Set<string>(named);
    for (const list of Object.values(read())) {
      for (const info of list ?? []) for (const form of addressForms(info.address)) own.add(form);
    }
    return addressForms(address).some((form) => own.has(form));
  };
}

export function defaultPort(protocol: string): number {
  return protocol === 'https:' || protocol === 'wss:' ? 443 : 80;
}

/**
 * Resolves `host` and picks the addresses the crawler may connect to: the public ones that are not
 * this machine's, or all of them when the host and port are explicitly allowed. A host with no
 * such address is refused; a host with mixed records is reached on its usable addresses only.
 */
export async function decideEgress(
  policy: EgressPolicy,
  host: string,
  port: number,
): Promise<EgressDecision> {
  const name = normalizeHost(host);
  let addresses: string[];
  if (isIP(name) !== 0) {
    addresses = [name];
  } else {
    try {
      addresses = await policy.resolve(name);
    } catch (error) {
      return { ok: false, reason: 'unresolved', error: (error as Error).message };
    }
  }
  const first = addresses[0];
  if (first === undefined)
    return { ok: false, reason: 'unresolved', error: `no address for ${name}` };
  if (policy.allowLocal(name, port)) return { ok: true, addresses };
  const denied = (address: string) => policy.denies?.(address) === true;
  const usable = addresses.filter((address) => isPublicAddress(address) && !denied(address));
  if (usable.length > 0) return { ok: true, addresses: usable };
  const target = isPublicAddress(first) && denied(first) ? OWN_ADDRESS : addressClass(first);
  return { ok: false, reason: 'blocked', address: first, target };
}

export interface Exemption {
  host: string;
  port: number;
}

/** `base` plus the given host and port pairs, which may be reached on any address. */
export function withExemptions(base: EgressPolicy, exemptions: readonly Exemption[]): EgressPolicy {
  if (exemptions.length === 0) return base;
  const allowed = new Set(exemptions.map((e) => `${normalizeHost(e.host)}:${e.port}`));
  return {
    ...base,
    allowLocal: (host, port) =>
      allowed.has(`${normalizeHost(host)}:${port}`) || base.allowLocal(host, port),
  };
}

/** `base` that also refuses the given addresses (and still this machine's own). */
export function withDeniedAddresses(
  base: EgressPolicy,
  addresses: readonly string[],
): EgressPolicy {
  if (addresses.length === 0) return base;
  const named = new Set(addresses.flatMap(addressForms));
  const previous = base.denies;
  return {
    ...base,
    denies: (address) =>
      addressForms(address).some((form) => named.has(form)) || previous?.(address) === true,
  };
}

/** The host and port of a URL, the unit an exemption names. */
export function exemptionFor(url: string): Exemption {
  const parsed = new URL(url);
  return { host: parsed.hostname, port: Number(parsed.port || defaultPort(parsed.protocol)) };
}

function normalizeHost(host: string): string {
  return host
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.$/, '');
}

export const DEFAULT_EGRESS: EgressPolicy = {
  resolve: systemResolver,
  allowLocal: () => false,
  denies: ownAddressGuard(),
};
