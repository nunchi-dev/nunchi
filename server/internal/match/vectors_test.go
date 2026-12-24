package match

import (
	"encoding/json"
	"maps"
	"math"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

// vectorsFile is written by analysis/tests/match_vectors.py.
const vectorsFile = "../../../analysis/tests/vectors/match-v0.vectors.json"

type vectorProfile struct {
	Attributes  map[string]json.RawMessage `json:"attributes"`
	StoredID    string                     `json:"storedId"`
	ObservedAt  string                     `json:"observedAt"`
	PrivateMode bool                       `json:"privateMode"`
}

type vectors struct {
	Algorithm string                     `json:"algorithm"`
	Profile   string                     `json:"profile"`
	Base      map[string]json.RawMessage `json:"base"`
	Profiles  []struct {
		Name     string        `json:"name"`
		StoredID string        `json:"storedId"`
		Evidence Evidence      `json:"evidence"`
		Expected vectorProfile `json:"profile"`
	} `json:"profiles"`
	Decisions []struct {
		Name        string        `json:"name"`
		Observation vectorProfile `json:"observation"`
		Candidates  []struct {
			ID        string        `json:"id"`
			Profile   vectorProfile `json:"profile"`
			LastSeen  string        `json:"lastSeen"`
			StoredIDs []string      `json:"storedIds"`
		} `json:"candidates"`
		Decision struct {
			Algo          string            `json:"algo"`
			Candidates    int               `json:"candidates"`
			Decision      string            `json:"decision"`
			Flags         []string          `json:"flags"`
			Held          []string          `json:"held"`
			Method        string            `json:"method"`
			Rejected      map[string]string `json:"rejected"`
			Score         *float64          `json:"score"`
			VisitorID     string            `json:"visitorId"`
			Contributions [][3]any          `json:"contributions"`
		} `json:"decision"`
	} `json:"decisions"`
}

func readVectors(t *testing.T) vectors {
	t.Helper()
	data, err := os.ReadFile(vectorsFile)
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(data, &v); err != nil {
		t.Fatal(err)
	}
	if v.Algorithm != V0.Name || v.Profile != ProfileID {
		t.Fatalf("the vectors are of %s and %s", v.Algorithm, v.Profile)
	}
	return v
}

func parseTime(t *testing.T, s string) time.Time {
	t.Helper()
	if s == "" {
		return time.Time{}
	}
	at, err := time.Parse(time.RFC3339, s)
	if err != nil {
		t.Fatal(err)
	}
	return at
}

// profile builds a vector's profile; with base, its attributes are changes to base and null
// leaves one out.
func (vp vectorProfile) profile(t *testing.T, base map[string]json.RawMessage) *Profile {
	t.Helper()
	attrs := maps.Clone(base)
	if attrs == nil {
		attrs = map[string]json.RawMessage{}
	}
	maps.Copy(attrs, vp.Attributes)
	p := &Profile{StoredID: vp.StoredID, ObservedAt: parseTime(t, vp.ObservedAt), PrivateMode: vp.PrivateMode}
	for name, raw := range attrs {
		var v Value
		if err := json.Unmarshal(raw, &v); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		p.set(name, v)
	}
	return p
}

func TestProfilesMatchTheVectors(t *testing.T) {
	v := readVectors(t)
	if len(v.Profiles) == 0 {
		t.Fatal("no profile vectors")
	}
	for _, c := range v.Profiles {
		t.Run(c.Name, func(t *testing.T) {
			got := Extract(c.Evidence, c.StoredID)
			want := c.Expected.profile(t, nil)
			for _, name := range slices.Sorted(maps.Keys(union(got.Attrs, want.Attrs))) {
				g, w := got.get(name), want.get(name)
				if !g.equal(w) {
					t.Errorf("%s: got %v, want %v", name, g, w)
				}
			}
			if got.StoredID != want.StoredID || got.PrivateMode != want.PrivateMode {
				t.Errorf("got stored id %q and private %v, want %q and %v",
					got.StoredID, got.PrivateMode, want.StoredID, want.PrivateMode)
			}
		})
	}
}

func union(a, b map[string]Value) map[string]Value {
	out := maps.Clone(a)
	if out == nil {
		out = map[string]Value{}
	}
	maps.Copy(out, b)
	return out
}

type vectorCase struct {
	name       string
	obs        *Profile
	candidates []Candidate
}

func decisionCases(t *testing.T, v vectors) []vectorCase {
	t.Helper()
	var out []vectorCase
	for _, c := range v.Decisions {
		vc := vectorCase{name: c.Name, obs: c.Observation.profile(t, v.Base)}
		for _, cand := range c.Candidates {
			vc.candidates = append(vc.candidates, Candidate{
				ID: cand.ID, Profile: cand.Profile.profile(t, v.Base),
				LastSeen: parseTime(t, cand.LastSeen), StoredIDs: cand.StoredIDs,
			})
		}
		out = append(out, vc)
	}
	return out
}

func TestDecisionsMatchTheVectors(t *testing.T) {
	v := readVectors(t)
	cases := decisionCases(t, v)
	if len(cases) == 0 {
		t.Fatal("no decision vectors")
	}
	for i, c := range cases {
		want := v.Decisions[i].Decision
		t.Run(c.name, func(t *testing.T) {
			got := V0.Match(c.obs, c.candidates)
			if got.Algo != want.Algo || got.Decision != want.Decision || got.VisitorID != want.VisitorID ||
				got.Method != want.Method || got.Candidates != want.Candidates {
				t.Fatalf("got %s %s %q %q (%d candidates), want %s %s %q %q (%d)", got.Algo, got.Decision,
					got.VisitorID, got.Method, got.Candidates, want.Algo, want.Decision, want.VisitorID,
					want.Method, want.Candidates)
			}
			if (got.Score == nil) != (want.Score == nil) || got.Score != nil && *got.Score != *want.Score {
				t.Errorf("score: got %v, want %v", deref(got.Score), deref(want.Score))
			}
			if !slices.Equal(got.Flags, want.Flags) || !slices.Equal(got.Held, want.Held) {
				t.Errorf("got flags %v held %v, want %v and %v", got.Flags, got.Held, want.Flags, want.Held)
			}
			if !maps.Equal(got.Rejected, want.Rejected) {
				t.Errorf("rejected: got %v, want %v", got.Rejected, want.Rejected)
			}
			var contributions [][3]any
			for _, c := range got.Contributions {
				contributions = append(contributions, [3]any{c.Attribute, c.Similarity, c.Weight})
			}
			if len(contributions) != len(want.Contributions) ||
				len(contributions) > 0 && !reflect.DeepEqual(contributions, want.Contributions) {
				t.Errorf("contributions: got %v, want %v", contributions, want.Contributions)
			}
		})
	}
}

func deref(f *float64) any {
	if f == nil {
		return nil
	}
	return *f
}

// TestSealedCandidatesDecideAlike checks that a candidate kept sealed, as a re-visit test keeps
// it, gives the decision its raw profile gives, apart from the attributes Seal leaves out.
func TestSealedCandidatesDecideAlike(t *testing.T) {
	v := readVectors(t)
	for _, c := range decisionCases(t, v) {
		t.Run(c.name, func(t *testing.T) {
			raw := V0.Match(c.obs, c.candidates)
			sealed := slices.Clone(c.candidates)
			for i := range sealed {
				p := sealed[i].Profile.Seal()
				sealed[i].Profile = &p
				if p.get("userAgent").Kind != Missing || p.get("platform").Kind != Missing {
					t.Fatal("a sealed profile holds the user agent or the platform")
				}
				for name, value := range p.Attrs {
					readable := name == "availWidth" || name == "canvasNoise" || name == "browserVersion"
					if !readable && (value.Kind != Text && value.Kind != Set || value.Kind == Text && len(value.Text) != 32) {
						t.Fatalf("%s is held as %v", name, value)
					}
				}
			}
			got := V0.Match(c.obs, sealed)
			if !reflect.DeepEqual(got, raw) {
				t.Errorf("sealed: %+v\nraw:    %+v", got, raw)
			}
		})
	}
}

func TestSealingIsIdempotentAndDropsLargeSets(t *testing.T) {
	members := make([]string, MaxSetMembers+1)
	for i := range members {
		members[i] = strings.Repeat("x", i+1)
	}
	p := Profile{}
	p.set("fonts", SetValue(members))
	p.set("voices", SetValue(members[:MaxSetMembers]))
	p.set("deviceMemory", NumberValue(math.Pi))
	p.set("browserVersion", TextValue("143.0.0.0"))
	p.set("languages", ListValue([]any{"ko-KR", "ko"}))
	once := p.Seal()
	if once.get("fonts").Kind != Missing || len(once.get("voices").Items) != MaxSetMembers {
		t.Errorf("sets: %v and %d voices", once.get("fonts"), len(once.get("voices").Items))
	}
	if dm := once.get("deviceMemory"); dm.Kind != Text || len(dm.Text) != 32 {
		t.Errorf("deviceMemory is held as %v", dm)
	}
	if v := once.get("browserVersion").Text; !strings.HasPrefix(v, "143.") || len(v) != 4+32 {
		t.Errorf("browserVersion is held as %q", v)
	}
	if l := once.get("languages"); l.Kind != Text || l.Text == p.get("languages").Text {
		t.Errorf("languages: %v", l)
	}
	// Kinds stay apart: a number, the text of that number and a list holding it seal unequal, as
	// they compare unequal unsealed.
	var digests []string
	for _, v := range []Value{NumberValue(24), TextValue("24"), ListValue([]any{24.0})} {
		q := Profile{}
		q.set("colorDepth", v)
		sealed := q.Seal()
		digests = append(digests, sealed.get("colorDepth").Text)
	}
	if digests[0] == digests[1] || digests[1] == digests[2] || digests[0] == digests[2] || slices.Contains(digests, "") {
		t.Errorf("kinds sealed alike: %v", digests)
	}
	if twice := once.Seal(); !reflect.DeepEqual(twice, once) {
		t.Error("sealing twice changed the profile")
	}
	data, err := json.Marshal(once)
	if err != nil {
		t.Fatal(err)
	}
	var back Profile
	if err := json.Unmarshal(data, &back); err != nil || !reflect.DeepEqual(back, once) {
		t.Errorf("a sealed profile does not survive JSON: %v\n%s", err, data)
	}
}

// A set of more than MaxSetMembers members is left out of a sealed profile, and of the observation
// that Match seals to compare with it: the decision is the one of the raw profiles without the set,
// which can differ from the analysis pipeline's, which compares the whole set.
func TestLargeSetsLeftOutOnBothSides(t *testing.T) {
	members := make([]string, MaxSetMembers+88)
	for i := range members {
		members[i] = "voice " + strings.Repeat("x", i%7) + string(rune('a'+i%26)) + strings.Repeat("y", i/26)
	}
	v := readVectors(t)
	checked := 0
	for _, c := range decisionCases(t, v) {
		if len(c.candidates) != 1 || c.obs.get("voices").Kind == Set {
			continue
		}
		obs, cand := *c.obs, *c.candidates[0].Profile
		obs.Attrs, cand.Attrs = maps.Clone(obs.Attrs), maps.Clone(cand.Attrs)
		delete(cand.Attrs, "voices")
		without := []Candidate{c.candidates[0]}
		withoutCand := cand
		without[0].Profile = &withoutCand
		want := V0.Match(&obs, without)

		obs.set("voices", SetValue(members))
		cand.set("voices", SetValue(members[:MaxSetMembers+3]))
		sealed := cand.Seal()
		got := V0.Match(&obs, []Candidate{{ID: c.candidates[0].ID, Profile: &sealed, LastSeen: c.candidates[0].LastSeen}})
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s: with the large sets %v %+v\nwithout them %v %+v", c.name, *got.Score, got, *want.Score, want)
		}
		if checked++; checked == 20 {
			break
		}
	}
	if checked == 0 {
		t.Fatal("no case without voices")
	}
}
