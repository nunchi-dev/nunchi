# Pinned images _(placeholder, track W6)_

Container images that pin a browser build together with its fonts, locale, time zone and software
rendering (SwiftShader or llvmpipe), so that `repro: emulator` signals produce identical raw values
on every run. Image tags are referenced from the matching spec in `../envs/`.

Browser binaries are not committed; images are built in CI and published with immutable digests.
