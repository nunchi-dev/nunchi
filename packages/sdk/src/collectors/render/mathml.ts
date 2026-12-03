import { readProp } from '../../core/read.js';
import { finiteOrNull, type ParamCollector } from '../_shared/util.js';
import { createMeasuringArea, hasDocument } from './isolation.js';

/**
 * MathML expressions (registry `params.expressions`): fractions, radicals, large operators with
 * limits, stretchy fences, a matrix and math alphanumerics, which depend on the math font and the
 * MathML layout engine.
 */
export const MATHML_EXPRESSIONS: Readonly<Record<string, string>> = Object.freeze({
  fraction: '<mfrac><mi>a</mi><mrow><mi>b</mi><mo>+</mo><mn>1</mn></mrow></mfrac>',
  radical: '<msqrt><mi>x</mi><mo>+</mo><mn>1</mn></msqrt><mroot><mi>y</mi><mn>3</mn></mroot>',
  integral:
    '<munderover><mo>∫</mo><mn>0</mn><mi>∞</mi></munderover><msup><mi>e</mi><mrow><mo>−</mo><msup><mi>x</mi><mn>2</mn></msup></mrow></msup><mi>d</mi><mi>x</mi>',
  sum: '<munderover><mo>∑</mo><mrow><mi>n</mi><mo>=</mo><mn>1</mn></mrow><mi>∞</mi></munderover><mfrac><mn>1</mn><msup><mi>n</mi><mn>2</mn></msup></mfrac>',
  fences:
    '<mrow><mo>(</mo><mfrac><mrow><mi>a</mi><mo>+</mo><mi>b</mi></mrow><mi>c</mi></mfrac><mo>)</mo></mrow><mrow><mo>[</mo><mi>x</mi><mo>]</mo></mrow><mrow><mo>{</mo><mi>y</mi><mo>}</mo></mrow>',
  matrix:
    '<mrow><mo>(</mo><mtable><mtr><mtd><mn>1</mn></mtd><mtd><mn>0</mn></mtd></mtr><mtr><mtd><mn>0</mn></mtd><mtd><mn>1</mn></mtd></mtr></mtable><mo>)</mo></mrow>',
  // Unicode math alphanumerics, not `mathvariant`: Firefox warns that non-normal values are
  // deprecated (plan §7.5 allows no console output).
  alphanumerics: '<mi>ℝ</mi><mi>𝔉</mi><mi>𝒜</mi><mi>𝐯</mi><mi>ℏ</mi>',
});

/** Raw value of render.mathml (catalog R5). */
export interface MathmlRaw {
  /** `MathMLElement` is defined (MathML Core support). */
  readonly mathElementDefined: boolean;
  /** `[width, height]` of each `<math display="block">` expression, in CSS pixels. */
  readonly expressions: Readonly<Record<string, readonly [number | null, number | null]>>;
}

export const mathmlCollector: ParamCollector<MathmlRaw> = {
  id: 'render.mathml',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 1000,
  params: { expressions: MATHML_EXPRESSIONS },
  supports: (env) => hasDocument(env.global),
  async collect({ env }) {
    const area = createMeasuringArea(env.global);
    if (!area) throw new Error('document is not available');
    try {
      const container = area.document.createElement('div');
      container.style.cssText = 'position: relative; font-size: 20px; width: 2000px';
      container.innerHTML = Object.entries(MATHML_EXPRESSIONS)
        .map(([name, body]) => `<math display="block" data-id="${name}">${body}</math>`)
        .join('');
      area.root.appendChild(container);
      const expressions: Record<string, readonly [number | null, number | null]> = {};
      for (const name of Object.keys(MATHML_EXPRESSIONS)) {
        const element = container.querySelector(`[data-id="${name}"]`);
        const rect = element?.getBoundingClientRect();
        expressions[name] = [finiteOrNull(rect?.width), finiteOrNull(rect?.height)];
      }
      return {
        mathElementDefined: typeof readProp(env.global, 'MathMLElement') === 'function',
        expressions,
      };
    } finally {
      area.remove();
    }
  },
};
