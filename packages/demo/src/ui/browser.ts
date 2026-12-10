import type { CollectPayload } from '@nunchi/sdk';
import type { BrowserLayer } from '../data/model.js';
import type { I18n } from '../i18n/index.js';
import {
  facts,
  hashValue,
  mono,
  observedCard,
  pending,
  section,
  withStyle,
  yesNo,
} from './components.js';
import { h } from './dom.js';

export function browserSection(
  i18n: I18n,
  layer: BrowserLayer | null,
  payload: CollectPayload | null,
  settled = false,
): HTMLElement {
  const { t, f } = i18n;
  const b = t.browser;
  if (!layer)
    return section(
      { id: 'browser', title: b.title, lede: b.lede, busy: !settled },
      pending(i18n, settled),
    );
  return section(
    { id: 'browser', title: b.title, lede: b.lede },
    h(
      'div',
      { class: 'cards' },
      observedCard(i18n, b.environment.title, layer.environment, (env) => [
        facts([
          [b.environment.browser, env.browser],
          [b.environment.os, t.os[env.os]],
          [b.environment.languages, mono(env.languages.join(', '))],
          [b.environment.timeZone, mono(env.timeZone)],
          [
            b.environment.screen,
            b.environment.screenValue(
              f.number(env.screen[0]),
              f.number(env.screen[1]),
              f.number(env.availableScreen[0]),
              f.number(env.availableScreen[1]),
              f.number(env.devicePixelRatio, 3),
            ),
          ],
          [
            b.environment.cpu,
            env.hardwareConcurrency === null ? t.common.unknown : f.number(env.hardwareConcurrency),
          ],
          [
            b.environment.memory,
            env.deviceMemory === null
              ? t.common.unknown
              : b.environment.memoryValue(f.number(env.deviceMemory)),
          ],
        ]),
        h(
          'p',
          { class: 'user-agent' },
          h('span', { class: 'user-agent-label' }, b.environment.userAgent),
          mono(env.userAgent, { class: 'wrap' }),
        ),
      ]),
      observedCard(
        i18n,
        b.fonts.title,
        layer.fonts,
        (fonts) => [
          h(
            'p',
            { class: 'headline-value' },
            b.fonts.found(f.number(fonts.detected.length), f.number(fonts.tested)),
          ),
          h(
            'ul',
            { class: 'chips', 'aria-label': b.fonts.title },
            fonts.detected.map((name) => h('li', { translate: 'no' }, name)),
          ),
        ],
        b.fonts.reveals,
      ),
      observedCard(
        i18n,
        b.gpu.title,
        layer.gpu,
        (gpu) =>
          facts([
            [b.gpu.vendor, gpu.vendor ? mono(gpu.vendor, { class: 'wrap' }) : t.common.unknown],
            [
              b.gpu.renderer,
              gpu.renderer ? mono(gpu.renderer, { class: 'wrap' }) : t.common.unknown,
            ],
            [
              b.gpu.webgpu,
              gpu.webgpu
                ? mono(`${gpu.webgpu.vendor} · ${gpu.webgpu.architecture}`)
                : b.gpu.webgpuNone,
            ],
            [b.gpu.software, yesNo(i18n, gpu.software)],
          ]),
        b.gpu.reveals,
      ),
      observedCard(
        i18n,
        b.canvas.title,
        layer.canvas,
        (canvas) =>
          facts([
            [b.canvas.hash, hashValue(canvas.hash)],
            [b.canvas.variants, f.number(canvas.variants)],
            [b.canvas.noise, b.canvas.noiseValue[canvas.noise]],
          ]),
        b.canvas.reveals,
      ),
      observedCard(
        i18n,
        b.audio.title,
        layer.audio,
        (audio) =>
          facts([
            [b.audio.sum, mono(String(audio.sumAbs))],
            [b.audio.hash, hashValue(audio.pcmSha256)],
            [b.audio.cpu, b.audio.cpuValue[audio.cpuClass]],
            [b.audio.stable, yesNo(i18n, audio.stableAcrossRuns)],
          ]),
        b.audio.reveals,
      ),
      observedCard(
        i18n,
        b.colors.title,
        layer.systemColors,
        (colors) => [
          h(
            'p',
            { class: 'headline-value' },
            b.colors.count(f.number(colors.colors.length), f.number(colors.tested)),
          ),
          h(
            'ul',
            { class: 'swatches' },
            colors.colors.map((color) =>
              h(
                'li',
                null,
                withStyle(h('span', { class: 'swatch', 'aria-hidden': 'true' }), {
                  '--swatch': color.value,
                }),
                h('span', { class: 'swatch-name', translate: 'no' }, color.keyword),
                mono(color.value, { class: 'swatch-value' }),
              ),
            ),
          ),
        ],
        b.colors.reveals,
      ),
    ),
    h(
      'details',
      { class: 'raw' },
      h('summary', null, b.raw),
      payload
        ? [
            h('p', null, b.rawNote),
            h(
              'pre',
              { class: 'raw-json', tabindex: '0' },
              h('code', { translate: 'no' }, JSON.stringify(payload.signals, null, 2)),
            ),
          ]
        : h('p', null, b.rawNone),
    ),
  );
}
