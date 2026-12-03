package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

// A connection takes a bounded number of captures and observations, of a bounded size; what its
// budgets refuse is counted, not stored.
func TestConnectionBudgets(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		const id = "c_budget_0001"
		if err := s.OpenConn(ctx, Conn{ID: id, Transport: "tcp"}); err != nil {
			t.Fatal(err)
		}
		if _, err := s.AddCapture(ctx, id, CaptureSYN, "application/octet-stream", make([]byte, MaxCaptureBytes+1), nil); !errors.Is(err, ErrConnFull) {
			t.Errorf("a capture over MaxCaptureBytes: %v", err)
		}
		for i := range MaxConnCaptures {
			if _, err := s.AddCapture(ctx, id, CaptureSYN, "application/octet-stream", []byte{byte(i)}, map[string]any{"i": i}); err != nil {
				t.Fatalf("capture %d: %v", i+1, err)
			}
		}
		if _, err := s.AddCapture(ctx, id, CaptureSYN, "application/octet-stream", []byte{0xff}, nil); !errors.Is(err, ErrConnFull) {
			t.Errorf("a capture past MaxConnCaptures: %v", err)
		}
		// Capture records count in bytes too: large metas fill the budget before the count does.
		const big = "c_budget_0002"
		_ = s.OpenConn(ctx, Conn{ID: big, Transport: "tcp"})
		meta := map[string]any{"pad": strings.Repeat("m", 16<<10)}
		stored := 0
		for i := range MaxConnCaptures {
			if _, err := s.AddCapture(ctx, big, CaptureSYN, "application/octet-stream", []byte{byte(i)}, meta); err != nil {
				if !errors.Is(err, ErrConnFull) {
					t.Fatal(err)
				}
				break
			}
			stored++
		}
		if stored != MaxConnCaptureBytes/(16<<10)-1 {
			t.Errorf("%d captures of 16 KiB of meta were stored", stored)
		}

		obs := func(n int) Observation {
			return Observation{Kind: ObservationRTT, Data: json.RawMessage(`{"x":"` + strings.Repeat("r", n) + `"}`)}
		}
		if err := s.ObserveConn(ctx, id, obs(MaxObservationBytes)); !errors.Is(err, ErrConnFull) {
			t.Errorf("an observation over MaxObservationBytes: %v", err)
		}
		for i := range MaxConnObservations {
			if err := s.ObserveConn(ctx, id, obs(10)); err != nil {
				t.Fatalf("observation %d: %v", i+1, err)
			}
		}
		if err := s.ObserveConn(ctx, id, obs(10)); !errors.Is(err, ErrConnFull) {
			t.Errorf("an observation past MaxConnObservations: %v", err)
		}
		rec, ok, err := s.ConnRecord(ctx, id)
		if err != nil || !ok {
			t.Fatal(ok, err)
		}
		if len(rec.Captures) != MaxConnCaptures || len(rec.Observations) != MaxConnObservations || rec.Dropped != 4 {
			t.Errorf("%d captures, %d observations, %d dropped", len(rec.Captures), len(rec.Observations), rec.Dropped)
		}
		// A connection that keeps the byte budget for observations refuses large ones first.
		const heavy = "c_budget_0003"
		_ = s.OpenConn(ctx, Conn{ID: heavy, Transport: "tcp"})
		took := 0
		for range MaxConnObservations {
			if err := s.ObserveConn(ctx, heavy, obs(20<<10)); err != nil {
				break
			}
			took++
		}
		if took != MaxConnObservationBytes/(20<<10) {
			t.Errorf("%d observations of 20 KiB were stored", took)
		}
	})
}

