package ingest

import (
	"bytes"
	"context"
	"encoding/json"
	"slices"
	"strings"

	"github.com/nunchi-dev/nunchi/server/internal/match"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// RevisitMatch is the comparison of re-visit tests whose two visits both have a matching profile.
const RevisitMatch = "match-v0"

// matchClient are the client signals that match-profile-v1 reads (profile_from_evidence).
var matchClient = map[string]bool{
	"env.navigator": true, "env.screen": true, "env.hardware": true, "env.intl": true,
	"env.privacy-traces": true, "engine.math": true, "render.webgl-params": true, "render.fonts": true,
	"audio.speech-voices": true,
}

// matchServer are the server records that it reads.
var matchServer = map[string]bool{"net.ip.intel": true, "net.http.headers": true}

// contextPreference is evidence-merge-v1's order of execution contexts (CONTEXT_PREFERENCE):
// analysis reads a signal's latest record of the first context in this order.
var contextPreference = []string{"window", "server", "worker", "sharedworker", "serviceworker", "iframe", "css"}

// contextRank places a context in contextPreference, one it does not know after every known one.
func contextRank(ctx string) int {
	if i := slices.Index(contextPreference, ctx); i >= 0 {
		return i
	}
	return len(contextPreference)
}

// filedUnder is the context a record is filed under (the analysis pipeline's record_context): its
// ctx, but sharedworker for a worker record whose raw globalScope names a SharedWorkerGlobalScope.
func filedUnder(ctx string, raw json.RawMessage) string {
	if ctx != "worker" {
		return ctx
	}
	var r struct {
		GlobalScope any `json:"globalScope"`
	}
	if json.Unmarshal(raw, &r) == nil {
		if scope, ok := r.GlobalScope.(string); ok && strings.Contains(scope, "SharedWorkerGlobalScope") {
			return "sharedworker"
		}
	}
	return ctx
}

// readMatchClient reads client/signals.jsonl for match-profile-v1: of each signal it reads, the
// raw value of the primary record (the latest of the first context in preference order, contexts
// of one rank in the order they came), when that record is ok. A client record claiming the server
// context is no evidence (evidence-merge-v1 rule 3).
func readMatchClient(ctx context.Context, data []byte) (map[string]json.RawMessage, error) {
	type record struct {
		ok  bool
		raw json.RawMessage
	}
	type contexts struct {
		order  []string
		latest map[string]record
	}
	seen := map[string]*contexts{}
	for text := range bytes.Lines(data) {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		var l struct {
			ID  string          `json:"id"`
			Ctx string          `json:"ctx"`
			OK  bool            `json:"ok"`
			Raw json.RawMessage `json:"raw"`
		}
		if json.Unmarshal(text, &l) != nil || !matchClient[l.ID] || l.Ctx == "server" {
			continue
		}
		l.Ctx = filedUnder(l.Ctx, l.Raw)
		c := seen[l.ID]
		if c == nil {
			c = &contexts{latest: map[string]record{}}
			seen[l.ID] = c
		}
		if _, ok := c.latest[l.Ctx]; !ok {
			c.order = append(c.order, l.Ctx)
		}
		c.latest[l.Ctx] = record{l.OK, l.Raw}
	}
	out := map[string]json.RawMessage{}
	for id, c := range seen {
		first := slices.MinFunc(c.order, func(a, b string) int { return contextRank(a) - contextRank(b) })
		if r := c.latest[first]; r.ok && len(r.raw) > 0 {
			out[id] = r.raw
		}
	}
	return out, nil
}

// matchInput is what a bundle gives a matching profile.
type matchInput struct {
	client, server map[string]json.RawMessage
	ja4            string
}

func (in matchInput) size() int {
	n := len(in.ja4)
	for _, raw := range in.client {
		n += len(raw)
	}
	for _, raw := range in.server {
		n += len(raw)
	}
	return n
}

func decodeRaws(raws map[string]json.RawMessage) map[string]any {
	out := map[string]any{}
	for id, raw := range raws {
		var v any
		if json.Unmarshal(raw, &v) == nil {
			out[id] = v
		}
	}
	return out
}

// matchProfile is a session's match-profile-v1, from its bundle and the hashes and noise verdict
// its analysis computed; nil without both.
func matchProfile(v *bundleView, analysis *analysisView) *match.Profile {
	if v == nil || analysis == nil {
		return nil
	}
	ev := match.Evidence{
		Client:  decodeRaws(v.match.client),
		Server:  decodeRaws(v.match.server),
		Network: map[string]any{},
		Canvas:  analysis.canvas, Audio: analysis.audio, CanvasNoise: analysis.canvasNoise,
	}
	if v.match.ja4 != "" {
		ev.Network["ja4"] = v.match.ja4
	}
	p := match.Extract(ev, "")
	return &p
}

// matchRevisit compares the two visits of a re-visit test with match-v0: one candidate, the saved
// visit's sealed profile, and no stored identifier, since a test asks whether the fingerprint alone
// links the visits (changed.storageCleared says whether the cookie did).
func (s *Service) matchRevisit(saved store.RevisitTest, current *match.Profile) match.Decision {
	obs := *current
	obs.StoredID, obs.ObservedAt = "", s.now()
	return match.V0.Match(&obs, []match.Candidate{{ID: saved.ID, Profile: saved.Profile, LastSeen: saved.CreatedAt}})
}

// revisitOutcomes maps match-v0's decisions to a re-visit result's outcomes.
var revisitOutcomes = map[string]string{"link": "same-visitor", "probable": "probable-link", "new": "new-visitor"}
