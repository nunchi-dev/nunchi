package dnsauth

import (
	"context"
	"encoding/base64"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/miekg/dns"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

func padded(size int) func(*dns.Msg) {
	return func(m *dns.Msg) {
		m.SetEdns0(1232, false)
		opt := m.IsEdns0()
		opt.Option = append(opt.Option, &dns.EDNS0_PADDING{Padding: make([]byte, size)})
	}
}

// The reviewer's flood: 64 queries per TCP connection for one known nonce, each with a 60000-byte
// padding option, stored 3.3 times over. Queries that large are now ignored, and whatever a nonce
// sends, it adds at most its budget.
func TestNonceBudgetBoundsStoredEvidence(t *testing.T) {
	f := start(t)
	name := "x." + f.label + ".r." + zone + "."
	c := &dns.Client{Net: "tcp", Timeout: 2 * time.Second}

	m := new(dns.Msg)
	m.SetQuestion(name, dns.TypeA)
	padded(60000)(m)
	if _, _, err := c.Exchange(m, f.tcp); err == nil {
		t.Fatal("a 60 KB query was answered")
	}
	if n := len(f.rec.ByNonce(f.nonce)); n != 0 {
		t.Fatalf("oversized query recorded %d times", n)
	}

	answered := 0
	for range 3 {
		co, err := c.Dial(f.tcp)
		if err != nil {
			t.Fatal(err)
		}
		for range 64 {
			m := new(dns.Msg)
			m.SetQuestion(name, dns.TypeA)
			padded(1000)(m)
			if err := co.WriteMsg(m); err != nil {
				break
			}
			if r, err := co.ReadMsg(); err == nil && len(r.Answer) == 1 {
				answered++
			}
		}
		_ = co.Close()
	}
	if answered != 192 {
		t.Fatalf("answered %d of 192 queries: the budget must limit records, not answers", answered)
	}
	// Each query was recorded, or dropped, before its answer.
	obs, marks := split(f.rec.ByNonce(f.nonce))
	stored := 0
	for _, o := range obs {
		stored += len(o.Data)
	}
	if len(obs) != DefaultBudget.Records || stored > DefaultBudget.Bytes || marks > 1 {
		t.Fatalf("stored %d observations, %d bytes; budget %+v", len(obs), stored, DefaultBudget)
	}
	if _, dropped := f.srv.Dropped(); dropped != 192-uint64(len(obs)) {
		t.Fatalf("dropped %d observations", dropped)
	}
	// Large EDNS option values are kept once, in the raw query.
	if q := data[Query](t, obs[0]); q.EDNS == nil || len(q.EDNS.Options) != 1 || q.EDNS.Options[0].Size != 1000 || q.EDNS.Options[0].Data != "" {
		t.Fatalf("padding option recorded as %+v", q.EDNS)
	}
}

// slowRecorder answers ProbeNonce after a delay, like a loaded store.
type slowRecorder struct {
	*probe.MemoryRecorder
	delay time.Duration
	calls atomic.Int64
}

func (s *slowRecorder) ProbeNonce(ctx context.Context, nonce string) (string, bool, error) {
	s.calls.Add(1)
	time.Sleep(s.delay)
	return s.MemoryRecorder.ProbeNonce(ctx, nonce)
}

func serve(t *testing.T, cfg Config, rec store.Recorder, ln net.Listener) (*Server, string) {
	t.Helper()
	cfg.Zone = zone
	cfg.Key = testKey
	cfg.A = []netip.Addr{netip.MustParseAddr("10.77.0.10")}
	cfg.Static = map[string][]netip.Addr{"stun-b": {netip.MustParseAddr("10.77.0.11")}}
	srv, err := New(cfg, rec)
	if err != nil {
		t.Fatal(err)
	}
	pc, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ctx, pc, ln) }()
	t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil {
			t.Error(err)
		}
	})
	return srv, pc.LocalAddr().String()
}

