/**
 * Classifies request targets by network scope, so that requests from a public page into the
 * visitor's own machine or local network can be reported. Works on the host name the page asked
 * for; names that resolve to private addresses through DNS are out of reach here.
 */

export type TargetClass = 'loopback' | 'private' | 'link-local' | 'mdns' | 'unspecified' | 'public';

export interface ClassifiedUrl {
  /** Normalized URL as parsed by the WHATWG URL parser. */
  url: string;
  scheme: string;
  /** Host name without IPv6 brackets. */
  host: string;
  /** Port as written, or empty for the scheme default. */
  port: string;
  target: TargetClass;
}

/** True for every class that is not reachable on the public internet. */
export function isLocalTarget(target: TargetClass): boolean {
  return target !== 'public';
}

export function classifyUrl(url: string, base?: string): ClassifiedUrl | undefined {
  let parsed: URL;
  try {
    parsed = base === undefined ? new URL(url) : new URL(url, base);
  } catch {
    return undefined;
  }
  const scheme = parsed.protocol.replace(/:$/, '');
  if (!['http', 'https', 'ws', 'wss', 'stun', 'stuns', 'turn', 'turns'].includes(scheme)) {
    return undefined;
  }
  const host = stripBrackets(parsed.hostname);
  if (host === '') return undefined;
  return { url: parsed.href, scheme, host, port: parsed.port, target: classifyHost(host) };
}

/**
 * Parses `stun:host:port` and `turn:host:port?transport=udp` URLs, which the URL parser treats as
 * opaque paths. The host is normalized like a URL host, so IPv4 shorthand such as `stun:0` (that is
 * 0.0.0.0) or `stun:2130706433` (127.0.0.1) is classified by its address.
 */
export function classifyIceServerUrl(url: string): ClassifiedUrl | undefined {
  const match = /^(stuns?|turns?):(\[[^\]]+\]|[^:?/]+)(?::(\d+))?/i.exec(url.trim());
  if (!match) return undefined;
  const scheme = (match[1] ?? '').toLowerCase();
  const host = normalizeHost(match[2] ?? '');
  if (host === '') return undefined;
  return { url: url.trim(), scheme, host, port: match[3] ?? '', target: classifyHost(host) };
}

/** Host as the WHATWG URL parser normalizes it, without IPv6 brackets. */
function normalizeHost(raw: string): string {
  try {
    return stripBrackets(new URL(`http://${raw}/`).hostname);
  } catch {
    return stripBrackets(raw.toLowerCase());
  }
}

export function classifyHost(rawHost: string): TargetClass {
  const host = stripBrackets(rawHost.toLowerCase()).replace(/\.$/, '');
  const v4 = parseIpv4(host);
  if (v4) return classifyIpv4(v4);
  if (host.includes(':')) return classifyIpv6(host);
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback';
  if (host.endsWith('.local')) return 'mdns';
  if (host.endsWith('.home.arpa') || host.endsWith('.internal')) return 'private';
  // A single-label name (no dot) can only be resolved on a local network or through a search list.
  if (!host.includes('.')) return 'private';
  return 'public';
}

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function parseIpv4(host: string): [number, number, number, number] | undefined {
  const parts = host.split('.');
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const value = Number(part);
    if (value > 255) return undefined;
    octets.push(value);
  }
  return octets as [number, number, number, number];
}

function classifyIpv4([a, b]: [number, number, number, number]): TargetClass {
  if (a === 127) return 'loopback';
  if (a === 0) return 'unspecified';
  if (a === 10) return 'private';
  // Shared address space (RFC 6598): carrier-grade NAT and overlay networks such as Tailscale.
  if (a === 100 && b >= 64 && b <= 127) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 169 && b === 254) return 'link-local';
  return 'public';
}

function classifyIpv6(host: string): TargetClass {
  const groups = expandIpv6(host);
  if (!groups) return 'public';
  if (groups.every((g) => g === 0)) return 'unspecified';
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return 'loopback';
  // IPv4-mapped addresses (::ffff:a.b.c.d), which the URL parser serializes in hex.
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const hi = groups[6] ?? 0;
    const lo = groups[7] ?? 0;
    return classifyIpv4([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]);
  }
  const first = groups[0] ?? 0;
  if ((first & 0xfe00) === 0xfc00) return 'private';
  if ((first & 0xffc0) === 0xfe80) return 'link-local';
  return 'public';
}

function expandIpv6(host: string): number[] | undefined {
  let text = host;
  // Embedded IPv4 tail, for example ::ffff:127.0.0.1.
  const v4Tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4Tail) {
    const v4 = parseIpv4(v4Tail[1] ?? '');
    if (!v4) return undefined;
    const hex = `${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
    text = text.slice(0, -(v4Tail[1] ?? '').length) + hex;
  }
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 && missing !== 0) return undefined;
  if (missing < 0) return undefined;
  const all = [...head, ...new Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  const groups: number[] = [];
  for (const group of all) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined;
    groups.push(Number.parseInt(group, 16));
  }
  return groups.length === 8 ? groups : undefined;
}
