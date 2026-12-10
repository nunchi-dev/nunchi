# NAT router between a lab client network and the probe network.
FROM alpine:3.22
RUN apk add --no-cache iptables
COPY nat.sh /usr/local/bin/nat
ENTRYPOINT ["/bin/sh", "/usr/local/bin/nat"]
