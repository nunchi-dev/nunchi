//go:build !go1.27 || http2legacy

package front

import "net/http"

// h2BaseConfig is the BaseConfig of http2.ServeConnOpts: before Go 1.27, a connection without
// one has none of the limits of h1.
func h2BaseConfig(h1 *http.Server) *http.Server { return h1 }
