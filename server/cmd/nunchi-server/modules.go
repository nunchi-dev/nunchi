package main

import (
	"context"
	"net/http"
)

// Module is a capture or probe service that nunchi-server runs next to the capture front server
// (track W4: stun, dnsauth, cssprobe, quiccap). A module is constructed in this package from its
// own flags and receives a store.Recorder, through which it attaches evidence to connections and
// sessions; the server turns that evidence into evidence-bundle files. A module implements Runner,
// RouteRegistrar or both. See docs/proposals/W3-contract.md, "Extension points".
type Module interface {
	// Name identifies the module in logs and flags.
	Name() string
}

// Runner is a module with its own listeners (UDP 3478 for STUN/TURN, port 53 for DNS, UDP 443
// for QUIC). Run serves until ctx is cancelled and returns nil after a clean shutdown.
type Runner interface {
	Module
	Run(ctx context.Context) error
}

// RouteRegistrar is a module with HTTP endpoints on the front server, which share the origin,
// the session cookie and the connection captures of /collect. Handlers find the connection id
// with store.ConnIDFrom(r.Context()).
type RouteRegistrar interface {
	Module
	RegisterRoutes(mux *http.ServeMux)
}
