# Browser extension

The Nunchi extension shows when the page you are on fingerprints your browser. It watches the
page's API calls, reports what it saw together with the script that did it, and never blocks,
changes or fakes anything.

It runs in Chrome, Edge and Firefox (Manifest V3). The interface is in English and Korean.

## What it detects

| Finding                     | What happened                                                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Hidden audio context        | A sound the page generated, sent to the speakers at zero volume, read back and never heard (recordings and players are not reported) |
| Audio analysis              | A generated test tone read back, live or rendered offline                                                                            |
| Canvas and WebGL readback   | Pixels read back from drawings, typically off-screen and with text                                                                   |
| Graphics card details       | The GPU vendor and model strings, or bulk capability queries                                                                         |
| Font probing                | Many fonts measured to learn which are installed, or the list of installed fonts requested                                           |
| WebRTC address probe        | A connection without audio or video that gathers network addresses through STUN                                                      |
| Local network access        | Requests from a public page to your computer or devices on your network                                                              |
| Upload after fingerprinting | The same script sending data to a server afterwards                                                                                  |

The toolbar badge counts the techniques a page used. It turns red for the two most serious
findings, a hidden audio context and local network access, which also show a notification unless
you turn that off in the options. The popup lists each finding with its facts and the scripts
involved, and can copy the evidence as JSON.

## The AliExpress case

In August 2026 AliExpress pages were found to build a silent audio graph (a sawtooth oscillator
through an analyser and a script processor into a gain node at zero, connected to the output) and
never close it, which kept Bluetooth headsets from switching devices. The extension reports this
pattern as a hidden audio context, shows the chain of nodes, and whether the context is still
running.

Since this finding raises an alarm, it prefers to be right over finding everything: any sound the
page plays in that context, even a short one later, withdraws it. A silent test tone that it
misses still shows as audio analysis.

## Privacy

Nothing the extension observes leaves your device. Its pages cannot open network connections, the
page state lives in session memory and is dropped when the tab closes, and the planned option to
contribute anonymous findings to Radar is shown as unavailable.

## Install

Build it with `pnpm --filter @nunchi/extension build`, then:

- **Chrome or Edge 119+**: open `chrome://extensions`, turn on developer mode, choose **Load
  unpacked** and select `packages/extension/dist/chrome`.
- **Firefox 128+**: open `about:debugging#/runtime/this-firefox`, choose **Load Temporary
  Add-on** and select `packages/extension/dist/firefox/manifest.json`. Grant the site access it
  asks for.

It needs access to all sites, since any page may fingerprint you. The extension README explains
[each permission](/packages/extension/README.md#permissions).

## Limitations

- Ordinary pages and fingerprinting scripts are covered. A page can detect the extension, and one
  written against it can hide from it or feed it false events.
- Workers are not observed. After the extension is reloaded or updated, pages that were open are
  observed once they are loaded again.
- Some measurements, such as font pickers or chart exports, can look like fingerprinting and are
  reported with lower confidence.

The [extension README](/packages/extension/README.md) has the details.
