#!/bin/sh
# Visits the capture server with headless Chromium behind the NAT router $NAT_GATEWAY and exits 0
# when the report shows what the probes saw (visit.mjs).
set -eu

: "${NAT_GATEWAY:?NAT_GATEWAY is required}"
ORIGIN="${ORIGIN:-https://www.server.nunchi.test}"

# The networks of the server are reachable only through the NAT router.
ip route add 10.77.0.0/24 via "$NAT_GATEWAY"
ip route add 10.79.0.0/24 via "$NAT_GATEWAY"

echo "visiting $ORIGIN via NAT $NAT_GATEWAY"
exec node /usr/local/lib/visit.mjs "$ORIGIN" "$(cat /lab/server/spki.txt)" /lab/server/sid.txt
