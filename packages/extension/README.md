# @nunchi/extension

Browser extension (Manifest V3; Chrome, Edge and Firefox) that shows when the page you are on
fingerprints your browser. It watches the page's API calls, groups them per page, and reports what
it saw with the script that did it. It observes only: it never blocks, alters or fakes anything
([ADR 0004](../../docs/adr/0004-scope-guard.md)).

**Status: pre-alpha.** Not published in any extension store; load it unpacked.

## What it detects

| Finding                     | Triggered by                                                                                                                                                                                  | Severity |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `audio.hidden-context`      | A live `AudioContext` that ran with every path to the speakers through a zero-gain `GainNode` fed by a signal the page made, silent once settled and never set audible (the AliExpress graph) | high     |
| `audio.oscillator-readback` | An oscillator analysed and read back (`AnalyserNode` data, `ScriptProcessorNode` callback) in a live context                                                                                  | medium   |
| `audio.offline-render`      | An `OfflineAudioContext` rendering an oscillator graph, such as the classic triangle 10 kHz + `DynamicsCompressorNode` fingerprint                                                            | medium   |
| `canvas.readback`           | `toDataURL`, `toBlob`, `getImageData` or `convertToBlob` on a canvas of at least 16×16 in a lossless format; confidence rises with drawn text and off-screen canvases                         | medium   |
| `webgl.parameters`          | Reads of `UNMASKED_VENDOR_WEBGL` / `UNMASKED_RENDERER_WEBGL`, bulk extension and shader-precision queries, WebGPU adapter info                                                                | medium   |
| `webgl.readback`            | `readPixels` or image export of a WebGL canvas                                                                                                                                                | medium   |
| `fonts.probing`             | At least 20 distinct font families measured (canvas `measureText`, element styles, `document.fonts.check`), or `queryLocalFonts()`                                                            | medium   |
| `webrtc.ice-probe`          | A peer connection that gathers ICE candidates without audio or video, with its STUN/TURN servers                                                                                              | medium   |
| `local-network.request`     | Requests from a public page to loopback, private, link-local or `.local` addresses (fetch, XHR, WebSocket, beacons, elements from scripts or markup, STUN/TURN)                               | high     |
| `server-side.upload`        | A request carrying data sent by a script after its own fingerprinting calls                                                                                                                   | low      |

The AliExpress case (August 2026, [research note](../../docs/research/aliexpress-webaudio-2026.md))
is the reference test: a sawtooth `OscillatorNode` → `AnalyserNode` → `ScriptProcessorNode(4096)` →
`GainNode(0)` → `destination`, read with `getFloatFrequencyData` and never closed. The extension
shows it as a hidden audio context with that exact chain, whether the context is still running and
which script built it.

A context is reported as hidden only when it ran, when a snapshot taken once the graph settled (1, 5
and 30 s after the first connection to the speakers, 1 s after the context starts running, and when
it is closed) shows a source behind a zero gain, and when none of those snapshots shows an audible
path, counting each gain at the largest value the page ever asked for: a ding whose gain rises and
falls between two snapshots is not reported. Gains read while the page builds the graph do not
count either way, since right after an automation call the getter can still return the previous
value. A gain driven by a signal connected to its parameter (an envelope, as Tone.js builds one)
is never taken as silent. Only a signal the page made itself can be a fingerprint: an oscillator, or
a buffer or constant source. What it reached counts over the context's whole life, so disconnecting
the oscillator after reading its result hides nothing. A graph whose only sources are live or media
input (microphone, camera, media elements) is not reported, whatever handler or zero gain it ends
in, since recording apps mute their processor that way; nor is a processor or worklet without an
input, which may be a recorder that is paused or waits for the microphone, so a page that computes
its signal in one is missed. A graph with both is judged by the part the page's own signal
reaches, readbacks and handlers included. Without a readback or
an audio-processing handler the finding has medium confidence, and a bare source behind a zero gain
has low confidence (listed apart in the popup, with no badge or notification).

The toolbar badge shows how many techniques the page used (red when a high-severity finding is
present). Notifications are shown for high-severity findings by default; the options page turns
them off or on for every finding. The popup lists each finding with its facts, the scripts it was
attributed to (with line and column, marked as inline, same-site or third-party) and a button that
copies the evidence as JSON. The interface is in English and Korean, following the browser
language.

## Privacy

- Nothing the extension observes leaves the device. Extension pages run under
  `connect-src 'none'`; the background, popup and options code contain no network calls (checked
  by `test/unit/boundaries.test.ts`).
- Page state lives in `storage.session` (memory only) and is dropped when the tab closes; settings
  live in `storage.local`.
- Contributing anonymous findings to Radar is an interface only (`src/core/contribution.ts`): it
  fixes what a contribution may contain (site eTLD+1, day, finding ids, coarse facts, script sites),
  the only sink is disabled, and the option is shown as unavailable.

## How it works

```
page (MAIN world)                          isolated world          background
observer: wraps canvas, WebGL, Web Audio,  relay: validates and    per-tab page state → detectors
fonts, WebRTC and network APIs; records    rate-limits batches →   → badge, notification, popup
calls with the calling script  ────channel────▶            ──runtime message──▶
```

