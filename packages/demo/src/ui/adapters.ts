import type { AdapterResult, Fidelity } from '../data/model.js';
import type { I18n } from '../i18n/index.js';
import { badge, loading, mono, section, signalName } from './components.js';
import { h } from './dom.js';

const GRADE_ORDER: Record<Fidelity, number> = { A: 0, B: 1, C: 2 };

function adapterCard(i18n: I18n, adapter: AdapterResult): HTMLElement {
  const { t, f } = i18n;
  const ta = t.adapters;
  const model = adapter.fidelity !== 'A';
  return h(
    'li',
    { class: `adapter adapter-${adapter.fidelity}` },
    h(
      'div',
      { class: 'adapter-head' },
      h('h3', { class: 'adapter-name' }, adapter.target),
      badge(ta.grade[adapter.fidelity], model ? 'warning' : 'info'),
    ),
    adapter.value
      ? h('p', { class: 'adapter-value' }, mono(adapter.value, { class: 'wrap' }))
      : h(
          'p',
          { class: 'missing' },
          ta.missing(f.list(adapter.missing.map((id) => signalName(i18n, id)))),
        ),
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
      adapter.components === null ? null : ` · ${ta.components(f.number(adapter.components))}`,
    ),
  );
}

export function adaptersSection(
  i18n: I18n,
  adapters: readonly AdapterResult[] | null,
): HTMLElement {
  const ta = i18n.t.adapters;
  const sorted = adapters
    ? [...adapters].sort((a, b) => GRADE_ORDER[a.fidelity] - GRADE_ORDER[b.fidelity])
    : null;
  const grades = sorted ? [...new Set(sorted.map((a) => a.fidelity))] : [];
  return section(
    { id: 'adapters', title: ta.title, lede: ta.lede, busy: !adapters },
    sorted
      ? [
          h(
            'ul',
            { class: 'adapters' },
            sorted.map((adapter) => adapterCard(i18n, adapter)),
          ),
          h(
            'dl',
            { class: 'grade-legend' },
            grades.map((grade) =>
              h('div', null, h('dt', null, ta.grade[grade]), h('dd', null, ta.gradeExplain[grade])),
            ),
          ),
        ]
      : loading(i18n),
  );
}
