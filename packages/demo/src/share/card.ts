import { OS_FAMILIES, type OsFamily, type Uniqueness } from '../data/model.js';
import type { I18n, Locale } from '../i18n/index.js';
import { LOCALES } from '../i18n/index.js';

// The shareable uniqueness card. It carries only the operating system and a rounded "1 in N"
// bucket, never the fingerprint, so a shared link reveals nothing that identifies the visitor.
// Buckets also keep the set of cards finite, which lets the build pre-render every share page.

export const BUCKETS = [
  { key: '1m', floor: 1_000_000 },
  { key: '100k', floor: 100_000 },
  { key: '10k', floor: 10_000 },
  { key: '1k', floor: 1_000 },
  { key: '100', floor: 100 },
  { key: '10', floor: 10 },
  { key: '1', floor: 1 },
] as const;
export type BucketKey = (typeof BUCKETS)[number]['key'];

export const SHARE_OS: readonly OsFamily[] = [...OS_FAMILIES, 'other'];

export interface ShareCard {
  readonly os: OsFamily;
  readonly bucket: BucketKey;
}

export function bucketFor(oneIn: number): (typeof BUCKETS)[number] {
  const bucket = BUCKETS.find((b) => oneIn >= b.floor) ?? BUCKETS[BUCKETS.length - 1];
  if (!bucket) throw new Error('no buckets');
  return bucket;
}

export function bucketFloor(key: BucketKey): number {
  return BUCKETS.find((b) => b.key === key)?.floor ?? 1;
}

export function shareCardFrom(uniqueness: Uniqueness): ShareCard {
  return { os: uniqueness.os, bucket: bucketFor(uniqueness.oneIn).key };
}

/** Every card that can be shared: one per operating system and bucket. */
export function allShareCards(): ShareCard[] {
  return SHARE_OS.flatMap((os) => BUCKETS.map((b) => ({ os, bucket: b.key })));
}

export function cardSlug(card: ShareCard): string {
  return `${card.os}-${card.bucket}`;
}

/** Path of the pre-rendered share page. */
export function sharePath(card: ShareCard, locale: Locale): string {
  return `/s/${locale}/${cardSlug(card)}/`;
}

/** Path of the Open Graph image; the image is language-neutral, so one per card. */
export function ogImagePath(card: ShareCard): string {
  return `/og/${cardSlug(card)}.png`;
}

export function shareUrl(origin: string, card: ShareCard, locale: Locale): string {
  return `${origin.replace(/\/+$/, '')}${sharePath(card, locale)}`;
}

export function parseSharePath(path: string): { locale: Locale; card: ShareCard } | null {
  const match = /^\/s\/([a-z]{2})\/([a-z]+)-([0-9a-z]+)\/?$/.exec(path);
  if (!match) return null;
  const [, locale, os, bucket] = match;
  if (!(LOCALES as readonly string[]).includes(locale ?? '')) return null;
  if (!(SHARE_OS as readonly string[]).includes(os ?? '')) return null;
  if (!BUCKETS.some((b) => b.key === bucket)) return null;
  return { locale: locale as Locale, card: { os: os as OsFamily, bucket: bucket as BucketKey } };
}

/** The bucket's floor for display, for example `10,000+`; the lowest bucket reads `<10`. */
export function bucketLabel({ f }: I18n, key: BucketKey): string {
  const floor = bucketFloor(key);
  return floor === 1 ? '<10' : `${f.number(floor)}+`;
}

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 630;

const FONT =
  "system-ui, -apple-system, 'Segoe UI', 'Noto Sans KR', 'Apple SD Gothic Neo', 'Malgun Gothic', sans-serif";

/**
 * The card as SVG markup, localized. The browser turns it into a PNG for saving and sharing; the
 * build turns the language-neutral variant into the Open Graph images.
 */
export function renderCardSvg(i18n: I18n, card: ShareCard, host = ''): string {
  const { t } = i18n;
  const headline = t.uniqueness.oneIn(bucketLabel(i18n, card.bucket));
  const os = t.os[card.os];
  const dots: string[] = [];
  const columns = 10;
  for (let i = 0; i < 100; i++) {
    const x = 912 + (i % columns) * 24;
    const y = 72 + Math.floor(i / columns) * 24;
    const lit = i === 44;
    dots.push(
      `<circle cx="${x}" cy="${y}" r="${lit ? 9 : 6}" fill="${lit ? '#3987e5' : '#2c3340'}"/>`,
    );
  }
  const lines = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}" role="img" aria-label="${escapeXml(`${headline} · ${os}`)}">`,
    `<rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" fill="#10131a"/>`,
    `<text x="72" y="104" font-family="${FONT}" font-size="34" font-weight="700" fill="#f0efec">${escapeXml(t.common.brand)}</text>`,
    `<text x="72" y="146" font-family="${FONT}" font-size="26" fill="#9aa3b2">${escapeXml(t.intro.title)}</text>`,
    `<text x="72" y="420" font-family="${FONT}" font-size="96" font-weight="700" fill="#ffffff">${escapeXml(headline)}</text>`,
    `<text x="72" y="488" font-family="${FONT}" font-size="40" fill="#c3c2b7">${escapeXml(os)}</text>`,
    ...dots,
    host
      ? `<text x="72" y="566" font-family="${FONT}" font-size="26" fill="#9aa3b2">${escapeXml(host)}</text>`
      : '',
    '</svg>',
  ];
  return lines.filter(Boolean).join('');
}