- The observer hands the relay a channel, a plain `EventTarget`, and sends its batches as
  `CustomEvent`s on it. `document.open()` (also run by a late `document.write()`) erases the
  listeners on the document, its window and the nodes in it; the channel is none of those. Both
  scripts start before any page script, and the observer offers the channel until the relay
  acknowledges it and never after that, so a page script cannot obtain it to read, forge or
  silence the batches. The relay acknowledges every event on the channel; a delivery or ping it
  did not acknowledge (a page can make one call fail by nesting it deeply) keeps the batch, and the
  next batch, hello or flush tries the channel again with everything kept. Batches are split to
  stay within the relay's limits. The observer sends what it has when the browser hides the
  document (`pagehide`), and before a page reopens a document (`document.open()`, or a
  `document.write()` after it finished loading), which erases that listener; it arms it again
  after. What is still kept when a document ends is counted as lost, in the document that contains
  it when that one is of the same origin.
- The page shares the built-in objects with the observer and can change them while it runs: add
  `toJSON`, getters or setters to `Object.prototype`, replace array, string, collection or regular
  expression methods, or globals such as `JSON`, `Math` and `Number`. The observer calls only what
  it captured when it started; its events and batches have no prototype, it writes each event as
  JSON on its own and from the event's own data, so one it cannot read is counted and costs
  nothing else, and it knows audio nodes by attributes only their interface has, whatever the page
  did to their prototypes or tags. What this covers is set out under [Threat model](#threat-model).
- A tab's page is its top-level document and the frame documents that started under it. A page
  that is prerendering reports once it is shown, with the requests it made meanwhile, a page
  restored from the back/forward cache is shown again with what was observed there, and a frame of
  an earlier page cannot report into the current one. The last six pages of a tab are kept for
  such a return, in session storage, so they outlive the restarts of the background that the
  browser makes after about 30 s without events. Kept pages may take about 0.5 MB per tab and
  1.5 MB for all tabs there, and give way, least recently stored first, when the page a tab shows
  needs the room, but only if that makes room for it. A page keeps up to 1.5 MB of events; later
  ones are counted as lost. What a document reports while it is being unloaded goes to its own
  page: a frame replaced on the page shown, or the page being left, which is kept (Chromium gives
  a top-level document it unloads another frame id; the background knows it by its document id). A
  page remembers the 500 frame documents that reported most recently; in Chromium, events of a
  frame of the shown page that it no longer knows are counted as lost. Requests that only
  `webRequest` sees (elements from markup, `setAttribute` or `innerHTML`) are classified like the
  observer's and are counted once; those made before their document announced itself wait up to 10
  s (5 minutes for a prerendering page), stored in session storage too.
- The background learns which page a tab shows from the relay, which announces its document when
  it starts and when it comes back from the cache. `document.open()` erases the DOM listeners that
  announcement depends on, and a page can stop the event, so the relay adds its listeners again
  whenever the document's content is replaced, and the background does not rely on them alone: it
  asks the tab's top-level document who it is when the tab's URL changes and when the popup
  opens, and in Chromium it takes an active top-level document that reports as the one shown. A
  page whose main thread is busy cannot answer; after 300 ms the popup shows the page stored for
  the tab, and the answer still updates it when it comes. The frames of a page that was
  prerendered wait for that answer, up to 5 s, before they are placed, since the page's top-level
  document may be too busy to announce itself before they do.

- `src/main-world/`: the observer. Wrappers are Proxies that call the original with the same
  arguments and return its result or rethrow its error; observation runs around the call and can
  never throw into the page. Each API has a budget of individually reported calls.
- `src/core/`: event formats, batch validation and the detectors. Pure TypeScript shared with the
  Radar crawler (`@nunchi/extension/core`, `@nunchi/extension/observer-radar`).
- `src/extension/`: relay, background, popup and options.

## Threat model

The observer shares the page's JavaScript realm, so a hostile page can look for a lever no test
has tried yet. What follows is what the observer defends, and what it does not: findings are
judged against this list, and anything under "Not covered" is a known limit, not a defect. The
relay (isolated world), the background and the other extension pages are out of a page's reach.

Covered, in documents where the content scripts start before the page's scripts:

- **Recording.** Page scripts cannot stop, change or forge what the observer records: apart from the
  parsing under "Not covered", it calls only the built-ins it captured when it started, it reads
  the options it passes itself as own properties, and an event a page object makes unreadable is
  dropped alone and counted.
- **Delivery.** Page scripts cannot obtain the channel to the relay, so they cannot read, forge or
  silence batches, nor cancel the observer's delays, which are scheduled tasks and not timers.
  `document.open()`, `document.write()` and `document.writeln()` on a document whose realm the
  observer reached send what it holds before they erase its listeners.
- **The document's start and end.** Only the browser's own `pagehide`, `pageshow` and
  `prerenderingchange` count, and the observer and relay listen for them before any page script
  runs. A page that keeps the last two from its relay (by stopping them after `document.open()`
  erased the relay's listeners) is found out with the document's next report, and the top-level
  document also when the tab's URL changes or the popup opens.
- **Attribution to pages.** Batches of one document do not land on another page of the tab, also
  when a prerendered page's frames report before its top-level document does.
- **Audio graphs.** Which node is which, and every gain the page set, are read through the
  original attributes of each interface, not from the node's prototype, tag or class name.
- **Losses are counted** wherever the code can see them: calls beyond an API's budget, events too
  large, unreadable or undelivered when a document ends, observations that failed, batches beyond
  the relay's rate, and events beyond a page's limits. The popup shows the count.

Not covered:

- **Who made a call.** Scripts are attributed from the call stack, which the page shapes
  (`//# sourceURL`, `Error.prepareStackTrace`, the string and array methods that parse it): a page
  can blame another script for a call or hide which script made it, but not remove the call.
- **URLs and font names.** Local-network requests and font families are recognised with the string
  and `URL` methods the page shares; a page that replaces those can hide them.
- **Realms the observer has not reached.** A same-origin frame is instrumented when the page reads
  its `contentWindow` or `contentDocument`, or when the content scripts start in it, whichever
  comes first. Calls through another way in (`window[0]`, `frames[n]`, a pop-up before its content
  scripts run), and calls of one of these realms' own methods on an observed document, escape. In a
  frame whose globals the page reaches before the content scripts start, the page can also take the
  channel handshake and hide or forge that frame's events.
- **The end of the stack.** A page can make its calls, or remove a frame, at a depth of the call
  stack where the observer's code cannot run. Calls whose observation fails there are counted when
  the observer's own error handler still runs; the last events of a frame removed there are counted
  in the document that contains it, when that is of the same origin and the frame's own `pagehide`
  listener still runs, and lost without a count otherwise.
- **Timers.** In a browser without `scheduler.postTask`, the observer's delays are timers, whose ids
  it shares with the page, and the page can cancel them: queued events then wait for the next
  `document.open()` or the document's end, and a silent audio context is not confirmed.
- **Prerendered pages.** The frames of a prerendered page whose top-level document stays busy for
  more than 5 s after its activation are put on the page shown before it.
- **Counts.** A page can raise the number of lost events, not lower it.

## Install (unpacked)

```sh
pnpm --filter @nunchi/extension build
```

- **Chrome or Edge** (Chrome 119+): open `chrome://extensions` (`edge://extensions`), enable
  developer mode, choose **Load unpacked** and select `packages/extension/dist/chrome`.
- **Firefox** (128+): open `about:debugging#/runtime/this-firefox`, choose **Load Temporary
  Add-on** and select `packages/extension/dist/firefox/manifest.json`. Grant the site access the
  add-on asks for.

## Development

```sh
pnpm --filter @nunchi/extension typecheck
pnpm --filter @nunchi/extension test           # unit tests (no browser)
pnpm --filter @nunchi/extension build
pnpm exec playwright install chromium firefox  # once per machine
pnpm --filter @nunchi/extension test:browser   # builds, then runs the browser tests
```

The browser tests serve a fixture site from memory through Playwright routing and launch the
browsers behind a dead proxy, so no request leaves the machine. Scripts run directly with Node's
TypeScript support (Node 22.18+ or 24).

## Limitations

- Pages can detect the extension: wrapped functions are visible to page scripts, as with any
  API-wrapping extension. What a hostile page can do beyond that is under
  [Threat model](#threat-model); the relay validates and rate-limits whatever arrives.
- After the extension is reloaded or updated, documents that were already open are not observed
  until they are loaded again: the observer never offers its channel twice.
- A page restored from the back/forward cache starts afresh when it is not among the last six
  pages of its tab, or when its tab's kept pages did not fit in session storage (about 0.5 MB per
  tab, 1.5 MB for all tabs) and the background was restarted in between.
- When the tab's top-level document does not answer within 300 ms, the popup shows the page stored
  for the tab, which is the previous page if the new one's announcements were lost as well.
- Workers and service workers are not observed, and neither are `audioprocess` listeners added with
  `addEventListener`.
- Audio gains are judged from what the page asked for. A gain left at its starting value for less
  than 100 ms before the page first changes it counts as never heard, a gain set to an audible
  value counts as heard even when nothing played through it, and a gain with a signal connected to
  its parameter counts as heard even when that signal is zero. Graphs fed only by microphones,
  cameras or media elements are not reported, so a page that plays its synthesized signal through
  a media element is not either.
- No browser test covers prerendering: Chromium does not prerender while a test driver is
  attached. How such a page's documents and requests wait and are placed is covered by unit tests.
- Code in `about:blank` and `about:srcdoc` frames counts as the page's own, also when a third-party
  frame made them: the observer does not record a document's origin.
- Local-network detection works on the host the page asked for. Public names that resolve to
  private addresses are not recognised.
- Thresholds (16×16 canvases, 20 font families) follow published measurements and will produce
  some false positives, for example font pickers or chart exports; those are reported with lower
  confidence.

Owned by track W8 (launch assets).