// A slow store, or a flood of random probe names that each cost a store lookup, used to hold the
// single UDP loop, so static records (the STUN hosts, NS, SOA) waited behind them: 10 lookups of
// 300 ms delayed an A query by 3 s.
func TestSlowStoreDoesNotDelayStaticRecords(t *testing.T) {
	rec := &slowRecorder{MemoryRecorder: probe.NewMemoryRecorder(), delay: 300 * time.Millisecond}
	srv, udp := serve(t, Config{Workers: 4}, rec, nil)
	conn, err := net.Dial("udp", udp)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	for range 40 { // random probe names; most are dropped once the workers are busy
		m := new(dns.Msg)
		host, _ := srv.ProbeHost(store.NewID("n"))
		m.SetQuestion(host+".", dns.TypeA)
		b, _ := m.Pack()
		_, _ = conn.Write(b)
	}
	start := time.Now()
	m := new(dns.Msg)
	m.SetQuestion("stun-b."+zone+".", dns.TypeA)
	padded(200)(m) // its answer is no longer
	r, _, err := (&dns.Client{Timeout: 2 * time.Second}).Exchange(m, udp)
	if err != nil || len(r.Answer) != 1 {
		t.Fatalf("static record: %v %v", r, err)
	}
	// Behind the old single loop this took 40 x 300 ms.
	if d := time.Since(start); d > time.Second {
		t.Fatalf("static record answered after %v, behind store lookups", d)
	}
}

// flakyListener fails Accept once with EMFILE, as a process out of descriptors does.
type flakyListener struct {
	net.Listener
	failed atomic.Bool
}

func (l *flakyListener) Accept() (net.Conn, error) {
	if !l.failed.Swap(true) {
		return nil, &net.OpError{Op: "accept", Net: "tcp", Err: syscall.EMFILE}
	}
	return l.Listener.Accept()
}

// An Accept error used to end Serve, which closed the UDP socket too (and, in nunchi-probes, every
// other module). It is retried now.
func TestAcceptErrorsDoNotStopTheZone(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	rec := probe.NewMemoryRecorder()
	_, udp := serve(t, Config{}, rec, &flakyListener{Listener: ln})
	for _, network := range []string{"tcp", "udp"} {
		addr := udp
		if network == "tcp" {
			addr = ln.Addr().String()
		}
		m := new(dns.Msg)
		m.SetQuestion(zone+".", dns.TypeSOA)
		padded(200)(m) // its answer is no longer
		r, _, err := (&dns.Client{Net: network, Timeout: 3 * time.Second}).Exchange(m, addr)
		if err != nil || len(r.Answer) != 1 {
			t.Fatalf("%s SOA after an accept error: %v %v", network, r, err)
		}
	}
}

func TestTCPConnectionLimit(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	serve(t, Config{MaxTCPConns: 2, MaxTCPPerNetwork: 2}, probe.NewMemoryRecorder(), ln)
	soa := new(dns.Msg)
	soa.SetQuestion(zone+".", dns.TypeSOA)
	var held []*dns.Conn
	for range 2 { // each answers a query, so each holds a slot
		c, err := (&dns.Client{Net: "tcp", Timeout: 2 * time.Second}).Dial(ln.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		if err := c.WriteMsg(soa); err != nil {
			t.Fatal(err)
		}
		if _, err := c.ReadMsg(); err != nil {
			t.Fatalf("held connection not served: %v", err)
		}
		held = append(held, c)
	}
	extra, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer extra.Close()
	_ = extra.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := extra.Read(make([]byte, 1)); err == nil || errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("third connection not closed at once: %v", err)
	}
	_ = held[0].Close()
	var lastErr error
	for range 50 { // the server notices the close and frees the slot
		r, _, err := (&dns.Client{Net: "tcp", Timeout: time.Second}).Exchange(soa, ln.Addr().String())
		if err == nil && len(r.Answer) == 1 {
			lastErr = nil
			break
		}
		lastErr = err
		time.Sleep(100 * time.Millisecond)
	}
	if lastErr != nil {
		t.Fatalf("no slot freed: %v", lastErr)
	}
	_ = held[1].Close()
}

