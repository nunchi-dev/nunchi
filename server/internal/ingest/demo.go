package ingest

import (
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"mime"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/match"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// The demo API (docs/specs/demo-api.md of #43): the public /v1 endpoints that the demo page calls
// with credentials. Each finds its session by the cookie token alone and never takes a session id
// from the request.

const (
	// FirstPartyCookie holds a visitor's secret token, issued only to visitors who opt in to the
	// research dataset. Bundles and reports carry the firstPartyId derived from it (visitorID),
	// never the token (storage.persistence-audit's firstPartyId).
	FirstPartyCookie = "nunchi_vid"
	// FirstPartyKind is the observation kind of the visitor id a session's request carried.
	FirstPartyKind = "first-party"
	// RevisitAlgorithm is the comparison of re-visit tests when either visit has no matching
	// profile (RevisitMatch when both have one).
	RevisitAlgorithm = "revisit-layers-v1"
	revisitFor       = 15 * time.Minute
)

var (
	revisitIDRE    = regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)
	firstPartyIDRE = regexp.MustCompile(`^v_[0-9a-f]{32}$`)
	layerNames     = []string{"browserFP", "deviceFP", "networkFP"}
)

func (s *Service) registerDemo(mux *http.ServeMux) {
	mux.Handle("GET /v1/report", s.demo(s.handleReport))
	mux.Handle("PUT /v1/report/contribution", s.demo(s.handleContribution))
	mux.Handle("DELETE /v1/report", s.demo(s.handleDeleteReport))
	mux.Handle("POST /v1/revisit-tests", s.demo(s.handleCreateRevisit))
	mux.Handle("GET /v1/revisit-tests/{testId}/result", s.demo(s.handleRevisitResult))
	mux.HandleFunc("OPTIONS /v1/", s.handleDemoPreflight)
}

// demoHeaders sets the response headers of every demo answer and the CORS headers for an allowed
// origin (exact origins only, never "*").
func (s *Service) demoHeaders(w http.ResponseWriter, r *http.Request) bool {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
	h.Add("Vary", "Origin")
	allowed := s.originAllowed(r)
	if allowed {
		h.Set("Access-Control-Allow-Origin", r.Header.Get("Origin"))
		h.Set("Access-Control-Allow-Credentials", "true")
		h.Set("Access-Control-Expose-Headers", "Retry-After")
	}
	return allowed
}

func (s *Service) handleDemoPreflight(w http.ResponseWriter, r *http.Request) {
	demoPath := strings.HasPrefix(r.URL.Path, "/v1/report") || strings.HasPrefix(r.URL.Path, "/v1/revisit-tests")
	if s.demoHeaders(w, r) && demoPath { // operator endpoints never answer the demo's origin
		h := w.Header()
		h.Set("Access-Control-Allow-Methods", "GET, PUT, POST, DELETE")
		h.Set("Access-Control-Allow-Headers", "Content-Type")
		h.Set("Access-Control-Max-Age", "600")
	}
	w.WriteHeader(http.StatusNoContent)
}

// demo wraps a demo handler: response headers, the CSRF checks of state-changing requests (an
// allowed Origin and a JSON body, which forces a preflight across origins), and the session of the
// cookie ("" when the cookie names none).
func (s *Service) demo(next func(http.ResponseWriter, *http.Request, string)) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		allowed := s.demoHeaders(w, r)
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			if !allowed {
				writeProblem(w, http.StatusForbidden, "origin-not-allowed", "a state-changing request needs an Origin on the allowlist")
				return
			}
			if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
				writeProblem(w, http.StatusUnsupportedMediaType, "unsupported-media-type", "the request must be application/json")
				return
			}
		}
		s.counted(w, withAnswer(w, r), s.adminErr, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			sid, _, err := s.sessionFromCookie(r)
			if err != nil {
				s.adminErr(w, r, err)
				return
			}
			next(w, r, sid)
		}))
	})
}

func writeDemoJSON(w http.ResponseWriter, status int, v any) {
	data, err := encodeJSON(v)
	if err != nil {
		writeProblem(w, http.StatusInternalServerError, "internal", "")
		return
	}
	writeDemoEncoded(w, status, data)
}

func writeDemoEncoded(w http.ResponseWriter, status int, data []byte) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	w.Write(data)
}

// limit applies a per-session demo limit and answers 429 with Retry-After when it is exceeded.
func (s *Service) limit(w http.ResponseWriter, r *http.Request, name, sid string, max int) bool {
	if s.allow(r.Context(), name, sid, max) {
		return true
	}
	w.Header().Set("Retry-After", strconv.Itoa(int(s.cfg.Rates.Window.Seconds())))
	writeProblem(w, http.StatusTooManyRequests, "rate-limited", "too many requests for this session")
	return false
}

