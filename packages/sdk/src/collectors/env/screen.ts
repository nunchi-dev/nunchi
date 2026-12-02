import { delay, documentOf, finiteOrNull, integerOrNull, removeQuietly } from '../../core/probe.js';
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
  readonly refreshRateHz: number | null;
  /** Legacy `screen.deviceXDPI` and `deviceYDPI` (old Edge and IE; ClientJS reads them). */
  readonly deviceXDPI: number | null;
  readonly deviceYDPI: number | null;
}

const FRAME_INTERVALS = 10;
const FRAME_WAIT_MS = 600;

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

/** Median rAF interval over a few frames; `null` where frames do not run (hidden tab). */
async function refreshRate(scope: object, signal: AbortSignal): Promise<number | null> {
  const raf = readProp(scope, 'requestAnimationFrame');
  const cancel = readProp(scope, 'cancelAnimationFrame');
  if (typeof raf !== 'function') return null;
  const stamps: number[] = [];
  let handle = 0;
  const frames = new Promise<void>((resolve) => {
    const tick = (time: number) => {
      stamps.push(time);
      if (stamps.length > FRAME_INTERVALS || signal.aborted) resolve();
      else handle = (raf as (cb: (t: number) => void) => number).call(scope, tick);
    };
    handle = (raf as (cb: (t: number) => void) => number).call(scope, tick);
  });
  await Promise.race([frames, delay(FRAME_WAIT_MS).catch(() => undefined)]);
  if (typeof cancel === 'function') (cancel as (h: number) => void).call(scope, handle);
  if (stamps.length <= FRAME_INTERVALS) return null;
  const intervals = stamps
    .slice(1)
    .map((time, index) => time - (stamps[index] as number))
    .sort((a, b) => a - b);
  const median = intervals[Math.floor(intervals.length / 2)] as number;
  return median > 0 ? 1000 / median : null;
}

export const screenCollector: Collector<ScreenRaw> = {
  id: 'env.screen',
  version: 2,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 1500,
  params: { refreshRateFrames: FRAME_INTERVALS + 1 },
  async collect({ env, signal }) {
    const scope = env.global;
    const screen = readProp(scope, 'screen');
    const orientation = readProp(screen, 'orientation');
    const int = (target: unknown, key: string) => integerOrNull(readProp(target, key));
    const geometry = {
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
      deviceXDPI: finiteOrNull(readProp(screen, 'deviceXDPI')),
      deviceYDPI: finiteOrNull(readProp(screen, 'deviceYDPI')),
    };
    const { deviceXDPI, deviceYDPI, ...rest } = geometry;
    return { ...rest, refreshRateHz: await refreshRate(scope, signal), deviceXDPI, deviceYDPI };
  },
};
