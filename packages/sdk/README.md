# @nunchi/sdk

Browser SDK that collects raw, reproducible fingerprinting signals declared in
[`registry/signals.yaml`](../../registry/signals.yaml).

**Status: pre-alpha.** The core runner and the `env.navigator` collector exist; the remaining
collectors are built by the SDK tracks.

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
