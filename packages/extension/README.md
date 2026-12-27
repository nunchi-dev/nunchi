# @nunchi/extension

Browser extension (Manifest V3; Chrome, Edge and Firefox) that shows when the page you are on
fingerprints your browser. It watches the page's API calls, groups them per page, and reports what
it saw with the script that did it. It observes only: it never blocks, alters or fakes anything
([ADR 0004](../../docs/adr/0004-scope-guard.md)).

**Status: pre-alpha.** Not published in any extension store; load it unpacked. What the stores
need, and how to package for them, is in [store/](store/README.md).

## What it detects

| Finding                     | Triggered by                                                                                                                                                                    | Severity |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `audio.hidden-context`      | A live `AudioContext` in which the page reads a signal it made, with every path to the speakers through a zero-gain `GainNode`, and which is never heard (the AliExpress graph) | high     |
| `audio.oscillator-readback` | An oscillator analysed and read back (`AnalyserNode` data, `ScriptProcessorNode` callback) in a live context                                                                    | medium   |
| `audio.offline-render`      | An `OfflineAudioContext` rendering an oscillator graph, such as the classic triangle 10 kHz + `DynamicsCompressorNode` fingerprint                                              | medium   |
| `canvas.readback`           | `toDataURL`, `toBlob`, `getImageData` or `convertToBlob` on a canvas of at least 16×16 in a lossless format; confidence rises with drawn text and off-screen canvases           | medium   |
| `webgl.parameters`          | Reads of `UNMASKED_VENDOR_WEBGL` / `UNMASKED_RENDERER_WEBGL`, bulk extension and shader-precision queries, WebGPU adapter info                                                  | medium   |
| `webgl.readback`            | `readPixels` or image export of a WebGL canvas                                                                                                                                  | medium   |
| `fonts.probing`             | At least 20 distinct font families measured (canvas `measureText`, element styles, `document.fonts.check`), or `queryLocalFonts()`                                              | medium   |
| `webrtc.ice-probe`          | A peer connection that gathers ICE candidates without audio or video, with its STUN/TURN servers                                                                                | medium   |
| `local-network.request`     | Requests from a public page to loopback, private, link-local or `.local` addresses (fetch, XHR, WebSocket, beacons, elements from scripts or markup, STUN/TURN)                 | high     |
| `server-side.upload`        | A request carrying data sent by a script after its own fingerprinting calls                                                                                                     | low      |

The AliExpress case (August 2026, [research note](../../docs/research/aliexpress-webaudio-2026.md))
is the reference test: a sawtooth `OscillatorNode` → `AnalyserNode` → `ScriptProcessorNode(4096)` →
`GainNode(0)` → `destination`, read with `getFloatFrequencyData` and never closed. The extension
shows it as a hidden audio context with that exact chain, whether the context is still running and
which script built it.

A context is reported as hidden when the page reads what it does (through an analyser, or a
processor with a handler) while a signal the page made reaches both that node and the speakers, but
the speakers only through gains at zero; when the context ran then or after; and when it is not
heard within a second, or until the page closes it. The graph is judged when it is read, so what
the page does to it afterwards (disconnecting the oscillator, suspending or closing the context,
leaving the nodes for the browser to collect) does not hide that it read an oscillator: that is
reported at least as analysed. The hidden context itself is withdrawn if the change makes it count
as heard, as disconnecting the input of a processor that is connected to the speakers does.

A context is heard once a connection, the start of a source or a change of a gain (automation
included) gives a source an open path to the speakers, or a processor or worklet without an input,
which may play a signal of its own. That holds for good, so a sound withdraws the finding however
short it is and whenever it comes. A gain the page has not set counts as open once the script that
connected it has run, since pages connect first and mute after. A gain driven by a signal connected
to its parameter (an envelope, as Tone.js builds one) counts as open, and so does a context with
more than 128 nodes or 256 connections, beyond which its graph is not followed.

The finding prefers to be right over finding everything, since it shows a red badge and a
notification: a graph it misses is still reported as an analysed oscillator
(`audio.oscillator-readback`). It misses, among others, a graph muted by a later script than the one
that connected it, or by a value scheduled ahead of time (`setValueAtTime(0, currentTime + 0.05)`);
one whose oscillator is disconnected before it is read; and, in Chromium, one whose context is
closed or suspended right before it is read, in the same script run.

