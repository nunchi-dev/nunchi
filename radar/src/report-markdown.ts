/**
 * Markdown rendering of a run report. Wording states what was observed and how it was measured;
 * it never asserts intent or legality.
 */

import type { FactValue, FindingId, Technique } from '@nunchi/extension/core';
import type { Report, ReportFinding, ReportScript, ReportSite } from './report.ts';

export const TECHNIQUE_LABELS: Record<Technique, string> = {
  audio: 'Audio',
  canvas: 'Canvas',
  webgl: 'WebGL / GPU',
  fonts: 'Fonts',
  webrtc: 'WebRTC',
  'local-network': 'Local network',
  'server-side': 'Server-side collection',
};

export const FINDING_TITLES: Record<FindingId, string> = {
  'audio.hidden-context': 'Silent AudioContext connected to the output',
  'audio.oscillator-readback': 'Oscillator analysed and read back',
  'audio.offline-render': 'Offline audio rendering read back',
  'canvas.readback': 'Canvas pixels read back',
  'webgl.parameters': 'GPU parameters read',
  'webgl.readback': 'WebGL pixels read back',
  'fonts.probing': 'Font availability probed',
  'webrtc.ice-probe': 'ICE candidates gathered without media',
  'local-network.request': 'Requests to local-network addresses',
  'server-side.upload': 'Data sent after fingerprinting calls',
};

/** APIs listed with their calls beyond the observer's limits, per site. */
const MAX_SUPPRESSED_SHOWN = 5;

const SERVING_LABELS: Record<ReportScript['serving'], string> = {
  inline: 'inline',
  'first-party': 'same host',
  'first-party-subdomain': 'same site',
  'cname-cloaked': 'same site, CNAME to another site',
  'third-party': 'third party',
  'third-party-frame': 'inline in a third-party frame',
  'third-party-page': "inline in another site's page (a popup, or a page the visit passed through)",
  'unknown-document': 'inline in a frame or page whose site Radar cannot tell',
};

/**
 * A script file that ran in a document of another site, or in one Radar cannot place, takes that
 * document's serving; it was not inline there (review finding radar-r4-5).
 */
const LOADED_LABELS: Partial<Record<ReportScript['serving'], string>> = {
  'third-party-frame': 'loaded in a third-party frame',
  'third-party-page': "loaded in another site's page (a popup, or a page the visit passed through)",
  'unknown-document': 'loaded in a frame or page whose site Radar cannot tell',
};

function servingLabel(script: ReportScript): string {
  return (!script.inline && LOADED_LABELS[script.serving]) || SERVING_LABELS[script.serving];
}

