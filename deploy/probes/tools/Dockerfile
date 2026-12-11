# Makes the throwaway certificate of nunchi-server in the probe lab, and checks its bundles.
FROM alpine:3.22
RUN apk add --no-cache openssl jq
COPY certs.sh /usr/local/bin/certs
COPY check-bundle.sh /usr/local/bin/check-bundle
ENTRYPOINT ["/bin/sh", "/usr/local/bin/certs"]
