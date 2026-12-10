import type { I18n } from '../i18n/index.js';
import {
  bucketLabel,
  CARD_HEIGHT,
  CARD_WIDTH,
  escapeXml as escapeHtml,
  ogImagePath,
  type ShareCard,
  sharePath,
} from './card.js';

// Static share pages, rendered at build time. They carry the Open Graph tags that link previews
// read, show the card, and point to the demo. No script runs on them.

export const SHARE_CSS = `:root{color-scheme:light dark;font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans KR","Apple SD Gothic Neo","Malgun Gothic",sans-serif;line-height:1.5}
body{margin:0;background:#10131a;color:#f0efec}
main{max-width:48rem;margin:0 auto;padding:2rem 1rem}
h1{font-size:clamp(2.2rem,8vw,3.5rem);line-height:1.1;margin:.5rem 0}
img{display:block;width:100%;height:auto;border-radius:12px;margin:1.5rem 0}
a{color:#86b6ef;font-weight:600}
.brand{font-weight:700}
.muted{color:#c3c2b7}
`;

export interface SharePage {
  readonly fileName: string;
  readonly html: string;
}

export function renderSharePage(i18n: I18n, card: ShareCard, origin: string): SharePage {
  const { t, locale } = i18n;
  const label = bucketLabel(i18n, card.bucket);
  const headline = t.uniqueness.oneIn(label);
  const os = t.os[card.os];
  const text = t.uniqueness.share.text(label, os);
  const path = sharePath(card, locale);
  const image = `${origin}${ogImagePath(card)}`;
  const title = `${headline} · ${os} — ${t.common.brand}`;
  const csp =
    "default-src 'none'; img-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'";
  const html = `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(text)}">
<meta property="og:type" content="website">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(text)}">
<meta property="og:image" content="${escapeHtml(image)}">
<meta property="og:image:width" content="${CARD_WIDTH}">
<meta property="og:image:height" content="${CARD_HEIGHT}">
<meta property="og:image:alt" content="${escapeHtml(`${headline} · ${os}`)}">
${origin ? `<meta property="og:url" content="${escapeHtml(`${origin}${path}`)}">\n<link rel="canonical" href="${escapeHtml(`${origin}${path}`)}">\n` : ''}<meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/s/share.css">
</head>
<body>
<main>
<p class="brand">${escapeHtml(t.common.brand)}</p>
<h1>${escapeHtml(headline)}</h1>
<p class="muted">${escapeHtml(os)}</p>
<img src="${escapeHtml(ogImagePath(card))}" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" alt="${escapeHtml(`${headline} · ${os}`)}">
<p>${escapeHtml(text)}</p>
<p><a href="/?lang=${locale}">${escapeHtml(t.uniqueness.share.cta)}</a></p>
</main>
</body>
</html>
`;
  return { fileName: `${path.slice(1)}index.html`, html };
}