export function renderMarkdown(report: Report): string {
  const { run, summary } = report;
  const pages = run.options.pages ?? 1;
  const out: string[] = [];
  const percent = (n: number) =>
    summary.completed === 0 ? '–' : `${((n / summary.completed) * 100).toFixed(1)}%`;

  // A rebuilt report has the findings of the detectors that rebuilt it (review finding radar-r5-5).
  const crawledWith =
    run.detectorVersion === report.detectorVersion
      ? ''
      : ` (crawled with detectors ${run.detectorVersion})`;
  out.push('# Nunchi Radar report', '');
  out.push(
    `Run of ${run.startedAt}${run.finishedAt ? ` to ${run.finishedAt}` : ''}: Radar ${run.radarVersion}, detectors ${report.detectorVersion}${crawledWith}, Chromium ${run.browser.version}, observer \`${run.observerSha256.slice(0, 12)}\`.`,
    `Site list: ${run.list.id ?? run.list.path ?? 'unspecified'}${run.list.sha256 ? ` (\`${run.list.sha256.slice(0, 12)}\`)` : ''}, ${run.targets} targets.`,
    '',
  );

  out.push('## How to read this report', '');
  out.push(
    `- A finding records API calls that page scripts made during one automated visit of ${pages > 1 ? `the home page, or of one of up to ${pages - 1} pages of the same site it links to (listed as "page 2" and on)` : 'the home page'}, together with the script that made them. It describes observed behaviour. It does not establish the purpose of the calls and is not a legal assessment.`,
    '- Sites can behave differently for automated browsers, for other pages, regions and consent choices, and over time. A site without findings may still fingerprint elsewhere.',
    '- The detectors look at all the calls of a page together to tell whether it is fingerprinted. The site, a vendor or a script is named only when its own calls among those give the same finding; the others are counted as not attributed.',
    '- A vendor name means that a script matched a published URL pattern, a configured code signature, or the bytes of a script that did. The rules used are stored in the run directory.',
    '- Block-list facts compare script URLs (and, for code inline in a third-party frame, the frame URL) with the lists supplied to this run, and nothing else.',
    "- Inline code counts as the site's own only in documents of the site: the visited page, the pages its redirects and navigations led to on the same site, and same-site frames. Code inline in a frame from another site, including the srcdoc, about:blank, data: and blob: documents such a frame contains, is that site's unless a page further up, of another site, could have put it there; code in a document Radar cannot attribute is not counted as the site's own.",
    '- Visit status: `ok`; `http-error` (loaded, with an HTTP error status); `timeout`; `error`; `skipped-robots` (robots.txt disallows the site, a redirect hop or a page the visit reached; in the last case the evidence was discarded); `robots-unreachable` (robots.txt could not be fetched, which disallows crawling); `robots-tls-error` (the same, because the certificate of the robots.txt host did not verify; a server that leaves out an intermediate certificate is not one of these, Radar fetches the intermediate as browsers do); `blocked-by-policy` (the site, a redirect hop or robots.txt led to a local address)' +
      (pages > 1
        ? '; `left-site` (a linked page redirected to another site: it was not visited, or its evidence was discarded; a redirect of a linked page to another site counts here even when it leads to a local address).'
        : '.'),
    '',
  );

  out.push('## Summary', '');
  out.push(
    '| Sites | Visited | With fingerprinting | Fingerprinting served from the site itself |',
    '| ----- | ------- | ------------------- | ------------------------------------------ |',
    `| ${summary.sites} | ${summary.completed} | ${summary.sitesWithFingerprinting} (${percent(summary.sitesWithFingerprinting)}) | ${summary.firstPartyFingerprintingSites} (${percent(summary.firstPartyFingerprintingSites)}) |`,
    '',
  );
  const statuses = Object.entries(summary.statuses)
    .map(([status, count]) => `${status} ${count}`)
    .join(', ');
  out.push(
    `Visit status${summary.linkedPages ? ' of the home pages' : ''}: ${statuses || 'none'}.`,
    '',
  );
  if (summary.linkedPages) {
    out.push(
      `Radar also visited ${summary.linkedPages.visits} linked page(s) of these sites, ${summary.linkedPages.completed} of which loaded. A site counts as fingerprinting, and for a technique or a vendor, when any of its visited pages does.`,
      '',
    );
  }
  if (summary.sitesWithDroppedEvents > 0) {
    out.push(
      `On ${summary.sitesWithDroppedEvents} site(s) some API calls were seen but not recorded (marked "events lost" below): what they were is not known, so a site without findings among these may have had some.`,
      '',
    );
  }
  if (summary.sitesWithWorkers > 0) {
    out.push(
      `On ${summary.sitesWithWorkers} site(s) pages started workers or worklets (marked "workers" below). Radar does not observe their code, so what it did is not known.`,
      '',
    );
  }
  if (summary.reportErrors > 0) {
    out.push(
      `The evidence of ${summary.reportErrors} site(s) could not be analysed; they are listed below and not counted as visited.`,
      '',
    );
  }
  if (report.unreadable && report.unreadable.length > 0) {
    out.push(
      `Visit records that could not be read: ${report.unreadable.map((u) => `\`${tick(u.dir)}\` (${cell(u.error)})`).join(', ')}.`,
      '',
    );
  }

  out.push('### Techniques', '');
  out.push(
    '| Technique | Sites | Share of visited sites |',
    '| --------- | ----- | ---------------------- |',
  );
  for (const [technique, count] of Object.entries(summary.techniques) as [Technique, number][]) {
    out.push(`| ${TECHNIQUE_LABELS[technique]} | ${count} | ${percent(count)} |`);
  }
  out.push('');

  out.push('### Script vendors', '');
  if (summary.vendors.length === 0) {
    out.push('No fingerprinting script matched a vendor rule.', '');
  } else {
    out.push(
      '| Vendor | Sites | Served from the site itself | Site-served copy not on the block lists that list the vendor host |',
      '| ------ | ----- | --------------------------- | ------------------------------------------------------------------ |',
    );
    for (const vendor of summary.vendors) {
      out.push(
        `| ${cell(vendor.name)} | ${vendor.sites} | ${vendor.firstPartySites} | ${report.blocklists.length === 0 ? 'not evaluated' : vendor.avoidsListByFirstPartySites} |`,
      );
    }
    out.push('');
  }

  out.push('## Sites', '');
  out.push(
    '| Rank | Site | Status | Techniques | Vendors | Served from the site itself |',
    '| ---- | ---- | ------ | ---------- | ------- | --------------------------- |',
  );
  for (const site of report.sites) {
    out.push(
      `| ${site.rank} | ${siteName(site)} | ${site.status}${site.httpStatus ? ` (${site.httpStatus})` : ''}${site.reportError !== undefined ? ', not analysed' : ''}${site.droppedEvents > 0 ? `, ${site.droppedEvents} events lost` : ''}${site.startedWorkers > 0 ? `, ${site.startedWorkers} worker${site.startedWorkers === 1 ? '' : 's'}` : ''} | ${site.techniques.map((t) => TECHNIQUE_LABELS[t]).join(', ') || '–'} | ${site.vendors.map((v) => cell(v.name)).join(', ') || '–'} | ${site.firstPartyFingerprinting ? 'yes' : 'no'} |`,
    );
  }
  out.push('');

  const notVisited = report.sites.filter(
    (s) => (s.status !== 'ok' && s.status !== 'http-error') || s.reportError !== undefined,
  );
  if (notVisited.length > 0) {
    out.push('## Sites not visited or with an incomplete visit', '');
    for (const site of notVisited) {
      const why = [
        site.status !== 'ok' && site.status !== 'http-error' ? explainStatus(site) : '',
        site.reportError !== undefined
          ? `its evidence could not be analysed (${site.reportError})`
          : '',
      ].filter((part) => part !== '');
      out.push(`- ${site.rank}. ${siteName(site)}: ${site.status}, ${cell(why.join('; '))}`);
    }
    out.push('');
  }

  out.push('## Findings by site', '');
  const withFindings = report.sites.filter(
    (s) => s.findings.length > 0 || Object.keys(s.suppressedCalls).length > 0,
  );
  if (withFindings.length === 0) out.push('No findings.', '');
  for (const site of withFindings) out.push(...renderSite(site), '');

  out.push('## Method', '');
  out.push(
    `- Each site's home page was loaded in a fresh Chromium context (${run.userAgent}), scrolled to the bottom and observed for ${run.options.settleMs} ms more; the navigation timeout was ${run.options.timeoutMs} ms.`,
    ...(pages > 1
      ? [
          `- After it, up to ${pages - 1} pages of the same site that the home page links to, in the order the home page lists them, were visited the same way${run.options.linkPauseMs ? `, ${run.options.linkPauseMs} ms apart` : ''}, each in a fresh context with its own robots.txt check (only http(s) page URLs of the site the home page ended on; no files such as PDFs or images).`,
          '- Links were not followed from a page that asks robots not to follow them (a `nofollow` or `none` robots meta tag or `X-Robots-Tag` header); links marked `nofollow`, `ugc` or `sponsored`, and links whose path or query names an account or shopping action (log in or out, sign up, password, delete, unsubscribe, cart, checkout), were skipped. A linked page that redirected to another site was discarded, and its navigations to other sites by script were stopped.',
        ]
      : []),
    '- The observer is the one in the Nunchi browser extension. It wraps canvas, WebGL, Web Audio, font, WebRTC and network APIs in every frame and records each call with the calling script; it does not change what the APIs return.',
    ...methodSafety(report),
    ...report.blocklists.map(
      (b) =>
        `- Block list \`${tick(b.file)}\`: ${b.rules} network rules evaluated, ${b.ignored} ignored (options Radar does not model, rules that modify rather than block requests, rules for element hiding only, and hosts-file lines).`,
    ),
    '- Evidence per site: `site.json` (visit record), `events.jsonl` (API calls; finding line numbers refer to it), `scripts.json` (script and document hashes, bodies under `blobs/`), `network.har`. This report is recomputed from them with `radar report <run directory>`.',
    "- A page written against Radar can hide from it: that a page was not seen to fingerprint says nothing about such a page. Radar must not name someone else for what such a page does, so where a page could have put code into another site's frame, the code is reported as in a document whose site Radar cannot tell, and neither the site nor a vendor is named for it.",
    `- Known limits: ${pages > 1 ? `the home page and at most ${pages - 1} linked page(s) per site, one visit each` : 'one visit per site, home page only'}, no consent interaction, no logged-in state, workers are not observed.`,
    '',
  );
  return `${out.join('\n')}\n`;
}

