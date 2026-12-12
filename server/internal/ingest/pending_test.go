package ingest

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Whoever follows the pending list with its cursor sees every bundle, also those that are sealed
// in the same tick of the clock, in whatever order their ids sort (analysis-worker-flow-2).
func TestPendingCursorPassesNoBundle(t *testing.T) {
	h := newHarness(t, nil) // its clock stands still
	admin := h.svc.AdminHandler("", false)
	after := ""
	for range 12 {
		h.openConn(0x0a0a)
		sess := h.session()
		var page struct {
			Items []pendingItem
			Next  string
		}
		decodeBody(t, adminCall(t, admin, http.MethodGet, "/admin/v1/analysis/pending?after="+url.QueryEscape(after), nil, ""), &page)
		if len(page.Items) != 1 || page.Items[0].SID != sess.SID {
			t.Fatalf("after the session %s was sealed the cursor leads to %+v", sess.SID, page.Items)
		}
		after = page.Next
	}
}

// The pending list tags each session with the network that started it, so that the worker can
// take the networks in turn (issue #82): one tag for a /24 or a /48, another for each other
// network, and nothing of an address in it.
func TestPendingItemsNameTheirNetwork(t *testing.T) {
	h := newHarness(t, nil)
	from, nonces := map[string]string{}, map[string]string{}
	for _, remote := range []string{
		"192.0.2.10:51000", "192.0.2.77:40000", // one /24
		"198.51.100.7:40000",
		"[2001:db8:1:2::1]:40000", "[2001:db8:1:ffff::9]:40000", // one /48
		"[2001:db8:2::1]:40000",
	} {
		sess := h.sessionFrom(remote)
		from[remote], nonces[sess.SID] = sess.SID, sess.Nonce
	}
	tags, body := pendingNetworks(t, h)
	tagRE := regexp.MustCompile(`^[0-9a-f]{16}$`)
	for remote, sid := range from {
		if !tagRE.MatchString(tags[sid]) {
			t.Errorf("the session from %s has the network %q on the pending list: %s", remote, tags[sid], body)
		}
	}
	same := [][2]string{{"192.0.2.10:51000", "192.0.2.77:40000"}, {"[2001:db8:1:2::1]:40000", "[2001:db8:1:ffff::9]:40000"}}
	for _, pair := range same {
		if tags[from[pair[0]]] != tags[from[pair[1]]] {
			t.Errorf("%s and %s are one network, with the tags %q and %q", pair[0], pair[1], tags[from[pair[0]]], tags[from[pair[1]]])
		}
	}
	distinct := map[string]bool{}
	for _, sid := range from {
		distinct[tags[sid]] = true
	}
	if len(distinct) != 4 {
		t.Errorf("four networks have %d tags: %s", len(distinct), body)
	}
	for _, address := range []string{"192.0.2", "198.51.100", "2001:db8", "/24", "/48"} {
		if strings.Contains(body, address) {
			t.Errorf("the pending list holds %q: %s", address, body)
		}
	}

	// A payload seals the session again, and it stays where it was.
	sid := from["192.0.2.10:51000"]
	body = string(payload(sid, nonces[sid], payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}}))
	if status, _, answer := h.collect([]byte(body), nil); status != http.StatusOK {
		t.Fatalf("POST /collect = %d %s", status, answer)
	}
	if after, body := pendingNetworks(t, h); after[sid] != tags[sid] || len(after) != len(tags) {
		t.Errorf("after its payload the session has the network %q, not %q: %s", after[sid], tags[sid], body)
	}

	// The tag is a keyed digest, and another process draws another key.
	other := newHarness(t, nil)
	again := other.sessionFrom("192.0.2.10:51000").SID
	if elsewhere, _ := pendingNetworks(t, other); !tagRE.MatchString(elsewhere[again]) || elsewhere[again] == tags[sid] {
		t.Errorf("two servers give one network the tags %q and %q", tags[sid], elsewhere[again])
	}
}