Only a signal the page made itself can be a fingerprint: an oscillator, or a buffer or constant
source. A graph that reads live or media input alone (microphone, camera, media elements) is not
reported, whatever zero gain it ends in, since recording apps mute their processor that way; nor is
a silent one that nobody reads, which keeps a context alive; nor is a processor without an input,
so a page that computes its signal in one is missed.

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

## Permissions

- **Access to all `http` and `https` sites**: the observer runs in every page and frame.
- **`storage`**: page state and settings, on the device.
- **`notifications`**: see above; can be turned off in the options.
- **`webRequest`**: requests to local-network addresses that no script makes (elements from markup).
  It observes them; it blocks and changes nothing.
- **`webNavigation`** (Chromium only): to find the top-level document that contains a frame, so that
  what the frame does is shown for the right page. Chromium does not say it any other way, and
  without it the frames of a prerendered page land on the page before. The background calls
  `webNavigation.getFrame` when a frame document starts, for that document and the ones around it,
  and reads three fields of the answer: the parent frame's id, the parent document's id and the
  kind of frame. It stores none of them, does not read the URL that comes along, and listens to no
  navigation event. Firefox does not prerender and is not asked for the permission.

Chromium shows two install warnings, for the site access ("Read and change all your data on all
websites") and for the notifications. `webNavigation` adds none: on its own it would be "Read your
browsing history", which the site access already includes (checked with Chromium 159, with and
without the permission).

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
  acknowledges it and never after that. The relay acknowledges every event on the channel; a
  delivery or ping it did not acknowledge keeps the batch, and the next batch, hello or flush tries
  the channel again with everything kept. Batches are split to stay within the relay's limits. The
  observer sends what it has every 200 ms and when the browser hides the document (`pagehide`).
  Reopening a document erases that listener, so it is added again after `document.open()`,
  `document.write()` and `document.writeln()`. What is queued goes out before them, at most once per
  200 ms for writes of script elements while the document loads, which mostly reopen nothing, and
  once for all other calls. An event that cannot be read on the page's stack is tried again in
  the next scheduled flush, and counted as lost if it fails there too.
