# Getting started

Nunchi is one repository with TypeScript, Go and Python parts.

## Requirements

- Node.js 22.18 or later (24 LTS recommended) with pnpm through Corepack
- Go 1.26 or later, for the capture server
- Python 3.11 or later with [uv](https://docs.astral.sh/uv/), for the analysis package

## Build and test

```sh
git clone https://github.com/nunchi-dev/nunchi.git
cd nunchi
pnpm install
pnpm registry:validate   # checks registry/signals.yaml
pnpm lint && pnpm typecheck && pnpm test
pnpm build
(cd server && go test ./...)
(cd analysis && uv sync && uv run pytest)
```

## Try the browser extension

```sh
pnpm --filter @nunchi/extension build
```

Load `packages/extension/dist/chrome` as an unpacked extension in Chrome or Edge, or
`packages/extension/dist/firefox/manifest.json` as a temporary add-on in Firefox. Details are on
the [extension page](extension.md).

## Run the Radar self-test

```sh
pnpm --filter @nunchi/radar exec playwright install chromium
pnpm --filter @nunchi/radar selftest
```

The self-test crawls 100 synthetic sites served on your own machine and checks the results against
their known ground truth. See [Radar](radar.md).

## Contributing

Read [CONTRIBUTING.md](/CONTRIBUTING.md) first: trunk-based development, Conventional Commits,
squash merges and a Developer Certificate of Origin sign-off. Shared contracts (signal registry,
schemas, specifications) change through their own process.
