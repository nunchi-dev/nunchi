#!/bin/sh
# Builds nunchi-server for one platform into <out>/nunchi-server_<version>_<os>_<arch>.tar.gz with its
# CycloneDX SBOM beside it (<archive>.cdx.json):
#
#   .github/release/build-server.sh <version> <goos> <goarch> <out>
#
# The binary is static (CGO_ENABLED=0) and reproducible: -trimpath, no build ID, and the commit from
# the checkout's build information. The archive is too: sorted names, owner 0, and every file's time
# is SOURCE_DATE_EPOCH (the commit time when it is not set). It holds the binary, LICENSE, NOTICE,
# the server's README and the CSS probe catalogs for -css-catalog.
set -eu

version=$1 goos=$2 goarch=$3 out=$4
root=$(cd "$(dirname "$0")/../.." && pwd)
: "${SOURCE_DATE_EPOCH:=$(git -C "$root" log -1 --format=%ct)}"
export SOURCE_DATE_EPOCH

name="nunchi-server_${version}_${goos}_${goarch}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/$name/share" "$out"

commit=$(git -C "$root" rev-parse HEAD)
(
  cd "$root/server"
  CGO_ENABLED=0 GOOS=$goos GOARCH=$goarch go build -trimpath -buildvcs=true \
    -ldflags "-s -w -buildid= -X main.version=$version -X main.buildHash=$commit" \
    -o "$work/$name/nunchi-server" ./cmd/nunchi-server
)
cp "$root/LICENSE" "$root/NOTICE" "$work/$name/"
cp "$root/server/README.md" "$work/$name/README.md"
for catalog in "$root"/packages/css-probes/generated/nunchi-css.v*.json; do
  case $catalog in *.vectors.json) continue ;; esac
  cp "$catalog" "$work/$name/share/"
done

archive="$out/$name.tar.gz"
tar -C "$work" --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$SOURCE_DATE_EPOCH" \
  --format=gnu -cf - "$name" | gzip -9n >"$archive"
node "$root/.github/release/sbom.mjs" go "$archive" --binary "$work/$name/nunchi-server" \
  --version "$version" --commit "$commit"
