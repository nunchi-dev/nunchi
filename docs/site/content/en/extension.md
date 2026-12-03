# Browser extension

The Nunchi extension shows when the page you are on fingerprints your browser. It watches the
page's API calls, reports what it saw together with the script that did it, and never blocks,
changes or fakes anything.

It runs in Chrome, Edge and Firefox (Manifest V3). The interface is in English and Korean.

## What it detects

| Finding                     | What happened                                                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hidden audio context        | A sound the page generated, connected to the speakers at zero volume and analysed while the output stays busy (recordings and players are not reported) |
| Audio analysis              | A generated test tone read back, live or rendered offline                                                                                               |
| Canvas and WebGL readback   | Pixels read back from drawings, typically off-screen and with text                                                                                      |
| Graphics card details       | The GPU vendor and model strings, or bulk capability queries                                                                                            |
| Font probing                | Many fonts measured to learn which are installed                                                                                                        |
| WebRTC address probe        | A connection without audio or video that gathers network addresses through STUN                                                                         |
| Local network access        | Requests from a public page to your computer or devices on your network                                                                                 |
| Upload after fingerprinting | The same script sending data to a server afterwards                                                                                                     |

The toolbar badge counts the techniques a page used. The popup lists each finding with its facts
and the scripts involved, and can copy the evidence as JSON.

## The AliExpress case

In August 2026 AliExpress pages were found to build a silent audio graph (a sawtooth oscillator
through an analyser and a script processor into a gain node at zero, connected to the output) and
never close it, which kept Bluetooth headsets from switching devices. The extension reports this
pattern as a hidden audio context, shows the chain of nodes, and whether the context is still
running.

## Privacy

Nothing the extension observes leaves your device. Its pages cannot open network connections, the
page state lives in session memory and is dropped when the tab closes, and the planned option to
contribute anonymous findings to Radar is shown as unavailable.

## Install

Build it with `pnpm --filter @nunchi/extension build`, then:

- **Chrome or Edge**: open `chrome://extensions`, turn on developer mode, choose **Load unpacked**
  and select `packages/extension/dist/chrome`.
- **Firefox 128+**: open `about:debugging#/runtime/this-firefox`, choose **Load Temporary
  Add-on** and select `packages/extension/dist/firefox/manifest.json`.

## Limitations

Pages can detect API-wrapping extensions; workers are not observed; some measurements, such as
font pickers or chart exports, can look like fingerprinting and are reported with lower confidence.
The [extension README](/packages/extension/README.md) has the details.
