package match

import (
	"cmp"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
)

// Similarity kinds and attribute roles of a policy (analysis/docs/matching.md, "Profiles").
const (
	exact   = "exact"
	set     = "set"
	numeric = "numeric"
	version = "version"

	hard     = "hard"
	ipRole   = "ip"
	soft     = "soft"
	volatile = "volatile"
)

// Attribute is how one profile attribute is compared.
type Attribute struct {
	Name, Kind, Role string
	Weight           float64
}

// Policy holds every parameter of a matching algorithm version.
type Policy struct {
	Name        string
	Attributes  []Attribute
	MinBlocking int
	PrivateHard []string
	PrivateSoft []string
	// Hardware groups: a link needs one group held whole by both profiles, and none of their
	// attributes different or held by one profile only.
	Hardware [][]string
	// Noise maps a hardware-bound attribute that a defense may alter to the attribute that holds
	// its noise verdict.
	Noise            map[string]string
	TauHigh, TauLow  float64
	Window           time.Duration
	MinCoverage      float64
	MinHardCoverage  float64
	weight, hardSum  float64
	byName           map[string]Attribute
	hardNames        map[string]bool
	privateHardNames map[string]bool
	privateSoftNames map[string]bool
}

func (p *Policy) init() *Policy {
	p.byName, p.hardNames = map[string]Attribute{}, map[string]bool{}
	var all, hardWeights []float64
	for _, a := range p.Attributes {
		p.byName[a.Name] = a
		if a.Role == volatile {
			continue
		}
		all = append(all, a.Weight)
		if a.Role == hard {
			p.hardNames[a.Name] = true
			hardWeights = append(hardWeights, a.Weight)
		}
	}
	p.weight, p.hardSum = fsum(all), fsum(hardWeights)
	p.privateHardNames, p.privateSoftNames = map[string]bool{}, map[string]bool{}
	for _, n := range p.PrivateHard {
		p.privateHardNames[n] = true
	}
	for _, n := range p.PrivateSoft {
		p.privateSoftNames[n] = true
	}
	return p
}

func attr(name, kind, role string, weight float64) Attribute {
	return Attribute{Name: name, Kind: kind, Role: role, Weight: weight}
}

// V0 is match-v0, as MATCH_V0 in nunchi_analysis.matching.engine.
var V0 = (&Policy{
	Name: "match-v0",
	Attributes: []Attribute{
		attr("os", exact, hard, 1),
		attr("browser", exact, hard, 1),
		attr("browserVersion", version, hard, 1),
		attr("cpuArch", exact, hard, 1),
		attr("colorDepth", exact, hard, 1),
		attr("pixelDepth", exact, hard, 1),
		attr("hardwareConcurrency", exact, hard, 1),
		attr("deviceMemory", exact, hard, 1),
		attr("maxTouchPoints", exact, hard, 1),
		attr("screenLong", exact, hard, 1),
		attr("screenShort", exact, hard, 1),
		attr("webglRenderer", exact, hard, 1),
		attr("canvas", exact, ipRole, 2),
		attr("fonts", set, ipRole, 2),
		attr("shaderPrecision", exact, ipRole, 1),
		attr("timeZone", exact, soft, 2),
		attr("languages", exact, soft, 2),
		attr("acceptLanguage", exact, soft, 1),
		attr("webglExtensions", set, soft, 1),
		attr("webglParameters", exact, soft, 1),
		attr("math", exact, soft, 1),
		attr("audio", exact, soft, 1),
		attr("voices", set, soft, 1.5),
		attr("plugins", set, soft, 0.5),
		attr("availWidth", numeric, soft, 0.5),
		attr("availHeight", numeric, volatile, 1),
		attr("availTop", numeric, volatile, 1),
		attr("outerWidth", numeric, volatile, 1),
		attr("outerHeight", numeric, volatile, 1),
		attr("screenX", numeric, volatile, 1),
		attr("userAgent", exact, volatile, 1),
	},
	MinBlocking:     2,
	PrivateHard:     []string{"os", "browser", "cpuArch", "colorDepth", "hardwareConcurrency"},
	PrivateSoft:     []string{"timeZone", "languages", "acceptLanguage"},
	Hardware:        [][]string{{"canvas"}, {"webglRenderer", "webglParameters"}},
	Noise:           map[string]string{"canvas": "canvasNoise"},
	TauHigh:         0.85,
	TauLow:          0.65,
	Window:          30 * 24 * time.Hour,
	MinCoverage:     0.5,
	MinHardCoverage: 0.75,
}).init()

// Candidate is a known visitor: id, latest profile, last activity (zero when unknown) and
// first-party identifiers.
type Candidate struct {
	ID        string
	Profile   *Profile
	LastSeen  time.Time
	StoredIDs []string
}

