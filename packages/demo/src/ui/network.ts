import type { NetworkLayer } from '../data/model.js';
import type { I18n } from '../i18n/index.js';
import { facts, mono, observedCard, pending, section, yesNo } from './components.js';
import { h } from './dom.js';

const H2_SETTINGS: Readonly<Record<string, string>> = {
  '1': 'HEADER_TABLE_SIZE',
  '2': 'ENABLE_PUSH',
  '3': 'MAX_CONCURRENT_STREAMS',
  '4': 'INITIAL_WINDOW_SIZE',
  '5': 'MAX_FRAME_SIZE',
  '6': 'MAX_HEADER_LIST_SIZE',
  '8': 'ENABLE_CONNECT_PROTOCOL',
  '9': 'NO_RFC7540_PRIORITIES',
};

const PSEUDO_HEADERS: Readonly<Record<string, string>> = {
  m: ':method',
  a: ':authority',
  s: ':scheme',
  p: ':path',
};

export interface AkamaiParts {
  readonly settings: readonly (readonly [string, string])[];
  readonly windowUpdate: string;
  readonly priority: string;
  readonly headerOrder: readonly string[];
}

/** Splits an Akamai HTTP/2 fingerprint (SETTINGS|WINDOW_UPDATE|PRIORITY|pseudo-headers). */
export function parseAkamai(fingerprint: string): AkamaiParts | null {
  const parts = fingerprint.split('|');
  if (parts.length !== 4) return null;
  const [settings = '', windowUpdate = '', priority = '', order = ''] = parts;
  return {
    settings: settings
      .split(';')
      .filter(Boolean)
      .map((pair) => {
        const [id = '', value = ''] = pair.split(':');
        return [H2_SETTINGS[id] ?? `0x${Number(id).toString(16)}`, value] as const;
      }),
    windowUpdate,
    priority,
    headerOrder: order
      .split(',')
      .filter(Boolean)
      .map((key) => PSEUDO_HEADERS[key] ?? key),
  };
}

export function networkSection(
  i18n: I18n,
  layer: NetworkLayer | null,
  note: string | null = null,
): HTMLElement {
  const { t, f } = i18n;
  const n = t.network;
  const body = layer
    ? h(
        'div',
        { class: 'cards' },
        observedCard(
          i18n,
          n.ip.title,
          layer.ip,
          (ip) =>
            facts([
              [n.ip.address, mono(ip.address)],
              [
                n.ip.provider,
                ip.asOrg
                  ? `${ip.asOrg}${ip.asn === null ? '' : ` (AS${ip.asn})`}`
                  : t.common.unknown,
              ],
              [n.ip.country, ip.country ? f.region(ip.country) : t.common.unknown],
              [n.ip.connection, n.connection[ip.connection]],
            ]),
          n.ip.reveals,
        ),
        observedCard(
          i18n,
          n.tls.title,
          layer.tls,
          (tls) => [
            h('p', { class: 'headline-value' }, mono(tls.ja4)),
            facts([
              [n.tls.family, tls.family ?? t.common.unknown],
              [n.tls.version, tls.version],
              [
                n.tls.offered,
                n.tls.offeredValue(f.number(tls.cipherSuites), f.number(tls.extensions)),
              ],
              [n.tls.alpn, tls.alpn.join(', ') || t.common.none],
              [n.tls.postQuantum, yesNo(i18n, tls.postQuantum)],
            ]),
          ],
          n.tls.reveals,
        ),
        observedCard(
          i18n,
          n.http2.title,
          layer.http2,
          (h2) => {
            const parts = parseAkamai(h2.akamai);
            return [
              h('p', { class: 'headline-value' }, mono(h2.akamai)),
              facts([
                [n.http2.family, h2.family ?? t.common.unknown],
                parts && [
                  n.http2.settings,
                  h(
                    'ul',
                    { class: 'plain-list' },
                    parts.settings.map(([name, value]) => h('li', null, mono(`${name} ${value}`))),
                  ),
                ],
                parts && [n.http2.windowUpdate, mono(parts.windowUpdate)],
                parts && [n.http2.headerOrder, mono(parts.headerOrder.join(' '))],
              ]),
            ];
          },
          n.http2.reveals,
        ),
        observedCard(
          i18n,
          n.tcp.title,
          layer.tcp,
          (tcp) => [
            h(
              'p',
              { class: 'headline-value' },
              tcp.osGuess === 'unknown' ? t.common.unknown : t.os[tcp.osGuess],
            ),
            facts([
              tcp.ja4t ? ['JA4T', mono(tcp.ja4t)] : null,
              [
                n.tcp.ttl,
                n.tcp.ttlValue(
                  f.number(tcp.initialTtl),
                  f.number(tcp.ttl),
                  f.number(tcp.initialTtl - tcp.ttl),
                ),
              ],
              [n.tcp.mss, f.number(tcp.mss)],
              [n.tcp.window, f.number(tcp.windowSize)],
              tcp.p0f ? [n.tcp.p0f, mono(tcp.p0f)] : null,
            ]),
          ],
          n.tcp.reveals,
        ),
        observedCard(
          i18n,
          n.dns.title,
          layer.dns,
          (dns) =>
            facts([
              [n.dns.resolver, mono(dns.resolver)],
              [n.dns.operator, dns.operator ?? dns.asOrg ?? n.dns.operatorIsp],
              [n.dns.country, dns.country ? f.region(dns.country) : t.common.unknown],
              [n.dns.ecs, dns.ecsSubnet ? mono(dns.ecsSubnet) : t.common.no],
              [n.dns.dnssec, yesNo(i18n, dns.dnssecValidating)],
            ]),
          n.dns.reveals,
        ),
        observedCard(
          i18n,
          n.webrtc.title,
          layer.webrtc,
          (rtc) =>
            facts([
              [
                n.webrtc.publicIp,
                rtc.publicIp
                  ? [
                      mono(rtc.publicIp),
                      rtc.matchesHttpIp === null
                        ? null
                        : h(
                            'span',
                            { class: 'aside' },
                            ` · ${rtc.matchesHttpIp ? n.webrtc.matches : n.webrtc.differs}`,
                          ),
                    ]
                  : n.webrtc.publicIpNone,
              ],
              [n.webrtc.local, n.webrtc.localValue[rtc.localCandidates]],
            ]),
          n.webrtc.reveals,
        ),
      )
    : pending(i18n, note);
  return section(
    { id: 'network', title: n.title, lede: n.lede, busy: !layer && note === null },
    body,
    layer ? ipCredits(i18n, layer) : null,
  );
}

/** The credits that IP data sources require (DB-IP Lite: CC BY 4.0), as the server names them. */
function ipCredits(i18n: I18n, layer: NetworkLayer): HTMLElement | null {
  const credits = layer.ip.status === 'ok' ? (layer.ip.value.attribution ?? []) : [];
  if (credits.length === 0) return null;
  return h(
    'p',
    { class: 'muted ip-credits' },
    `${i18n.t.network.ip.dataBy} `,
    credits.map((credit, i) => [
      i > 0 ? ', ' : '',
      credit.url && /^https:\/\//.test(credit.url)
        ? h('a', { href: credit.url, rel: 'noopener noreferrer', lang: 'en' }, credit.text)
        : h('span', { lang: 'en' }, credit.text),
      credit.license ? ` (${credit.license})` : '',
    ]),
  );
}
