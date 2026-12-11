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

/** What became of the reading of the browser. */
export function sentStatus({ t, f }: I18n, { phase, retryAt }: Collection): string {
  const { status } = t.sent;
  return phase === 'waiting' ? status.waiting(retryAt ? f.clock(retryAt) : '') : status[phase];
}

/** Why the browser's values are missing from the results; null when it is not the page's doing. */
export function missingValuesNote(i18n: I18n, collection: Collection): string | null {
  return WITHOUT_VALUES.has(collection.phase) ? sentStatus(i18n, collection) : null;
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
  if (message.kind === 'probes') return t.sent.probes(f.number(message.count ?? 0));
  return message.count
    ? t.sent.payload(message.count, f.number(message.count), bytes)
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

interface MessageItem {
  readonly element: HTMLElement;
  show(i18n: I18n, message: SentMessage): void;
}

function messageItem(): MessageItem {
  let json = '';
  let laid: string | null = null;
  const summary = h('summary');
  // The text goes right into the `pre`: in an element inside of it, Firefox takes seconds to lay
  // out the tens of thousands of lines of a payload.
  const pre = h('pre', { class: 'raw-json', tabindex: '0', translate: 'no' });
  const layOut = () => {
    if (!details.open || laid === json) return;
    laid = json;
    pre.textContent = laidOut(json);
  };
  const details = h('details', { class: 'raw', ontoggle: layOut }, summary, pre);
  return {
    element: h('li', null, details),
    show(i18n, message) {
      const answer = message.answer ? ` · ${i18n.t.sent.answer[message.answer]}` : '';
      const said = `${title(i18n, message)}${answer}`;
      if (summary.textContent !== said) summary.textContent = said;
      json = message.json;
      layOut();
    },
  };
}

export interface SentList {
  readonly element: HTMLElement;
  show(i18n: I18n, sent: readonly SentMessage[]): void;
}

/**
 * The list of what was sent. It changes in place, so that a reader of one of its texts keeps
 * their place and the focus while other requests are sent and answered.
 */
export function sentList(): SentList {
  const element = h('ul', { class: 'sent-list' });
  const items = new Map<string, MessageItem>();
  return {
    element,
    show(i18n, sent) {
      for (const [id, item] of items) {
        if (sent.some((message) => message.id === id)) continue;
        item.element.remove();
        items.delete(id);
      }
      for (const message of sent) {
        let item = items.get(message.id);
        if (!item) {
          item = messageItem();
          items.set(message.id, item);
          element.append(item.element);
        }
        item.show(i18n, message);
      }
      element.hidden = sent.length === 0;
    },
  };
}

/** What the list does not say by itself; nothing for sample data, of which nothing is sent. */
export function sentNotes({ t }: I18n, sample: boolean): DocumentFragment {
  const notes = document.createDocumentFragment();
  if (!sample)
    for (const note of [t.sent.tests, t.sent.others])
      notes.append(h('p', { class: 'muted' }, note));
  return notes;
}

/** The section around the parts, which change on their own. */
export function sentSection({ t }: I18n, parts: readonly Node[]): HTMLElement {
  return section({ id: 'sent', title: t.sent.title, lede: t.sent.lede }, parts);
}