// A connection lists at most MaxConnSessions sessions and notes that it served more.
func TestConnectionSessionList(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		const id = "c_keepalive_1"
		if err := s.OpenConn(ctx, Conn{ID: id, Transport: "tcp"}); err != nil {
			t.Fatal(err)
		}
		sid := func(i int) string { return fmt.Sprintf("s_page_%06d", i) }
		for i := range MaxConnSessions {
			if err := s.BindConn(ctx, id, sid(i)); err != nil {
				t.Fatal(err)
			}
		}
		if err := s.BindConn(ctx, id, sid(0)); err != nil { // a listed session binds again
			t.Fatal(err)
		}
		rec, _, _ := s.ConnRecord(ctx, id)
		if len(rec.Sessions) != MaxConnSessions || rec.SessionsOmitted {
			t.Fatalf("%d sessions, omitted %v", len(rec.Sessions), rec.SessionsOmitted)
		}
		if err := s.BindConn(ctx, id, sid(MaxConnSessions)); err != nil {
			t.Fatal(err)
		}
		rec, _, _ = s.ConnRecord(ctx, id)
		if len(rec.Sessions) != MaxConnSessions || !rec.SessionsOmitted {
			t.Errorf("past the limit: %d sessions, omitted %v", len(rec.Sessions), rec.SessionsOmitted)
		}
		// The session that is not listed still has the connection.
		if n, _ := s.SessionConnCount(ctx, sid(MaxConnSessions)); n != 1 {
			t.Errorf("the unlisted session has %d connections", n)
		}
	})
}

// With a VisitTTL, a session takes no probe observations past its visit: none for a nonce issued
// after it, and none of its own once the visit's last nonce can no longer probe.
func TestObservationsEndWithTheVisit(t *testing.T) {
	ctx := context.Background()
	clk := &clock{t: time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)}
	s := New(NewMemoryBackend(clk.Now), NewMemoryBlobs(), Options{Now: clk.Now, VisitTTL: time.Hour})
	sid := NewID("s")
	if _, _, err := s.StartSession(ctx, sid); err != nil {
		t.Fatal(err)
	}
	clk.t = clk.t.Add(55 * time.Minute)
	inVisit, _ := s.IssueNonce(ctx, sid)
	clk.t = clk.t.Add(6 * time.Minute) // past the visit, within the nonce's probe window
	if err := s.ObserveNonce(ctx, inVisit, dnsObservation("192.0.2.53")); err != nil {
		t.Errorf("a nonce issued in the visit: %v", err)
	}
	after, _ := s.IssueNonce(ctx, sid)
	if err := s.ObserveNonce(ctx, after, dnsObservation("192.0.2.53")); !errors.Is(err, ErrNonceClosed) {
		t.Errorf("a nonce issued after the visit: %v", err)
	}
	if err := s.ObserveSession(ctx, sid, dnsObservation("192.0.2.53")); err != nil {
		t.Errorf("a session observation while the visit's nonces can probe: %v", err)
	}
	clk.t = clk.t.Add(ProbeWindow + LateObservationGrace)
	if err := s.ObserveSession(ctx, sid, dnsObservation("192.0.2.53")); !errors.Is(err, ErrSessionClosed) {
		t.Errorf("a session observation after the visit: %v", err)
	}
	if err := s.ObserveSession(ctx, NewID("s"), dnsObservation("192.0.2.53")); !errors.Is(err, ErrSessionClosed) {
		t.Errorf("an observation for an unknown session: %v", err)
	}
}

// Observation data nests at most MaxObservationDepth levels.
func TestObservationDepth(t *testing.T) {
	ctx := context.Background()
	s := New(NewMemoryBackend(nil), NewMemoryBlobs(), Options{})
	_ = s.OpenConn(ctx, Conn{ID: "c_depth_00001", Transport: "tcp"})
	nest := func(n int) json.RawMessage {
		return json.RawMessage(strings.Repeat(`{"a":`, n) + "1" + strings.Repeat("}", n))
	}
	if err := s.ObserveConn(ctx, "c_depth_00001", Observation{Kind: ObservationRTT, Data: nest(MaxObservationDepth)}); err != nil {
		t.Errorf("%d levels: %v", MaxObservationDepth, err)
	}
	if err := s.ObserveConn(ctx, "c_depth_00001", Observation{Kind: ObservationRTT, Data: nest(MaxObservationDepth + 1)}); err == nil {
		t.Errorf("%d levels were stored", MaxObservationDepth+1)
	}
}
