# Publishing the extension

What the Chrome Web Store, Microsoft Edge Add-ons and addons.mozilla.org (AMO) ask for, what this
directory provides, and what is still to do. The extension is not published yet.

| File                                 | What it is                                                                                                                   |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| [`listing.md`](listing.md)           | Draft store text: descriptions (English, Korean), single purpose, permission justifications, privacy answers, reviewer notes |
| [`PRIVACY.md`](PRIVACY.md)           | Draft privacy policy (English, Korean), to be published at a public URL                                                      |
| [`SOURCE_BUILD.md`](SOURCE_BUILD.md) | Build steps for AMO reviewers; packaged as `BUILD.md` in the source archive                                                  |

## Packaging

```sh
pnpm install --frozen-lockfile
pnpm --filter @nunchi/extension package
```

From a clean checkout (commit first; `--allow-dirty` makes packages that are not for upload), this
builds both targets and writes `packages/extension/dist/store/`:

| Output                                   | For                                                      |
| ---------------------------------------- | -------------------------------------------------------- |
| `nunchi-extension-<version>-chrome.zip`  | Chrome Web Store and Edge Add-ons (the same package)     |
| `nunchi-extension-<version>-firefox.zip` | AMO                                                      |
| `nunchi-extension-<version>-source.zip`  | AMO's source code upload (bundled code needs one)        |
| `assets/icon-128.png`                    | Chrome Web Store icon: 96 px artwork with a 16 px margin |
| `assets/logo-300.png`                    | Edge Add-ons logo (1:1, 300x300)                         |

Each build carries `LICENSE.txt`, `NOTICE.txt` and `THIRD_PARTY_NOTICES.txt` (the licences of the
libraries bundled into it, found from what the bundler included). The archives are deterministic:
the same commit gives the same bytes, and the script prints their SHA-256.

## Before the first submission

Repository work:

- [x] Packaging script, deterministic archives, source package and build steps
- [x] Third-party licence notices in every build
- [x] Firefox minimum version 140. This is a choice, not a store requirement: AMO requires the
      `data_collection_permissions` key, which Firefox 128 and later accept, and 140 is the first
      desktop version that reads it, so `web-ext lint` gives no desktop warning. It leaves out
      Firefox 128 to 139; set `MINIMUM_VERSIONS.firefox` back to `128.0` to keep them, with one
      more lint warning. One warning remains for Firefox for Android (which reads the key from
      142): submit for desktop only, as the add-on is untested on Android.
- [x] Limited Use statement for the Chrome Web Store User Data Policy in the privacy policy
- [x] CI runs the extension's browser tests (`test:browser`) in Chromium and Firefox on every
      change to the extension, with a sound server for Firefox's audio; they load the built Chrome
      package. Nothing tests the Firefox package installed as an add-on.
- [x] Draft privacy policy and store text
- [ ] Load both packages in Chrome, Edge and Firefox and go through the popup, options, badge and a
      notification. In Firefox, also open a page that reads WebGL: CI's headless Firefox has no
      WebGL, so its browser tests skip the WebGL checks there.
- [ ] Screenshots (1280x800 works for all three stores) and the Chrome promotional tile (440x280)
- [ ] Keep or change the Firefox add-on ID `extension@nunchi-dev` before the first upload: AMO
      ties the listing to it and it cannot be changed afterwards
- [ ] Decide whether the store build shows the planned, disabled "Contribute to Radar" option
- [ ] Choose the first published version number (`package.json`) and update the "pre-alpha, not
      published" lines in the README and the documentation site

For the maintainer, outside the repository:

- [ ] Publish the privacy policy at a public URL (for example a docs page or the file on GitHub)
- [ ] Create the developer accounts (Chrome Web Store: one-time registration fee and two-step
      verification; Edge: Partner Center; AMO: Mozilla account), accept their terms and submit

## Store specifics

- **Chrome Web Store.** Upload the Chrome zip. Fill the Privacy tab from `listing.md`; the privacy
  policy URL is required because the extension reads the pages a user visits. Broad host access
  and a new publisher mean a longer review.
- **Edge Add-ons.** The Chrome zip, unchanged. Descriptions need at least 250 characters per
  language; the logo is `assets/logo-300.png`.
- **AMO.** Upload the Firefox zip and, when asked whether the code is bundled, the source zip.
  Choose desktop Firefox only: the add-on has not been tested on Firefox for Android. Reviewers
  rebuild with `BUILD.md` and compare.

Store requirements were last read on 2026-12-12; check the forms again before submitting.