// pendingNetworks returns the network tag of each session on the pending list, and the list's body.
func pendingNetworks(t *testing.T, h *harness) (map[string]string, string) {
	t.Helper()
	rec := adminCall(t, h.svc.AdminHandler("", false), http.MethodGet, "/admin/v1/analysis/pending", nil, "")
	var page struct {
		Items []struct{ SID, Network string }
	}
	decodeBody(t, rec, &page)
	tags := map[string]string{}
	for _, item := range page.Items {
		tags[item.SID] = item.Network
	}
	return tags, rec.Body.String()
}

// sessionFrom starts a session for a client on a connection of its own, so that it is sealed.
func (h *harness) sessionFrom(remote string) SessionResponse {
	h.t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/session", nil)
	req.RemoteAddr = remote
	req = req.WithContext(store.WithConnID(req.Context(), h.openConn(0x0a0a)))
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	var s SessionResponse
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &s) != nil {
		h.t.Fatalf("POST /session = %d %s", rec.Code, rec.Body)
	}
	return s
}

// A session of which the server noted no network has no tag, and is listed like any other.
func TestPendingItemWithoutANetwork(t *testing.T) {
	h := newHarness(t, nil)
	sess := h.sessionFrom("192.0.2.10:51000")
	if err := h.st.SetSessionNotes(context.Background(), sess.SID, map[string]string{notePrefix: ""}); err != nil {
		t.Fatal(err)
	}
	body := payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}})
	if status, _, answer := h.collect(body, nil); status != http.StatusOK {
		t.Fatalf("POST /collect = %d %s", status, answer)
	}
	rec := adminCall(t, h.svc.AdminHandler("", false), http.MethodGet, "/admin/v1/analysis/pending", nil, "")
	var page struct{ Items []map[string]any }
	decodeBody(t, rec, &page)
	if len(page.Items) != 1 || page.Items[0]["sid"] != sess.SID {
		t.Fatalf("the pending list is %s", rec.Body)
	}
	if _, has := page.Items[0]["network"]; has {
		t.Errorf("a session without a network has one on the pending list: %s", rec.Body)
	}
}

// A seal reads the session's notes for the tag of its network on the pending list, and the charge
// of what it stored to that network's storage budget takes the prefix from that read.
func TestTheChargeOfASealReadsNoNotesOfItsOwn(t *testing.T) {
	var reads atomic.Int64
	var fresh atomic.Bool
	h := newHarnessOn(t, nil, func(mem *store.MemoryBlobs, _ func() time.Time) store.Blobs {
		return newBlobs{mem, &fresh}
	}, func(b store.Backend) store.Backend { return countedNotes{b, &reads} })
	sess := h.sessionFrom("192.0.2.10:51000")
	tags, _ := pendingNetworks(t, h)
	ctx := context.Background()
	seal := func() int64 {
		t.Helper()
		if err := h.st.SetBundle(ctx, sess.SID, store.NewID("elsewhere")); err != nil { // a new seal
			t.Fatal(err)
		}
		reads.Store(0)
		if _, _, err := h.svc.rebuild(ctx, sess.SID); err != nil {
			t.Fatal(err)
		}
		return reads.Load()
	}
	free := seal() // it stores nothing new, and nothing is charged
	fresh.Store(true)
	charged := seal() // what it stores is new, and charged
	if free == 0 || charged != free {
		t.Errorf("a seal read the session's notes %d times, and %d times when it was charged", free, charged)
	}
	if after, body := pendingNetworks(t, h); after[sess.SID] == "" || after[sess.SID] != tags[sess.SID] {
		t.Errorf("after the seals the session has the network %q, not %q: %s", after[sess.SID], tags[sess.SID], body)
	}
}

// newBlobs is a blob store that, while fresh holds, holds no content as far as Has answers.
type newBlobs struct {
	store.Blobs
	fresh *atomic.Bool
}

func (b newBlobs) Has(ctx context.Context, digest string) (bool, error) {
	if b.fresh.Load() {
		return false, nil
	}
	return b.Blobs.Has(ctx, digest)
}

// countedNotes is a backend that counts the reads of the sessions' notes.
type countedNotes struct {
	store.Backend
	reads *atomic.Int64
}

func (b countedNotes) Fields(ctx context.Context, key string) (map[string][]byte, error) {
	if strings.HasSuffix(key, ":notes") {
		b.reads.Add(1)
	}
	return b.Backend.Fields(ctx, key)
}
