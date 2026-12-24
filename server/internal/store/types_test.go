package store

import (
	"bytes"
	"context"
	"regexp"
	"testing"
)

func TestNewID(t *testing.T) {
	re := regexp.MustCompile(`^c_[0-9a-f]{32}$`)
	a, b := NewID("c"), NewID("c")
	if !re.MatchString(a) || !re.MatchString(b) || a == b {
		t.Errorf("NewID = %q, %q", a, b)
	}
}

// A test that keeps the bundles it seals gives NewID fixed bits, and gets crypto/rand back after.
func TestSetIDSource(t *testing.T) {
	restore := SetIDSource(bytes.NewReader(bytes.Repeat([]byte{0xab}, 32)))
	a, b := NewID("s"), NewID("n")
	restore()
	if want := "s_" + string(bytes.Repeat([]byte("ab"), 16)); a != want || b != "n"+want[1:] {
		t.Errorf("NewID = %q, %q", a, b)
	}
	if c := NewID("s"); c == a {
		t.Errorf("after restore NewID = %q", c)
	}
}

func TestConnIDContext(t *testing.T) {
	ctx := context.Background()
	if _, ok := ConnIDFrom(ctx); ok {
		t.Error("ConnIDFrom found an id in an empty context")
	}
	if _, ok := ConnIDFrom(WithConnID(ctx, "")); ok {
		t.Error("an empty id counts as present")
	}
	if id, ok := ConnIDFrom(WithConnID(ctx, "c_1")); !ok || id != "c_1" {
		t.Errorf("ConnIDFrom = %q, %v", id, ok)
	}
}
