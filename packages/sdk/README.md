# @nunchi/sdk

Browser SDK that collects raw, reproducible fingerprinting signals declared in
[`registry/signals.yaml`](../../registry/signals.yaml).

**Status: pre-alpha.** Not published to npm. Its payloads go to the capture server in
[`server`](../../server), as the [demo](../demo) sends them; the tests here use a mock one. The
runner, the scheduler, the transport and duplicate-collection prevention are in place, with
collectors for every category below. Browser signals that the registry marks `planned` have no
collector yet.

`networkCollectors` (`media.ice`) is left out of the default `collectors` on purpose, and a page
that wants it passes it: `collectors: [...collectors, ...networkCollectors]`. When the collection
plan gives it the deployment's STUN and TURN servers, it is the only collector that connects to
servers outside the page, and the public address in its srflx candidate can be one that a VPN or
proxy hides from the page's other requests; without servers it gathers host candidates only, which
can include a private address once the page holds camera or microphone access. A Content Security
Policy cannot allow or block these connections (`connect-src` does not apply to STUN and TURN, and
no browser implements the `webrtc` directive), so leaving `networkCollectors` out is the only way
to turn them off, and the page's privacy notice has to cover the connection and the address.

## Concepts

- **Collector**: reads one registry signal. Its `id`, `version`, `tier`, `stability`, `cost` and
  `contexts` must match the registry entry (enforced by `test/registry.test.ts`).
- **Runner**: runs eligible collectors concurrently, skips those above the consented tier or
  missing a requirement, enforces per-collector timeouts, records error names and messages, measures
  duration, repeats noisy collectors and keeps every run when they disagree, and always calls
  `cleanup()`.
- **Raw first**: collectors return values exactly as observed. Absent properties are `null`;
  hashing happens on the server ([ADR 0002](../../docs/adr/0002-raw-evidence-first.md)).

```ts
import { collectors, currentEnvironment, runCollectors } from '@nunchi/sdk';

const report = await runCollectors(collectors, {
  env: currentEnvironment(),
  context: 'window',
  consentTier: 'T1',
});
```

## Running on a page

`collect(options)` asks the server for a plan, runs the collectors it lists and sends their results
(`NunchiOptions` in `src/core/client.ts`; [collect payload](../../docs/specs/collect-payload.md)).

- **Stopping.** A page that lets its visitor delete the visit, or take back their consent, passes
  `signal`, an `AbortSignal`. Once it aborts, no collector starts and nothing more is sent: requests,
  collectors and probes under way are aborted, no retry or `pagehide` beacon follows, what the
  interaction phase recorded is forgotten, and what the tab keeps for a later page is dropped. That
  holds after `collect()` has resolved, too. Calls that share a run stop it with the signal of any
  of them; a call after that starts a new run.
