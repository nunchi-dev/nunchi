import type { AdapterGap, AdapterResult } from '../data/model.js';
import type { I18n } from '../i18n/index.js';
import { badge, mono, outdatedNote, pending, section, signalName } from './components.js';
import { type Child, h } from './dom.js';

// One card per adapter, in report order: browser libraries, network fingerprints, then the
// research models (grades B and C), which always carry the fixed disclaimer.

function gapText(i18n: I18n, gaps: readonly AdapterGap[]): string {
  const { t, f } = i18n;
  const signals = [...new Set(gaps.map((gap) => gap.signal))].map((id) => signalName(i18n, id));
  const reasons = [
    ...new Set(
      gaps.map((gap) =>
        gap.detail === 'not-issued' ? t.adapters.notIssued : t.missing[gap.reason],
      ),
    ),
  ];
  return [t.adapters.missing(f.list(signals)), ...reasons].join(' ');
}

/** A link for a URL source, code for a package, plain text for a publication. */
function sourceOf(source: string): Child {
  if (/^https:\/\//.test(source)) {
    return h('a', { href: source, rel: 'noopener noreferrer' }, source.replace(/^https:\/\//, ''));
  }
  return source.startsWith('npm:') ? mono(source) : h('span', { lang: 'en' }, source);
}

function adapterCard(i18n: I18n, adapter: AdapterResult): HTMLElement {
  const { t, f } = i18n;
  const ta = t.adapters;
  const { target } = adapter;
  const model = adapter.fidelity !== 'A';
  const components = Object.keys(adapter.components).length;
  const details: Child[] = [mono(adapter.id)];
  // Network entries repeat their id as the version.
  if (target.version !== adapter.id) details.push(' · ', h('span', { lang: 'en' }, target.version));
  if (target.license) details.push(' · ', target.license);
  return h(
    'li',
    { class: `adapter adapter-${adapter.fidelity}` },
    h(
      'div',
      { class: 'adapter-head' },
      h('h3', { class: 'adapter-name', lang: 'en' }, target.service),
      badge(ta.grade[adapter.fidelity], model ? 'warning' : 'info'),
    ),
    adapter.value
      ? h('p', { class: 'adapter-value' }, mono(adapter.value, { class: 'wrap' }))
      : h('p', { class: 'missing' }, gapText(i18n, adapter.missing)),
    model
      ? h(
          'p',
          { class: 'disclaimer' },
          h('span', { class: 'disclaimer-icon', 'aria-hidden': 'true' }, '!'),
          adapter.fidelity === 'B' ? ta.disclaimer.B : ta.disclaimer.C,
        )
      : null,
    h(
      'p',
      { class: 'muted' },
      ta.layer[adapter.layer],
      components > 0 ? ` · ${ta.components(f.number(components))}` : null,
    ),
    h('p', { class: 'adapter-target muted' }, details),
    h('p', { class: 'adapter-source muted' }, `${t.common.source}: `, sourceOf(target.source)),
  );
}

export function adaptersSection(
  i18n: I18n,
  adapters: readonly AdapterResult[] | null,
  note: string | null = null,
  outdated = false,
): HTMLElement {
  const ta = i18n.t.adapters;
  const grades = adapters ? [...new Set(adapters.map((a) => a.fidelity))].sort() : [];
  return section(
    { id: 'adapters', title: ta.title, lede: ta.lede, busy: !adapters && note === null },
    adapters
      ? [
          outdatedNote(i18n, outdated),
          h(
            'ul',
            { class: 'adapters' },
            adapters.map((adapter) => adapterCard(i18n, adapter)),
          ),
          h(
            'dl',
            { class: 'grade-legend' },
            grades.map((grade) =>
              h('div', null, h('dt', null, ta.grade[grade]), h('dd', null, ta.gradeExplain[grade])),
            ),
          ),
        ]
      : pending(i18n, note),
  );
}
