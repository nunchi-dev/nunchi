package ingest

import (
	"context"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// keepIndex puts a directory in the place of a session's index entry, which cannot be removed as it
// is not empty, until remove is called.
func (h *harness) keepIndex(sid string) (remove func()) {
	h.t.Helper()
	entry := filepath.Join(h.svc.cfg.IndexDir, store.SafeName(sid))
	if err := errors.Join(os.Remove(entry), os.MkdirAll(filepath.Join(entry, "x"), 0o700)); err != nil {
		h.t.Fatal(err)
	}
	return func() {
		if err := os.Remove(filepath.Join(entry, "x")); err != nil {
			h.t.Fatal(err)
		}
	}
}

// tombstones counts what the bundle feed has of the deletion of a session.
func (h *harness) tombstones(sid string) (n int) {
	h.t.Helper()
	items, _, err := h.st.Feed(context.Background(), "", 1000)
	if err != nil {
		h.t.Fatal(err)
	}
	for _, it := range items {
		if it.Type == store.FeedDeleted && it.SID == sid {
			n++
		}
	}
	return n
}

// data reports whether the store has anything of a session but what its cookies reach it by.
func (h *harness) data(sid string) bool {
	h.t.Helper()
	ctx := context.Background()
	_, live, err := h.st.Session(ctx, sid)
	segs, serr := h.st.Segments(ctx, sid)
	_, sealed, berr := h.st.BundleOf(ctx, sid)
	if err := errors.Join(err, serr, berr); err != nil {
		h.t.Fatal(err)
	}
	_, err = os.Stat(filepath.Join(h.svc.cfg.IndexDir, store.SafeName(sid)))
	return live || len(segs) > 0 || sealed || !errors.Is(err, fs.ErrNotExist)
}

// refused tells of an answer that is none to a request that could not be done: one without 500, or
// that sets or clears a cookie.
func refused(t *testing.T, what string, rec *httptest.ResponseRecorder) {
	t.Helper()
	if cookies := rec.Result().Cookies(); rec.Code != http.StatusInternalServerError || len(cookies) != 0 {
		t.Errorf("%s = %d %s, cookies %v", what, rec.Code, rec.Body, cookies)
	}
}

// A deletion that cannot remove the index entry fails every time that the visitor asks for it, as
// the files of the bundle stay, and whatever the cookie that asks: also that of the sessions that
// the visitor's pages go on in meanwhile. The feed is told of it once. When the entry can be
// removed, the next deletion ends it.
func TestFailedDeletionFailsAgain(t *testing.T) {
	ctx := context.Background()
	h := demoHarness(t)
	h.svc.cfg.IndexDir = t.TempDir()
	sid := h.visitBrowser(1)
	vid := optIn(h, sid, "")
	remove := h.keepIndex(sid)
	sids, last := []string{sid}, sid // of which the visitor has the cookie
	for range 3 {
		refused(t, "the deletion", h.demoCallVisitor(http.MethodDelete, "/v1/report", last, vid, ""))
		refused(t, "the deletion without the visitor cookie", h.demoCall(http.MethodDelete, "/v1/report", last, ""))
		refused(t, "the deletion without the session cookie", h.demoCallVisitor(http.MethodDelete, "/v1/report", "", vid, ""))
		refused(t, "the opt-out", h.demoCallVisitor(http.MethodPut, "/v1/report/contribution", last, vid, `{"contribute":false}`))
		fresh := h.sessionAfter(last, "")
		if slices.Contains(sids, fresh.SID) || len(fresh.Replaced) != 0 {
			t.Errorf("the page loads again in %+v", fresh)
		}
		last = fresh.SID
		sids = append(sids, last)
		if segs, _ := h.st.Segments(ctx, sid); len(segs) != 0 {
			t.Error("its payloads are there")
		}
		if rec := h.demoCall(http.MethodGet, "/v1/report", sid, ""); rec.Code != http.StatusNotFound {
			t.Errorf("the report = %d", rec.Code)
		}
		h.now = h.now.Add(time.Hour)
		if n, err := h.svc.SweepRetention(ctx); n != 0 || err == nil {
			t.Errorf("the sweep deleted %d, %v", n, err)
		}
		if n := h.tombstones(sid); n != 1 {
			t.Errorf("the feed is told %d times of a deletion that failed", n)
		}
	}
	remove()
	for i := range 2 {
		rec := h.demoCallVisitor(http.MethodDelete, "/v1/report", last, vid, "")
		cookies := rec.Result().Cookies()
		if rec.Code != http.StatusOK || len(cookies) != 2 || cookies[0].MaxAge >= 0 || cookies[1].MaxAge >= 0 {
			t.Errorf("the deletion then = %d %s, cookies %v", rec.Code, rec.Body, cookies)
		}
		for j, sid := range sids {
			want := 0 // the pages that loaded later were not contributed, and the feed never named them
			if j == 0 {
				want = 1
			}
			if n := h.tombstones(sid); n != want || h.data(sid) {
				t.Errorf("after deletion %d: the feed is told %d times of %s, data %v", i, n, sid, h.data(sid))
			}
		}
	}
	for _, sid := range sids {
		if got, ok, _ := h.st.TokenSession(ctx, h.tokens[sid]); ok {
			t.Errorf("the cookie reaches %s", got)
		}
		if begun, _ := h.st.Deleting(ctx, sid); begun {
			t.Error("the session is marked")
		}
	}
	if sids, _ := h.st.VisitorSessions(ctx, visitorID(vid)); len(sids) != 0 {
		t.Errorf("the visitor cookie reaches %v", sids)
	}
}

// A visitor whose visit is over gets a new one, whatever became of the deletion of the last.
func TestVisitAfterAnUnfinishedDeletion(t *testing.T) {
	ctx := context.Background()
	h := demoHarness(t)
	h.svc.cfg.IndexDir = t.TempDir()
	sid := h.visitBrowser(1)
	remove := h.keepIndex(sid)
	h.now = h.now.Add(2 * time.Hour)
	if n, err := h.svc.SweepRetention(ctx); n != 0 || err == nil {
		t.Fatalf("the sweep deleted %d, %v", n, err)
	}
	next := h.sessionAfter(sid, "")
	if next.SID == sid {
		t.Error("the visit goes on")
	}
	if again := h.sessionAfter(next.SID, ""); again.SID != next.SID {
		t.Errorf("the new visit goes on in %s", again.SID)
	}
	refused(t, "the deletion", h.demoCall(http.MethodDelete, "/v1/report", next.SID, ""))
	remove()
	if rec := h.demoCall(http.MethodDelete, "/v1/report", next.SID, ""); rec.Code != http.StatusOK || h.data(sid) || h.data(next.SID) {
		t.Errorf("the deletion then = %d %s; there is data: %v, %v", rec.Code, rec.Body, h.data(sid), h.data(next.SID))
	}
}

// A page that loads while the visitor's deletion is under way, and fails, goes on in a session whose
// cookie reaches what is left.
func TestSessionThatWaitsForADeletion(t *testing.T) {
	h := demoHarness(t)
	h.svc.cfg.IndexDir = t.TempDir()
	sid := h.visitBrowser(1)
	remove := h.keepIndex(sid)
	ns, network := h.svc.networks, prefixOf("192.0.2.1:1")
	turn, err := ns.enter(context.Background(), network, true)
	if err != nil {
		t.Fatal(err)
	}
	waiting := func(n int) {
		t.Helper()
		for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(time.Millisecond) {
			ns.mu.Lock()
			got := len(ns.get(network).waiting)
			ns.mu.Unlock()
			if got == n {
				return
			} else if time.Now().After(deadline) {
				t.Fatalf("%d requests wait for a turn, want %d", got, n)
			}
		}
	}
	var wg sync.WaitGroup
	var deletion *httptest.ResponseRecorder
	var next reply
	wg.Go(func() { deletion = h.demoCall(http.MethodDelete, "/v1/report", sid, "") })
	waiting(1)
	wg.Go(func() { next = h.do(http.MethodPost, "/session", nil, h.cookie(sid)) })
	waiting(2)
	turn.leave()
	wg.Wait()
	refused(t, "the deletion", deletion)
	var sess SessionResponse
	if next.decode(t, &sess); next.status != http.StatusOK || sess.SID == sid {
		t.Fatalf("POST /session = %d %s", next.status, next.body)
	}
	h.tokens[sess.SID] = (&http.Response{Header: next.header}).Cookies()[0].Value
	refused(t, "the deletion with the new cookie", h.demoCall(http.MethodDelete, "/v1/report", sess.SID, ""))
	remove()
	if rec := h.demoCall(http.MethodDelete, "/v1/report", sess.SID, ""); rec.Code != http.StatusOK || h.data(sid) {
		t.Errorf("the deletion then = %d %s", rec.Code, rec.Body)
	}
}

// A session that was deleted before is not deleted, and told of, again while another one fails.
func TestDeletedSessionsAreToldOfOnce(t *testing.T) {
	h, old, next, vid := replacedVisit(t)
	remove := h.keepIndex(next)
	for range 4 {
		refused(t, "the deletion", h.demoCallVisitor(http.MethodDelete, "/v1/report", next, vid, ""))
		if a, b := h.tombstones(old), h.tombstones(next); a != 1 || b != 1 || h.data(old) {
			t.Errorf("the feed is told %d times of the one, %d times of the one that fails; data %v", a, b, h.data(old))
		}
	}
	remove()
	if rec := h.demoCallVisitor(http.MethodDelete, "/v1/report", next, vid, ""); rec.Code != http.StatusOK || h.data(next) || h.tombstones(old) != 1 {
		t.Errorf("the deletion then = %d %s", rec.Code, rec.Body)
	}
}

// An index entry that cannot be removed keeps the blobs of its bundle, and no others.
func TestCollectionGoesOnPastAnIndexEntry(t *testing.T) {
	ctx := context.Background()
	h := demoHarness(t)
	h.svc.cfg.IndexDir = t.TempDir()
	held, other := h.visitBrowser(1), h.visitBrowser(2)
	manifests := map[string]string{}
	for _, sid := range []string{held, other} {
		digest, _, err := h.st.BundleOf(ctx, sid)
		if err != nil || digest == "" {
			t.Fatalf("the bundle of %s: %q, %v", sid, digest, err)
		}
		manifests[sid] = digest
	}
	if rec := h.demoCall(http.MethodDelete, "/v1/report", other, ""); rec.Code != http.StatusOK {
		t.Fatalf("the deletion = %d %s", rec.Code, rec.Body)
	}
	release := holdFile(t, filepath.Join(h.svc.cfg.IndexDir, store.SafeName(held)))
	defer release()
	h.now = h.now.Add(3 * time.Hour)
	if n, err := h.svc.SweepRetention(ctx); n != 0 || err == nil {
		t.Fatalf("the sweep deleted %d, %v: the entry is not held", n, err)
	}
	has := func(sid string) bool {
		ok, err := h.st.Blobs().Has(ctx, manifests[sid])
		if err != nil {
			t.Fatal(err)
		}
		return ok
	}
	if n, err := h.svc.CollectBlobs(ctx); n == 0 || err == nil || has(other) || !has(held) {
		t.Errorf("the collection = %d, %v; the manifests are there: %v, and of the one that is held %v", n, err, has(other), has(held))
	}
	release()
	for range 2 { // the first removes the entry
		if _, err := h.svc.CollectBlobs(ctx); err != nil {
			t.Error(err)
		}
	}
	if has(held) {
		t.Error("the manifest is there once the entry can be removed")
	}
}

// holdFile keeps a file from being removed, but not from being read, until release is called.
func holdFile(t *testing.T, path string) (release func()) {
	t.Helper()
	if runtime.GOOS == "windows" { // which removes no file that is open
		f, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		return func() { _ = f.Close() }
	}
	if os.Geteuid() == 0 {
		t.Skip("nothing holds a file from root")
	}
	dir := filepath.Dir(path)
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	return func() { _ = os.Chmod(dir, 0o700) }
}

// replacedVisit is a visit that filled one session and went on in another; its visitor contributed
// both, so that the feed names them. The store is over a backend, if there is one.
func replacedVisit(t *testing.T, over ...*partlyBackend) (h *harness, old, next, vid string) {
	t.Helper()
	h = newHarness(t, func(c *Config) {
		c.Origin, c.Env, c.AllowedOrigins, c.IndexDir = "visitor", nil, []string{demoOrigin}, t.TempDir()
		c.Limits = DefaultLimits()
		c.Limits.MaxSessionSegments = 2
	})
	for _, b := range over {
		b.Backend = store.NewMemoryBackend(func() time.Time { return h.now })
		h.over(b)
	}
	h.openConn(0x0a0a)
	first := h.session()
	h.fill(first)
	vid = optIn(h, first.SID, "")
	second := h.sessionAfter(first.SID, "")
	if second.SID == first.SID {
		t.Fatal("the session is not replaced")
	}
	if status, _, raw := h.collect(payload(second.SID, second.Nonce, payloadOpts{payloadID: uuid(9), signals: []string{"env.navigator"}}), nil); status != http.StatusOK {
		t.Fatalf("collect = %d %s", status, raw)
	}
	return h, first.SID, second.SID, optIn(h, second.SID, vid)
}

// A session that cannot be deleted keeps none of the others: the visitor's live one goes although
// one that it replaced does not. The cookies reach that one until it is gone, whatever the sweep
// did meanwhile, and the feed is told once of each.
func TestDeletionGoesOnPastAFailure(t *testing.T) {
	ctx := context.Background()
	for _, last := range []string{"the visitor", "the sweep"} {
		t.Run("ended by "+last, func(t *testing.T) {
			h, old, next, vid := replacedVisit(t)
			remove := h.keepIndex(old)
			for i := range 3 {
				refused(t, "the deletion", h.demoCallVisitor(http.MethodDelete, "/v1/report", next, vid, ""))
				refused(t, "the deletion without the visitor cookie", h.demoCall(http.MethodDelete, "/v1/report", next, ""))
				if h.data(next) {
					t.Fatal("the live session is there")
				}
				if a, b := h.tombstones(old), h.tombstones(next); a != 1 || b != 1 {
					t.Errorf("the feed is told %d times of the one that failed, %d times of the other", a, b)
				}
				notes, err := h.st.SessionNotes(ctx, next)
				if err != nil || len(notes) != 1 || notes[noteReplaced] == "" {
					t.Errorf("the notes %v, %v", notes, err)
				}
				h.now = h.now.Add(time.Duration(i) * 20 * time.Minute)
				if n, err := h.svc.SweepRetention(ctx); n != 0 || err == nil {
					t.Errorf("the sweep deleted %d, %v", n, err)
				}
			}
			remove()
			if last == "the sweep" {
				if n, err := h.svc.SweepRetention(ctx); n < 1 || n > 2 || err != nil { // the one may end the other's
					t.Errorf("the sweep then deleted %d, %v", n, err)
				}
				if n, err := h.svc.SweepRetention(ctx); n != 0 || err != nil {
					t.Errorf("one more sweep deleted %d, %v", n, err)
				}
			} else if rec := h.demoCallVisitor(http.MethodDelete, "/v1/report", next, vid, ""); rec.Code != http.StatusOK || len(rec.Result().Cookies()) != 2 {
				t.Errorf("the deletion then = %d %s", rec.Code, rec.Body)
			}
			for _, sid := range []string{old, next} {
				begun, _ := h.st.Deleting(ctx, sid)
				if _, ok, _ := h.st.TokenSession(ctx, h.tokens[sid]); ok || begun || h.data(sid) || h.tombstones(sid) != 1 {
					t.Errorf("of session %s there is a token: %v, a mark: %v, data: %v, %d tombstones", sid, ok, begun, h.data(sid), h.tombstones(sid))
				}
				if notes, _ := h.st.SessionNotes(ctx, sid); len(notes) != 0 {
					t.Errorf("of session %s there are the notes %v", sid, notes)
				}
			}
			if sids, _ := h.st.VisitorSessions(ctx, visitorID(vid)); len(sids) != 0 {
				t.Errorf("the visitor cookie reaches %v", sids)
			}
			if rec := h.demoCallVisitor(http.MethodDelete, "/v1/report", next, vid, ""); rec.Code != http.StatusOK {
				t.Errorf("one more deletion = %d %s", rec.Code, rec.Body)
			}
		})
	}
}

// The page that loads again ends the deletions that failed, of the cookie's session and of those
// that it replaced, or goes on in a session whose cookie reaches them.
func TestSessionEndsTheDeletions(t *testing.T) {
	ctx := context.Background()
	h, old, next, _ := replacedVisit(t)
	remove := h.keepIndex(old)
	refused(t, "the deletion", h.demoCall(http.MethodDelete, "/v1/report", next, ""))
	first := h.sessionAfter(next, "").SID
	refused(t, "the deletion with the new cookie", h.demoCall(http.MethodDelete, "/v1/report", first, ""))
	remove()
	fresh := h.sessionAfter(first, "")
	if sids := []string{old, next, first}; slices.Contains(sids, fresh.SID) || len(fresh.Replaced) != 0 {
		t.Errorf("POST /session then answers %+v", fresh)
	}
	if notes, err := h.st.SessionNotes(ctx, fresh.SID); err != nil || notes[noteReplaced] != "" {
		t.Errorf("the new session replaced %v, %v", notes[noteReplaced], err)
	}
	for _, sid := range []string{old, next, first} {
		want := 1
		if sid == first { // not contributed, so the feed never named it
			want = 0
		}
		if begun, _ := h.st.Deleting(ctx, sid); begun || h.data(sid) || h.tombstones(sid) != want {
			t.Errorf("session %s is marked: %v, has data: %v, %d tombstones", sid, begun, h.data(sid), h.tombstones(sid))
		}
	}
}

// partlyBackend fails to write the keys and feed items that have a suffix, of one session.
type partlyBackend struct {
	store.Backend
	sid, suffix string
}

func (b *partlyBackend) fails(key string) error {
	if b.sid != "" && strings.Contains(key, b.sid) && strings.HasSuffix(key, b.suffix) {
		return errors.New("test: the backend failed")
	}
	return nil
}

func (b *partlyBackend) Rename(ctx context.Context, from, to string) (bool, error) {
	if err := b.fails(to); err != nil {
		return false, err
	}
	return b.Backend.Rename(ctx, from, to)
}

func (b *partlyBackend) IncrAppend(ctx context.Context, counter, list string, ttl time.Duration, item []byte) (int64, error) {
	if err := b.fails(string(item)); err != nil {
		return 0, err
	}
	return b.Backend.IncrAppend(ctx, counter, list, ttl, item)
}

func (b *partlyBackend) Set(ctx context.Context, key string, value []byte, ttl time.Duration) error {
	if err := b.fails(key); err != nil {
		return err
	}
	return b.Backend.Set(ctx, key, value, ttl)
}

// While the deletion of a session that another replaced cannot even begin, the other stays: the
// cookies reach the first through it alone.
func TestDeletionThatCannotBegin(t *testing.T) {
	ctx := context.Background()
	backend := &partlyBackend{suffix: ":deleting"}
	h, old, next, vid := replacedVisit(t, backend)
	backend.sid = old
	for range 2 {
		refused(t, "the deletion", h.demoCallVisitor(http.MethodDelete, "/v1/report", next, vid, ""))
		if _, live, _ := h.st.Session(ctx, next); !live {
			t.Fatal("the session that replaced it is gone")
		}
		if _, err := h.svc.SweepRetention(ctx); err != nil {
			t.Error(err)
		}
	}
	backend.sid = ""
	if rec := h.demoCallVisitor(http.MethodDelete, "/v1/report", next, vid, ""); rec.Code != http.StatusOK {
		t.Errorf("the deletion then = %d %s", rec.Code, rec.Body)
	}
	if h.data(old) || h.data(next) {
		t.Error("a session is there")
	}
}

// The feed is not told of the deletion of a session that another replaced. Both are deleted, and the
// cookie reaches the first until that has ended.
func TestDeletionThatCannotEnd(t *testing.T) {
	ctx := context.Background()
	backend := &partlyBackend{suffix: "}"} // of the item
	h, old, next, vid := replacedVisit(t, backend)
	backend.sid = old
	for i := range 2 {
		if rec := h.demoCallVisitor(http.MethodDelete, "/v1/report", next, vid, ""); rec.Code != http.StatusOK {
			t.Errorf("the deletion = %d %s", rec.Code, rec.Body)
		}
		reached, _, _ := h.st.TokenSession(ctx, h.tokens[next])
		if a, b := h.tombstones(old), h.tombstones(next); a != 0 || b != 1 || reached != next || h.data(old) || h.data(next) {
			t.Errorf("after deletion %d the feed is told %d and %d times, the cookie reaches %q, there is data: %v, %v", i, a, b, reached, h.data(old), h.data(next))
		}
	}
	backend.sid = ""
	if n, err := h.svc.SweepRetention(ctx); n < 1 || n > 2 || err != nil {
		t.Errorf("the sweep deleted %d, %v", n, err)
	}
	for _, sid := range []string{old, next} {
		if begun, _ := h.st.Deleting(ctx, sid); begun || h.tombstones(sid) != 1 {
			t.Errorf("session %s is marked: %v, and the feed is told %d times", sid, begun, h.tombstones(sid))
		}
	}
	if reached, ok, _ := h.st.TokenSession(ctx, h.tokens[next]); ok {
		t.Errorf("the cookie reaches %s", reached)
	}
}

// An opt-out that fails for one of the visitor's sessions withdraws the others. It keeps the
// visitor cookie, which reaches that one, and is repeated until it has none left.
func TestWithdrawalGoesOnPastAFailure(t *testing.T) {
	ctx := context.Background()
	for _, what := range []string{"contribution", "deletion"} {
		t.Run(what, func(t *testing.T) {
			h := demoHarness(t)
			h.svc.cfg.IndexDir = t.TempDir()
			backend := &partlyBackend{Backend: store.NewMemoryBackend(func() time.Time { return h.now })}
			h.over(backend)
			vid := ""
			var earlier []string
			for i := range 3 {
				sid := h.visitBrowser(1 + i)
				vid = optIn(h, sid, vid)
				earlier = append(earlier, sid)
				h.now = h.now.Add(2 * time.Hour)
			}
			current := h.visitBrowser(9)
			optIn(h, current, vid)
			slices.Sort(earlier) // as they are withdrawn
			failing, others := earlier[0], append(earlier[1:], current)
			fixed := func() { backend.sid = "" }
			if what == "contribution" {
				backend.sid, backend.suffix = failing, ":contributes"
			} else {
				fixed = h.keepIndex(failing)
			}
			for range 2 {
				refused(t, "the opt-out", h.demoCallVisitor(http.MethodPut, "/v1/report/contribution", current, vid, `{"contribute":false}`))
				for _, sid := range others {
					if c, _ := h.st.Contribution(ctx, sid); c || h.data(sid) != (sid == current) {
						t.Errorf("session %s contributes: %v, has data: %v", sid, c, h.data(sid))
					}
				}
				if sids, _ := h.st.VisitorSessions(ctx, visitorID(vid)); !slices.Contains(sids, failing) {
					t.Errorf("the visitor cookie reaches %v", sids)
				}
			}
			fixed()
			rec := h.demoCallVisitor(http.MethodPut, "/v1/report/contribution", current, vid, `{"contribute":false}`)
			if c := rec.Result().Cookies(); rec.Code != http.StatusOK || len(c) != 1 || c[0].Name != FirstPartyCookie || c[0].MaxAge >= 0 {
				t.Errorf("the opt-out then = %d %s, cookies %v", rec.Code, rec.Body, c)
			}
			if c, _ := h.st.Contribution(ctx, failing); c || h.data(failing) {
				t.Errorf("the session contributes: %v, has data: %v", c, h.data(failing))
			}
			if sids, _ := h.st.VisitorSessions(ctx, visitorID(vid)); len(sids) != 0 {
				t.Errorf("the visitor cookie reaches %v", sids)
			}
		})
	}
}

// What a server that died left of a blob that it was storing goes with the first collection once it
// is old, also from a server whose state is too young to collect blobs. One that is being stored
// stays.
func TestUnfinishedBlobsAreCollected(t *testing.T) {
	ctx := context.Background()
	h := demoHarness(t)
	dir := t.TempDir()
	blobs, err := store.NewFSBlobs(dir)
	if err != nil {
		t.Fatal(err)
	}
	blobs.Now = func() time.Time { return h.now }
	h.st = store.New(store.NewMemoryBackend(blobs.Now), blobs, store.Options{Now: blobs.Now})
	h.over(store.NewMemoryBackend(blobs.Now))
	sid := h.visitBrowser(1)
	h.manifest(sid)
	unfinished := func(name string, age time.Duration) string {
		path := filepath.Join(dir, "tmp", name)
		at := h.now.Add(-age)
		if err := errors.Join(os.WriteFile(path, []byte("of a payload"), 0o600), os.Chtimes(path, at, at)); err != nil {
			t.Fatal(err)
		}
		return path
	}
	old, young := unfinished("0123abcd-1", h.svc.cfg.BlobGrace+time.Second), unfinished("0123abcd-2", h.svc.cfg.BlobGrace-time.Second)
	left := func(path string) bool {
		_, err := os.Stat(path)
		return err == nil
	}
	if n, err := h.svc.CollectBlobs(ctx); n != 0 || err != nil {
		t.Errorf("the collection of a young state = %d, %v", n, err)
	}
	if left(old) || !left(young) {
		t.Errorf("the old one is there: %v, the young one: %v", left(old), left(young))
	}
	h.now = h.now.Add(2 * time.Second)
	if _, err := h.svc.CollectBlobs(ctx); err != nil || left(young) {
		t.Errorf("the young one is there later: %v, %v", left(young), err)
	}
	h.manifest(sid) // which is there
}

// Whoever asks for a re-visit test that has expired is told so for a day, also when its visit is
// over by then. A test that its visitor deleted is unknown at once.
func TestExpiredRevisitTest(t *testing.T) {
	ctx := context.Background()
	for _, deleted := range []bool{false, true} {
		h := demoHarness(t)
		sid := h.visitBrowser(1)
		h.analyse(sid, map[string]string{"browserFP": "b1", "deviceFP": "d1", "networkFP": "n1"}, map[string]string{"env.navigator": "h1"})
		rec := h.demoCall(http.MethodPost, "/v1/revisit-tests", sid, `{}`)
		_, id, _ := strings.Cut(rec.Body.String(), `"testId":"`)
		id, _, _ = strings.Cut(id, `"`)
		if rec.Code != http.StatusCreated || !revisitIDRE.MatchString(id) {
			t.Fatalf("POST /v1/revisit-tests = %d %s", rec.Code, rec.Body)
		}
		if deleted {
			if rec := h.demoCall(http.MethodDelete, "/v1/report", sid, ""); rec.Code != http.StatusOK {
				t.Fatalf("the deletion = %d %s", rec.Code, rec.Body)
			}
		}
		start := h.now
		for _, c := range []struct {
			at   time.Duration
			want int
		}{{16 * time.Minute, http.StatusGone}, {2 * time.Hour, http.StatusGone}, {24 * time.Hour, http.StatusGone}, {25 * time.Hour, http.StatusNotFound}} {
			h.now = start.Add(c.at)
			if _, err := h.svc.SweepRetention(ctx); err != nil {
				t.Fatal(err)
			}
			if _, live, _ := h.st.Session(ctx, sid); live != (c.at < time.Hour && !deleted) {
				t.Errorf("after %v the session is there: %v", c.at, live)
			}
			want := c.want
			if deleted {
				want = http.StatusNotFound
			}
			if rec := h.demoCall(http.MethodGet, "/v1/revisit-tests/"+id+"/result", h.visitBrowser(2), ""); rec.Code != want {
				t.Errorf("deleted %v, after %v: %d, want %d", deleted, c.at, rec.Code, want)
			}
		}
	}
}