var errNoSession = fail(http.StatusNotFound, "no-session", "no session for this cookie, or its data was deleted")

func (s *Service) handleReport(w http.ResponseWriter, r *http.Request, sid string) {
	if sid == "" {
		s.adminErr(w, r, errNoSession)
		return
	}
	if !s.limit(w, r, "report-poll", sid, s.cfg.Rates.ReportPerSession) {
		return
	}
	ctx, turn, err := s.turn(r.Context(), false)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	defer turn.leave()
	if s.steer(ctx, sid) && s.resealSoon(ctx, resealConn, sid, false) { // the report shows what it does
		if _, err := s.RebuildBundle(ctx, sid); err != nil {
			s.log.Error("rebuild bundle", "sid", sid, "err", err)
		}
	}
	_, vid, _ := requestVisitor(r)
	report, found, err := s.buildReport(ctx, sid, vid)
	if err == nil && !found {
		err = errNoSession
	}
	var data []byte
	if err == nil {
		data, err = encodeJSON(report)
	}
	if err == nil {
		err = requestOf(ctx).hold(int64(len(data)))
	}
	turn.leave() // a client that reads slowly holds the bytes, not the turn
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	writeDemoEncoded(w, http.StatusOK, data)
}

// readDemoBody reads a small JSON body exactly into v: unknown members are an error.
func readDemoBody(r *http.Request, v any) error {
	data, err := io.ReadAll(io.LimitReader(r.Body, 4<<10))
	if err != nil {
		return fail(http.StatusBadRequest, "bad-request", "%v", err)
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil || dec.More() {
		return fail(http.StatusBadRequest, "bad-request", "the body is not the expected JSON object")
	}
	return nil
}

func (s *Service) handleContribution(w http.ResponseWriter, r *http.Request, sid string) {
	s.steer(r.Context(), sid)
	ctx := context.WithoutCancel(r.Context()) // a choice made takes effect although the page is left
	var body struct {
		Contribute *bool `json:"contribute"`
	}
	if err := readDemoBody(r, &body); err != nil || body.Contribute == nil {
		s.adminErr(w, r, fail(http.StatusBadRequest, "bad-request", `the body must be {"contribute": true} or {"contribute": false}`))
		return
	}
	token, vid, hasVisitor := requestVisitor(r)
	if !*body.Contribute {
		s.withdraw(w, r, sid, vid, hasVisitor)
		return
	}
	if sid == "" {
		s.adminErr(w, r, errNoSession)
		return
	}
	if !s.limit(w, r, "demo", sid, s.cfg.Rates.DemoPerSession) {
		return
	}
	// An opt-in reseals the bundle, so one that went back and forth would store copies without
	// end. Opting out is never refused: its reseal waits instead (withdrawn).
	if wait := s.budgetWait(ctx, sid); wait > 0 {
		w.Header().Set("Retry-After", retryAfter(wait))
		writeProblem(w, http.StatusTooManyRequests, "rate-limited", "too much data stored from this network; retry later")
		return
	}
	choice := s.choices.optIn(sid, vid)
	defer choice.done()
	tctx, turn, err := s.turn(r.Context(), false)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	defer turn.leave()
	ctx = context.WithoutCancel(tctx)
	if !hasVisitor {
		if token, err = newVisitorToken(); err != nil {
			s.adminErr(w, r, err)
			return
		}
		vid = visitorID(token)
	}
	cookie := s.visitorCookie(r)
	cookie.Value, cookie.MaxAge = token, int(s.cfg.RetentionContributed.Seconds()) // set or renewed
	// The visitor's list first: a contribution is never without the handle that withdraws it. An
	// entry whose contribution then fails names a session outside the dataset, which the list
	// drops when it is read (earlierContributions).
	if err := s.fileVisitor(ctx, vid, sid); err != nil {
		s.adminErr(w, r, err)
		return
	}
	if err := s.setContribution(ctx, sid, true, vid, choice); err != nil {
		// Leave no entry for a session that is not in the dataset. One that is stays listed, and
		// its visitor gets the cookie: the two are the handle that withdraws it.
		if c, cerr := s.st.Contribution(ctx, sid); cerr == nil && !c {
			if rerr := s.st.RemoveVisitorSession(ctx, vid, sid); rerr != nil {
				s.log.Warn("drop the list entry of a failed opt-in", "sid", sid, "err", rerr)
			}
		} else if !errors.Is(err, errWithdrawn) && !choice.settle() {
			http.SetCookie(w, cookie) // also when it is not known whether the contribution stands
		}
		if errors.Is(err, errWithdrawn) {
			s.answerWithdrawn(ctx, w, r, sid)
			return
		}
		s.adminErr(w, r, err)
		return
	}
	if choice.settle() {
		// An opt-out came while the bundle was sealed. It waits for the session, or has withdrawn
		// it already: either way the answer is that of a session that does not contribute.
		if err := s.setContribution(ctx, sid, false, "", nil); err != nil && !errors.Is(err, errNoSession) {
			s.adminErr(w, r, err)
			return
		}
		if err := s.st.RemoveVisitorSession(ctx, vid, sid); err != nil {
			s.log.Warn("drop the list entry of an overlapped opt-in", "sid", sid, "err", err)
		}
		s.answerWithdrawn(ctx, w, r, sid)
		return
	}
	state, stored, err := s.storageState(ctx, sid, vid)
	if err == nil && !stored {
		err = errNoSession // deleted meanwhile
	} else {
		http.SetCookie(w, cookie) // the contribution stands, also when its state cannot be read
	}
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	writeDemoJSON(w, http.StatusOK, state)
}

// answerWithdrawn answers an opt-in that an opt-out overlapped: with what became of the visitor's
// choice, and without a visitor cookie.
func (s *Service) answerWithdrawn(ctx context.Context, w http.ResponseWriter, r *http.Request, sid string) {
	state, stored, err := s.storageState(ctx, sid, "")
	if err == nil && !stored {
		err = errNoSession
	}
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	writeDemoJSON(w, http.StatusOK, state)
}

// withdraw handles an opt-out: it withdraws every contribution of the visitor at once, the current
// session's and those of the earlier sessions that the visitor cookie reaches. A withdrawn session
// leaves the dataset immediately; its data goes at the end of its visit's hour. When that hour is
// over, an earlier session is deleted at once and the current one by the next retention sweep, so
// the answer still shows it (demo-api.md). A session that fails keeps none of the others. The
// visitor cookie is cleared last, and only when none failed, so no contribution is left without a
// handle.
func (s *Service) withdraw(w http.ResponseWriter, r *http.Request, sid, vid string, hasVisitor bool) {
	ctx := context.WithoutCancel(r.Context())
	// Until it is answered, the opt-out overrides every opt-in of the visitor.
	defer s.choices.optOut(sid, vid)()
	ctx, turn, err := s.turn(ctx, true) // what its network sent before does not refuse it
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	defer turn.leave()
	targets, err := s.visitorSessions(ctx, sid, vid, hasVisitor)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	if len(targets) == 0 {
		s.adminErr(w, r, fail(http.StatusNotFound, "no-session", "neither cookie names a session or a contribution"))
		return
	}
	if !s.limit(w, r, "demo", cmp.Or(sid, vid), s.cfg.Rates.DemoPerSession) {
		return
	}
	var failed []error
	for _, t := range targets {
		failed = append(failed, s.withdrawSession(ctx, t, t == sid))
	}
	if err := errors.Join(failed...); err != nil {
		s.adminErr(w, r, err)
		return
	}
	if hasVisitor {
		if err := s.st.ForgetVisitor(ctx, vid); err != nil {
			s.adminErr(w, r, err)
			return
		}
	}
	// Cleared last, and also when the request has none: an opt-in of the visitor that was answered
	// meanwhile may have set one.
	http.SetCookie(w, s.visitorCookie(r))
	state, _, err := s.storageState(ctx, sid, "")
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	writeDemoJSON(w, http.StatusOK, state)
}

// withdrawSession withdraws the contribution of one session, the current one of the request or not.
func (s *Service) withdrawSession(ctx context.Context, sid string, current bool) error {
	if err := s.setContribution(ctx, sid, false, "", nil); errors.Is(err, errNoSession) {
		return s.finishDeletion(ctx, sid) // already deleted, or as far as that went
	} else if err != nil {
		return err
	}
	until, ok, err := s.st.RetainUntil(ctx, sid)
	if err == nil && ok && !until.After(s.now()) && !current {
		return s.DeleteSession(ctx, sid) // its visit's hour is over
	}
	return err
}

// choices are the contribution choices of visitors on their way. The session lock alone does not
// order them: an opt-out may get it before an opt-in that came first, find nothing to withdraw, and
// be answered, and the opt-in then contributes the session after all. So an opt-out wins over
// every opt-in that it overlaps, whichever came first.
type choices struct {
	mu   sync.Mutex
	ins  map[*optInChoice]bool
	outs map[string]int // session or visitor id → opt-outs on their way
}

// optInChoice is an opt-in on its way.
type optInChoice struct {
	c         *choices
	keys      []string // its session, and the visitor id of its request or ""
	overruled bool
}

func (c *choices) optIn(keys ...string) *optInChoice {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ins == nil {
		c.ins = map[*optInChoice]bool{}
	}
	in := &optInChoice{c: c, keys: keys}
	for _, k := range keys {
		in.overruled = in.overruled || c.outs[k] > 0
	}
	c.ins[in] = true
	return in
}

// withdrawn reports whether an opt-out overlapped the opt-in so far.
func (in *optInChoice) withdrawn() bool {
	in.c.mu.Lock()
	defer in.c.mu.Unlock()
	return in.overruled
}

// settle ends the opt-in, and reports whether an opt-out overlapped it. One that comes later finds
// its outcome.
func (in *optInChoice) settle() (overruled bool) {
	in.c.mu.Lock()
	defer in.c.mu.Unlock()
	delete(in.c.ins, in)
	return in.overruled
}

func (in *optInChoice) done() {
	in.c.mu.Lock()
	defer in.c.mu.Unlock()
	delete(in.c.ins, in)
}

// optOut notes an opt-out of a session and a visitor id ("" for none) until done is called.
func (c *choices) optOut(keys ...string) (done func()) {
	keys = slices.DeleteFunc(keys, func(k string) bool { return k == "" })
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.outs == nil {
		c.outs = map[string]int{}
	}
	for _, k := range keys {
		c.outs[k]++
		for in := range c.ins {
			in.overruled = in.overruled || slices.Contains(in.keys, k)
		}
	}
	return func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		for _, k := range keys {
			if c.outs[k]--; c.outs[k] <= 0 {
				delete(c.outs, k)
			}
		}
	}
}

