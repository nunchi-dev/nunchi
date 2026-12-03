package cssprobe

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Every load of a known nonce used to be recorded. Now a nonce adds at most its budget (by
// default every bit twice plus a few stylesheet loads), however often the URLs are requested.
func TestLoadsPerNonceAreBudgeted(t *testing.T) {
	f := newFixture(t)
	budget := f.h.cfg.Budget
	if bits := len(loadCatalog(t).Bits); budget.Records != 2*bits+8 || budget.Bytes != budget.Records*2048 {
		t.Fatalf("default budget %+v for %d bits", budget, bits)
	}
	for range 200 {
		if rec := f.get(t, "/cp/"+f.h.token(f.nonce)+"/3/h/2", map[string]string{"User-Agent": strings.Repeat("u", 100)}); rec.Code != http.StatusNoContent {
			t.Fatalf("load answered %d", rec.Code)
		}
	}
	if n := len(f.rec.ByNonce(f.nonce)); n != budget.Records {
		t.Fatalf("recorded %d loads, want the budget of %d", n, budget.Records)
	}
	if f.h.Dropped() != uint64(200-budget.Records) {
		t.Fatalf("dropped %d", f.h.Dropped())
	}
}

// Nonces a payload consumed, or past the probe window, get 404 and record nothing: a nonce from a
// bundle cannot load canary bits into someone else's session.
func TestConsumedAndExpiredNoncesAreRefused(t *testing.T) {
	f := newFixture(t)
	used, old := store.NewID("n"), store.NewID("n")
	f.rec.AddNonce(used, "victim")
	f.rec.ConsumeNonce(used)
	past := time.Now().Add(-probe.DefaultProbeWindow - time.Minute)
	f.rec.Now = func() time.Time { return past }
	f.rec.AddNonce(old, "victim")
	f.rec.Now = nil
	for _, nonce := range []string{used, old} {
		for _, path := range []string{"/cp/" + f.h.token(nonce) + "/3/s.css", "/cp/" + f.h.token(nonce) + "/3/h/2"} {
			if rec := f.get(t, path, nil); rec.Code != http.StatusNotFound {
				t.Errorf("%s: %d", path, rec.Code)
			}
		}
		if obs := f.rec.ByNonce(nonce); len(obs) != 0 {
			t.Errorf("%s: %d records", nonce, len(obs))
		}
	}
	if rec := f.get(t, "/cp/"+f.h.token(f.nonce)+"/3/h/2", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("fresh nonce: %d", rec.Code)
	}
}

// The store takes at most probe.MaxObservationBytes per observation, and request headers can be a
// megabyte. A record keeps the start of an oversized value and says what it cut, so the load still
// counts for its bit and never grows past the store's limit: here every recorded header carries
// 100 KiB of a character that takes six bytes in JSON.
func TestRecordsStayUnderTheStoreLimit(t *testing.T) {
	f := newFixture(t)
	header := map[string]string{}
	for _, name := range recordedHeaders {
		header[name] = strings.Repeat("<", 100<<10)
	}
	header["User-Agent"] = "Mozilla/5.0 " + strings.Repeat("ÿ", 100<<10)
	if rec := f.get(t, "/cp/"+f.h.token(f.nonce)+"/3/h/2", header); rec.Code != http.StatusNoContent {
		t.Fatalf("load answered %d", rec.Code)
	}
	obs := f.rec.ByNonce(f.nonce)
	if len(obs) != 1 {
		t.Fatalf("recorded %d loads (dropped %d)", len(obs), f.h.Dropped())
	}
	if n := len(obs[0].Data); n > probe.MaxObservationBytes/2 {
		t.Fatalf("the record has %d bytes", n)
	}
	rec := record(t, obs[0])
	if rec.Bit == nil || *rec.Bit != 2 || len(rec.Headers) != len(recordedHeaders) || len(rec.Cut) != len(recordedHeaders) {
		t.Fatalf("bit %v, %d headers, %d cut", rec.Bit, len(rec.Headers), len(rec.Cut))
	}
	if ua := rec.Headers["user-agent"]; !strings.HasPrefix(ua, "Mozilla/5.0 ") {
		t.Fatalf("user-agent kept as %.20q", ua)
	}
	if c := rec.Cut["headers.user-agent"]; c.Size != len(header["User-Agent"]) || len(c.SHA256) != 64 {
		t.Fatalf("user-agent cut %+v", c)
	}
	// A browser's request is kept whole and has nothing cut.
	ua := "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"
	f.get(t, "/cp/"+f.h.token(f.nonce)+"/3/h/3", map[string]string{"User-Agent": ua, "Accept": "image/avif,image/webp,*/*;q=0.8"})
	if rec := record(t, f.rec.ByNonce(f.nonce)[1]); rec.Headers["user-agent"] != ua || rec.Cut != nil {
		t.Fatalf("a short request was cut: %+v", rec)
	}
}

// A probe URL has one spelling. The version segment took any decimal form ("03", "+3", a megabyte
// of zeros before the 3), each a valid load with its own recorded path.
func TestVersionSegmentIsCanonical(t *testing.T) {
	f := newFixture(t)
	for _, version := range []string{"03", "+3", "3.0", strings.Repeat("0", 4096) + "3"} {
		for _, rest := range []string{"/s.css", "/h/2"} {
			if rec := f.get(t, "/cp/"+f.h.token(f.nonce)+"/"+version+rest, nil); rec.Code != http.StatusNotFound {
				t.Errorf("version %.8q%s: %d", version, rest, rec.Code)
			}
		}
	}
	if obs := f.rec.ByNonce(f.nonce); len(obs) != 0 {
		t.Fatalf("recorded %d loads for non-canonical versions", len(obs))
	}
	if rec := f.get(t, "/cp/"+f.h.token(f.nonce)+"/3/h/2", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("canonical version: %d", rec.Code)
	}
}

// A nonce read off another channel cannot load CSS probe bits: the resolver-probe name travels as
// plaintext DNS (resolver operators and on-path observers read it) and a TURN username as plaintext
// STUN. Both reveal the nonce, and the DNS name its DNS tag, but /cp/ needs the CSS tag, which
// only travels inside HTTPS. No such request reaches the store.
func TestCSSPathNeedsItsChannelTag(t *testing.T) {
	f := newFixture(t)
	dnsToken := probe.Token(f.nonce, probe.Tag(testKey, probe.ChannelDNS, f.nonce))
	for _, seg := range []string{f.nonce, dnsToken, probe.Token(f.nonce, probe.Tag(probe.ChannelKey([]byte("another-secret-0123456789")), probe.ChannelCSS, f.nonce))} {
		for _, path := range []string{"/cp/" + seg + "/3/s.css", "/cp/" + seg + "/3/h/2"} {
			if rec := f.get(t, path, nil); rec.Code != http.StatusNotFound {
				t.Errorf("%s: %d", path, rec.Code)
			}
		}
	}
	if obs := f.rec.ByNonce(f.nonce); len(obs) != 0 {
		t.Fatalf("recorded %d loads without the CSS tag", len(obs))
	}
	if rec := f.get(t, "/cp/"+f.h.token(f.nonce)+"/3/h/2", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("tagged path: %d", rec.Code)
	}
}
