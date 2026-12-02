# Recursive resolver for the lab: forwards the probe zone to the authoritative probe and adds
# EDNS client-subnet, like many public resolvers do.
FROM alpine:3.22
RUN apk add --no-cache dnsmasq
COPY dnsmasq.conf /etc/dnsmasq.conf
ENTRYPOINT ["dnsmasq", "--keep-in-foreground", "--log-facility=-", "--conf-file=/etc/dnsmasq.conf"]
