# W1 contract proposals (SDK core and environment collectors)

Track W1 owns `packages/sdk` core, transport, execution contexts and the env, css, engine,
hardware, consent, storage, ext and behaviour collectors. This file lists the contract and CI
changes W1 needs or recommends. The contract owner decides; nothing here is applied to
`schemas/`, `docs/specs/`, `docs/adr/` or `.github/` by W1.

Status legend: **applied in W1 PRs** (within the track's own registry entries, per the pending
`docs/registry-edits-in-tracks` rule), **proposed** (needs the contract owner), **for W3/W5**
(another track implements it).

## 1. Registry entries of the W1 signals (applied in W1 PRs)

Each collector PR updates only the entries of the signals it implements:

| Field         | Change                                                                             |
| ------------- | ---------------------------------------------------------------------------------- |
| `status`      | `planned` → `implemented` (39 signals); `ext.dom-traces` stays `research` (T4)     |
| `timeoutMs`   | the collector's per-run timeout                                                    |
| `params`      | the collector's fixed parameters (probe lists, inputs), equal by test              |
| `raw`         | every raw field with `type`, `nullable`, `unit`, `description` (`env.screen` kept) |
| `blobs`       | event and sensor streams (`application/vnd.nunchi.events-f64le`)                   |
| `sideEffects` | `engine.context-consistency` gains `must_release_gpu` (it reads WebGL strings)     |

- `pnpm registry:validate && pnpm codegen` is run; generated files change only in `status`.
- `test/registry.test.ts` now also compares `timeoutMs`, `requires`, `repeat` and `params` of
  every collector with its entry, so parameters cannot drift from the reproducibility contract
  (ADR 0002 §5).
- **Proposed**: whether these updates bump `registryVersion` (0.2.0 → 0.3.0). Suggest one bump by
  the contract owner after the W1 and W2 entries land, to avoid conflicts between tracks.

## 2. Collect payload and transport (`docs/specs/collect-payload.md`) — proposed

### 2.1 How compression is signalled

The SDK gzips bodies with `CompressionStream`. `fetch` sends `Content-Encoding: gzip`;
`navigator.sendBeacon` cannot set headers, so beacon URLs carry `?encoding=gzip`. Beacon URLs
also carry `transport=beacon` (diagnostic only). Proposed spec text:

> Compressed bodies are signalled by `Content-Encoding: gzip` or the query parameter
> `encoding=gzip`. Ingest also accepts a body that starts with the gzip magic number (`1f 8b`).
> Unknown query parameters are ignored.

### 2.2 Blob refs are content addresses

The SDK sets every blob's `ref` to its SHA-256 (lowercase hex), so `ref == sha256`, raw values
point at blobs by hash, and identical artifacts from repeated runs or several collectors are sent
once. W5 already assumes `blobRefs` are SHA-256. Proposed: state it in the spec and the schema
description of `blob.ref`.

### 2.3 Non-finite numbers in raw values

The spec says non-finite numbers travel as blobs. That fits sample arrays, not scalars such as
`battery.dischargingTime = Infinity`, `downlinkMax = Infinity` or `Math.acosh(0.5) = NaN`.
`JSON.stringify` turns them into `null` and drops the sign of `-0`, which loses information. The
SDK writes scalar `NaN`, `Infinity`, `-Infinity` and `-0` as those strings
(`core/probe.ts` `rawNumber`). Proposed spec text:

> Scalar non-finite numbers and negative zero inside `raw` are written as the strings `"NaN"`,
> `"Infinity"`, `"-Infinity"` and `"-0"`. Large numeric arrays still travel as blobs.

### 2.4 Context of skipped collectors

`skipped[]` has no `ctx`. A worker's `context` or `unsupported` skip would contradict the
window's result for the same id, so the SDK reports skips of the window run only. Proposed: an
optional `ctx` on `skipped[]` items (schema `collect-payload`, all three languages).

### 2.5 Follow-up payloads and the nonce (also for W3)

One page can send up to three payloads: the main run, the interaction phase (T2 signals after
the first trusted interaction: `mode: delta`, same `planId` and `envDigest`, new `payloadId`) and
a consent phase (`collectAfterConsent`, T3 signals, `mode: delta`). A nonce reused with a
different `payloadId` is a replay (409). Proposed: the `/collect` answer may carry
`{"status": "stored", "nonce": "<next>"}`; the SDK uses that nonce for the page's next payload
and otherwise the page nonce. W3 implements the answer field; the spec documents it.

### 2.6 Large blobs

Blobs above 4 MiB are not uploaded: the collector fails with `BlobTooLargeError`. No W1 signal
produces one. If W2 needs it, proposed: `PUT <endpoint>/blobs/<sha256>` with `encoding: upload`.

## 3. Execution contexts — proposed

Add `sharedworker` to the `ctx` enum (collect payload) and the registry `contexts` enum. Today the
shared-worker snapshot of `engine.context-consistency` reports `ctx: worker` and is told apart by
`raw.globalScope` (`[object SharedWorkerGlobalScope]`).

## 4. Registry schema — proposed

- `sideEffects`: add `writes_storage` (`storage.persistence-audit` writes an audit id to
  localStorage, IndexedDB, Cache Storage and OPFS) and `starts_sensor` (`hw.generic-sensors`
  starts Generic Sensor objects for 300 ms).
- `raw[].type`: tuples such as `[code, key]` and `[timeStamp, flag]` are documented as `object[]`;
  an `array[]` type would be more precise.

## 5. Collection plan — for W3, W4

- Plans may list T2 and T3 ids: the SDK defers T2 signals to the interaction phase and runs T3
  ones only after consent.
- W4's proposed `collection-plan.probes` (token, ICE servers, resolver and CSS probe URLs) needs a
  way into collectors: W1 can add `CollectContext.plan` once the field exists.

## 6. CI — proposed (`.github/workflows/ci.yml`)

The `ts` job runs Vitest only. The Playwright suite (`pnpm --filter @nunchi/sdk test:browser`, 78
tests on Chromium, Firefox and WebKit) needs its own job, added to `ci-ok.needs`:

```yaml
sdk-browser:
  name: sdk browser tests
  needs: changes
  if: needs.changes.outputs.ts == 'true'
  runs-on: ubuntu-latest
  steps:
    - uses: actions/checkout@v4
    - uses: pnpm/action-setup@v4
    - uses: actions/setup-node@v4
      with:
        node-version: 24
        cache: pnpm
    - run: pnpm install --frozen-lockfile
    - run: pnpm --filter @nunchi/sdk exec playwright install --with-deps chromium firefox webkit
    - run: pnpm --filter @nunchi/sdk test:browser
```

Playwright output stays in `packages/sdk/node_modules/.cache/playwright`, so no `.gitignore`
change is needed.

## 7. Notes for other tracks

- **W2**: Firefox writes engine diagnostics for standard API use that the browser harness allows
  (`KNOWN_ENGINE_WARNINGS`): CompressionStream ("microtasks … reordered"), every deliberate
  `WEBGL_lose_context` release ("WebGL context was lost.") and motion-sensor listeners.
- **W5**: automation emulation leaks seen in the browser tests, candidates for consistency rules
  (plan §5.7 #12, #23): Playwright's user-agent override does not reach Chromium's shared worker
  (`HeadlessChrome` there); its locale override does not reach Firefox's service worker
  (`languages` differ); its WebKit screen emulation does not reach child frames
  (`engine.lie-detection.cleanFrameMismatches` lists `screen.width`, `screen.height`); headless
  Chromium reports `Notification.permission = denied` while `permissions.query` says `prompt`.
