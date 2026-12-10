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
import { readFileSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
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

/** A NAT64 prefix of the network's own (RFC 6052), as `--nat64-prefix` names it. */
export interface Nat64Prefix {
  network: string;
  length: number;
}

const NAT64_LENGTHS = [32, 40, 48, 56, 64, 96];

/** A `--nat64-prefix` value, such as `2001:db8:64::/96`; undefined if it is not one. */
export function parseNat64Prefix(value: string): Nat64Prefix | undefined {
  const parsed = parseDenied(value);
  if (!parsed || isIP(parsed.address) !== 6 || parsed.prefix === undefined) return undefined;
  if (!NAT64_LENGTHS.includes(parsed.prefix)) return undefined;
  return { network: parsed.address, length: parsed.prefix };
}

/**
 * What a connection to `address` may reach through the network's NAT64: the address itself, and
 * the IPv4 address it carries under each prefix it falls in. The four bytes follow the prefix,
 * leaving out byte 8, which is reserved (RFC 6052, section 2.2).
 */
function reachedThrough(address: string, prefixes: readonly Nat64Prefix[]): string[] {
  const canonical = canonicalAddress(address);
  const reached = [address];
  if (isIP(canonical) !== 6) return reached;
  for (const { network, length } of prefixes) {
    if (!subnet(network, length).check(canonical, 'ipv6')) continue;
    const bytes = (expandIpv6(canonical) ?? []).flatMap((g) => [g >> 8, g & 0xff]);
    const ipv4: number[] = [];
    for (let at = length / 8; ipv4.length < 4; at++) if (at !== 8) ipv4.push(bytes[at] ?? 0);
    reached.push(ipv4.join('.'));
  }
  return reached;
}

export interface EgressPolicy {
  resolve: Resolver;
  /** NAT64 prefixes of this network's own; the well-known one is always decoded. */
  nat64?: readonly Nat64Prefix[];
  /** Host and port allowed even on a non-public address. */
  allowLocal: (host: string, port: number) => boolean;
  /**
   * Public addresses that are still off limits: this machine's own (a connection to one of them
   * never leaves the machine) and any the operator names, such as a router's public address.
   */
  denies?: (address: string) => boolean;
}

export type EgressDecision =
  /** The addresses the crawler may connect to, in the resolver's order (connect.ts tries them). */
  | { ok: true; addresses: string[] }
  | { ok: false; reason: 'blocked'; address: string; target: string }
  | { ok: false; reason: 'unresolved'; error: string };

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

/** Reads a file of /proc; undefined where it cannot be read (not Linux, or hidden). */
export type ProcReader = (path: string) => string | undefined;

function readProc(path: string): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** `0123…cdef` as /proc writes an IPv6 address, as an address. */
function procIpv6(hex: string): string | undefined {
  if (!/^[0-9a-f]{32}$/i.test(hex)) return undefined;
  const groups: string[] = [];
  for (let i = 0; i < 32; i += 4) groups.push(hex.slice(i, i + 4));
  return canonicalAddress(groups.join(':'));
}

/** The kernel marks local IPv6 routes with RTF_LOCAL (include/uapi/linux/ipv6_route.h). */
const RTF_LOCAL = 0x80000000;

/**
 * What the Linux kernel delivers to this machine (review finding radar-r2-1, round 4): the local
 * routes of its routing tables (`/proc/net/fib_trie` for IPv4, the local and main tables only, and
 * `/proc/net/ipv6_route` for IPv6, which does not say which table a route is in) and every
 * configured IPv6 address (`/proc/net/if_inet6`). Node's interface list leaves out
 * interfaces that are down (a dummy interface holding service addresses, as kube-proxy in IPVS mode
 * keeps them) or have no carrier, and local routes such as `ip route add local X/24 dev lo`
 * (AnyIP); the kernel still accepts connections to all of them. Undefined on other systems, and
 * where /proc cannot be read.
 */
export function kernelLocalAddresses(read: ProcReader = readProc): BlockList | undefined {
  const fibTrie = read('/proc/net/fib_trie');
  const ipv6Routes = read('/proc/net/ipv6_route');
  const ipv6Addresses = read('/proc/net/if_inet6');
  if (fibTrie === undefined && ipv6Routes === undefined && ipv6Addresses === undefined) {
    return undefined;
  }
  const local = new BlockList();
  // Leaves are `|-- 10.0.0.5`, each followed by lines such as `/32 host LOCAL`. The local table
  // may be listed twice (as Main and Local); adding a prefix twice does no harm. Other tables
  // (`Id 100:`) hold for packets an `ip rule` picks, and a route to everything is there only to
  // catch those (a transparent proxy): it says nothing of this machine's addresses (review
  // finding radar-r5-4).
  let leaf: string | undefined;
  let counts = true;
  for (const line of (fibTrie ?? '').split(/\r?\n/)) {
    const table = /^(\S.*):\s*$/.exec(line)?.[1];
    if (table !== undefined) {
      counts = table === 'Local' || table === 'Main';
      leaf = undefined;
      continue;
    }
    const node = /^[\s|+`-]*\|--\s+(\d{1,3}(?:\.\d{1,3}){3})\s*$/.exec(line);
    if (node) {
      leaf = node[1];
      continue;
    }
    const prefix = /^\s+\/(\d{1,2})\s+\S+\s+LOCAL\b/.exec(line);
    if (counts && prefix && leaf && isIP(leaf) === 4 && Number(prefix[1]) > 0) {
      local.addSubnet(leaf, Number(prefix[1]), 'ipv4');
    }
  }
  for (const line of (ipv6Routes ?? '').split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    const destination = procIpv6(fields[0] ?? '');
    const length = Number.parseInt(fields[1] ?? '', 16);
    const flags = Number.parseInt(fields[8] ?? '', 16);
    if (!destination || !Number.isInteger(length) || length > 128 || !Number.isFinite(flags)) {
      continue;
    }
    if ((flags & RTF_LOCAL) !== 0 && length > 0) local.addSubnet(destination, length, 'ipv6');
  }
  for (const line of (ipv6Addresses ?? '').split(/\r?\n/)) {
    const address = procIpv6(line.trim().split(/\s+/)[0] ?? '');
    if (address) local.addAddress(address, 'ipv6');
  }
  return local;
}

/** Whether `list` holds any spelling of `address`. */
function listHolds(list: BlockList, address: string): boolean {
  return addressForms(address).some((form) => {
    const family = isIP(form);
    return family !== 0 && list.check(form, family === 4 ? 'ipv4' : 'ipv6');
  });
}

/**
 * True for this machine's own addresses and for `extra` ones, in any spelling, including the
 * NAT64 and 6to4 forms of an IPv4 address. Read for every decision, since addresses come and go
 * (DHCP, SLAAC privacy addresses, a VPN coming up): the interface list Node gives, and on Linux
 * what the kernel delivers locally (`kernelLocalAddresses`).
 */
export function ownAddressGuard(
  extra: readonly string[] = [],
  read: () => ReturnType<typeof networkInterfaces> = networkInterfaces,
  kernel: () => BlockList | undefined = kernelLocalAddresses,
): (address: string) => boolean {
  const named = extra.flatMap(addressForms);
  return (address) => {
    const own = new Set<string>(named);
    for (const list of Object.values(read())) {
      for (const info of list ?? []) for (const form of addressForms(info.address)) own.add(form);
    }
    if (addressForms(address).some((form) => own.has(form))) return true;
    const local = kernel();
    return local !== undefined && listHolds(local, address);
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
  const refused = (address: string) =>
    !isPublicAddress(address) || policy.denies?.(address) === true;
  const reached = (address: string) => reachedThrough(address, policy.nat64 ?? []);
  const usable = addresses.filter((address) => !reached(address).some(refused));
  if (usable.length > 0) return { ok: true, addresses: usable };
  const why = reached(first).find(refused) ?? first;
  const target = isPublicAddress(why) ? OWN_ADDRESS : addressClass(why);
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

/** `base` on a network with these NAT64 prefixes (`--nat64-prefix`). */
export function withNat64Prefixes(base: EgressPolicy, values: readonly string[]): EgressPolicy {
  const nat64 = values.flatMap((value) => parseNat64Prefix(value) ?? []);
  return nat64.length === 0 ? base : { ...base, nat64: [...(base.nat64 ?? []), ...nat64] };
}

/** `base` that also refuses the given addresses (and still this machine's own). */
export function withDeniedAddresses(
  base: EgressPolicy,
  addresses: readonly string[],
): EgressPolicy {
  if (addresses.length === 0) return base;
  const named = new Set<string>();
  const prefixes = new BlockList();
  for (const value of addresses) {
    const denied = parseDenied(value);
    if (!denied) continue;
    if (denied.prefix === undefined)
      for (const form of addressForms(denied.address)) named.add(form);
    else
      prefixes.addSubnet(
        denied.address,
        denied.prefix,
        isIP(denied.address) === 4 ? 'ipv4' : 'ipv6',
      );
  }
  const previous = base.denies;
  return {
    ...base,
    denies: (address) =>
      addressForms(address).some((form) => named.has(form)) ||
      listHolds(prefixes, address) ||
      previous?.(address) === true,
  };
}

/**
 * A `--deny-address` value: an address, or a prefix (`2001:db8:1::/48`) for addresses that change
 * within one, such as IPv6 temporary addresses or a router's WAN address in its provider's range.
 */
export function parseDenied(value: string): { address: string; prefix?: number } | undefined {
  const slash = value.indexOf('/');
  const address = canonicalAddress(slash === -1 ? value : value.slice(0, slash));
  const family = isIP(address);
  if (family === 0) return undefined;
  if (slash === -1) return { address };
  const text = value.slice(slash + 1);
  const prefix = Number(text);
  const max = family === 4 ? 32 : 128;
  if (!/^\d{1,3}$/.test(text) || prefix > max) return undefined;
  return { address, prefix };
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