// errWithdrawn reports an opt-in that an opt-out overlapped.
var errWithdrawn = errors.New("ingest: the visitor opted out meanwhile")

// contributed reports whether a session is in the research dataset, or is still kept as if it
// were: an opt-out that failed halfway.
func (s *Service) contributed(ctx context.Context, sid string) (bool, error) {
	if is, err := s.st.Contribution(ctx, sid); err != nil || is {
		return is, err
	}
	until, kept, err := s.st.RetainUntil(ctx, sid)
	if err != nil || !kept {
		return false, err
	}
	sess, known, err := s.st.Session(ctx, sid)
	if err != nil || !known {
		return false, err
	}
	from, err := s.retainedFrom(ctx, sess)
	return err == nil && until.After(s.retainUntil(from, false)), err
}

// withdrawn completes an opt-out, which takes effect at once: the retention goes back to the
// visit's hour and the bundle feed gets its item. Only the reseal, which writes the new
// retainUntil into the bundle, waits when the storage budget of the session's network is spent, when
// the network of the request has no time left (turn.go), or when it fails. The caller holds the
// session lock.
func (s *Service) withdrawn(ctx context.Context, sid string, sess store.Session) error {
	if !sess.CreatedAt.IsZero() {
		if err := s.scheduleRetention(ctx, sess); err != nil {
			return err
		}
	}
	later := func(at time.Time) {
		if err := s.st.ScheduleReseal(ctx, sid, at); err != nil {
			s.log.Error("schedule a reseal", "sid", sid, "err", err)
		}
	}
	if wait := s.budgetWait(ctx, sid); wait > 0 {
		later(s.now().Add(wait))
	} else if turnOf(ctx).over() {
		later(s.now())
	} else if _, _, err := s.rebuild(ctx, sid); err != nil {
		s.log.Error("rebuild bundle after an opt-out", "sid", sid, "err", err)
		later(s.now())
	}
	item := store.FeedItem{SID: sid, Type: store.FeedContribution}
	if digest, ok, err := s.st.BundleOf(ctx, sid); err == nil && ok {
		item.Manifest = &digest
	}
	if err := s.st.AppendFeed(ctx, item); err != nil {
		s.log.Error("append a contribution item to the bundle feed", "sid", sid, "err", err)
	}
	s.changes.broadcast()
	return nil
}