/** How the run handled robots.txt, the network and the sandbox, as its run.json records it. */
function methodSafety(report: Report): string[] {
  const { options } = report.run;
  if (options.sandbox === undefined) {
    // Runs made before the filtering proxy and the sandbox record neither.
    return [
      `- robots.txt was ${options.respectRobots ? 'checked for the home page only' : 'not consulted'}. Requests whose URL named a local address were blocked in the browser; redirects and names resolving to local addresses were not checked, WebRTC could not send UDP, and Chromium ran without its sandbox (Radar before its first review).`,
    ];
  }
  return [
    `- robots.txt was ${options.respectRobots ? 'honoured for every top-level page: the home page, each redirect hop and any later navigation' : 'not consulted'}.`,
    `- All browser traffic went through a filtering proxy that connected only to public addresses (and, for a local target, to that target's own host and port); requests to other addresses were refused and logged, and WebRTC could not send UDP. Chromium ran ${options.sandbox ? 'with' : 'without'} its sandbox.`,
  ];
}

/** The site, and for a linked page its number and URL. */
function siteName(site: ReportSite): string {
  return site.page === undefined
    ? cell(site.domain)
    : `${cell(site.domain)}, page ${site.page} (${cell(site.url)})`;
}

function renderSite(site: ReportSite): string[] {
  const lines = [`### ${site.rank}. ${siteName(site)}`, ''];
  for (const finding of site.findings) {
    lines.push(
      `- **${FINDING_TITLES[finding.id]}** (${TECHNIQUE_LABELS[finding.technique]}, ${finding.confidence} confidence; events.jsonl lines ${formatLines(finding.eventLines)})`,
    );
    const facts = Object.entries(finding.facts)
      .filter(([, value]) => !(Array.isArray(value) && value.length === 0))
      .map(([key, value]) => `${key}: ${formatFact(key, value)}`);
    if (facts.length > 0) lines.push(`  - ${facts.join('; ')}`);
    for (const script of finding.scripts) lines.push(`  - ${formatScript(script, finding)}`);
    if (finding.notAttributed !== undefined) {
      lines.push(`  - ${finding.notAttributed} call(s) not attributed`);
    }
  }
  const suppressed = Object.entries(site.suppressedCalls).sort(([, x], [, y]) => y - x);
  if (suppressed.length > 0) {
    const total = suppressed.reduce((n, [, calls]) => n + calls, 0);
    const shown = suppressed.slice(0, MAX_SUPPRESSED_SHOWN);
    const which = shown.map(([api, calls]) => `\`${tick(api)}\` ${calls}`).join(', ');
    const more = suppressed.length > shown.length ? ', …' : '';
    lines.push(
      `- ${total} call(s) beyond the observer's limits were counted but not recorded, so not attributed: ${which}${more}`,
    );
  }
  return lines;
}

