import { documentOf, finiteOrNull, integerOrNull, removeQuietly } from '../../core/probe.js';
import { asBoolean, asString, readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

/** Raw screen and window geometry (registry: env.screen, catalog B4; fields as registered). */
export interface ScreenRaw {
  readonly width: number | null;
  readonly height: number | null;
  readonly availWidth: number | null;
  readonly availHeight: number | null;
  readonly availLeft: number | null;
  readonly availTop: number | null;
  readonly colorDepth: number | null;
  readonly pixelDepth: number | null;
  readonly orientationType: string | null;
  readonly orientationAngle: number | null;
  readonly isExtended: boolean | null;
  readonly devicePixelRatio: number | null;
  readonly innerWidth: number | null;
  readonly innerHeight: number | null;
  readonly outerWidth: number | null;
  readonly outerHeight: number | null;
  readonly screenX: number | null;
  readonly screenY: number | null;
  readonly visualViewportScale: number | null;
  readonly scrollbarWidth: number | null;
  /**
   * Always `null`. A rate timed from animation frames differs between runs and halves under
   * main-thread load, so env.screen (emulator class) could not regenerate it bit for bit. Frame
   * intervals are statistical: engine.timers samples them (`frameIntervalsMs`) and the server
   * derives the rate.
   */
  readonly refreshRateHz: null;
  /** Legacy `screen.deviceXDPI` and `deviceYDPI` (old Edge and IE; ClientJS reads them). */
  readonly deviceXDPI: number | null;
  readonly deviceYDPI: number | null;
}

function scrollbarWidth(scope: object): number | null {
  const document = documentOf(scope);
  const parent = document?.body ?? document?.documentElement;
  if (!document || !parent) return null;
  const probe = document.createElement('div');
  probe.style.cssText =
    'position:absolute;left:-10000px;top:0;width:100px;height:100px;overflow:scroll;visibility:hidden';
  parent.appendChild(probe);
  try {
    return probe.offsetWidth - probe.clientWidth;
  } finally {
    removeQuietly(probe);
  }
}

export const screenCollector: Collector<ScreenRaw> = {
  id: 'env.screen',
  version: 2,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 250,
  async collect({ env }) {
    const scope = env.global;
    const screen = readProp(scope, 'screen');
    const orientation = readProp(screen, 'orientation');
    const int = (target: unknown, key: string) => integerOrNull(readProp(target, key));
    return {
      width: int(screen, 'width'),
      height: int(screen, 'height'),
      availWidth: int(screen, 'availWidth'),
      availHeight: int(screen, 'availHeight'),
      availLeft: int(screen, 'availLeft'),
      availTop: int(screen, 'availTop'),
      colorDepth: int(screen, 'colorDepth'),
      pixelDepth: int(screen, 'pixelDepth'),
      orientationType: asString(readProp(orientation, 'type')),
      orientationAngle: int(orientation, 'angle'),
      isExtended: asBoolean(readProp(screen, 'isExtended')),
      devicePixelRatio: finiteOrNull(readProp(scope, 'devicePixelRatio')),
      innerWidth: int(scope, 'innerWidth'),
      innerHeight: int(scope, 'innerHeight'),
      outerWidth: int(scope, 'outerWidth'),
      outerHeight: int(scope, 'outerHeight'),
      screenX: int(scope, 'screenX'),
      screenY: int(scope, 'screenY'),
      visualViewportScale: finiteOrNull(readProp(readProp(scope, 'visualViewport'), 'scale')),
      scrollbarWidth: scrollbarWidth(scope),
      refreshRateHz: null,
      deviceXDPI: finiteOrNull(readProp(screen, 'deviceXDPI')),
      deviceYDPI: finiteOrNull(readProp(screen, 'deviceYDPI')),
    };
  },
};