// setContribution records the visitor's opt-in or opt-out: the retention follows it (30 days, or
// back to the visit's hour), the bundle is resealed with the new retainUntil, and the bundle feed
// gets a contribution item.
//
// vid is the firstPartyId of the visitor cookie that an opt-in sets or renews. It is recorded for
// the session once the contribution is, and the one reseal carries both: the session that issued
// a visitor's id is linked to that visitor's later sessions by it (storage.persistence-audit). An
// opt-out passes "" and records nothing. choice is the opt-in: one that an opt-out overlapped
// changes nothing (errWithdrawn).
//
// An opt-in that fails before its reseal took effect is taken back, the contribution and the
// recorded id: its answer is an error, so the session must not stay in the dataset behind it, and
// the evidence must not name the id of a cookie that was never set. An opt-out stands, whatever
// fails after it.
func (s *Service) setContribution(ctx context.Context, sid string, contributes bool, vid string, choice *optInChoice) error {
	unlock := s.lockSession(sid)
	defer unlock()
	sess, ok, err := s.st.Session(ctx, sid)
	if err == nil && !ok {
		_, ok, err = s.retainUntilOf(ctx, sid)
	}
	if err != nil {
		return err
	}
	if !ok {
		return errNoSession
	}
	if !contributes {
		// A session that is not contributed has nothing to withdraw: it goes at the end of its
		// visit's hour anyway, and its bundle stays as it is.
		if is, err := s.contributed(ctx, sid); err != nil || !is {
			return err
		}
	} else if choice != nil && choice.withdrawn() {
		return errWithdrawn
	}
	// What an opt-in changes before its reseal, so that undo can take a failed one back.
	was, chosen, err := s.st.ContributionState(ctx, sid)
	if err != nil {
		return err
	}
	ids, err := s.visitorLog(ctx, sid)
	if err != nil {
		return err
	}
	sealed, _, err := s.st.BundleOf(ctx, sid)
	if err != nil {
		return err
	}
	// What a session that is contributed has in the store stays in its memory for a month, so a
	// network keeps only so much there. So do the items that a session whose visitor changes their
	// mind makes in the bundle feed: an opt-in after an opt-out counts them.
	giveBack := func() {}
	if contributes && !was {
		if giveBack, err = s.keepSession(ctx, sid, chosen); err != nil {
			return err
		}
	} else if was && !contributes {
		if err := s.noteKeptBytes(ctx, sid); err != nil { // it counts again if it is contributed again
			s.log.Warn("note what a session kept", "sid", sid, "err", err)
		}
	}
	if err := s.st.SetContribution(ctx, sid, contributes); err != nil {
		giveBack()
		return err
	}
	if !contributes {
		return s.withdrawn(ctx, sid, sess)
	}
	recorded := false
	undo := func(cause error) error {
		if now, _, err := s.st.BundleOf(ctx, sid); err != nil || now != sealed {
			// The reseal took effect, or that cannot be told: the bundle holds the opt-in and
			// its id, so both stand, and a retry completes what failed after it.
			return cause
		}
		if !was {
			// A session that had no state before has none again, and the bundle feed goes on
			// leaving it out (store.AppendFeed).
			take := func() error { return s.st.SetContribution(ctx, sid, false) }
			if !chosen {
				take = func() error { return s.st.ClearContribution(ctx, sid) }
			}
			if err := take(); err != nil {
				s.log.Error("take back a failed opt-in", "sid", sid, "err", err)
			} else {
				giveBack()
			}
		}
		if recorded {
			if err := s.setVisitorLog(ctx, sid, ids); err != nil {
				s.log.Error("take back the first-party id of a failed opt-in", "sid", sid, "err", err)
			}
		}
		return cause
	}
	if vid != "" {
		if recorded, err = s.noteVisitor(ctx, sid, vid); err != nil {
			return undo(err)
		}
	}
	_, digest, err := s.rebuild(ctx, sid)
	if err != nil {
		return undo(err)
	}
	if digest == "" && !sess.CreatedAt.IsZero() { // no evidence yet: only the retention changes
		if err := s.scheduleRetention(ctx, sess); err != nil {
			return undo(err)
		}
	}
	item := store.FeedItem{SID: sid, Type: store.FeedContribution, Contributes: true}
	if digest != "" {
		item.Manifest = &digest
	}
	if err := s.st.AppendFeed(ctx, item); err != nil {
		s.log.Error("append a contribution item to the bundle feed", "sid", sid, "err", err)
	}
	s.changes.broadcast()
	return nil
}

