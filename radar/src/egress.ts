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
const NAT64 = (() => {
  const list = new BlockList();
  list.addSubnet('64:ff9b::', 96, 'ipv6');
  return list;
})();

export function isPublicAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '');
  const family = isIP(bare);
  if (family === 0) return false;
  // BlockList checks IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) against the IPv4 rules.
  if (NON_PUBLIC.check(bare, family === 4 ? 'ipv4' : 'ipv6')) return false;
  if (family === 6 && NAT64.check(bare, 'ipv6')) {
    const embedded = embeddedIpv4(bare);
    return embedded !== undefined && isPublicAddress(embedded);
  }
  return true;
}

/** The IPv4 address in the last 32 bits of an IPv6 address. */
function embeddedIpv4(address: string): string | undefined {
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  if (dotted) return dotted[1];
  const groups = address.split(':');
  const low = Number.parseInt(groups.at(-1) || '0', 16);
  const high = Number.parseInt(groups.at(-2) || '0', 16);
  if (Number.isNaN(low) || Number.isNaN(high)) return undefined;
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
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
 * True for this machine's own addresses and for `extra` ones. The interface list is read again
 * at most every `ttlMs`, since addresses change (DHCP, SLAAC privacy addresses, VPNs).
 */
export function ownAddressGuard(
  extra: readonly string[] = [],
  read: () => ReturnType<typeof networkInterfaces> = networkInterfaces,
  ttlMs = 10_000,
): (address: string) => boolean {
  const named = new Set(extra.map(canonicalAddress));
  let own = new Set<string>();
  let readAt = Number.NEGATIVE_INFINITY;
  return (address) => {
    const now = Date.now();
    if (now - readAt > ttlMs) {
      own = new Set();
      for (const list of Object.values(read())) {
        for (const info of list ?? []) own.add(canonicalAddress(info.address));
      }
      readAt = now;
    }
    const canonical = canonicalAddress(address);
    return own.has(canonical) || named.has(canonical);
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
  const named = new Set(addresses.map(canonicalAddress));
  const previous = base.denies;
  return {
    ...base,
    denies: (address) => named.has(canonicalAddress(address)) || previous?.(address) === true,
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
