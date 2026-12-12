# Building the Nunchi extension from this source package

This archive is the source of the Nunchi browser extension as uploaded to addons.mozilla.org. It
holds the extension package (`packages/extension`) and the workspace files that pnpm needs;
`SOURCE_COMMIT` names the commit of https://github.com/nunchi-dev/nunchi it was taken from.

The scripts are bundled with [rolldown](https://rolldown.rs/) from the TypeScript in
`packages/extension/src`. Nothing is minified; the only bundled library is
[tldts](https://github.com/remusao/tldts) (domain names and the Public Suffix List), used by the
popup. The build downloads nothing beyond the npm packages pinned in `pnpm-lock.yaml`.

## Requirements

- Linux. Tested on x86-64 with Ubuntu 24.04 and Node 22, and with Debian 12 and Node 24: both gave
  the same archives. Not tried on ARM64, macOS or Windows.
- Node.js 22.18 or later, or 24 (the build scripts run as TypeScript directly)
- pnpm 12.25.1, the version pinned in `package.json`. With Node's Corepack:
  `corepack enable && corepack prepare pnpm@12.25.1 --activate`, or `npm install -g pnpm@12.25.1`.

npm alone cannot install this workspace: the lock file is pnpm's.

## Steps

From the directory this file is in:

```sh
pnpm install --frozen-lockfile
pnpm --filter @nunchi/extension package
```

The command builds both targets and writes, under `packages/extension/dist/store/` (it makes no
source package here, since this is not a git checkout):

- `nunchi-extension-<version>-firefox.zip`: the add-on as uploaded. Its files are also unpacked in
  `packages/extension/dist/firefox/`.
- `nunchi-extension-<version>-chrome.zip`: the Chromium build (not used by addons.mozilla.org).

The archives are deterministic (fixed timestamps, sorted entries), so the Firefox archive should be
byte-identical to the upload, and the command prints its SHA-256. To build without packaging, run
`pnpm --filter @nunchi/extension build`, which writes `dist/firefox` and `dist/chrome` only.

## Where things are

- `packages/extension/scripts/build.ts`: the build (one bundle per script, manifest, icons drawn
  in code, licence files).
- `packages/extension/src/build/`: the manifest, the icon renderer and the archive writer.
- `packages/extension/src/main-world/`: the observer injected into pages.
- `packages/extension/src/extension/`: the relay, background, popup and options.
- `packages/extension/README.md`: what the extension does, its permissions and its privacy. Its
  links to `docs/` point outside this package; those pages are in the public repository,
  https://github.com/nunchi-dev/nunchi, at the commit named in `SOURCE_COMMIT`.
