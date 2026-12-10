# Headless Chromium for the lab. It reaches the probes through a NAT router (see compose.yaml).
FROM alpine:3.22
RUN apk add --no-cache chromium font-dejavu
COPY run.sh /usr/local/bin/run-lab
ENTRYPOINT ["/bin/sh", "/usr/local/bin/run-lab"]
