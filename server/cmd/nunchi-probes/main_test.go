package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/miekg/dns"
	pionstun "github.com/pion/stun/v3"
	"github.com/quic-go/quic-go/http3"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/stun"
)

var (
	labKey    = strings.Repeat("ab", 32)
	labSecret = "lab-turn-secret-0123456789abcdef"
	labZone   = "probe.nunchi.test"
	catalog   = "../../internal/cssprobe/testdata/catalog.json"
)

func startProbes(t *testing.T, args ...string) *probes {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	ready := make(chan *probes, 1)
	done := make(chan error, 1)
	base := []string{"-token-key", labKey, "-turn-secret", labSecret}
	go func() { done <- run(ctx, append(base, args...), io.Discard, ready) }()
	t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil {
			t.Error(err)
		}
	})
	select {
	case p := <-ready:
		return p
	case err := <-done:
		t.Fatalf("probes did not start: %v", err)
	case <-time.After(10 * time.Second):
		t.Fatal("probes did not start")
	}
	return nil
}

// stunExchange sends a request from conn and returns the response.
func stunExchange(t *testing.T, conn net.PacketConn, to net.Addr, setters ...pionstun.Setter) *pionstun.Message {
	t.Helper()
	req := pionstun.MustBuild(append([]pionstun.Setter{pionstun.TransactionID}, setters...)...)
	if _, err := conn.WriteTo(req.Raw, to); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 1500)
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	n, _, err := conn.ReadFrom(buf)
	if err != nil {
		t.Fatalf("STUN %s: %v", to, err)
	}
	resp := &pionstun.Message{Raw: append([]byte(nil), buf[:n]...)}
	if err := resp.Decode(); err != nil {
		t.Fatal(err)
	}
	return resp
}

// gather does what a browser's ICE agent does against one probe address: a Binding request and
// a TURN Allocate with the session's REST credentials, from the same socket.
func gather(t *testing.T, conn net.PacketConn, to net.Addr, user, pass string) {
	t.Helper()
	stunExchange(t, conn, to, pionstun.BindingRequest)
	transport := pionstun.RawAttribute{Type: 0x0019, Value: []byte{17, 0, 0, 0}} // REQUESTED-TRANSPORT UDP
	allocate := pionstun.NewType(pionstun.MethodAllocate, pionstun.ClassRequest)
	challenge := stunExchange(t, conn, to, allocate, &transport, pionstun.Fingerprint)
	var nonce pionstun.Nonce
	var realm pionstun.Realm
	if err := nonce.GetFrom(challenge); err != nil {
		t.Fatal(err)
	}
	if err := realm.GetFrom(challenge); err != nil {
		t.Fatal(err)
	}
	resp := stunExchange(t, conn, to, allocate, &transport, pionstun.NewUsername(user), realm, nonce,
		pionstun.NewLongTermIntegrity(user, realm.String(), pass), pionstun.Fingerprint)
	var code pionstun.ErrorCodeAttribute
	if err := code.GetFrom(resp); err != nil || code.Code != 486 {
		t.Fatalf("Allocate answered %v (%v), want 486", code, err)
	}
}

