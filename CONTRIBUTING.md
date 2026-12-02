# Contributing to Nunchi

Thanks for your interest. Nunchi is pre-alpha: interfaces can change without notice until 1.0.

## Ground rules

- **Scope guard.** We welcome collection, capture, analysis and detection work. We do not accept
  features whose purpose is to evade detection or to present a spoofed fingerprint to third-party
  sites ([ADR 0004](docs/adr/0004-scope-guard.md)).
- **Raw first.** Every signal stores its raw values losslessly. Hashes and fingerprints are derived
  and must be recomputable from the raw record ([ADR 0002](docs/adr/0002-raw-evidence-first.md)).
- **Registry first.** Every signal is declared in [`registry/signals.yaml`](registry/signals.yaml)
  before its code lands.

## Development setup

| Area                                  | Toolchain                                                       | Commands                                                                          |
| ------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| TypeScript (`packages/*`, `scripts/`) | Node.js 22.12+ (24 LTS recommended), pnpm via `corepack enable` | `pnpm install`, `pnpm lint`, `pnpm typecheck`, `pnpm test`                        |
| Registry and code generation          | Node.js                                                         | `pnpm registry:validate`, `pnpm codegen`, `pnpm codegen:check`                    |
| Go (`server/`)                        | Go 1.25+                                                        | `go vet ./...`, `go test ./...`, `gofmt -l .`                                     |
| Python (`analysis/`)                  | Python 3.11+, uv                                                | `uv sync`, `uv run ruff format --check .`, `uv run ruff check .`, `uv run pytest` |

## Adding or changing a signal

1. Add or update the entry in `registry/signals.yaml`. Bump the entry's `version` whenever the
   collection logic or the raw shape changes.
2. Run `pnpm registry:validate && pnpm codegen` and commit the regenerated files.
3. Implement the collector or capture module with tests. For software-determined signals
   (`repro: emulator`) add a golden fixture from a pinned environment in `repro/envs/`.
4. Document every raw field (type, unit, meaning) in the registry entry and cite your references.

## Commits and pull requests

- Use [Conventional Commits](https://www.conventionalcommits.org/), for example
  `feat(sdk): add canvas2d collector` or `fix(server): handle fragmented ClientHello`.
- Sign off every commit (`git commit -s`). By signing off you certify the
  [Developer Certificate of Origin](https://developercertificate.org/).
- Keep pull requests focused. CI must pass (registry, TypeScript, Go and Python jobs run when their
  paths change).
- Never edit generated files by hand: `packages/sdk/src/generated/**`,
  `server/internal/contract/signals_gen.go`, `analysis/src/nunchi_analysis/contract/signals_gen.py`.

## Data handling

Never commit real-visitor data. Fixtures must come from lab devices you control or from the
synthetic-cohort simulator, and live under `repro/fixtures/`.

## Security issues

See [SECURITY.md](SECURITY.md). Please do not open public issues for vulnerabilities.
