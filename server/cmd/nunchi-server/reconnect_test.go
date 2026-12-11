package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"net/http"
	"net/http/cookiejar"
	"slices"
	"testing"
	"time"

	"github.com/quic-go/quic-go/http3"

	"github.com/nunchi-dev/nunchi/server/internal/ingest"
)

// protocols are the ways to a server, each a client transport that keeps one connection open.
var protocols = map[string]func(t *testing.T) http.RoundTripper{
	"HTTP/1.1": func(t *testing.T) http.RoundTripper {
		tr := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true, NextProtos: []string{"http/1.1"}}, MaxConnsPerHost: 1,
			TLSNextProto: map[string]func(string, *tls.Conn) http.RoundTripper{}}
		t.Cleanup(tr.CloseIdleConnections)
		return tr
	},
	"HTTP/2.0": func(t *testing.T) http.RoundTripper {
		tr := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, ForceAttemptHTTP2: true, MaxConnsPerHost: 1}
		t.Cleanup(tr.CloseIdleConnections)
		return tr
	},
	"HTTP/3.0": func(t *testing.T) http.RoundTripper {
		tr := &http3.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}
		t.Cleanup(func() { tr.Close() })
		return tr
	},
}

// visitorOver returns a browser that uses one transport alone, with a cookie jar.
func (s *testServer) visitorOver(proto string, tr http.RoundTripper, jar http.CookieJar) *browser {
	c := &http.Client{Transport: tr, Jar: jar, Timeout: 20 * time.Second}
	b := &browser{t: s.t, s: s, tcp: c}
	if proto == "HTTP/3.0" {
		b.udp = c
	}
	return b
}

// enter starts or resumes b's session. Over HTTP/3 the session has a connection over TCP first,
// without which every answer ends its connection.
func (b *browser) enter(proto string) ingest.SessionResponse {
	b.t.Helper()
	if proto == "HTTP/3.0" {
		tcp := b.s.visitorOver("HTTP/2.0", protocols["HTTP/2.0"](b.t), b.tcp.Jar)
		tcp.session(tcp.tcp)
	}
	return b.session(b.tcp)
}

// pause is the time that a page leaves between two requests, at which a connection that is to end
// is closed.
func pause() { time.Sleep(time.Second) }

// network returns the network layer of the report of b's session, nil while there is none.
func (b *browser) network() map[string]any {
	b.t.Helper()
	a := b.call(b.tcp, http.MethodGet, "/v1/report", nil)
	var report struct {
		Network map[string]any `json:"network"`
	}
	if a.status != http.StatusOK || json.Unmarshal(a.body, &report) != nil {
		b.t.Fatalf("GET /v1/report = %d %s", a.status, a.body)
	}
	return report.Network
}

// connection returns the id of the connection that b's requests come on.
func (b *browser) connection() string {
	b.t.Helper()
	a := b.call(b.tcp, http.MethodGet, "/conn", nil)
	var d ingest.ConnDerived
	if a.status == http.StatusNotFound { // its record is gone
		return ""
	}
	if a.status != http.StatusOK || json.Unmarshal(a.body, &d) != nil {
		b.t.Fatalf("GET /conn = %d %s", a.status, a.body)
	}
	return d.ConnID
}

func bound(t *testing.T, s *testServer, sid string) (ids []string) {
	t.Helper()
	conns, err := s.store.SessionConns(context.Background(), sid)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range conns {
		ids = append(ids, c.ID)
	}
	return ids
}

// A visitor who deletes the results and goes on gets a report with a network layer: the captures
// of the connection went with them, so the answer to the deletion ends it.
func TestDeletionEndsItsConnection(t *testing.T) {
	s := startServer(t, nil, "-h3-listen", "127.0.0.1:0")
	for proto, transport := range protocols {
		t.Run(proto, func(t *testing.T) {
			s := *s
			s.t = t
			jar, _ := cookiejar.New(nil)
			b := s.visitorOver(proto, transport(t), jar)
			first := b.enter(proto)
			if b.network() == nil {
				t.Fatal("the first visit has no network layer")
			}
			old := b.connection()
			a := b.call(b.tcp, http.MethodDelete, "/v1/report", nil)
			if a.status != http.StatusOK || a.proto != proto {
				t.Fatalf("DELETE /v1/report = %d over %s: %s", a.status, a.proto, a.body)
			}
			if v := a.header.Get("Connection"); v != "" && proto != "HTTP/1.1" {
				t.Errorf("a %s answer has the header Connection: %s", proto, v)
			}
			pause()
			second := b.enter(proto)
			if second.SID == first.SID {
				t.Fatal("the deleted session goes on")
			}
			if b.network() == nil {
				t.Error("the second visit has no network layer")
			}
			ids := bound(t, &s, second.SID)
			if slices.Contains(ids, old) || !slices.Contains(ids, b.connection()) {
				t.Errorf("the second visit has the connections %v; the first came on %s, and this is %s", ids, old, b.connection())
			}
			if _, ok, err := s.store.ConnRecord(context.Background(), old); err != nil || ok {
				t.Errorf("the connection of the deleted visit is recorded: %v, %v", ok, err)
			}
		})
	}
}

// A visit that begins on a connection whose record went with another's deletion gets its evidence
// from the next one: the first answer ends the connection. One that a visit still uses goes on.
func TestConnectionWhoseRecordIsGone(t *testing.T) {
	s := startServer(t, nil, "-h3-listen", "127.0.0.1:0")
	for proto, transport := range protocols {
		for _, shared := range []bool{false, true} {
			name := proto + ", of the deleted visit alone"
			if shared {
				name = proto + ", of another visit too"
			}
			t.Run(name, func(t *testing.T) {
				s := *s
				s.t = t
				one, _ := cookiejar.New(nil)
				two, _ := cookiejar.New(nil)
				tr := transport(t)
				alice, elsewhere, bob := s.visitorOver(proto, tr, one), s.visitorOver(proto, transport(t), one), s.visitorOver(proto, tr, two)
				alice.enter(proto)
				old := alice.connection()
				var sess ingest.SessionResponse
				if shared {
					sess = bob.enter(proto)
				}
				if bob.connection() != old {
					t.Fatal("the two visitors do not share a connection")
				}
				if a := elsewhere.call(elsewhere.tcp, http.MethodDelete, "/v1/report", nil); a.status != http.StatusOK {
					t.Fatalf("DELETE /v1/report = %d %s", a.status, a.body)
				}
				if shared {
					bob.session(bob.tcp)
					if ids := bound(t, &s, sess.SID); !slices.Contains(ids, old) || bob.connection() != old {
						t.Errorf("the connection of a visit that goes on was ended: it has %v, not %s, and this is %s", ids, old, bob.connection())
					}
					return
				}
				sess = bob.session(bob.tcp)
				if ids := bound(t, &s, sess.SID); len(ids) != 0 {
					t.Errorf("a connection without a record was bound: %v", ids)
				}
				pause()
				bob.plan(bob.tcp, sess)
				ids := bound(t, &s, sess.SID)
				if len(ids) != 1 || ids[0] == old {
					t.Fatalf("after the next request the visit has the connections %v, the old one is %s", ids, old)
				}
				bob.collect(bob.tcp, sess)
				if bob.network() == nil {
					t.Error("the report has no network layer")
				}
				if _, ok, err := s.store.ConnRecord(context.Background(), old); err != nil || ok {
					t.Errorf("the old connection is recorded again: %v, %v", ok, err)
				}
			})
		}
	}
}