// Contribution is one attribute that entered the score.
type Contribution struct {
	Attribute  string  `json:"attribute"`
	Similarity float64 `json:"similarity"`
	Weight     float64 `json:"weight"`
}

// Decision is the outcome of Match: link, probable or new, with what an audit needs.
type Decision struct {
	Algo          string
	Decision      string
	VisitorID     string // "" for new
	Method        string // stored-id, fuzzy or "" for new
	Score         *float64
	Contributions []Contribution
	Candidates    int
	Rejected      map[string]string
	Flags         []string
	// Held says why the best scored candidate was not linked; empty for a link and when no
	// candidate was scored.
	Held []string
}

// TopFeatures returns the attributes that contributed most (weight times similarity).
func (d Decision) TopFeatures(count int) []Contribution {
	ranked := slices.Clone(d.Contributions)
	slices.SortStableFunc(ranked, func(a, b Contribution) int {
		return cmp.Or(cmp.Compare(b.Weight*b.Similarity, a.Weight*a.Similarity), strings.Compare(a.Attribute, b.Attribute))
	})
	return ranked[:min(count, len(ranked))]
}

var majorRE = regexp.MustCompile(`^[0-9]{1,6}$`)

// major is the major version of one to six ASCII digits (split_version), else -1.
func major(v string) int {
	head, _, _ := strings.Cut(v, ".")
	if !majorRE.MatchString(head) {
		return -1
	}
	n, _ := strconv.Atoi(head)
	return n
}

// comparable is whether a value has the type that kind compares.
func comparable(kind string, v Value) bool {
	switch kind {
	case set:
		// engine.py's _comparable also takes a list or a tuple as a set. Extract makes every set
		// attribute a Set, and a list stays a List, so no profile of Go's reaches that case.
		return v.Kind == Set
	case numeric:
		return v.Kind == Number
	case version:
		return v.Kind == Text
	}
	return v.Kind == Text || v.Kind == Number || v.Kind == List
}

func similarity(kind string, a, b Value) float64 {
	switch kind {
	case set:
		both := 0
		i, j := 0, 0
		for i < len(a.Items) && j < len(b.Items) {
			switch c := strings.Compare(a.Items[i], b.Items[j]); {
			case c == 0:
				both++
				i++
				j++
			case c < 0:
				i++
			default:
				j++
			}
		}
		either := len(a.Items) + len(b.Items) - both
		if either == 0 {
			return 1
		}
		return float64(both) / float64(either)
	case numeric:
		scale := math.Max(math.Abs(a.Number), math.Abs(b.Number))
		if scale == 0 {
			return 1
		}
		return math.Max(0, 1-math.Abs(a.Number-b.Number)/scale)
	case version:
		if a.Text == b.Text {
			return 1
		}
		return 0.95
	}
	if a.equal(b) {
		return 1
	}
	return 0
}

// value is the attribute's value when the profile holds a comparable one; an empty set is none.
func value(p *Profile, a Attribute) (Value, bool) {
	v := p.get(a.Name)
	if v.Kind == Missing || !comparable(a.Kind, v) || (a.Kind == set && len(v.Items) == 0) {
		return Value{}, false
	}
	return v, true
}

var blockingNames = []string{"ipPrefix", "ja4", "webglRenderer", "timeZone"}

// blockingShared counts the blocking keys the two profiles share: IP prefix, JA4, WebGL renderer,
// time zone and screen (both sides).
func blockingShared(obs, cand *Profile) int {
	shared := 0
	for _, name := range blockingNames {
		if v := obs.get(name); v.Kind != Missing && v.equal(cand.get(name)) {
			shared++
		}
	}
	ol, os, cl, cs := obs.get("screenLong"), obs.get("screenShort"), cand.get("screenLong"), cand.get("screenShort")
	if ol.Kind != Missing && os.Kind != Missing && cl.Kind != Missing && cs.Kind != Missing && ol.equal(cl) && os.equal(cs) {
		shared++
	}
	return shared
}

func primaryLanguage(tags []string) string {
	for _, tag := range tags {
		base, _, _ := strings.Cut(strings.TrimFunc(tag, pySpace), ";")
		base, _, _ = strings.Cut(base, "-")
		if base != "" && base != "*" {
			if isASCII(base) {
				return strings.ToLower(base)
			}
			return base
		}
	}
	return ""
}

// pySpace is Python's str.isspace for one character: Go's unicode.IsSpace and the four separators
// U+001C to U+001F.
func pySpace(r rune) bool { return unicode.IsSpace(r) || r >= 0x1c && r <= 0x1f }

func isASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}