// handleDeleteReport deletes at once everything the server keeps about the visitor that the
// request's cookies reach: the session of the session cookie and every session contributed under
// the visitor cookie. A session that fails keeps none of the others. Once all are gone it clears
// both cookies; until then they reach what is left, for the next try. Deleting twice gives the same
// answer.
func (s *Service) handleDeleteReport(w http.ResponseWriter, r *http.Request, sid string) {
	ctx := context.WithoutCancel(r.Context()) // the deletion completes although the page is left
	// The captures of the connection go with the session that it is bound to, so nothing could
	// show the next visit's network on it. That visit needs one over TCP.
	endConn(ctx)
	s.forgetHTTP3(ctx)
	_, vid, hasVisitor := requestVisitor(r)
	defer s.choices.optOut(sid, vid)() // a deletion overrides every opt-in of the visitor, too
	ctx, turn, err := s.turn(ctx, true)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	defer turn.leave()
	targets, err := s.visitorSessions(ctx, sid, vid, hasVisitor)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	if len(targets) > 0 && !s.limit(w, r, "demo", cmp.Or(sid, vid), s.cfg.Rates.DemoPerSession) {
		return
	}
	var failed []error
	begun := true // the deletions so far
	for _, t := range targets {
		// The cookie's session comes last. It alone reaches those that it replaced, and waits for
		// their deletions to end, once they have begun (deleteSessionLocked).
		if t == sid && !begun {
			break
		}
		if left, err := s.anythingLeft(ctx, t); err == nil && !left {
			continue // deleted before: the feed is told already
		}
		if err := s.DeleteSession(ctx, t); err != nil {
			failed = append(failed, err)
			marked, err := s.st.Deleting(ctx, t)
			begun = begun && marked && err == nil
		}
	}
	if err := errors.Join(failed...); err != nil {
		s.adminErr(w, r, err)
		return
	}
	if hasVisitor {
		if err := s.st.ForgetVisitor(ctx, vid); err != nil {
			s.adminErr(w, r, err)
			return
		}
	}
	cleared := s.visitorCookie(r)
	cleared.Name = s.cfg.CookieName
	http.SetCookie(w, cleared)
	http.SetCookie(w, s.visitorCookie(r))
	state, _, _ := s.storageState(ctx, "", "")
	writeDemoJSON(w, http.StatusOK, state)
}

