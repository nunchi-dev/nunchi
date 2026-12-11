# Headless Chromium that visits nunchi-server in the probe lab, and Node.js to drive it.
FROM alpine:3.22
RUN apk add --no-cache chromium font-dejavu nodejs
COPY visit.mjs /usr/local/lib/visit.mjs
COPY visit.sh /usr/local/bin/visit
ENTRYPOINT ["/bin/sh", "/usr/local/bin/visit"]
