package ingest

import (
	"context"
	"net/http"
)

// HTTP/3 (docs/specs/server-api.md, "HTTP/3"). Most of what tells clients apart by their network,
// the TLS handshake, HTTP/2 and TCP, only a connection over TCP shows. A browser that has heard of
// HTTP/3 (Alt-Svc) may use nothing else, and it remembers. So the server speaks of it only to a
// session that has such a connection, and sends one that has none back to TCP.

// answerKey is the key, in the context of a request, of the answer to it.
type answerKey struct{}

// answering is the answer to a request, whose headers are still to be written. It is for the
// goroutine of the handler.
type answering struct {
	header http.Header
	tls    bool
	http3  bool
}

// withAnswer returns a request for a handler that answers on w, which may end the connection with
// endConn and steer its client with steer.
func withAnswer(w http.ResponseWriter, r *http.Request) *http.Request {
	a := answering{header: w.Header(), tls: r.TLS != nil, http3: r.ProtoMajor == 3}
	return r.WithContext(context.WithValue(r.Context(), answerKey{}, a))
}

// endConn has the connection of a request end with the answer, which is still to be written, so
// that the client's next request makes a connection of its own: one whose captures can be bound
// to a session.
//
// The header ends a connection over HTTP/1.1 (net/http), one over HTTP/2 (front) and one over HTTP/3
// (quiccap).
func endConn(ctx context.Context) {
	if a, ok := ctx.Value(answerKey{}).(answering); ok {
		a.header.Set("Connection", "close")
	}
}

// forgetHTTP3 has the client use TCP for what follows.
func (s *Service) forgetHTTP3(ctx context.Context) {
	if a, ok := ctx.Value(answerKey{}).(answering); ok && a.tls && s.cfg.AltSvc != "" {
		a.header.Set("Alt-Svc", "clear")
	}
}

// steer tells the client of a request of a session, in the answer, how to go on: over HTTP/3 if it
// likes when the session has a connection over TCP, and else over TCP. It reports whether it has
// the connection of this request for one from now on. The caller does not hold the session lock.
func (s *Service) steer(ctx context.Context, sid string) (bound bool) {
	a, ok := ctx.Value(answerKey{}).(answering)
	if !ok || !a.tls || s.cfg.AltSvc == "" || sid == "" {
		return false
	}
	has := s.hasTCP(ctx, sid)
	if !has && !a.http3 { // this one, whatever is asked on it
		s.bindLive(ctx, sid)
		has = s.hasTCP(ctx, sid)
		bound = has
	}
	if has {
		a.header.Set("Alt-Svc", s.cfg.AltSvc)
		return bound
	}
	s.forgetHTTP3(ctx)
	if a.http3 {
		endConn(ctx)
	}
	return false
}

// hasTCP reports whether a connection over TCP is bound to a session. A store that fails says yes:
// its client stays where it is.
func (s *Service) hasTCP(ctx context.Context, sid string) bool {
	known := false
	s.ofConn(ctx, sid, func(b *binding) { known = b.tcp })
	if known {
		return true
	}
	has, err := s.st.HasTCPConn(ctx, sid)
	if err != nil {
		s.log.Warn("look for a connection over TCP", "sid", sid, "err", err)
		return true
	}
	if has {
		s.ofConn(ctx, sid, func(b *binding) { b.tcp = true })
	}
	return has
}
