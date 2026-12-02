# Environment specs

Each `*.yaml` file declares one reproducible collection environment and is validated against
[`schemas/env-spec.schema.json`](../../schemas/env-spec.schema.json) by `pnpm registry:validate`.

- `chromium-linux-swiftshader.yaml`: the deterministic CI reference (software rendering, fixed
  fonts, locale and time zone).

Add one spec per runner you support (Android emulator images, iOS simulator runtimes, lab devices).
A spec names the runner and pins everything that changes raw values: OS build, browser build,
locale, time zone, font set, GPU backend, screen geometry and theme.
