//go:build go1.27 && !http2legacy

package front

import "net/http"

// h2BaseConfig is the BaseConfig of http2.ServeConnOpts. From Go 1.27 on, golang.org/x/net/http2
// serves a connection that has one with a server made for it alone, which the Shutdown of h1
// does not know: it would wait for every idle HTTP/2 connection. Without one, the connection is
// of the server that ConfigureServer got, which is h1 as well.
func h2BaseConfig(*http.Server) *http.Server { return nil }