function formatScript(script: ReportScript, finding: ReportFinding): string {
  const position = script.line !== undefined ? `:${script.line}:${script.col ?? 0}` : '';
  const parts = [`\`${tick(script.url)}${position}\``, servingLabel(script)];
  if (script.documentUrl && script.documentUrl !== script.url) {
    parts.push(`attributed to \`${tick(script.documentUrl)}\``);
  }
  if (script.cname) parts.push(`CNAME ${script.cname.map(cell).join(' → ')}`);
  if (script.cnameUnknown) parts.push('CNAME not known (the lookup ran out of time)');
  if (script.sha256) parts.push(`sha256 \`${script.sha256.slice(0, 16)}\``);
  if (script.vendor) parts.push(`${script.vendor.name} (${script.vendor.matchedBy})`);
  if (script.confidence !== finding.confidence) {
    parts.push(`${script.confidence} confidence from its own calls`);
  }
  if (script.blocklist) parts.push(formatBlocklist(script));
  return parts.join(', ');
}

function formatBlocklist(script: ReportScript): string {
  const b = script.blocklist;
  if (!b) return '';
  // The block lists are checked for the frame's URL when the code ran in a third-party frame.
  const what =
    script.serving === 'third-party-frame'
      ? `frame URL${script.documentUrl ? ` \`${tick(script.documentUrl)}\`` : ''}`
      : 'URL';
  if (b.servedUrlListed === null) {
    const why =
      script.serving === 'third-party-page'
        ? 'a top-level page, not checked against the block lists'
        : script.serving === 'unknown-document'
          ? 'not checked against the block lists'
          : 'no URL of its own for the block lists';
    return b.vendorHostListed ? `${why}, which list the vendor's own copy` : why;
  }
  if (b.servedUrlListed) return `${what} matches block-list rule \`${tick(b.rule ?? '')}\``;
  return b.vendorHostListed
    ? `${what} not on the block lists, which list the vendor's own copy`
    : `${what} not on the block lists`;
}

