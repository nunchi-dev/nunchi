package cssprobe

import (
	"encoding/json"
	"testing"
	"time"
)

// The record that ingest makes of a payload's cut-off flag reads as a cut-off load of the version.
func TestPayloadCutOff(t *testing.T) {
	c := loadCatalog(t)
	at := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	obs, ok, err := PayloadCutOff([]*Catalog{c}, c.Version, "ingest-1", at)
	if err != nil || !ok {
		t.Fatalf("ok %v, err %v", ok, err)
	}
	if !obs.At.Equal(at) {
		t.Errorf("at %v", obs.At)
	}
	var r Record
	if err := json.Unmarshal(obs.Data, &r); err != nil {
		t.Fatal(err)
	}
	if r.Type != TypeCutOff || r.Source != SourcePayload || r.Instance != "ingest-1" || r.Catalog != c.Name || r.Version != c.Version {
		t.Errorf("record %+v", r)
	}
	line, _ := json.Marshal(obs)
	if !CutOffFromRecords(line, c.Name, c.Version) {
		t.Errorf("the record does not read as cut off: %s", line)
	}
	// A version that the server does not serve makes no record.
	if _, ok, err := PayloadCutOff([]*Catalog{c}, c.Version+100, "ingest-1", at); ok || err != nil {
		t.Errorf("unknown version: ok %v, err %v", ok, err)
	}
}