// Nonces that a payload consumed, or that are past the probe window, add nothing: their names
// get NXDOMAIN and their fetches 404, so a nonce copied out of a bundle or read off the wire
// cannot plant resolver or client records in someone else's session.
func TestConsumedAndExpiredNoncesAddNoEvidence(t *testing.T) {
	f := start(t)
	mux := http.NewServeMux()
	f.srv.RegisterRoutes(mux)
	used, old := store.NewID("n"), store.NewID("n")
	f.rec.AddNonce(used, "victim")
	f.rec.ConsumeNonce(used)
	f.clockShift.Store(int64(-probe.DefaultProbeWindow - time.Minute))
	f.rec.AddNonce(old, "victim")
	f.clockShift.Store(0)

	for _, nonce := range []string{used, old} {
		host, _ := f.srv.ProbeHost(nonce)
		r := f.query(t, "udp", "x."+host+".", dns.TypeA, withECS)
		if r.Rcode != dns.RcodeNameError {
			t.Errorf("%s: rcode %s", nonce, dns.RcodeToString[r.Rcode])
		}
		req := httptest.NewRequest(http.MethodGet, "http://x"+f.srv.FetchTarget(nonce), nil)
		req.Host = host
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		if w.Code != http.StatusNotFound {
			t.Errorf("%s: fetch %d", nonce, w.Code)
		}
		if obs := f.rec.ByNonce(nonce); len(obs) != 0 {
			t.Errorf("%s: recorded %d observations", nonce, len(obs))
		}
	}
	// The fresh nonce of the fixture still works.
	if r := f.query(t, "udp", f.label+".r."+zone+".", dns.TypeA, nil); r.Rcode != dns.RcodeSuccess {
		t.Fatalf("fresh nonce: %s", dns.RcodeToString[r.Rcode])
	}
}

// slowWriter takes its time to store a query, like a loaded store, and stores nothing for a caller
// that has stopped waiting.
type slowWriter struct {
	*probe.MemoryRecorder
	delay time.Duration
}