// anythingLeft reports whether a session is kept, or its deletion has not ended.
func (s *Service) anythingLeft(ctx context.Context, sid string) (bool, error) {
	if kept, err := s.sessionExists(ctx, sid); err != nil || kept {
		return kept, err
	}
	return s.st.Deleting(ctx, sid)
}

// visitorSessions lists the sessions a request reaches, without repeats: the full sessions that the
// session cookie's one replaced, those filed under the visitor cookie, and the session cookie's.
func (s *Service) visitorSessions(ctx context.Context, sid, vid string, hasVisitor bool) ([]string, error) {
	var out []string
	seen := map[string]bool{sid: true}
	add := func(ids ...string) {
		for _, t := range ids {
			if !seen[t] {
				seen[t] = true
				out = append(out, t)
			}
		}
	}
	if sid != "" {
		replaced, err := s.replacedSessions(ctx, sid)
		if err != nil {
			return nil, err
		}
		add(replaced...)
	}
	if hasVisitor {
		earlier, err := s.st.VisitorSessions(ctx, vid)
		if err != nil {
			return nil, err
		}
		add(earlier...)
	}
	if sid != "" {
		out = append(out, sid)
	}
	return out, nil
}

// visitorCookie returns the visitor cookie's attributes with MaxAge -1, which clears it.
func (s *Service) visitorCookie(r *http.Request) *http.Cookie {
	return &http.Cookie{Name: FirstPartyCookie, Path: "/", HttpOnly: true, SameSite: s.cfg.CookieSameSite, MaxAge: -1,
		Secure: s.cfg.SecureCookie || r.TLS != nil || s.cfg.CookieSameSite == http.SameSiteNoneMode}
}

// visitorTokenRE matches the visitor cookie tokens that newVisitorToken creates.
var visitorTokenRE = regexp.MustCompile(`^w_[A-Za-z0-9_-]{43}$`)

// newVisitorToken creates the secret, 256-bit value of a visitor cookie.
func newVisitorToken() (string, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return "w_" + base64.RawURLEncoding.EncodeToString(raw[:]), nil
}

// visitorID derives the firstPartyId that bundles and reports carry from a visitor cookie token:
// "v_" and the first 32 hex digits of its SHA-256. The id cannot be turned back into the token, so
// an id read from a bundle or a report withdraws and deletes nothing.
func visitorID(token string) string {
	sum := sha256.Sum256([]byte(token))
	return "v_" + hex.EncodeToString(sum[:16])
}

// requestVisitor returns the request's visitor cookie token and its firstPartyId, when the cookie
// holds a token this server issues.
func requestVisitor(r *http.Request) (token, id string, ok bool) {
	c, err := r.Cookie(FirstPartyCookie)
	if err != nil || !visitorTokenRE.MatchString(c.Value) {
		return "", "", false
	}
	return c.Value, visitorID(c.Value), true
}

// ── Re-visit tests ──────────────────────────────────────────────────────────────────────────────

// printOf is a session's fingerprint as a re-visit test compares it.
type printOf struct {
	layers                    map[string]store.LayerPrint
	signals                   map[string]store.SignalPrint
	ip, prefix, userAgent, os string
	profile                   *match.Profile // nil without a bundle
}

