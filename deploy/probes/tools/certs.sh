#!/bin/sh
# Writes a certificate for the lab's server and the hash of its key, which the lab's browser is
# told to trust, unless they are there already. The wildcard is for the resolver probe, whose host
# names hold a page nonce.
set -eu

dir=/lab/server
mkdir -p "$dir"
[ ! -s "$dir/spki.txt" ] || exit 0
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 30 -subj "/CN=nunchi lab" \
  -addext "subjectAltName=DNS:www.server.nunchi.test,DNS:*.r.server.nunchi.test" \
  -keyout "$dir/key.pem" -out "$dir/cert.pem" 2>/dev/null
chown 65532:65532 "$dir/key.pem" # the user of the server's image
openssl x509 -in "$dir/cert.pem" -pubkey -noout | openssl pkey -pubin -outform der |
  openssl dgst -sha256 -binary | base64 >"$dir/spki.txt"