func (s *slowWriter) ObserveNonceSeries(ctx context.Context, nonce string, obs store.Observation, series, distinct string, maxDistinct int) error {
	if recordType(obs) == "query" {
		select {
		case <-time.After(s.delay):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return s.MemoryRecorder.ObserveNonceSeries(ctx, nonce, obs, series, distinct, maxDistinct)
}

// The answer to a query brings the page's fetch, so the query is stored before it is answered: with
// the store busy, the fetch used to be numbered first, and the report and the analysis, for which
// a probe's first record must be a query, lost the visitor's resolver. The fetch may reach another
// instance than the query.
func TestAFetchIsNumberedAfterItsQuery(t *testing.T) {
	for _, network := range []string{"udp", "tcp"} {
		t.Run(network, func(t *testing.T) {
			rec := &slowWriter{MemoryRecorder: probe.NewMemoryRecorder(), delay: 200 * time.Millisecond}
			nonce := store.NewID("n")
			rec.AddNonce(nonce, "sid")
			ln, err := net.Listen("tcp4", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			srv, addr := serve(t, Config{Instance: "ns1"}, rec, ln)
			if network == "tcp" {
				addr = ln.Addr().String()
			}
			front, err := New(Config{Instance: "front", Zone: zone, Key: testKey}, rec)
			if err != nil {
				t.Fatal(err)
			}
			host, _ := srv.ProbeHost(nonce)
			m := new(dns.Msg)
			m.SetQuestion(host+".", dns.TypeA)
			if r, _, err := (&dns.Client{Net: network, Timeout: 2 * time.Second}).Exchange(m, addr); err != nil || len(r.Answer) != 1 {
				t.Fatalf("probe answer: %v %v", r, err)
			}
			req := httptest.NewRequest(http.MethodGet, "http://x"+front.FetchTarget(nonce), nil)
			req.Host = host
			w := httptest.NewRecorder()
			front.FetchHandler().ServeHTTP(w, req)
			if w.Code != http.StatusOK {
				t.Fatalf("fetch: %d", w.Code)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			if err := rec.WaitFor(ctx, func() bool { return len(rec.ByNonce(nonce)) == 2 }); err != nil {
				t.Fatalf("%d records, want 2", len(rec.ByNonce(nonce)))
			}
			obs := rec.ByNonce(nonce)
			if q, f := data[Query](t, obs[0]), data[Fetch](t, obs[1]); q.Type != "query" || q.Seq != 1 || f.Type != "fetch" || f.Seq != 2 {
				t.Fatalf("a %s is number %d, and a %s number %d", q.Type, q.Seq, f.Type, f.Seq)
			}
		})
	}
}

// A store that does not take a query in time holds its answer up no longer than that, and the probe
// is marked.
func TestAnswerWithoutTheStore(t *testing.T) {
	rec := &slowWriter{MemoryRecorder: probe.NewMemoryRecorder(), delay: time.Hour}
	nonce := store.NewID("n")
	rec.AddNonce(nonce, "sid")
	srv, udp := serve(t, Config{}, rec, nil)
	host, _ := srv.ProbeHost(nonce)
	m := new(dns.Msg)
	m.SetQuestion(host+".", dns.TypeA)
	start := time.Now()
	r, _, err := (&dns.Client{Timeout: 5 * time.Second}).Exchange(m, udp)
	if err != nil || len(r.Answer) != 1 {
		t.Fatalf("probe answer: %v %v", r, err)
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("answered after %v", d)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := rec.WaitFor(ctx, func() bool { return len(rec.ByNonce(nonce)) == 1 }); err != nil || recordType(rec.ByNonce(nonce)[0]) != "refused" {
		t.Fatalf("records %+v, want a refusal mark", rec.ByNonce(nonce))
	}
}

// countingRecorder counts ProbeNonce calls: names without a valid DNS tag must not reach the
// store.
type countingRecorder struct {
	*probe.MemoryRecorder
	calls atomic.Int64
}

func (c *countingRecorder) ProbeNonce(ctx context.Context, nonce string) (string, bool, error) {
	c.calls.Add(1)
	return c.MemoryRecorder.ProbeNonce(ctx, nonce)
}

// The DNS name carries the nonce with its DNS channel tag. A nonce learnt elsewhere (a TURN
// username is plaintext STUN) or a name with the CSS tag cannot make DNS records, and such names,
// like random ones, are answered without asking the store.
func TestDNSNameNeedsItsChannelTag(t *testing.T) {
	rec := &countingRecorder{MemoryRecorder: probe.NewMemoryRecorder()}
	nonce := store.NewID("n")
	rec.AddNonce(nonce, "sid")
	srv, udp := serve(t, Config{}, rec, nil)
	bare, _ := probe.Label(nonce)
	ask := func(label string) *dns.Msg {
		m := new(dns.Msg)
		m.SetQuestion("x."+label+".r."+zone+".", dns.TypeA)
		r, _, err := (&dns.Client{Timeout: 2 * time.Second}).Exchange(m, udp)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	for _, label := range []string{
		bare,
		probe.Token(bare, probe.Tag(testKey, probe.ChannelCSS, nonce)),
		probe.Token(bare, "aaaaaaaaaaaaaaaa"),
	} {
		if r := ask(label); r.Rcode != dns.RcodeNameError {
			t.Errorf("%s: %s", label, dns.RcodeToString[r.Rcode])
		}
	}
	if n := rec.calls.Load(); n != 0 {
		t.Fatalf("%d store lookups for names without a valid DNS tag", n)
	}
	if obs := rec.ByNonce(nonce); len(obs) != 0 {
		t.Fatalf("recorded %d queries without the DNS tag", len(obs))
	}
	if r := ask(probeLabel(t, srv, nonce)); r.Rcode != dns.RcodeSuccess || len(r.Answer) != 1 {
		t.Fatalf("tagged name: %v", r)
	}
}

// The review's session break: 50 nonces bound to one session, each filling its own budget with
// queries padded just under the size limit, stored 4.8 MB. The session budget caps the session.
func TestSessionBudgetBoundsManyNonces(t *testing.T) {
	f := start(t)
	c := &dns.Client{Net: "tcp", Timeout: 2 * time.Second}
	stored := 0
	for range 50 {
		nonce := store.NewID("n")
		f.rec.AddNonce(nonce, "one-session")
		host, _ := f.srv.ProbeHost(nonce)
		co, err := c.Dial(f.tcp)
		if err != nil {
			t.Fatal(err)
		}
		for range 20 {
			m := new(dns.Msg)
			m.SetQuestion("x."+host+".", dns.TypeA)
			padded(3900)(m)
			if err := co.WriteMsg(m); err != nil {
				break
			}
			if _, err := co.ReadMsg(); err != nil {
				break
			}
		}
		_ = co.Close()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	settled := func() bool {
		_, dropped := f.srv.Dropped()
		records, _ := split(f.rec.Session("one-session"))
		return uint64(len(records))+dropped >= 50*20
	}
	if err := f.rec.WaitFor(ctx, settled); err != nil {
		t.Fatalf("not all queries accounted for")
	}
	records, marks := split(f.rec.Session("one-session"))
	for _, o := range records {
		stored += len(o.Data)
	}
	if stored > DefaultSessionBudget.Bytes || len(records) > DefaultSessionBudget.Records || marks > 50 {
		t.Fatalf("one session stored %d bytes in %d records with %d marks, budget %+v", stored, len(records), marks, DefaultSessionBudget)
	}
}

// The store takes at most probe.MaxObservationBytes per observation. A 4 KiB query can carry
// hundreds of EDNS options, and a record that listed every one of them took more than that: 480
// client-subnet options made 55 KiB. A record lists the first maxOptions and says how many the
// query had; the raw message keeps them all.
func TestQueryRecordsStayUnderTheStoreLimit(t *testing.T) {
	f := start(t)
	name := f.label + ".r." + zone + "."
	resp := f.query(t, "tcp", name, dns.TypeA, func(m *dns.Msg) {
		m.SetEdns0(1232, true)
		opt := m.IsEdns0()
		for range 480 {
			opt.Option = append(opt.Option, &dns.EDNS0_SUBNET{Code: dns.EDNS0SUBNET, Family: 1, Address: net.IPv4zero.To4()})
		}
	})
	if resp.Rcode != dns.RcodeSuccess || len(resp.Answer) != 1 {
		t.Fatalf("answer %s with %d records", dns.RcodeToString[resp.Rcode], len(resp.Answer))
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := f.rec.WaitFor(ctx, func() bool { return len(f.rec.ByNonce(f.nonce)) == 1 }); err != nil {
		t.Fatalf("query not recorded (dropped %v)", f.srv.gate.Dropped())
	}
	obs := f.rec.ByNonce(f.nonce)[0]
	q := data[Query](t, obs)
	if len(obs.Data) > probe.MaxObservationBytes/2 || len(q.EDNS.Options) != maxOptions || q.EDNS.OptionCount != 480 {
		t.Fatalf("record of %d bytes lists %d options, optionCount %d", len(obs.Data), len(q.EDNS.Options), q.EDNS.OptionCount)
	}
	raw, err := base64.StdEncoding.DecodeString(q.Raw)
	if err != nil {
		t.Fatal(err)
	}
	var whole dns.Msg
	if err := whole.Unpack(raw); err != nil || len(whole.IsEdns0().Option) != 480 {
		t.Fatalf("the raw message does not hold every option: %v", err)
	}
	// A resolver's query lists all its options and no count.
	f.query(t, "udp", name, dns.TypeAAAA, withECS)
	if err := f.rec.WaitFor(ctx, func() bool { return len(f.rec.ByNonce(f.nonce)) == 2 }); err != nil {
		t.Fatal("second query not recorded")
	}
	if q := data[Query](t, f.rec.ByNonce(f.nonce)[1]); len(q.EDNS.Options) != 1 || q.EDNS.OptionCount != 0 {
		t.Fatalf("a short option list was cut: %+v", q.EDNS)
	}
}

// A fetch record keeps the start of an oversized Host header and User-Agent and says what it cut:
// request headers can be a megabyte. The query, however long, is not kept at all.
func TestFetchRecordsStayUnderTheStoreLimit(t *testing.T) {
	f := start(t)
	mux := http.NewServeMux()
	f.srv.RegisterRoutes(mux)
	target := f.srv.FetchTarget(f.nonce) + "&" + strings.Repeat("q", 100<<10)
	req := httptest.NewRequest(http.MethodGet, "http://x"+target, nil)
	req.Host = strings.Repeat("a.", 4000) + f.label + ".r." + zone
	req.Header.Set("User-Agent", strings.Repeat("<", 100<<10))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("response %d", rec.Code)
	}
	obs := f.rec.ByNonce(f.nonce)
	if len(obs) != 1 {
		t.Fatalf("recorded %d fetches (dropped %v)", len(obs), f.srv.fetchGate.Dropped())
	}
	fe := data[Fetch](t, obs[0])
	if len(obs[0].Data) > 3<<10 || len(fe.Cut) != 2 {
		t.Fatalf("record of %d bytes, cut %v", len(obs[0].Data), fe.Cut)
	}
	if fe.Path != "/r.gif" || strings.Contains(string(obs[0].Data), "qqq") {
		t.Fatalf("path kept as %.20q", fe.Path)
	}
	if !strings.HasPrefix(fe.Host, "a.a.") || fe.Cut["host"].Size != len(req.Host) || fe.Cut["userAgent"].Size != 100<<10 {
		t.Fatalf("host %.20q, cut %+v", fe.Host, fe.Cut)
	}
}

// A record carries the time its query arrived. The time used to be taken when a worker got to
// the query, so a query that waited behind a slow store looked later than it was. W3's store
// judges by that time whether a nonce that closed in between still takes the record.
func TestQueryTimeIsItsArrival(t *testing.T) {
	rec := &slowWriter{MemoryRecorder: probe.NewMemoryRecorder(), delay: 800 * time.Millisecond}
	nonce := store.NewID("n")
	rec.AddNonce(nonce, "sid")
	srv, udp := serve(t, Config{Workers: 1}, rec, nil)
	host, _ := srv.ProbeHost(nonce)
	conn, err := net.Dial("udp", udp)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	ask := func(qtype uint16) time.Time {
		m := new(dns.Msg)
		m.SetQuestion(host+".", qtype)
		b, err := m.Pack()
		if err != nil {
			t.Fatal(err)
		}
		sent := time.Now()
		if _, err := conn.Write(b); err != nil {
			t.Fatal(err)
		}
		return sent
	}
	ask(dns.TypeA)            // its store write keeps the only worker busy
	sent := ask(dns.TypeAAAA) // waits for that worker
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := rec.WaitFor(ctx, func() bool { return len(rec.ByNonce(nonce)) == 2 }); err != nil {
		t.Fatal("queries not recorded")
	}
	if late := rec.ByNonce(nonce)[1].At.Sub(sent); late > 400*time.Millisecond {
		t.Fatalf("the second query is recorded %v after it was sent", late)
	}
}
