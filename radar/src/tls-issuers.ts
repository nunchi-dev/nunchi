/**
 * Completes a certificate chain that a server sent without its intermediate certificates (review
 * finding radar-r2-4). Node's TLS does not fetch a missing intermediate. Browsers do, from the "CA
 * Issuers" URL in the certificate (AIA, RFC 5280 section 4.2.2.1), so without this Radar could not
 * read robots.txt of a site that its own browser loads without trouble.
 *
 * Nothing here decides trust. A fetched certificate is used only if it is a CA certificate inside
 * its validity period whose key signed the certificate below it, and only if the chain built this
 * way ends at a root that is already trusted; a root that arrives over the network is never
 * accepted. The request is then made again with Node's normal verification, which gets the fetched
 * intermediates next to the trusted roots (Node does not treat an intermediate in that list as a
 * trust anchor).
 */

import { X509Certificate } from 'node:crypto';
import tls, { type DetailedPeerCertificate } from 'node:tls';

/** Verification errors that mean an issuer certificate is missing, which a fetch may repair. */
const MISSING_ISSUER = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
]);

/** The other certificate verification errors of Node's TLS. */
const VERIFICATION = new Set([
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'CERT_REVOKED',
  'CERT_CHAIN_TOO_LONG',
  'CERT_SIGNATURE_FAILURE',
  'INVALID_CA',
  'INVALID_PURPOSE',
  'PATH_LENGTH_EXCEEDED',
  'HOSTNAME_MISMATCH',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_CERT_ALTNAME_FORMAT',
  'UNABLE_TO_GET_CRL',
  'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
  'UNABLE_TO_DECRYPT_CRL_SIGNATURE',
  'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY',
  'CRL_SIGNATURE_FAILURE',
  'CRL_NOT_YET_VALID',
  'CRL_HAS_EXPIRED',
  'ERROR_IN_CERT_NOT_BEFORE_FIELD',
  'ERROR_IN_CERT_NOT_AFTER_FIELD',
  'ERROR_IN_CRL_LAST_UPDATE_FIELD',
  'ERROR_IN_CRL_NEXT_UPDATE_FIELD',
  'UNSPECIFIED',
]);

/** At most this many issuer certificates are fetched for one chain. */
export const MAX_ISSUER_FETCHES = 3;
/** At most this many "CA Issuers" URLs of one certificate are tried. */
const MAX_ISSUER_URLS = 2;
const MAX_CHAIN_LENGTH = 8;
const MAX_CERTIFICATES_PER_RESPONSE = 8;
const MAX_KNOWN_ISSUERS = 64;

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : '';
}

export function isMissingIssuer(error: unknown): boolean {
  return MISSING_ISSUER.has(codeOf(error));
}

/** Whether a request failed because the server's certificate did not verify. */
export function isCertificateError(error: unknown): error is Error & { code: string } {
  const code = codeOf(error);
  return MISSING_ISSUER.has(code) || VERIFICATION.has(code);
}

let nodeRoots: readonly string[] | undefined;

/**
 * The roots Node trusts by default: its bundled ones, those of NODE_EXTRA_CA_CERTS and, with
 * --use-system-ca, the system's.
 */
export function defaultRoots(): readonly string[] {
  nodeRoots ??=
    typeof tls.getCACertificates === 'function'
      ? tls.getCACertificates('default')
      : tls.rootCertificates;
  return nodeRoots;
}

const parsedRoots = new WeakMap<readonly string[], X509Certificate[]>();

function rootCertificates(roots: readonly string[]): X509Certificate[] {
  let parsed = parsedRoots.get(roots);
  if (!parsed) {
    parsed = [];
    for (const pem of roots) {
      try {
        parsed.push(new X509Certificate(pem));
      } catch {
        // A root that cannot be parsed vouches for nothing.
      }
    }
    parsedRoots.set(roots, parsed);
  }
  return parsed;
}

/** The certificates a server sent, leaf first, from `socket.getPeerCertificate(true)`. */
export function sentChain(peer: DetailedPeerCertificate | undefined): X509Certificate[] {
  const chain: X509Certificate[] = [];
  const seen = new Set<string>();
  let cert: DetailedPeerCertificate | undefined = peer;
  while (cert?.raw && !seen.has(cert.fingerprint256) && chain.length < MAX_CHAIN_LENGTH) {
    seen.add(cert.fingerprint256);
    chain.push(new X509Certificate(cert.raw));
    cert = cert.issuerCertificate as DetailedPeerCertificate | undefined;
  }
  return chain;
}

