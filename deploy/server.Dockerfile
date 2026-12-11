# nunchi-server with the demo page. Build context: the repository root.
#
#   docker build -f deploy/server.Dockerfile -t nunchi-server .

# The demo page, for the server's -site. It calls the API on its own origin.
FROM node:24-alpine AS site
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
# The version that package.json pins.
RUN npm install --global "$(node -p "require('./package.json').packageManager")"
COPY packages ./packages
RUN pnpm install --frozen-lockfile --filter "@nunchi/demo..."
# Absolute URLs of share links, and the zone of the resolver probe, with its port unless that is 443
# (probe.example.net:8443), which the page's content security policy names (packages/demo/README.md).
ARG NUNCHI_DEMO_PUBLIC_ORIGIN=
ARG NUNCHI_DEMO_PROBE_ZONE=
ENV NUNCHI_DEMO_API_BASE=/ \
    NUNCHI_DEMO_PUBLIC_ORIGIN=$NUNCHI_DEMO_PUBLIC_ORIGIN \
    NUNCHI_DEMO_PROBE_ZONE=$NUNCHI_DEMO_PROBE_ZONE
RUN pnpm --filter "@nunchi/demo..." run build

FROM golang:1.26-alpine AS build
RUN apk add --no-cache libcap-setcap
WORKDIR /src/server
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./
ARG VERSION=0.0.0-dev
ARG BUILD_HASH=dev
# The server runs as a user that is not root. Capturing TCP SYNs takes CAP_NET_RAW, which the file
# gives it where the container has that capability, as it has by default. A container without it
# (cap_drop: ALL without cap_add: NET_RAW) cannot start the file at all.
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=$VERSION -X main.buildHash=$BUILD_HASH" \
      -o /out/nunchi-server ./cmd/nunchi-server \
    && setcap cap_net_raw+ep /out/nunchi-server

FROM alpine:3.22 AS base
RUN addgroup -g 65532 nunchi && adduser -u 65532 -G nunchi -D -H -h /var/lib/nunchi nunchi \
    && install -d -o nunchi -g nunchi -m 0750 /var/lib/nunchi
COPY --from=build /out/nunchi-server /usr/local/bin/nunchi-server
COPY packages/css-probes/generated/nunchi-css.v1.json /usr/share/nunchi/css/nunchi-css.v1.json
USER 65532:65532
WORKDIR /var/lib/nunchi
VOLUME /var/lib/nunchi
EXPOSE 8443/tcp 8443/udp
ENTRYPOINT ["/usr/local/bin/nunchi-server"]
CMD ["-data=/var/lib/nunchi"]

# With the page of the probe lab (deploy/probes), which takes no build of the demo.
FROM base AS lab
COPY deploy/probes/lab-site /usr/share/nunchi/site
COPY packages/css-probes/generated/nunchi-css.v1.json /usr/share/nunchi/site/catalog.json

FROM base AS server
COPY --from=site /src/packages/demo/dist /usr/share/nunchi/site
