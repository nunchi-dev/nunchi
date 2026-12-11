import type { Collection, CollectionPhase, SentMessage } from '../data/collection.js';
import type { I18n } from '../i18n/index.js';
import { section } from './components.js';
import { h } from './dom.js';

// What this page reported about the visitor's browser: what became of it, and every request with
// its text, so that nothing is sent that the visitor cannot see.

/** Phases after which the report cannot show the browser's values, unless it has older ones. */
const WITHOUT_VALUES: ReadonlySet<CollectionPhase> = new Set([
  'declined',
  'unconfirmed',
  'refused',
  'stopped',
  'failed',
]);

function statusText({ t, f }: I18n, { phase, retryAt }: Collection): string {
  const { status } = t.sent;
  return phase === 'waiting' ? status.waiting(retryAt ? f.clock(retryAt) : '') : status[phase];
}

/** Why the browser's values are missing from the results; null when it is not the page's doing. */
export function missingValuesNote(i18n: I18n, collection: Collection): string | null {
  return WITHOUT_VALUES.has(collection.phase) ? statusText(i18n, collection) : null;
}

/** The size of a text in KB or MB, rounded for display. */
function size({ f }: I18n, bytes: number): string {
  const kb = bytes / 1000;
  return kb < 1000 ? `${f.number(Math.max(0.1, kb), 1)} KB` : `${f.number(kb / 1000, 1)} MB`;
}

function title(i18n: I18n, message: SentMessage): string {
  const { t, f } = i18n;
  const bytes = size(i18n, message.bytes);
  if (message.kind === 'plan') return t.sent.plan(bytes);
  if (message.kind === 'probes') return t.sent.probes;
  return message.measurements
    ? t.sent.payload(message.measurements, f.number(message.measurements), bytes)
    : t.sent.record(bytes);
}

/** The JSON laid out for reading: the same members and values, with line breaks. */
function laidOut(json: string): string {
  try {
    return JSON.stringify(JSON.parse(json), null, 2);
  } catch {
    return json;
  }
}

function messageItem(i18n: I18n, message: SentMessage): HTMLElement {
  const { t } = i18n;
  return h(
    'li',
    null,
    h(
      'details',
      { class: 'raw' },
      h(
        'summary',
        null,
        title(i18n, message),
        message.answer ? ` · ${t.sent.answer[message.answer]}` : null,
      ),
      h(
        'pre',
        { class: 'raw-json', tabindex: '0' },
        h('code', { translate: 'no' }, laidOut(message.json)),
      ),
    ),
  );
}

export function sentSection(i18n: I18n, collection: Collection): HTMLElement {
  const ts = i18n.t.sent;
  const sample = collection.phase === 'sample';
  return section(
    { id: 'sent', title: ts.title, lede: ts.lede },
    h('p', { class: 'sent-status' }, statusText(i18n, collection)),
    collection.sent.length > 0
      ? h(
          'ul',
          { class: 'sent-list' },
          collection.sent.map((message) => messageItem(i18n, message)),
        )
      : null,
    sample ? null : h('p', { class: 'muted' }, ts.others),
  );
}
