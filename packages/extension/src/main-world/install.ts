/**
 * Installs the observer into a window and, lazily, into its same-origin child frames. A marker on
 * each instrumented window keeps the extension's per-frame content scripts and the parent's lazy
 * instrumentation from wrapping the same realm twice.
 */

import { bare, safe, type Win } from './hooks.ts';
import { instrumentAudio } from './instrument/audio.ts';
import { instrumentCanvas } from './instrument/canvas.ts';
import { instrumentFonts } from './instrument/fonts.ts';
import { instrumentFrames } from './instrument/frames.ts';
import { instrumentNetwork } from './instrument/network.ts';
import { instrumentWebgl } from './instrument/webgl.ts';
import { instrumentRtc } from './instrument/webrtc.ts';
import { P } from './pristine.ts';
import { Recorder, type RecorderOptions } from './recorder.ts';

const MARK = P.symbolFor('nunchi.observer');

const INSTRUMENTS = [
  instrumentCanvas,
  instrumentWebgl,
  instrumentAudio,
  instrumentFonts,
  instrumentRtc,
  instrumentNetwork,
];

export function installObserver(win: Win, options: RecorderOptions): Recorder | undefined {
  if (!claim(win)) return undefined;
  const recorder = new Recorder(win, options);
  const instrumentRealm = (realm: Win) => {
    // Child frames are instrumented while page scripts run: an indexed loop, not the iterator.
    for (let i = 0; i < INSTRUMENTS.length; i++) {
      const instrument = INSTRUMENTS[i] as (typeof INSTRUMENTS)[number];
      safe(() => instrument(realm, recorder));
    }
    safe(() =>
      instrumentFrames(realm, (child) => {
        if (claim(child)) instrumentRealm(child);
      }),
    );
  };
  instrumentRealm(win);
  return recorder;
}

/** Marks a same-origin window as instrumented; false when it is foreign or already marked. */
function claim(win: Win): boolean {
  try {
    if (P.hasOwn(win, MARK)) return false;
    return P.defineProperty(win, MARK, bare({ value: true }));
  } catch {
    // Cross-origin windows throw on property access.
    return false;
  }
}