/** The http URLs a certificate names for the certificate of its issuer ("CA Issuers" in AIA). */
export function caIssuerUrls(cert: X509Certificate): string[] {
  const urls: string[] = [];
  for (const line of (cert.infoAccess ?? '').split('\n')) {
    const match = /^CA Issuers - URI:(.+)$/.exec(line.trim());
    let value = match?.[1];
    if (!value) continue;
    try {
      // Node writes a value with unusual characters as a JSON string.
      if (value.startsWith('"')) value = String(JSON.parse(value));
      const url = new URL(value);
      // Over https the fetch would need the kind of verification that is failing; other schemes
      // (ldap, file) are never fetched.
      if (url.protocol === 'http:' && !url.username && !url.password) urls.push(url.href);
    } catch {
      // Not a URL.
    }
  }
  return urls;
}

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/** The certificates in a response to a "CA Issuers" request: one in DER, or one or more in PEM. */
export function parseCertificates(body: Buffer): X509Certificate[] {
  const blocks: (string | Buffer)[] = body.toString('latin1').match(PEM_BLOCK) ?? [body];
  const certificates: X509Certificate[] = [];
  for (const block of blocks.slice(0, MAX_CERTIFICATES_PER_RESPONSE)) {
    try {
      certificates.push(new X509Certificate(block));
    } catch {
      // Not a certificate (a PKCS #7 bundle, an error page).
    }
  }
  return certificates;
}

function issued(issuer: X509Certificate, subject: X509Certificate): boolean {
  try {
    return subject.checkIssued(issuer) && subject.verify(issuer.publicKey);
  } catch {
    return false;
  }
}

function inValidity(cert: X509Certificate, now: Date): boolean {
  return cert.validFromDate <= now && now <= cert.validToDate;
}

function label(cert: X509Certificate): string {
  return /(?:^|\n)CN=(.+)/.exec(cert.subject)?.[1] ?? cert.subject.replace(/\n/g, ', ');
}

/** Issuer certificates that were fetched and found good, by URL: many sites share few CAs. */
const knownIssuers = new Map<string, X509Certificate>();

function remember(url: string, issuer: X509Certificate): void {
  if (knownIssuers.size >= MAX_KNOWN_ISSUERS) {
    const oldest = knownIssuers.keys().next();
    if (!oldest.done) knownIssuers.delete(oldest.value);
  }
  knownIssuers.set(url, issuer);
}

/** Why `candidate` cannot stand in as the missing issuer of `cert`; undefined when it can. */
function unusable(
  candidate: X509Certificate,
  cert: X509Certificate,
  now: Date,
): string | undefined {
  if (!issued(candidate, cert)) return `did not issue ${label(cert)}`;
  if (!candidate.ca) return 'is not a CA certificate';
  if (!inValidity(candidate, now)) return 'is outside its validity period';
  if (issued(candidate, candidate)) return 'is a root that is not trusted';
  return undefined;
}

async function fetchIssuer(
  cert: X509Certificate,
  fetch: (url: string) => Promise<Buffer>,
  now: Date,
): Promise<X509Certificate> {
  const urls = caIssuerUrls(cert).slice(0, MAX_ISSUER_URLS);
  if (urls.length === 0) {
    throw new Error(`the certificate of ${label(cert)} names no http URL for its issuer`);
  }
  let reason = '';
  for (const url of urls) {
    const known = knownIssuers.get(url);
    if (known && !unusable(known, cert, now)) return known;
    let candidates: X509Certificate[];
    try {
      candidates = parseCertificates(await fetch(url));
    } catch (error) {
      reason = `${url}: ${(error as Error).message}`;
      continue;
    }
    if (candidates.length === 0) reason = `${url}: not a certificate in DER or PEM`;
    for (const candidate of candidates) {
      const problem = unusable(candidate, cert, now);
      if (!problem) {
        remember(url, candidate);
        return candidate;
      }
      reason = `${url}: the certificate there ${problem}`;
    }
  }
  throw new Error(`the issuer certificate could not be fetched (${reason})`);
}

export interface IssuerSearch {
  /** The certificates the server sent, leaf first. */
  chain: readonly X509Certificate[];
  /** The trusted roots, in PEM. */
  roots: readonly string[];
  /** Fetches the body of a "CA Issuers" URL (always http) under the network policy. */
  fetch: (url: string) => Promise<Buffer>;
  now?: Date;
}

/**
 * The intermediate certificates missing between the chain a server sent and a trusted root, in
 * PEM, nearest to the leaf first. Throws, saying why, when the chain cannot be completed.
 */
export async function findMissingIssuers(search: IssuerSearch): Promise<string[]> {
  const now = search.now ?? new Date();
  const roots = rootCertificates(search.roots);
  const [leaf, ...sent] = search.chain;
  if (!leaf) throw new Error('the server sent no certificate');
  const fetched: X509Certificate[] = [];
  const walked = new Set<string>();
  let current = leaf;
  for (;;) {
    walked.add(current.fingerprint256);
    const top = current;
    if (roots.some((root) => inValidity(root, now) && issued(root, top))) break;
    if (issued(top, top)) throw new Error('the chain ends at a root that is not trusted');
    if (walked.size >= MAX_CHAIN_LENGTH) throw new Error('the certificate chain is too long');
    const next = sent.find((cert) => !walked.has(cert.fingerprint256) && issued(cert, top));
    if (next) {
      current = next;
      continue;
    }
    if (fetched.length >= MAX_ISSUER_FETCHES) {
      throw new Error(`more than ${MAX_ISSUER_FETCHES} issuer certificates are missing`);
    }
    current = await fetchIssuer(top, search.fetch, now);
    if (walked.has(current.fingerprint256)) throw new Error('the certificate chain loops');
    fetched.push(current);
  }
  if (fetched.length === 0) throw new Error('no issuer is missing from the chain the server sent');
  return fetched.map((cert) => cert.toString());
}
