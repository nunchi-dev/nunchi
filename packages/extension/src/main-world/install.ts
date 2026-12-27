/**
 * Installs the observer into a window and, lazily, into its same-origin child frames. A mark on
 * each instrumented window keeps the extension's per-frame content scripts and the parent's lazy
 * instrumentation from wrapping the same realm twice. It holds a function that arms the observer's
 * pagehide flush again, for `document.open()` called by another realm's method. The page can read
 * and call it too; it neither sends nor counts anything.
 */

import { bare, OBSERVER_MARK, safe, type Win } from './hooks.ts';
import { instrumentAudio } from './instrument/audio.ts';
import { instrumentCanvas } from './instrument/canvas.ts';
import { instrumentDocuments } from './instrument/documents.ts';
import { instrumentFonts } from './instrument/fonts.ts';
import { instrumentFrames } from './instrument/frames.ts';
import { instrumentNetwork } from './instrument/network.ts';
import { instrumentWebgl } from './instrument/webgl.ts';
import { instrumentRtc } from './instrument/webrtc.ts';
import { instrumentWorkers } from './instrument/workers.ts';
import { P } from './pristine.ts';
import { Recorder, type RecorderOptions } from './recorder.ts';

const INSTRUMENTS = [
  instrumentDocuments,
  instrumentCanvas,
  instrumentWebgl,
  instrumentAudio,
  instrumentFonts,
  instrumentRtc,
  instrumentNetwork,
  instrumentWorkers,
];

export function installObserver(win: Win, options: RecorderOptions): Recorder | undefined {
  let recorder: Recorder | undefined;
  const arm = () => safe(() => recorder?.armPagehide());
  if (!claim(win, arm)) return undefined;
  const observed = new Recorder(win, options);
  recorder = observed;
  const instrumentRealm = (realm: Win) => {
    // Child frames are instrumented while page scripts run: an indexed loop, not the iterator.
    for (let i = 0; i < INSTRUMENTS.length; i++) {
      const instrument = INSTRUMENTS[i] as (typeof INSTRUMENTS)[number];
      safe(() => instrument(realm, observed));
    }
    safe(() =>
      instrumentFrames(realm, (child) => {
        if (claim(child, arm)) instrumentRealm(child);
      }),
    );
  };
  instrumentRealm(win);
  return observed;
}

/** Marks a same-origin window as instrumented; false when it is foreign or already marked. */
function claim(win: Win, arm: () => void): boolean {
  try {
    if (P.hasOwn(win, OBSERVER_MARK)) return false;
    return P.defineProperty(win, OBSERVER_MARK, bare({ value: arm }));
  } catch {
    // Cross-origin windows throw on property access.
    return false;
  }
}