func platformOS(platform string) []string {
	switch {
	case strings.HasPrefix(platform, "Win"):
		return []string{"windows"}
	case strings.HasPrefix(platform, "Mac"):
		return []string{"macos"}
	case strings.HasPrefix(platform, "iPad"):
		return []string{"ipados"}
	case strings.HasPrefix(platform, "iPhone"), strings.HasPrefix(platform, "iPod"):
		return []string{"ios"}
	case strings.HasPrefix(platform, "Linux"):
		return []string{"linux", "android", "chromeos"}
	}
	return nil
}

func ownFlags(p *Profile) map[string]bool {
	flags := map[string]bool{}
	platform, claimed := p.get("platform"), p.get("os")
	if platform.Kind == Text && claimed.Kind == Text {
		if families := platformOS(platform.Text); families != nil && !slices.Contains(families, claimed.Text) {
			flags["spoof"] = true
		}
	}
	header, languages := p.get("acceptLanguage"), p.get("languages")
	if header.Kind == Text && languages.Kind == List && languages.Text != "[]" {
		http := primaryLanguage(strings.Split(header.Text, ","))
		js := primaryLanguage(languages.Items)
		if http != "" && js != "" && http != js {
			flags["bot"] = true
		}
	}
	return flags
}

func verdict(p *Profile, name string) (string, bool) {
	v := p.get(name)
	return v.Text, v.Kind == Text
}

func noisy(v string, ok bool) bool { return ok && (v == "per-call" || v == "per-site") }

// hardware says why the hardware-bound evidence does not allow a link (step 8).
func (pol *Policy) hardware(obs, cand *Profile) []string {
	var differs, oneSided, noisyNames, unverified []string
	complete := false
	for _, group := range pol.Hardware {
		shared := 0
		for _, name := range group {
			a := pol.byName[name]
			lv, lok, rv, rok := "none", true, "none", true
			if verdictName, ok := pol.Noise[name]; ok {
				lv, lok = verdict(obs, verdictName)
				rv, rok = verdict(cand, verdictName)
			}
			if noisy(lv, lok) || noisy(rv, rok) {
				noisyNames = append(noisyNames, name)
			}
			left, okL := value(obs, a)
			right, okR := value(cand, a)
			switch {
			case !okL && !okR:
				continue
			case !okL || !okR:
				oneSided = append(oneSided, name)
			case similarity(a.Kind, left, right) < 1:
				differs = append(differs, name)
			case !(lok && rok && lv == "none" && rv == "none"):
				unverified = append(unverified, name)
			default:
				shared++
			}
		}
		complete = complete || shared == len(group)
	}
	var reasons []string
	for _, n := range differs {
		reasons = append(reasons, "hardware-differs:"+n)
	}
	for _, n := range oneSided {
		reasons = append(reasons, "hardware-one-sided:"+n)
	}
	for _, n := range noisyNames {
		reasons = append(reasons, "hardware-noise:"+n)
	}
	if len(reasons) == 0 && !complete {
		for _, n := range unverified {
			reasons = append(reasons, "hardware-unverified:"+n)
		}
		if len(reasons) == 0 {
			reasons = append(reasons, "hardware-absent")
		}
	}
	return reasons
}

type assessment struct {
	contributions []Contribution
	score         float64
	hardware      []string
}

func same(obs, cand *Profile, name string) bool {
	v := obs.get(name)
	return v.Kind != Missing && v.equal(cand.get(name))
}

// assess compares one candidate, or returns why it is dropped.
func (pol *Policy) assess(obs, cand *Profile) (assessment, string) {
	sameNetwork := same(obs, cand, "ipPrefix")
	private := obs.PrivateMode
	if private && !sameNetwork && !same(obs, cand, "timeZone") {
		return assessment{}, "private-context"
	}
	var contributions []Contribution
	var weights []float64
	for _, a := range pol.Attributes {
		if a.Role == volatile {
			continue
		}
		if private && a.Role != hard && !pol.privateSoftNames[a.Name] {
			continue
		}
		left, okL := value(obs, a)
		right, okR := value(cand, a)
		if !okL && !okR {
			continue
		}
		weights = append(weights, a.Weight)
		if !okL || !okR {
			continue
		}
		if a.Kind == version {
			if n, o := major(left.Text), major(right.Text); n >= 0 && o >= 0 && n < o {
				return assessment{}, "downgrade:" + a.Name
			}
		}
		sim := similarity(a.Kind, left, right)
		switch {
		case private:
			if pol.privateHardNames[a.Name] && sim < 1 {
				return assessment{}, "hard:" + a.Name
			}
		case a.Role == hard && sim < 1 && a.Kind != version:
			return assessment{}, "hard:" + a.Name
		case a.Role == ipRole && !sameNetwork && sim < 1:
			return assessment{}, "ip-context:" + a.Name
		}
		contributions = append(contributions, Contribution{Attribute: a.Name, Weight: a.Weight, Similarity: sim})
	}
	var covered, hardCovered, scored []float64
	for _, c := range contributions {
		covered = append(covered, c.Weight)
		if pol.hardNames[c.Attribute] {
			hardCovered = append(hardCovered, c.Weight)
		}
		scored = append(scored, c.Weight*c.Similarity)
	}
	if fsum(covered) < pol.MinCoverage*pol.weight || fsum(hardCovered) < pol.MinHardCoverage*pol.hardSum {
		return assessment{}, "coverage"
	}
	return assessment{contributions, fsum(scored) / fsum(weights), pol.hardware(obs, cand)}, ""
}