// fingerprint reads the comparable parts of a session's analysis; ok is false while it is not
// computed.
func (s *Service) fingerprint(ctx context.Context, sid string) (printOf, bool, error) {
	analysis, _, err := s.analysisFor(ctx, sid)
	if err != nil || analysis == nil || analysis.layers == nil {
		return printOf{}, false, err
	}
	// Only signals of the registry: a re-visit test keeps them, and a client may make up others.
	p := printOf{layers: analysis.layers, signals: maps.Clone(analysis.signals)}
	maps.DeleteFunc(p.signals, func(id string, _ store.SignalPrint) bool { _, known := s.registry[id]; return !known })
	v, err := s.bundleView(ctx, sid)
	if err != nil {
		return p, false, err
	}
	if v != nil {
		p.ip, p.prefix, p.userAgent, p.os = v.ip, v.prefix, v.userAgent, v.os
	}
	p.profile = matchProfile(v, analysis)
	return p, true, nil
}

func digestOf(v string) string {
	if v == "" {
		return ""
	}
	return store.Digest([]byte(v))
}

func (s *Service) handleCreateRevisit(w http.ResponseWriter, r *http.Request, sid string) {
	ctx := r.Context()
	s.steer(ctx, sid)
	if sid == "" {
		s.adminErr(w, r, errNoSession)
		return
	}
	if !s.limit(w, r, "demo", sid, s.cfg.Rates.DemoPerSession) {
		return
	}
	var body struct{}
	if err := readDemoBody(r, &body); err != nil {
		s.adminErr(w, r, fail(http.StatusBadRequest, "bad-request", "the body must be {}"))
		return
	}
	ctx, turn, err := s.turn(ctx, false)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	defer turn.leave()
	until, stored, err := s.retainUntilOf(ctx, sid)
	if err == nil && !stored {
		err = errNoSession
	}
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	p, ready, err := s.fingerprint(ctx, sid)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	now := s.now()
	expires := now.Add(revisitFor)
	if until.Before(expires) { // never past the session's retention
		expires = until
	}
	if !ready || !expires.After(now) {
		s.adminErr(w, r, fail(http.StatusConflict, "fingerprint-not-ready", "the session's fingerprint is not computed yet"))
		return
	}
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		s.adminErr(w, r, err)
		return
	}
	test := store.RevisitTest{
		ID: base64.RawURLEncoding.EncodeToString(raw[:]), CreatedAt: now, ExpiresAt: expires, Layers: p.layers, Signals: p.signals,
		SessionDigest: digestOf(sid), IPDigest: digestOf(p.ip), PrefixDigest: digestOf(p.prefix), UADigest: digestOf(p.userAgent),
	}
	if p.profile != nil {
		sealed := p.profile.Seal()
		test.Profile = &sealed
	}
	if err := s.saveRevisit(ctx, sid, test); err != nil {
		s.adminErr(w, r, err)
		return
	}
	writeDemoJSON(w, http.StatusCreated, object{"testId": test.ID, "createdAt": formatTime(test.CreatedAt), "expiresAt": formatTime(test.ExpiresAt)})
}

func (s *Service) handleRevisitResult(w http.ResponseWriter, r *http.Request, sid string) {
	ctx := r.Context()
	s.steer(ctx, sid)
	if sid == "" {
		s.adminErr(w, r, errNoSession)
		return
	}
	if !s.limit(w, r, "demo", sid, s.cfg.Rates.DemoPerSession) {
		return
	}
	ctx, turn, err := s.turn(ctx, false)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	defer turn.leave()
	id := r.PathValue("testId")
	saved, state := store.RevisitTest{}, store.RevisitUnknown
	if revisitIDRE.MatchString(id) {
		if saved, state, err = s.st.Revisit(ctx, id); err != nil {
			s.adminErr(w, r, err)
			return
		}
	}
	switch state {
	case store.RevisitUnknown:
		s.adminErr(w, r, fail(http.StatusNotFound, "unknown-test", "no re-visit test with this id"))
		return
	case store.RevisitExpired:
		s.adminErr(w, r, fail(http.StatusGone, "test-expired", "the re-visit test expired and its fingerprint is deleted"))
		return
	}
	current, ready, err := s.fingerprint(ctx, sid)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	if !ready {
		s.adminErr(w, r, fail(http.StatusConflict, "fingerprint-not-ready", "this session's fingerprint is not computed yet"))
		return
	}
	writeDemoJSON(w, http.StatusOK, s.compareRevisit(ctx, saved, current, sid))
}

