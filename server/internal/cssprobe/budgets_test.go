package cssprobe

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/dnsauth"
	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
	"github.com/nunchi-dev/nunchi/server/internal/stun"
)

// One page's budgets of every module, with the catalog that is generated today, fit what the
// evidence store takes for one nonce, so that no module can use up another's share of it. The
// store counts each record's whole line, data and members around it.
func TestPageBudgetsFitTheEvidenceStore(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(generatedDir, "nunchi-css.v1.json"))
	if errors.Is(err, fs.ErrNotExist) {
		t.Skip("packages/css-probes/generated is not present (module used outside the repository)")
	}
	if err != nil {
		t.Fatal(err)
	}
	c, err := ParseCatalog(b)
	if err != nil {
		t.Fatal(err)
	}
	h, err := New(Config{Instance: "web", Catalogs: []*Catalog{c}, Key: testKey}, probe.NewMemoryRecorder())
	if err != nil {
		t.Fatal(err)
	}
	const line = 256 // kind, signal, time, connection and nonce around a record's data
	var records, bytes int
	for name, budget := range map[string]probe.Budget{
		"stun":                     stun.DefaultBudget,
		"dnsauth queries":          dnsauth.DefaultBudget,
		"dnsauth fetches":          dnsauth.DefaultFetchBudget,
		"dnsauth refusal mark":     {Records: 1, Bytes: 1 << 10},
		"cssprobe with v1 catalog": h.cfg.Budget,
	} {
		t.Logf("%-25s %4d records %7d bytes", name, budget.Records, budget.Bytes)
		records += budget.Records
		bytes += budget.Bytes + line*budget.Records
	}
	t.Logf("%-25s %4d records %7d bytes; the store takes %d and %d", "together", records, bytes, store.MaxNonceObservations, store.MaxNonceObservationBytes)
	if records > store.MaxNonceObservations || bytes > store.MaxNonceObservationBytes {
		t.Fatal("a page's budgets exceed what the store takes for one nonce")
	}
}
