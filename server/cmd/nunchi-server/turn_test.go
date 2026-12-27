package main

import (
	"context"
	"crypto/tls"
	"io"
	"net"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/pion/logging"
	"github.com/pion/turn/v4"
)

// freePort returns a TCP port that nothing listens on just now.
func freePort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

// A server with TURN over TCP and TLS gives their URLs in plans, in an entry of their own with the
// same credentials, and records what a browser sends over them, with the transport.
func TestTURNOverTCPAndTLS(t *testing.T) {
	tlsPort := strconv.Itoa(freePort(t))
	s := startServer(t, nil, "-stun-listen", "127.0.0.1:0", "-turn-tcp-listen", "127.0.0.1:0",
		"-turn-tls-listen", "127.0.0.1:"+tlsPort, "-turn-tls-public", "localhost:"+tlsPort)
	if len(s.probes.stunStreams) != 2 {
		t.Fatalf("%d stream listeners", len(s.probes.stunStreams))
	}
	tcpAddr := s.probes.stunStreams[0].Listener.Addr().String()
	b := s.browser()
	sess := b.session(b.tcp)
	plan := b.plan(b.tcp, sess)
	if plan.Probes == nil || len(plan.Probes.ICEServers) != 3 {
		t.Fatalf("the plan's probes %+v", plan.Probes)
	}
	streams, udp := plan.Probes.ICEServers[2], plan.Probes.ICEServers[1]
	want := []string{"turn:" + tcpAddr + "?transport=tcp", "turns:localhost:" + tlsPort + "?transport=tcp"}
	if !slices.Equal(streams.URLs, want) || streams.Username != udp.Username || streams.Credential != udp.Credential {
		t.Fatalf("the streams' entry %+v, want URLs %v and the credentials of %+v", streams, want, udp)
	}

	dials := map[string]func() (net.Conn, error){
		"tcp": func() (net.Conn, error) { return net.Dial("tcp4", tcpAddr) },
		"tls": func() (net.Conn, error) {
			return tls.Dial("tcp4", "127.0.0.1:"+tlsPort, &tls.Config{InsecureSkipVerify: true, ServerName: "localhost"})
		},
	}
	for name, dial := range dials {
		conn, err := dial()
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if tc, ok := conn.(*tls.Conn); ok && len(tc.ConnectionState().NegotiatedProtocol) > 0 {
			t.Errorf("TURN over TLS negotiated %q", tc.ConnectionState().NegotiatedProtocol)
		}
		quiet := logging.NewDefaultLoggerFactory()
		quiet.Writer = io.Discard
		c, err := turn.NewClient(&turn.ClientConfig{STUNServerAddr: conn.RemoteAddr().String(), TURNServerAddr: conn.RemoteAddr().String(),
			Conn: turn.NewSTUNConn(conn), LoggerFactory: quiet, Username: streams.Username, Password: streams.Credential, Realm: "nunchi"})
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Listen(); err != nil {
			t.Fatal(err)
		}
		if _, err := c.Allocate(); err == nil || !strings.Contains(err.Error(), "486") {
			t.Errorf("%s: Allocate = %v, want 486", name, err)
		}
		c.Close()
		conn.Close()
	}
	eventually(t, "the streams' messages are recorded", func() bool {
		obs, err := s.store.SessionObservations(context.Background(), sess.SID)
		if err != nil {
			t.Fatal(err)
		}
		seen := map[string]bool{}
		for _, o := range obs {
			for _, tr := range []string{"tcp", "tls"} {
				if strings.Contains(string(o.Data), `"transport":"`+tr+`"`) && strings.Contains(string(o.Data), `"type":"turn-auth"`) {
					seen[tr] = true
				}
			}
		}
		return seen["tcp"] && seen["tls"]
	})
}