- **Probes.** The main run executes the `probes` of its plan
  ([probe parameters](../../docs/specs/dedup.md#probe-parameters)) and ends them, within 5 s, before
  it sends the payload that uses up their nonce. CSS probes cut off at that limit take up to 2 s more
  to tell the server so (issue #83). When the visitor leaves meanwhile, a `pagehide`
  beacon takes the payload if the browser allows one of its size: Chromium and WebKit take about
  64 KiB, so a full first run is lost there. `onProbes` then gets what they requested, for a
  page that shows its visitor what was sent. `iceServers` go to `media.ice`, which runs only
  when the page passes `networkCollectors`. The CSS probes need their markup on the page: one that
  does not render them on the server passes `cssProbeMarkup`, which gives the markup for a
  stylesheet URL (`embedMarkup` of `@nunchi/css-probes`); the SDK keeps it out of sight, out of
  reach and out of the layout. On another origin than the API's it asks for the stylesheet with
  CORS, so that the browser lists its loads and the SDK knows when they are over. A page with a
  Content Security Policy has to allow the probes.

## Registering collectors

Collectors are grouped by registry category. Each directory under `src/collectors/` has an
`index.ts` that exports one array named after the category:

| Directory   | Export               | Catalog                                     |
| ----------- | -------------------- | ------------------------------------------- |
| `env/`      | `envCollectors`      | B1–B12                                      |
| `css/`      | `cssCollectors`      | C1–C5                                       |
| `render/`   | `renderCollectors`   | R1–R9                                       |
| `audio/`    | `audioCollectors`    | A1–A9 (A8 is T3)                            |
| `media/`    | `mediaCollectors`    | M1–M6                                       |
| `network/`  | `networkCollectors`  | M6 `media.ice`, opt-in: not in `collectors` |
| `engine/`   | `engineCollectors`   | J1–J8                                       |
| `hardware/` | `hardwareCollectors` | H1–H3                                       |
| `consent/`  | `consentCollectors`  | H4–H6 (T3: hardware only)                   |
| `storage/`  | `storageCollectors`  | S1, S4 (S4 is T3)                           |
| `ext/`      | `extCollectors`      | E1, E2, E5                                  |
| `behavior/` | `behaviorCollectors` | K1–K5 (timings only, never key values)      |

A T3 collector runs only after consent, whatever its directory: the runner skips it until
`consentTier` is T3 and `grantedPermissions` holds every permission name it needs, as your consent
interface grants them (`collectAfterConsent`, or `collect` with both options). `consent/` holds
the hardware ones. A name is the consent you collected, not always a browser prompt:
`notifications` opens S4, which reads existing push subscriptions and shows no prompt.

| Permission name                                                            | Opens                                  |
| -------------------------------------------------------------------------- | -------------------------------------- |
| `window-management`                                                        | H4 `hw.screen-details`                 |
| all of `camera`, `microphone`, `usb`, `hid`, `serial`, `bluetooth`, `midi` | H5 `hw.device-list`                    |
| `geolocation`                                                              | H6 `hw.geolocation`                    |
| `microphone`                                                               | A8 `audio.mic-track`                   |
| `encrypted-media`                                                          | M3 `media.eme`                         |
| `notifications`                                                            | S4 `storage.push-endpoint` (no prompt) |
| `microphone` and `acoustic-response`, at T4                                | A9 `audio.acoustic-response`           |

A T4 collector runs only in research mode, when the visitor consented to tier T4: the registry's
`research` signals (R9 `render.gpu-timing`, A3 `audio.decode`, A9 `audio.acoustic-response`, E2
`ext.dom-traces`) and A5 `audio.live.fft`. None of them runs at the default tier T1. A9 plays a
one-second sweep that the visitor hears and listens with the microphone, so it also needs the
`microphone` grant, `ACOUSTIC_RESPONSE_GRANT` (`acoustic-response`) and a user gesture, and it
runs only from `collectAfterConsent` (`requires.consentCall`): call it with `consentTier: 'T4'` and
both grants in the consent button's click handler itself, and in no other handler, before anything
else waits. A9 then starts at once, before the T3 reads and without waiting for idle time, and
it is skipped if the click has stopped counting right before it starts. The rest of that run waits
for no idle period either, and `phases` reports A9's time as `consent-click`. It runs together with the
T3 reads (pass `ids: ['audio.acoustic-response']` for A9 alone). Where the browser has
`navigator.userActivation.isActive`, a call made when the click no longer counts (Safari keeps it
for about a second) skips A9 with reason `user-activation`. `collect()` and its interaction phase
never run A9, whatever the tier, so no unrelated first key press or click starts the sweep; its
payload lists A9 as skipped with reason `user-activation`. A9 and
`render.gpu-timing` do not run in a hidden page, and research collectors run one at a time.

`src/collectors/index.ts` merges the arrays: a new category adds one import line and one spread
line. The merged `collectors` list is sorted by registry position, so the spread order does not
matter. `test/core/registration.test.ts` checks the order, uniqueness and categories.

Tests mirror the layout: unit tests in `test/collectors/<category>/`, browser tests in
`test/browser/<category>/`.

## Testing

- `pnpm test`: unit tests (Vitest, Node). Collectors read web APIs from an injected
  `CollectEnvironment`, so `test/fake-env.ts` can stand in for a browser.
- `pnpm test:browser`: builds `dist/` and runs `test/browser/**/*.spec.ts` with Playwright in
  Chromium, Firefox and WebKit. Install the browsers once with `pnpm exec playwright install`.

The browser suite uses a shared harness (`test/browser/harness.ts`) and a mock ingest server
(`test/browser/server.mjs`):

- The server serves `dist/` at `/sdk/`, the harness page at `/harness.html` (which loads the SDK
  as `window.__nunchiSdk`) and mocks `POST /nunchi/plan` and `POST /nunchi/collect` from the
  contracts in `schemas/`. Its state is namespaced by session id.
- `harness.run({ ids, consentTier })` runs collectors in the page; `harness.captured()` returns
  the plan and collect requests the mock received; `harness.configure()` changes the mock's
  behaviour for this test (plan mode, collect delay).
- A guard counts calls to APIs that can show a permission prompt, a dialog or a popup.
  `harness.expectClean()` asserts the side-effect checklist (plan §7.5): no prompt-capable calls,
  no console errors or warnings, no uncaught errors, no requests outside the test origin.
