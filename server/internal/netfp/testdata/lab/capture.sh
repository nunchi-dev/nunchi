#!/usr/bin/env bash
# Records the lab fixtures of the network-fingerprint reference tests (README.md).
#
# Each client runs in its own container and fetches https://tls.peet.ws/api/all, the public
# reference service named in plan §8, while a sidecar container records the traffic with dumpcap.
# The raw captures, key logs and service responses stay in $WORK; extract.py keeps only the
# client-to-server packets of the first connection, the client secrets of that connection and the
# reference values (no IP addresses, no server data).
#
# Usage: WORK=/path/to/scratch ./capture.sh [curl] [chromium] [firefox]
set -euo pipefail

WORK="${WORK:?set WORK to a scratch directory}"
TARGET="${TARGET:-https://tls.peet.ws/api/all}"
PW_IMAGE="mcr.microsoft.com/playwright:v1.65.2-noble"
CURL_IMAGE="curlimages/curl:8.11.1"
HERE="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$WORK"
cp "$HERE/fetch.js" "$WORK/fetch.js"

docker build -q -t nunchi-lab-tshark - >/dev/null <<'EOF'
FROM alpine:edge
RUN apk add --no-cache tshark
EOF
docker build -q -t nunchi-lab-p0f - >/dev/null <<'EOF'
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends p0f && rm -rf /var/lib/apt/lists/*
EOF

tshark_in() { docker run --rm -v "$WORK:/out" nunchi-lab-tshark "$@"; }

record() {
  local name="$1" client="$2" holder stream
  shift 2
  rm -f "$WORK/$name".*
  holder="$(docker run -d --rm alpine:3.21 sleep 900)"
  trap 'docker stop "nunchi-cap-$name" "$holder" > /dev/null 2>&1 || true' EXIT
  docker run -d --rm --name "nunchi-cap-$name" --network "container:$holder" \
    --cap-add NET_RAW --cap-add NET_ADMIN -v "$WORK:/out" nunchi-lab-tshark \
    dumpcap -q -i eth0 -f "tcp port 443" -w "/out/$name.raw.pcapng" >/dev/null
  sleep 3
  "$client" "$holder" "$@"
  sleep 2
  docker stop "nunchi-cap-$name" "$holder" > /dev/null
  trap - EXIT

  # Reference tools on the recorded traffic: Wireshark's JA3/JA4 and p0f's SYN signature.
  tshark_in sh -c "tshark --version | head -1 > /out/$name.tshark-version"
  tshark_in sh -c "tshark -r /out/$name.raw.pcapng -Y 'tls.handshake.type == 1' -T fields \
    -E separator='|' -e tcp.stream -e tls.handshake.random -e tls.handshake.ja4 \
    -e tls.handshake.ja4_r -e tls.handshake.ja3 -e tls.handshake.ja3_full > /out/$name.tshark-hello"
  tshark_in sh -c "tshark -r /out/$name.raw.pcapng -Y 'tls.handshake.type == 2' -T fields \
    -E separator='|' -e tcp.stream -e tls.handshake.ciphersuite > /out/$name.tshark-server"
  local here="$HERE"
  if command -v cygpath > /dev/null; then here="$(cygpath -w "$HERE")"; fi # Git Bash on Windows
  stream="$(python -I "$here/extract.py" pick "$WORK" "$name")"
  tshark_in tshark -r "/out/$name.raw.pcapng" -Y "tcp.stream == $stream && tcp.dstport == 443" \
    -w "/out/$name.pcapng"
  docker run --rm -v "$WORK:/out" nunchi-lab-p0f sh -c \
    "dpkg-query -W -f='\${Version}' p0f > /out/$name.p0f-version; p0f -r /out/$name.pcapng -o /out/$name.p0f.log > /dev/null"
  python -I "$here/extract.py" "$WORK" "$name" "$here"
}

client_curl() {
  docker run --rm --network "container:$1" -e SSLKEYLOGFILE=/out/curl.keys -v "$WORK:/out" \
    "$CURL_IMAGE" -4 --http2 -sS -o /out/curl.json "$TARGET"
  echo "curl 8.11.1 ($CURL_IMAGE, OpenSSL)" > "$WORK/curl.client"
}

client_browser() {
  docker run --rm --network "container:$1" --ipc=host -e SSLKEYLOGFILE="/out/$2.keys" \
    -v "$WORK:/out" "$PW_IMAGE" bash -c \
    "cd /tmp && npm init -y > /dev/null && npm i -s playwright@1.65.2 > /dev/null && cp /out/fetch.js . && node fetch.js $2 $TARGET"
}

if [ $# -eq 0 ]; then
  set -- curl chromium firefox
fi
for name in "$@"; do
  case "$name" in
    curl) record curl client_curl ;;
    chromium | firefox) record "$name" client_browser "$name" ;;
    *) echo "unknown client $name" >&2; exit 2 ;;
  esac
done
