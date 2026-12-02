# Builds nunchi-probes for the probe lab. Build context: the repository root.
FROM golang:1.26-alpine AS build
WORKDIR /src/server
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=lab" \
      -o /out/nunchi-probes ./cmd/nunchi-probes

FROM alpine:3.22
COPY --from=build /out/nunchi-probes /usr/local/bin/nunchi-probes
COPY packages/css-probes/generated/nunchi-css.v1.json /etc/nunchi/css/nunchi-css.v1.json
ENTRYPOINT ["/usr/local/bin/nunchi-probes"]