// sameStorage reports whether the browser of session sid still holds the cookie that it had when
// it saved a re-visit test: the test's session is sid, or one that sid replaced in that cookie.
func (s *Service) sameStorage(ctx context.Context, saved store.RevisitTest, sid string) bool {
	replaced, err := s.replacedSessions(ctx, sid)
	if err != nil {
		s.log.Warn("read the replaced sessions", "sid", sid, "err", err)
	}
	return slices.ContainsFunc(append(replaced, sid), func(sid string) bool { return saved.SessionDigest == digestOf(sid) })
}

// compareRevisit compares each layer, same or different when both visits used the same algorithm
// and lack the same components, else unknown. When both visits have a matching profile that covers
// enough of match-v0's attributes, match-v0 decides the outcome and gives the score, its thresholds
// and why it did not link (held); else revisit-layers-v1 (W5) does: the outcome follows browserFP,
// then deviceFP.
func (s *Service) compareRevisit(ctx context.Context, saved store.RevisitTest, current printOf, sid string) object {
	layers := object{}
	for _, name := range layerNames {
		a, okA := saved.Layers[name]
		b, okB := current.layers[name]
		verdict := "unknown"
		if okA && okB && a.Algo == b.Algo && slices.Equal(a.Missing, b.Missing) && a.Value != nil && b.Value != nil {
			verdict = "different"
			if *a.Value == *b.Value {
				verdict = "same"
			}
		}
		layers[name] = verdict
	}
	algorithm, outcome := RevisitAlgorithm, "new-visitor"
	var score, thresholds, held any
	if saved.Profile != nil && current.profile != nil {
		// A profile too thin to judge (coverage) leaves the outcome to the layers.
		if d := s.matchRevisit(saved, current.profile); d.Rejected[saved.ID] != "coverage" {
			algorithm, outcome, held = RevisitMatch, revisitOutcomes[d.Decision], d.Held
			thresholds = object{"low": match.V0.TauLow, "high": match.V0.TauHigh}
			if d.Score != nil {
				score = *d.Score
			}
		}
	}
	if algorithm == RevisitAlgorithm {
		switch {
		case layers["browserFP"] == "same":
			outcome = "same-visitor"
		case layers["deviceFP"] == "same":
			outcome = "probable-link"
		}
	}
	matched, differing := []string{}, []string{}
	for id, a := range saved.Signals {
		if b, ok := current.signals[id]; ok && a.Norm == b.Norm && a.V == b.V {
			if a.Hash == b.Hash {
				matched = append(matched, id)
			} else {
				differing = append(differing, id)
			}
		}
	}
	strength := s.signalEntropy(ctx, current.os)
	byStrength := func(a, b string) int {
		if d := strength[b] - strength[a]; d != 0 {
			if d > 0 {
				return 1
			}
			return -1
		}
		return strings.Compare(a, b)
	}
	slices.SortFunc(matched, byStrength)
	slices.SortFunc(differing, byStrength)
	return object{
		"testId": saved.ID, "algorithm": algorithm, "outcome": outcome, "layers": layers,
		"score": score, "thresholds": thresholds, "held": held, "elapsedSeconds": max(0, s.now().Sub(saved.CreatedAt).Seconds()),
		"changed": object{
			"ip": saved.IPDigest != digestOf(current.ip), "ipPrefix": saved.PrefixDigest != digestOf(current.prefix),
			"storageCleared": !s.sameStorage(ctx, saved, sid), "privateMode": nil,
			"userAgent": saved.UADigest != digestOf(current.userAgent),
		},
		"matchedSignals": matched, "differingSignals": differing,
	}
}

// signalEntropy reads each signal's entropy for an OS from the latest statistics (browserFP,
// minCount 10); without statistics every signal weighs the same and the order is by id.
func (s *Service) signalEntropy(ctx context.Context, os string) map[string]float64 {
	out := map[string]float64{}
	key, ok, err := s.st.LatestStats(ctx, "browserFP", 10)
	if err != nil || !ok {
		return out
	}
	data, ok, err := s.st.Stats(ctx, key)
	if err != nil || !ok {
		return out
	}
	leave, err := s.parse(ctx, s.cfg.Limits.parseWeight(0, int64(len(data))))
	if err != nil {
		return out
	}
	defer leave()
	var doc struct {
		Signals []struct {
			Signal string `json:"signal"`
			ByOS   []struct {
				OS          string  `json:"os"`
				EntropyBits float64 `json:"entropyBits"`
			} `json:"byOs"`
		} `json:"signals"`
	}
	if json.Unmarshal(data, &doc) != nil {
		return out
	}
	for _, sig := range doc.Signals {
		for _, row := range sig.ByOS {
			if row.OS == os {
				out[sig.Signal] = row.EntropyBits
			}
		}
	}
	return out
}
