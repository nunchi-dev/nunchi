# Probes

Pinned third-party scripts that the runner executes on its own loopback test page, to record the
output of the real library as a golden vector for class-A service adapters (plan §5.8, track W9).

```sh
cd repro/python
uv run nunchi probe --env ../envs/chromium-linux-swiftshader.yaml \
  --script ../probes/fingerprintjs-v5.yaml --runs 3 --out fingerprintjs-5.3.0.json
```

The command runs the script in three fresh browsers and exits 1 when their outputs differ.

## Spec fields

| Field       | Meaning                                                                                      |
| ----------- | -------------------------------------------------------------------------------------------- |
| `name`      | Short name; the served path is `/vendor/<name>/<version>/<file name>`                        |
| `package`   | npm package                                                                                  |
| `version`   | Exact version                                                                                |
| `license`   | SPDX identifier; only licences compatible with Apache-2.0 (plan §6.5)                        |
| `tarball`   | Registry tarball URL (`https://registry.npmjs.org/` only)                                    |
| `integrity` | The registry's `dist.integrity` (`sha512-…`); the download is refused when it does not match |
| `file`      | Path inside the package of the script to serve                                               |
| `format`    | `esm` (dynamic import) or `classic` (script tag; then `globalName` names the global)         |
| `run`       | Body of an async function receiving the module as `mod`; returns a JSON value                |

Tarballs are cached in `repro/.cache/probes/` (ignored by git). Remove timing values (durations)
from the returned value: they are never reproducible.