function explainStatus(site: ReportSite): string {
  const robots = site.robots;
  const page = robots.url ?? site.url;
  switch (site.status) {
    case 'skipped-robots':
      return site.discarded
        ? `robots.txt disallows ${page}, which the visit reached; its evidence was discarded`
        : `robots.txt disallows ${page}`;
    case 'robots-unreachable':
      return `robots.txt for ${page} could not be fetched (${robots.status !== undefined ? `HTTP ${robots.status}` : (robots.error ?? 'network error')})${site.discarded ? '; the evidence of the visit was discarded' : ''}`;
    case 'robots-tls-error':
      return `robots.txt for ${page} could not be fetched: ${robots.error ?? 'the certificate did not verify'}${site.discarded ? '; the evidence of the visit was discarded' : ''}`;
    case 'blocked-by-policy':
      return site.error ?? robots.error ?? 'a local address';
    case 'left-site':
      return `${site.error ?? 'the page led to another site'}; ${site.discarded ? 'its evidence was discarded' : 'the page was not visited'}`;
    default:
      return site.error ?? '';
  }
}

function formatFact(key: string, value: FactValue): string {
  if (Array.isArray(value)) return value.map(cell).join(key === 'chain' ? ' → ' : ', ');
  return cell(String(value));
}

function formatLines(lines: readonly number[]): string {
  return lines.length > 8 ? `${lines.slice(0, 8).join(', ')}, …` : lines.join(', ');
}

/**
 * Text on one line. A page chooses much of what is printed here, and a line ending of any kind (a
 * lone CR is one in Markdown) would end the list item or the table row it is in, and let the rest
 * pass for the report's own words (review finding radar-r8-2).
 */
function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ');
}

/** Text outside code spans, with everything escaped that Markdown or HTML would act on. */
function cell(text: string): string {
  return oneLine(text).replace(/[\\`*[\]<>|]/g, '\\$&');
}

/** Text for a code span. */
function tick(text: string): string {
  return oneLine(text).replace(/`/g, "'");
}