func TestLabEndToEnd(t *testing.T) {
	if pc, err := net.ListenPacket("udp4", "127.0.0.2:0"); err != nil {
		t.Skip("127.0.0.2 is not usable on this host:", err)
	} else {
		_ = pc.Close()
	}
	sinkDir := t.TempDir()
	a := startProbes(t, "-instance", "a", "-sink-dir", sinkDir,
		"-stun-listen", "127.0.0.1:0,127.0.0.1:0",
		"-dns-listen", "127.0.0.1:0", "-dns-zone", labZone, "-dns-a", "127.0.0.1",
		"-http-listen", "127.0.0.1:0", "-css-catalog", catalog,
		"-h3-listen", "127.0.0.1:0", "-lab")
	b := startProbes(t, "-instance", "b", "-sink-dir", sinkDir, "-stun-listen", "127.0.0.2:0")

	sid := "lab-e2e-session-0001"
	keyring, _ := probe.NewKeyring(must(hex.DecodeString(labKey)))
	token := keyring.Token(sid)
	httpBase := "http://" + a.httpLn.Addr().String()

	// The lab page wires every probe for the session.
	page := get(t, httpBase+"/lab/run?sid="+sid, "")
	for _, want := range []string{token, "/cp/" + token + "/3/s.css", ".r." + labZone, "ICE_SERVERS"} {
		if !strings.Contains(page, want) {
			t.Fatalf("lab page lacks %q", want)
		}
	}

	// STUN/TURN against both instances and the alternate port, from one socket.
	conn, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	user, pass := stun.Credentials([]byte(labSecret), token, time.Now().Add(time.Minute))
	for _, addr := range append(a.stunAddrs, b.stunAddrs...) {
		gather(t, conn, addr, user, pass)
	}

	// Resolver probe: the query, then the fetch it enables.
	q := new(dns.Msg)
	q.SetQuestion("cb1."+token+".r."+labZone+".", dns.TypeA)
	q.SetEdns0(1232, false)
	if r, err := dns.Exchange(q, a.dnsUDP.LocalAddr().String()); err != nil || len(r.Answer) != 1 {
		t.Fatalf("DNS: %v %v", r, err)
	}
	get(t, httpBase+"/p.gif", "cb1."+token+".r."+labZone)

	// CSS-only probes: the stylesheet and the loads a browser would make.
	get(t, httpBase+"/cp/"+token+"/3/s.css", "")
	for _, bit := range []int{0, 2} {
		get(t, fmt.Sprintf("%s/cp/%s/3/h/%d", httpBase, token, bit), "")
	}

	// HTTP/3: the QUIC Initial is captured under the token named by the request.
	tr := &http3.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}} //nolint:gosec // self-signed lab certificate
	defer tr.Close()
	h3 := &http.Client{Transport: tr, Timeout: 5 * time.Second}
	resp, err := h3.Get("https://" + a.h3Conn.LocalAddr().String() + "/lab/h3?t=" + token)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()

	var res labResult
	deadline := time.Now().Add(10 * time.Second)
	for {
		body := get(t, httpBase+"/lab/result?sid="+sid+"&expectNat=endpoint-independent&h3=1", "")
		res = labResult{}
		if err := json.Unmarshal([]byte(body), &res); err != nil {
			t.Fatal(err)
		}
		if res.Pass || time.Now().After(deadline) {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	if !res.Pass {
		t.Fatalf("lab result failed: %+v", res.Checks)
	}
	if res.Token != token || res.DNS.Queries != 1 || res.DNS.Fetches != 1 || len(res.CSS) != 1 || res.CSS[0].Bits != "10100" {
		t.Fatalf("unexpected result %+v", res)
	}
}

func get(t *testing.T, url, host string) string {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	if host != "" {
		req.Host = host
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 400 && resp.StatusCode != http.StatusExpectationFailed {
		t.Fatalf("GET %s: %d %s", url, resp.StatusCode, body)
	}
	return string(body)
}

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func TestFlagValidation(t *testing.T) {
	for name, args := range map[string][]string{
		"no sink":       {"-token-key", labKey},
		"short key":     {"-sink-dir", t.TempDir(), "-token-key", "abcd"},
		"no turn key":   {"-sink-dir", t.TempDir(), "-token-key", labKey, "-stun-listen", ":0"},
		"dns zone":      {"-sink-dir", t.TempDir(), "-token-key", labKey, "-dns-listen", ":0"},
		"static record": {"-sink-dir", t.TempDir(), "-token-key", labKey, "-dns-static", "x=notanip"},
	} {
		if _, err := parseFlags(args, io.Discard); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	var out bytes.Buffer
	if cfg, err := parseFlags([]string{"-version"}, &out); err != nil || cfg != nil || !strings.Contains(out.String(), "nunchi-probes") {
		t.Fatalf("-version: %v %q", err, out.String())
	}
}