func recent(obs *Profile, c Candidate, window time.Duration) bool {
	if obs.ObservedAt.IsZero() || c.LastSeen.IsZero() {
		return true
	}
	return obs.ObservedAt.Sub(c.LastSeen) <= window
}

func sortedFlags(flags map[string]bool) []string {
	out := []string{}
	for f := range flags {
		out = append(out, f)
	}
	slices.Sort(out)
	return out
}

// Match links obs to one of the candidates or declares a new visitor (match-v0 for V0).
// A sealed candidate is compared with the sealed form of obs; the flags come from obs as it is.
func (pol *Policy) Match(obs *Profile, candidates []Candidate) Decision {
	flags := ownFlags(obs)
	var sealed *Profile
	view := func(c Candidate) *Profile {
		if !c.Profile.Sealed || obs.Sealed {
			return obs
		}
		if sealed == nil {
			s := obs.Seal()
			sealed = &s
		}
		return sealed
	}
	if obs.StoredID != "" {
		var owners []Candidate
		for _, c := range candidates {
			if slices.Contains(c.StoredIDs, obs.StoredID) {
				owners = append(owners, c)
			}
		}
		if len(owners) > 0 {
			owner := slices.MinFunc(owners, func(a, b Candidate) int { return strings.Compare(a.ID, b.ID) })
			for _, name := range []string{"os", "browser"} {
				l, r := view(owner).get(name), owner.Profile.get(name)
				if l.Kind != Missing && r.Kind != Missing && !l.equal(r) {
					flags["spoof"] = true
				}
			}
			one := 1.0
			return Decision{Algo: pol.Name, Decision: "link", VisitorID: owner.ID, Method: "stored-id", Score: &one,
				Candidates: len(owners), Rejected: map[string]string{}, Flags: sortedFlags(flags), Held: []string{}}
		}
	}
	type scored struct {
		c Candidate
		a assessment
	}
	rejected := map[string]string{}
	var all []scored
	considered := 0
	for _, c := range candidates {
		if !recent(obs, c, pol.Window) || blockingShared(view(c), c.Profile) < pol.MinBlocking {
			continue
		}
		considered++
		a, reason := pol.assess(view(c), c.Profile)
		if reason != "" {
			rejected[c.ID] = reason
			continue
		}
		all = append(all, scored{c, a})
	}
	if len(all) == 0 {
		return Decision{Algo: pol.Name, Decision: "new", Candidates: considered, Rejected: rejected,
			Flags: sortedFlags(flags), Held: []string{}}
	}
	best := slices.MinFunc(all, func(x, y scored) int {
		if c := cmp.Compare(y.a.score, x.a.score); c != 0 {
			return c
		}
		// The most recently seen first, an unknown last activity after every known one.
		xs, ys := x.c.LastSeen.IsZero(), y.c.LastSeen.IsZero()
		if xs != ys {
			if xs {
				return 1
			}
			return -1
		}
		if c := cmp.Compare(y.c.LastSeen.UnixMicro(), x.c.LastSeen.UnixMicro()); c != 0 && !xs {
			return c
		}
		return strings.Compare(x.c.ID, y.c.ID)
	})
	held := slices.Clone(best.a.hardware)
	if obs.PrivateMode {
		held = append(held, "private-mode")
	}
	if best.a.score < pol.TauHigh {
		held = append(held, "score")
	}
	if held == nil {
		held = []string{}
	}
	decision, method, visitor := "link", "fuzzy", best.c.ID
	if len(held) > 0 {
		decision = "probable"
		if best.a.score < pol.TauLow {
			decision, method, visitor = "new", "", ""
		}
	}
	score := best.a.score
	return Decision{Algo: pol.Name, Decision: decision, VisitorID: visitor, Method: method, Score: &score,
		Contributions: best.a.contributions, Candidates: considered, Rejected: rejected, Flags: sortedFlags(flags), Held: held}
}
