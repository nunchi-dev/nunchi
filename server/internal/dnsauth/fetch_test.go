package dnsauth

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/miekg/dns"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// The review's passive observer saw the probe name in plaintext DNS and fetched /r.gif on it from
// another address: the fetch was recorded for the visitor's nonce, with the observer as client.
// The fetch now needs the nonce's fetch tag in its query, which travels only inside HTTPS; without
// it the request gets 404 before the store is asked.
func TestFetchNeedsItsTag(t *testing.T) {
	rec := &countingRecorder{MemoryRecorder: probe.NewMemoryRecorder()}
	nonce, other := store.NewID("n"), store.NewID("n")
	rec.AddNonce(nonce, "sid")
	rec.AddNonce(other, "sid")
	srv, err := New(Config{Instance: "ns1", Zone: zone, Key: testKey, A: []netip.Addr{netip.MustParseAddr("10.77.0.10")}}, rec)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	srv.RegisterRoutes(mux)
	host, _ := srv.ProbeHost(nonce)
	fetch := func(target string) int {
		req := httptest.NewRequest(http.MethodGet, "http://x"+target, nil)
		req.Host = host
		req.RemoteAddr = "203.0.113.99:5555"
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		return w.Code
	}
	tag := probe.Tag(testKey, probe.ChannelFetch, nonce)
	for _, target := range []string{
		"/r.gif",
		"/r.gif?n=1",
		"/r.gif?t=",
		"/r.gif?t=" + probe.Tag(testKey, probe.ChannelDNS, nonce), // the tag the name shows
		"/r.gif?t=" + probe.Tag(testKey, probe.ChannelCSS, nonce),
		"/r.gif?t=" + probe.Tag(testKey, probe.ChannelFetch, other), // another nonce's
		"/r.gif?t=aaaaaaaaaaaaaaaa",
		"/r.gif?t=" + tag[:15],
		"/r.gif?t=" + tag + "&t=" + tag,
		"/r.gif?T=" + tag,
	} {
		if code := fetch(target); code != http.StatusNotFound {
			t.Errorf("%s: %d", target, code)
		}
	}
	if n := rec.calls.Load(); n != 0 {
		t.Fatalf("%d store lookups for fetches without the fetch tag", n)
	}
	if obs := rec.ByNonce(nonce); len(obs) != 0 {
		t.Fatalf("recorded %d fetches without the fetch tag", len(obs))
	}

	target := srv.FetchTarget(nonce)
	if target != "/r.gif?t="+tag {
		t.Fatalf("fetch target %q", target)
	}
	if u, ok := srv.ProbeURL(nonce); !ok || u != "https://"+host+target {
		t.Fatalf("probe URL %q", u)
	}
	if code := fetch(target); code != http.StatusOK {
		t.Fatalf("tagged fetch: %d", code)
	}
	// The record keeps the path, not the query: the fetch tag stays out of the bundle.
	if obs := rec.ByNonce(nonce); len(obs) != 1 || data[Fetch](t, obs[0]).Path != "/r.gif" || strings.Contains(string(obs[0].Data), tag) {
		t.Fatalf("observations %+v", obs)
	}
}

// Queries for the probe name can come from anyone who saw it; fetches only from the page. The
// review's observer sent 48 queries after the resolver's first one and spent the nonce's whole
// budget, so the visitor's own fetch was answered but not recorded and the bundle lost the link
// between client and resolver. Fetches now have a budget of their own.
func TestQueriesCannotSpendTheFetchBudget(t *testing.T) {
	f := start(t)
	mux := http.NewServeMux()
	f.srv.RegisterRoutes(mux)
	co, err := (&dns.Client{Net: "tcp", Timeout: 2 * time.Second}).Dial(f.tcp)
	if err != nil {
		t.Fatal(err)
	}
	const queries = 60
	for range queries {
		m := new(dns.Msg)
		m.SetQuestion(f.label+".r."+zone+".", dns.TypeA)
		if err := co.WriteMsg(m); err != nil {
			t.Fatal(err)
		}
		if _, err := co.ReadMsg(); err != nil {
			t.Fatal(err)
		}
	}
	_ = co.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	settled := func() bool {
		_, dropped := f.srv.Dropped()
		records, _ := split(f.rec.ByNonce(f.nonce))
		return uint64(len(records))+dropped >= queries
	}
	if err := f.rec.WaitFor(ctx, settled); err != nil {
		t.Fatal("queries not accounted for")
	}
	if records, marks := split(f.rec.ByNonce(f.nonce)); len(records) != DefaultBudget.Records || marks > 1 {
		t.Fatalf("recorded %d queries and %d marks, budget %d", len(records), marks, DefaultBudget.Records)
	}

	req := httptest.NewRequest(http.MethodGet, "http://x"+f.srv.FetchTarget(f.nonce), nil)
	req.Host = f.label + ".r." + zone
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("fetch: %d", w.Code)
	}
	obs, _ := split(f.rec.ByNonce(f.nonce))
	if len(obs) != DefaultBudget.Records+1 || data[Fetch](t, obs[len(obs)-1]).Type != "fetch" {
		t.Fatalf("the visitor's fetch was not recorded after %d queries", len(obs))
	}
	// The fetches' own budget holds too.
	for range 2 * DefaultFetchBudget.Records {
		mux.ServeHTTP(httptest.NewRecorder(), req)
	}
	fetches := 0
	for _, o := range f.rec.ByNonce(f.nonce) {
		if strings.Contains(string(o.Data), `"type":"fetch"`) {
			fetches++
		}
	}
	if fetches != DefaultFetchBudget.Records {
		t.Fatalf("recorded %d fetches, budget %d", fetches, DefaultFetchBudget.Records)
	}
}
