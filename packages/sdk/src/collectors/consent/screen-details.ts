import { finiteOrNull, invoke } from '../../core/probe.js';
import { asBoolean, asString, readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

export interface ScreenDetail {
  readonly label: string | null;
  readonly isInternal: boolean | null;
  readonly isPrimary: boolean | null;
  readonly devicePixelRatio: number | null;
  readonly left: number | null;
  readonly top: number | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly availLeft: number | null;
  readonly availTop: number | null;
  readonly availWidth: number | null;
  readonly availHeight: number | null;
  readonly colorDepth: number | null;
  readonly orientationType: string | null;
}

/** Raw multi-screen details (registry: hw.screen-details, catalog H4). T3: prompts. */
export interface ScreenDetailsRaw {
  readonly screens: ScreenDetail[];
  /** Index of `currentScreen` in `screens`. */
  readonly currentIndex: number | null;
}

/** `window.getScreenDetails()`: runs only after the visitor granted window-management consent. */
export const screenDetailsCollector: Collector<ScreenDetailsRaw> = {
  id: 'hw.screen-details',
  version: 1,
  tier: 'T3',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window'],
  requires: { secureContext: true, permission: ['window-management'] },
  timeoutMs: 30_000,
  supports: (env) => typeof readProp(env.global, 'getScreenDetails') === 'function',
  async collect({ env }) {
    const details = await (invoke(env.global, 'getScreenDetails') as Promise<unknown>);
    const list = readProp(details, 'screens');
    const screens = Array.isArray(list) ? list : [];
    const read = (screen: unknown): ScreenDetail => ({
      label: asString(readProp(screen, 'label')),
      isInternal: asBoolean(readProp(screen, 'isInternal')),
      isPrimary: asBoolean(readProp(screen, 'isPrimary')),
      devicePixelRatio: finiteOrNull(readProp(screen, 'devicePixelRatio')),
      left: finiteOrNull(readProp(screen, 'left')),
      top: finiteOrNull(readProp(screen, 'top')),
      width: finiteOrNull(readProp(screen, 'width')),
      height: finiteOrNull(readProp(screen, 'height')),
      availLeft: finiteOrNull(readProp(screen, 'availLeft')),
      availTop: finiteOrNull(readProp(screen, 'availTop')),
      availWidth: finiteOrNull(readProp(screen, 'availWidth')),
      availHeight: finiteOrNull(readProp(screen, 'availHeight')),
      colorDepth: finiteOrNull(readProp(screen, 'colorDepth')),
      orientationType: asString(readProp(readProp(screen, 'orientation'), 'type')),
    });
    const current = readProp(details, 'currentScreen');
    const index = screens.indexOf(current);
    return { screens: screens.map(read), currentIndex: index >= 0 ? index : null };
  },
};
