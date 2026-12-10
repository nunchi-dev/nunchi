package cssprobe

import (
	"net/url"
	"regexp"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// The collection plan carries the stylesheet as a path relative to the URL of the plan request
// (schemas/collection-plan.schema.json, probes.cssProbeStylesheetUrl). planPath is that schema's
// pattern: no scheme, no leading slash, no dot segments, no query.
var planPath = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.~-]*(/[A-Za-z0-9][A-Za-z0-9_.~-]*)*$`)

func TestPlanStylesheetPathResolvesToTheStylesheet(t *testing.T) {
	nonce := store.NewID("n")
	tok := probe.Token(nonce, probe.Tag(testKey, probe.ChannelCSS, nonce))
	cases := []struct {
		prefix  string // where the probes are mounted
		planURL string // URL the SDK requested the plan from
		want    string // path in the plan
	}{
		{"/cp/", "https://collect.example/plan", "cp/" + tok + "/3/s.css"},
		{"/api/cp/", "https://demo.example/api/plan", "cp/" + tok + "/3/s.css"},
		{"/a/b/probes/", "https://demo.example/a/b/plan?x=1", "probes/" + tok + "/3/s.css"},
		{"/", "https://collect.example/plan", tok + "/3/s.css"},
	}
	for _, tc := range cases {
		h, err := New(Config{Prefix: tc.prefix, Catalogs: []*Catalog{loadCatalog(t)}, Key: testKey}, probe.NewMemoryRecorder())
		if err != nil {
			t.Fatal(err)
		}
		got := h.PlanStylesheetPath(nonce, 3)
		if got != tc.want || !planPath.MatchString(got) {
			t.Errorf("prefix %s: PlanStylesheetPath = %q, want %q matching the plan schema", tc.prefix, got, tc.want)
		}
		// Resolved the way the SDK does (new URL(path, planURL)), it is the stylesheet this
		// handler serves.
		base, err := url.Parse(tc.planURL)
		if err != nil {
			t.Fatal(err)
		}
		ref, err := url.Parse(got)
		if err != nil {
			t.Fatal(err)
		}
		if resolved := base.ResolveReference(ref); resolved.Path != h.StylesheetURL(nonce, 3) || resolved.Host != base.Host || resolved.RawQuery != "" {
			t.Errorf("prefix %s: %q resolves to %s, want path %s", tc.prefix, got, resolved, h.StylesheetURL(nonce, 3))
		}
	}
}
