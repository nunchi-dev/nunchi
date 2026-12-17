/**
 * Toolbar popup: the findings for the active tab with their evidence. Every page-derived string
 * (URLs, font names, stack frames) is inserted as text, never as HTML.
 */

import type { Finding } from '../../core/findings.ts';
import { inheritsOrigin, ownScript } from '../../core/site.ts';
import { ext } from '../api.ts';
import { describeFinding } from '../describe.ts';
import { localizeDocument, t } from '../i18n.ts';
import type { PageView } from '../messages.ts';

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: { className?: string; text?: string; title?: string } = {},
  ...children: (Node | undefined)[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (options.className) element.className = options.className;
  if (options.text !== undefined) element.textContent = options.text;
  if (options.title !== undefined) element.title = options.title;
  for (const child of children) if (child) element.append(child);
  return element;
}

function setStatus(key: string): void {
  const status = document.getElementById('status');
  if (status) {
    status.textContent = t(key);
    status.hidden = false;
  }
}

function renderFinding(finding: Finding, view: PageView): HTMLElement {
  const text = describeFinding(finding, t);
  const card = el('article', { className: `finding severity-${finding.severity}` });
  card.append(
    el(
      'header',
      {},
      el('h2', { text: text.title }),
      el('span', { className: 'pill', text: text.severity, title: text.confidence }),
    ),
    el('p', { className: 'technique', text: text.technique }),
    el('p', { className: 'summary', text: text.summary }),
  );
  const facts = el('dl', { className: 'facts' });
  for (const row of text.facts)
    facts.append(el('dt', { text: row.label }), el('dd', { text: row.value }));
  card.append(facts);

  if (finding.scripts.length > 0) {
    const list = el('ul', { className: 'scripts' });
    for (const script of finding.scripts.slice(0, 8)) {
      const position = script.line !== undefined ? `:${script.line}:${script.col ?? 0}` : '';
      // Inline code of a cross-site frame belongs to the frame's site, not to the page, and so does
      // code in a blank or srcdoc document that such a frame made (it has the frame's origin).
      const own = ownScript(script.url, view.url, script.origin);
      const blank = inheritsOrigin(script.url);
      // An origin of `null` is opaque: a sandboxed frame whose owner is not known, or a blank
      // document made in one (or in a `data:` frame, or a window a sandboxed frame opened).
      const party =
        blank && script.origin === 'null'
          ? t('popup_opaque_frame')
          : blank && own && script.sandboxed
            ? t('popup_sandboxed_frame')
            : script.inline || blank
              ? own
                ? t('popup_inline')
                : t('popup_third_party_frame')
              : own
                ? t('popup_same_site')
                : t('popup_third_party');
      // A blank document's URL says nothing of whose it is: its origin does.
      const shown =
        blank && !own && script.origin !== undefined && script.origin !== 'null'
          ? `${script.url}${position} (${script.origin})`
          : `${script.url}${position}`;
      list.append(
        el(
          'li',
          {},
          el('span', { className: 'url', text: shown, title: script.url }),
          el('span', {
            className: 'party',
            text: `${party} · ${t('popup_calls', [script.calls])}`,
          }),
        ),
      );
    }
    card.append(el('h3', { text: t('popup_scripts') }), list);
  } else {
    card.append(el('p', { className: 'muted', text: t('popup_unknown_script') }));
  }
  if (Number.isFinite(finding.firstSeen)) {
    card.append(
      el('p', {
        className: 'muted',
        text: t('popup_first_seen', [(finding.firstSeen / 1000).toFixed(1)]),
      }),
    );
  }
  return card;
}

function render(view: PageView): void {
  const main = document.getElementById('findings');
  if (!main) return;
  main.replaceChildren();
  const confident = view.findings.filter((f) => f.confidence !== 'low');
  const uncertain = view.findings.filter((f) => f.confidence === 'low');
  if (confident.length === 0)
    main.append(el('p', { className: 'empty', text: t('popup_nothing') }));
  for (const finding of confident) main.append(renderFinding(finding, view));
  if (uncertain.length > 0) {
    const details = el(
      'details',
      { className: 'uncertain' },
      el('summary', { text: t('popup_low_confidence') }),
    );
    for (const finding of uncertain) details.append(renderFinding(finding, view));
    main.append(details);
  }
  if (view.dropped > 0)
    main.append(el('p', { className: 'muted', text: t('popup_dropped', [view.dropped]) }));
  if (view.workers > 0)
    main.append(el('p', { className: 'muted workers', text: t('popup_workers', [view.workers]) }));

  const copy = document.getElementById('copy') as HTMLButtonElement | null;
  if (copy) {
    copy.hidden = view.findings.length === 0;
    copy.onclick = () => {
      const evidence = {
        page: view.url,
        observedFrom: new Date(view.startedAt).toISOString(),
        detectorVersion: view.detectorVersion,
        findings: view.findings,
        events: view.evidence,
      };
      navigator.clipboard.writeText(JSON.stringify(evidence, null, 2)).then(
        () => setStatus('popup_copied'),
        () => setStatus('popup_copy_failed'),
      );
    };
  }
}

async function main(): Promise<void> {
  localizeDocument(document);
  document.getElementById('settings')?.addEventListener('click', () => {
    void ext.runtime.openOptionsPage();
  });
  const requested = new URLSearchParams(location.search).get('tabId');
  const [active] = await ext.tabs.query({ active: true, currentWindow: true });
  const tabId = requested !== null ? Number(requested) : active?.id;
  const heading = document.getElementById('host');
  const view =
    tabId === undefined
      ? undefined
      : ((await ext.runtime.sendMessage({ type: 'nunchi:get-page', tabId })) as
          | PageView
          | undefined);
  const main = document.getElementById('findings');
  if (!view) {
    const observable = /^https?:/.test(active?.url ?? '');
    main?.replaceChildren(
      el('p', { className: 'empty', text: t(observable ? 'popup_reload' : 'popup_unavailable') }),
    );
    return;
  }
  if (heading) heading.textContent = new URL(view.url).host;
  if (
    requested === null &&
    active?.url &&
    new URL(active.url).origin !== new URL(view.url).origin
  ) {
    main?.replaceChildren(el('p', { className: 'empty', text: t('popup_reload') }));
    return;
  }
  render(view);
}

void main();
