#!/bin/sh
# Runs one lab session in headless Chromium behind the NAT router $NAT_GATEWAY, prints the ICE
# candidates the browser saw and the probe server's verdict, and exits 0 when every probe reached
# the session.
set -eu

: "${NAT_GATEWAY:?NAT_GATEWAY is required}"
EXPECT_NAT="${EXPECT_NAT:-}"
PROBE="${PROBE:-10.77.0.10}"
SID="${SID:-lab-$(hostname)-$(date +%s)}"

# The probe network is reachable only through the NAT router.
ip route add 10.77.0.0/24 via "$NAT_GATEWAY"

CHROME="$(command -v chromium-browser || command -v chromium)"
SPKI="$(cat /lab/lab-spki.txt 2>/dev/null || true)"
echo "session $SID via NAT $NAT_GATEWAY"
if ! "$CHROME" --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --no-first-run \
  --disable-background-networking --user-data-dir=/tmp/profile \
  --enable-quic --origin-to-force-quic-on=h3.probe.nunchi.test:8443 \
  ${SPKI:+--ignore-certificate-errors-spki-list=$SPKI} \
  --dump-dom "http://$PROBE:8080/lab/run?sid=$SID" >/tmp/dom.html 2>/tmp/chrome.log; then
  echo "chromium failed:"
  tail -n 20 /tmp/chrome.log
  exit 1
fi

echo "--- ICE candidates seen by the browser"
sed -n '/<pre id="ice">/,/<\/pre>/p' /tmp/dom.html | sed 's/<[^>]*>//g'
echo "--- probe server verdict"
wget -qO /tmp/result.json "http://$PROBE:8080/lab/result?sid=$SID&expectNat=$EXPECT_NAT&h3=1"
cat /tmp/result.json
grep -q '"pass": true' /tmp/result.json
