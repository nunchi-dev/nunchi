/**
 * X.509 certificates for the TLS tests, made at test time with node:crypto and a few lines of DER:
 * no key material is stored in the repository and no external tool is needed. They are ECDSA P-256
 * certificates with just the fields the tests are about (CA flag, names, validity, the "CA Issuers"
 * URL), and only the tests trust the roots made here.
 */

import {
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  X509Certificate,
} from 'node:crypto';

function length(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
}

const sequence = (...parts: Buffer[]) => tlv(0x30, ...parts);

function oid(dotted: string): Buffer {
  const [first = 0, second = 0, ...rest] = dotted.split('.').map(Number);
  const bytes = [40 * first + second];
  for (const part of rest) {
    const chunk = [part & 0x7f];
    for (let v = part >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}

const text = (tag: number, value: string) => tlv(tag, Buffer.from(value, 'latin1'));
const TRUE = tlv(0x01, Buffer.from([0xff]));
const name = (commonName: string) =>
  sequence(tlv(0x31, sequence(oid('2.5.4.3'), text(0x0c, commonName))));
/** UTCTime, good until 2049. */
const time = (date: Date) =>
  text(0x17, `${date.toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`);
const extension = (id: string, critical: boolean, value: Buffer) =>
  sequence(oid(id), ...(critical ? [TRUE] : []), tlv(0x04, value));
const ECDSA_WITH_SHA256 = sequence(oid('1.2.840.10045.4.3.2'));
const DAY_MS = 24 * 3600 * 1000;

/** Who signs a certificate: the issuer's name and private key. */
export interface Authority {
  name: string;
  key: KeyObject;
}

export interface CertificateSpec {
  subject: string;
  publicKey: KeyObject;
  issuer: Authority;
  ca?: boolean;
  /** subjectAltName DNS names. */
  dns?: readonly string[];
  /** "CA Issuers" URIs of the authority information access extension. */
  caIssuers?: readonly string[];
  notBefore?: Date;
  notAfter?: Date;
}

export function newKey(): { publicKey: KeyObject; privateKey: KeyObject } {
  return generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
}

export function makeCertificate(spec: CertificateSpec): X509Certificate {
  const extensions = [extension('2.5.29.19', true, sequence(...(spec.ca ? [TRUE] : [])))];
  // keyUsage of a CA: keyCertSign and cRLSign.
  if (spec.ca) extensions.push(extension('2.5.29.15', true, tlv(0x03, Buffer.from([1, 0x06]))));
  if (spec.dns?.length) {
    extensions.push(extension('2.5.29.17', false, sequence(...spec.dns.map((d) => text(0x82, d)))));
  }
  if (spec.caIssuers?.length) {
    const descriptions = spec.caIssuers.map((uri) =>
      sequence(oid('1.3.6.1.5.5.7.48.2'), text(0x86, uri)),
    );
    extensions.push(extension('1.3.6.1.5.5.7.1.1', false, sequence(...descriptions)));
  }
  const serial = randomBytes(8);
  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x01;
  const tbs = sequence(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, serial),
    ECDSA_WITH_SHA256,
    name(spec.issuer.name),
    sequence(
      time(spec.notBefore ?? new Date(Date.now() - DAY_MS)),
      time(spec.notAfter ?? new Date(Date.now() + 30 * DAY_MS)),
    ),
    name(spec.subject),
    spec.publicKey.export({ type: 'spki', format: 'der' }),
    tlv(0xa3, sequence(...extensions)),
  );
  const signature = sign('sha256', tbs, spec.issuer.key);
  return new X509Certificate(
    sequence(tbs, ECDSA_WITH_SHA256, tlv(0x03, Buffer.from([0]), signature)),
  );
}

/** A certificate authority: its signing identity and its own certificate. */
export interface TestAuthority extends Authority {
  cert: X509Certificate;
}

/** A CA signed by `issuer`, or a self-signed root without one. */
export function makeAuthority(
  subject: string,
  issuer?: Authority,
  extra: Partial<CertificateSpec> = {},
): TestAuthority {
  const { publicKey, privateKey } = newKey();
  const self = { name: subject, key: privateKey };
  const cert = makeCertificate({ subject, publicKey, issuer: issuer ?? self, ca: true, ...extra });
  return { ...self, cert };
}
