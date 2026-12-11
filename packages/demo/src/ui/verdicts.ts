import { VERDICT_KINDS, type Verdict, type VerdictKind, type Verdicts } from '../data/model.js';
import { evidenceText, type I18n } from '../i18n/index.js';
import {
  badge,
  card,
  outdatedNote,
  pending,
  provenance,
  section,
  type Tone,
} from './components.js';
import { h } from './dom.js';

const OUTCOME_STYLE: Record<Verdict['outcome'], { tone: Tone; icon: string }> = {
  detected: { tone: 'critical', icon: '●' },
  suspected: { tone: 'warning', icon: '◐' },
  'not-detected': { tone: 'good', icon: '○' },
  unknown: { tone: 'neutral', icon: '?' },
};

const SEVERITY_TONE: Record<string, Tone> = {
  info: 'info',
  low: 'neutral',
  medium: 'warning',
  high: 'critical',
};

function verdictCard(i18n: I18n, kind: VerdictKind, verdict: Verdict): HTMLElement {
  const { t, f } = i18n;
  const v = t.verdicts;
  const style = OUTCOME_STYLE[verdict.outcome];
  return card(
    v.kinds[kind],
    [
      h(
        'p',
        { class: 'verdict-outcome' },
        badge(v.outcome[verdict.outcome], style.tone, style.icon),
        verdict.confidence === null
          ? null
          : h('span', { class: 'aside' }, ` ${v.confidence(f.percent(verdict.confidence))}`),
      ),
      verdict.labels.length > 0
        ? h(
            'ul',
            { class: 'chips' },
            verdict.labels.map((label) => h('li', null, v.labels[label] ?? label)),
          )
        : null,
      kind === 'privacy' && verdict.outcome === 'detected'
        ? h('p', { class: 'note' }, v.privacyNote)
        : null,
      verdict.evidence.length === 0
        ? // Without a rule that could be checked, nothing was found because nothing was looked at.
          h('p', { class: 'muted' }, verdict.outcome === 'unknown' ? v.notChecked : v.noEvidence)
        : [
            h('h4', { class: 'evidence-title' }, v.evidenceTitle),
            h(
              'ol',
              { class: 'evidence' },
              verdict.evidence.map((item) => {
                const explained = evidenceText(i18n, item);
                return h(
                  'li',
                  null,
                  h(
                    'p',
                    null,
                    badge(v.severity[item.severity], SEVERITY_TONE[item.severity] ?? 'neutral'),
                    ' ',
                    explained.localized
                      ? explained.text
                      : h('span', { lang: 'en' }, explained.text),
                  ),
                  provenance(i18n, item.signals),
                );
              }),
            ),
          ],
    ],
    { class: `verdict verdict-${verdict.outcome}` },
  );
}

export function verdictsSection(
  i18n: I18n,
  verdicts: Verdicts | null,
  note: string | null = null,
  outdated = false,
): HTMLElement {
  const v = i18n.t.verdicts;
  return section(
    { id: 'verdicts', title: v.title, lede: v.lede, busy: !verdicts && note === null },
    verdicts
      ? [
          outdatedNote(i18n, outdated),
          h(
            'div',
            { class: 'cards cards-3' },
            VERDICT_KINDS.map((kind) => verdictCard(i18n, kind, verdicts[kind])),
          ),
        ]
      : pending(i18n, note),
  );
}