- The page shares the built-in objects with the observer and can change them while it runs: add
  `toJSON`, getters or setters to `Object.prototype`, replace array, string, collection or regular
  expression methods, or globals such as `JSON`, `Math` and `Number`. The observer calls only what
  it captured when it started; its events and batches have no prototype, it writes each event as
  JSON on its own and from the event's own data, so one it cannot read costs nothing else, and it
  knows objects by attributes only their interface has, whatever the page did to their prototypes
  or tags. What this covers is set out under [Threat model](#threat-model).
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
  frame of the shown page that it no longer knows are counted as lost. It also remembers the
  origin of the 1000 observer documents (top-level, frame, `about:blank` and srcdoc) that reported
  most recently; a forgotten one keeps its events and takes the origin of its next batch. Requests that only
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
  the tab, and the answer still updates it when it comes.
- A frame goes to the page of the top-level document that contains it, which Chromium tells
  (`webNavigation.getFrame`, see [Permissions](#permissions)). The cross-site frames of a page that
  was prerendered load when it is activated, and can report before its top-level document, whose
  main thread may be busy, announces itself; they then wait for it, and what they observe is kept
  for up to 20 s. Where Chromium does not know the frame (it is gone, or a `blob:` or `javascript:`
  one), it goes to the page shown when it announced itself.

- `src/main-world/`: the observer. Wrappers are Proxies that call the original with the same
  arguments and return its result or rethrow its error; observation runs around the call and can
  never throw into the page. Each API has a budget of individually reported calls.
- `src/core/`: event formats, batch validation and the detectors. Pure TypeScript shared with the
  Radar crawler (`@nunchi/extension/core`, `@nunchi/extension/observer-radar`).
- `src/extension/`: relay, background, popup and options.

## Threat model

The observer runs in the page's own JavaScript realm. It does not withstand a page written against
it, and does not promise to: there, such a page can always find another lever, and guarding against
each one adds code that gets in the way of ordinary pages. So the extension says what it observed,
never that nothing else happened. The relay (isolated world), the background and the other extension
pages are out of a page's reach.

Covered: ordinary pages and fingerprinting scripts, in documents where the content scripts start
before the page's scripts. That includes scripts that wrap or replace built-ins and prototypes for
reasons of their own, such as polyfills, anti-tamper code and generic stealth:

- **Recording.** Apart from the parsing under "Not covered", the observer calls only the built-ins it
  captured when it started and reads its own objects as own data, so replaced methods, `toJSON`,
  getters and setters do not change what it records. What an object is (an audio node, an offline
  context, a canvas, a request) is read through the original attributes of each interface, not from
  its prototype, tag or class name.
- **Delivery.** Documents rebuilt with `document.open()`, `document.write()` or
  `document.writeln()`, and frames removed right after they fingerprint. The observer's delays are scheduled tasks, so a page that clears every timer
  does not cancel them.
- **Attribution to pages.** What a document reports lands on the page that contains it, also when a
  prerendered page's frames report before its busy top-level document does, or when a page comes
  back from the back/forward cache.
- **Losses are counted** where the code can see them: calls beyond an API's budget, events too large
  or unreadable, observations that failed, batches beyond the relay's rate, and events beyond a
  page's limits. The popup shows the count.

Not covered:

- **A page that targets this extension.** It can hide from the observer or feed it false events: by
  calling `Symbol.for('nunchi.observer')` or the observer's hooks to make it act, by measuring out
  the call stack so that the observer's code fails, by stopping the events it listens for, or in
  ways nobody has thought of.
- **Who made a call.** Scripts are attributed from the call stack, which the page shapes
  (`//# sourceURL`, `Error.prepareStackTrace`, the string and array methods that parse it).
- **URLs and font names.** Local-network requests and font families are recognised with the string
  and `URL` methods the page shares; a page that replaces those can hide them. Worker script URLs
  are parsed with the original `URL`, so a page that replaces it still has each start counted
  with its URL, but one that breaks the string methods can make it a start of unknown origin.
- **Realms the observer has not reached.** A same-origin frame is instrumented when the page reads
  its `contentWindow` or `contentDocument`, or when the content scripts start in it, whichever
  comes first. Calls through another way in (`window[0]`, `frames[n]`, a pop-up before its content
  scripts run) escape.
- **The last moments of a frame.** What a frame recorded is lost, without a count, when it goes away
  while its relay cannot take it.
- **Timers.** In a browser without `scheduler.postTask`, the observer's delays are timers, whose ids
  it shares with the page, and the page can cancel them.
- **Busy prerendered pages.** When the top-level document of a page that was prerendered stays busy
  for more than 20 s after its activation, what its frames report until it announces itself is
  counted as lost. And a `blob:` or `javascript:` frame of such a page, or a frame inside one,
  which Chromium's `webNavigation` knows nothing about, is put on the page shown before when it
  reports first.
- **Some ways to rebuild a document.** What a document recorded since it was last sent is lost when
  it is reopened and then removed within one task by a second call in 200 ms (writes of script
  elements while the document loads count apart from the others), or by `document.open()`
  or `document.write()` of another realm called on it (`Document.prototype.write.call(...)`).

## Install (unpacked)

```sh
pnpm --filter @nunchi/extension build
```

- **Chrome or Edge** (Chrome 119+): open `chrome://extensions` (`edge://extensions`), enable
  developer mode, choose **Load unpacked** and select `packages/extension/dist/chrome`.
- **Firefox** (140+): open `about:debugging#/runtime/this-firefox`, choose **Load Temporary
  Add-on** and select `packages/extension/dist/firefox/manifest.json`. Grant the site access the
  add-on asks for.

## Development

```sh
pnpm --filter @nunchi/extension typecheck
pnpm --filter @nunchi/extension test           # unit tests (no browser)
pnpm --filter @nunchi/extension build
pnpm exec playwright install chromium firefox  # once per machine
pnpm --filter @nunchi/extension test:browser   # builds, then runs the browser tests
pnpm --filter @nunchi/extension package        # store archives in dist/store (store/README.md)
```

The browser tests serve a fixture site from memory through Playwright routing and launch the
browsers behind a dead proxy, so no request leaves the machine. Scripts run directly with Node's
TypeScript support (Node 22.18+ or 24).

## Limitations

- Pages can detect the extension: wrapped functions are visible to page scripts, as with any
  API-wrapping extension. A page written against it can hide from it or feed it false events (see
  [Threat model](#threat-model)); the relay validates and rate-limits whatever arrives.
- After the extension is reloaded or updated, documents that were already open are not observed
  until they are loaded again: the observer never offers its channel twice.
- A page restored from the back/forward cache starts afresh when it is not among the last six
  pages of its tab, or when its tab's kept pages did not fit in session storage (about 0.5 MB per
  tab, 1.5 MB for all tabs) and the background was restarted in between.
- When the tab's top-level document does not answer within 300 ms, the popup shows the page stored
  for the tab, which is the previous page if the new one's announcements were lost as well.
- Code in workers, service workers and worklets is not observed: a content script does not run in
  them, and putting the observer into one would change what the page runs. The observer records
  each one the page starts (`worker.start`: what kind, from where, by which script) and the popup
  says how many, so a page where code ran out of view does not read as clean. A start that starts
  nothing new counts once: the same shared worker (script and name, as the browser turns the name
  into text) again, the same service worker script registered again for the same scope, and more
  modules in the same worklet. Starts in the page's same-origin frames share that count, since they
  reach the same shared and service workers. A start whose name or scope cannot be read without
  running the page's getters (a getter, a proxy that throws), or whose name or URL was cut for its
  event, counts each time. A scope the page names is resolved against the page, as the browser
  does. Only starts in a document count: a worker started inside a worker, and worklets made by
  APIs the observer does not hook (`sharedStorage.createWorklet()`), are not seen; a script given
  as a Trusted Types URL counts with an unknown origin and no URL. `audioprocess` listeners added
  with `addEventListener` are not observed either.
- Audio gains are judged from what the page asked for. A gain the page sets counts as heard when a
  source plays into it, even when that source is silent itself; one scheduled to drift to zero
  (`setTargetAtTime`) counts as open from then on. A source whose end the page did not ask for (a
  buffer that played out) counts as playing. Graphs fed only by microphones, cameras or media
  elements are not reported, so a page that plays its synthesized signal through a media element is
  not either.
- Chromium does not prerender while a test driver is attached, so one browser test, of where a
  prerendered page's frames are placed, drives the browser without one; how such a page's requests
  wait is covered by unit tests only.
- Code in `about:blank` and `about:srcdoc` frames belongs to the origin the browser gives that
  document, which is the origin of the frame that made it: a third-party frame's blank documents,
  also those nested in other blank ones, are shown as that party's. A sandboxed `srcdoc` document
  has no origin of its own, but only the frame that holds it can write it, so its code is that
  frame's, shown as inline in a sandboxed frame when it is the page's. A blank document made in a
  `data:` frame or in a window a sandboxed frame opened, and a sandboxed `srcdoc` inside another
  sandboxed frame, are shown as of a sandboxed or unknown-origin frame, neither the page's nor a
  site's. A blank frame that a third-party script running in the page itself makes, such as an ad
  tag's "friendly iframe", has the page's origin, so the code written into it still counts as the
  page's: nothing the browser tells shows who wrote it. The browser tests check blank, nested blank,
  `srcdoc`, sandboxed `srcdoc` and a `data:` frame's blank frames with the built extension in
  Chromium and in Firefox, where the test driver cannot load extensions and the test installs it
  through Firefox's remote debugging protocol. Both browsers put the extension into frames with
  an opaque origin only because the manifest asks for it (`match_origin_as_fallback`, Firefox 128
  and later).
- Local-network detection works on the host the page asked for. Public names that resolve to
  private addresses are not recognised.
- Thresholds (16×16 canvases, 20 font families) follow published measurements and will produce
  some false positives, for example font pickers or chart exports; those are reported with lower
  confidence.

Owned by track W8 (launch assets).
