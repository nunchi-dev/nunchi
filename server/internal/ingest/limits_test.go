package ingest

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"testing"
)

// Review findings server-ingest-api-4 and cross-derivation-path-6: a session's payloads, bytes
// and connections are bounded, resuming it is rate-limited, and a request that shows nothing new
// records nothing twice.

func TestSessionPayloadLimits(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.Limits = DefaultLimits()
		c.Limits.MaxSessionSegments = 2
	})
	h.openConn(0x0a0a)
	sess := h.session()
	nonce := sess.Nonce
	for i := 1; i <= 2; i++ {
		status, resp, raw := h.collect(payload(sess.SID, nonce, payloadOpts{payloadID: uuid(i), signals: []string{"env.navigator"}}), nil)
		if status != http.StatusOK {
			t.Fatalf("payload %d = %d %s", i, status, raw)
		}
		nonce = resp.Nonce
	}
	if status, _, raw := h.collect(payload(sess.SID, nonce, payloadOpts{payloadID: uuid(3)}), nil); status != http.StatusRequestEntityTooLarge || !strings.Contains(string(raw), "session-full") {
		t.Errorf("a payload past the segment limit = %d %s", status, raw)
	}
	// A repeat of a stored payload is still a duplicate, not a refusal.
	if _, resp, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}}), nil); resp.Status != "duplicate" {
		t.Errorf("a repeat at the limit = %s", raw)
	}

	small := newHarness(t, func(c *Config) {
		c.Limits = DefaultLimits()
		c.Limits.MaxSessionBytes = 64
	})
	small.openConn(0x0a0a)
	s2 := small.session()
	if status, _, raw := small.collect(payload(s2.SID, s2.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}}), nil); status != http.StatusRequestEntityTooLarge {
		t.Errorf("a payload past the byte limit = %d %s", status, raw)
	}
}

func TestSessionConnectionLimit(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.Limits = DefaultLimits()
		c.Limits.MaxSessionConns = 2
	})
	h.openConn(0x0a0a)
	sess := h.session()
	for i := 0; i < 3; i++ {
		h.openConn(0x0a0a)
		if r := h.do(http.MethodPost, "/session", nil, h.cookie(sess.SID)); r.status != http.StatusOK {
			t.Fatalf("resume = %d %s", r.status, r.body)
		}
	}
	if n := len(h.connIDs(sess.SID)); n != 2 {
		t.Errorf("bound connections = %d, want the limit of 2", n)
	}
}

func TestSessionResumeLimit(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.Rates = DefaultRates()
		c.Rates.SessionPerSession = 2
	})
	h.openConn(0x0a0a)
	sess := h.session()
	codes := []int{}
	for i := 0; i < 3; i++ {
		codes = append(codes, h.do(http.MethodPost, "/session", nil, h.cookie(sess.SID)).status)
	}
	if codes[0] != http.StatusOK || codes[1] != http.StatusOK || codes[2] != http.StatusTooManyRequests {
		t.Errorf("resumes = %v", codes)
	}
}

// The first-party id a visitor cookie carries is recorded once per session.
func TestFirstPartyIDRecordedOnce(t *testing.T) {
	h := demoHarness(t)
	ctx := context.Background()
	sid := h.visitBrowser(1)
	vid := optIn(h, sid, "")
	for i := 0; i < 3; i++ {
		h.do(http.MethodPost, "/session", nil, map[string]string{"Cookie": "nunchi_sid=" + h.tokens[sid] + "; " + FirstPartyCookie + "=" + vid})
	}
	obs, _, err := h.st.SealableObservations(ctx, sid)
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, o := range obs {
		if o.Kind == FirstPartyKind {
			n++
		}
	}
	if n != 1 {
		t.Errorf("first-party records = %d, want 1", n)
	}
}

// A signal whose last result failed or timed out is asked for again; only a value makes it fresh
// (review finding cross-payload-path-8).
func TestFailedResultsStayDue(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	first := h.plan(sess.SID, sess.Nonce, "", exampleEnv)
	var records []map[string]any
	for _, id := range first.Collect {
		r := record(id, map[string]any{"x": 1})
		r["ctx"] = "window"
		switch id {
		case "env.screen":
			r["ok"], r["raw"], r["err"] = false, nil, map[string]any{"name": "Error", "message": "boom"}
		case "env.intl":
			r["ok"], r["raw"], r["err"], r["timedOut"] = false, nil, map[string]any{"name": "TimeoutError", "message": "late"}, true
		}
		records = append(records, r)
	}
	body := payloadWith(sess.SID, sess.Nonce, uuid(1), records)
	status, stored, raw := h.collect(body, nil)
	if status != http.StatusOK {
		t.Fatalf("payload = %d %s", status, raw)
	}
	next := h.plan(sess.SID, stored.Nonce, first.PlanID, exampleEnv)
	if next.Mode != "delta" || !slices.Contains(next.Collect, "env.screen") || !slices.Contains(next.Collect, "env.intl") || slices.Contains(next.Collect, "env.navigator") {
		t.Errorf("plan after a failure and a timeout = %+v", next)
	}
}
