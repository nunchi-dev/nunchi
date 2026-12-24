package store

import (
	"context"
	"testing"
	"time"
)

// putHook runs during before Put returns: between AddCapture reading the connection's TTL and
// appending the record.
type putHook struct {
	Blobs
	during func()
}

func (p *putHook) Put(ctx context.Context, b []byte) (string, error) {
	d, err := p.Blobs.Put(ctx, b)
	if f := p.during; f != nil {
		p.during = nil
		f()
	}
	return d, err
}

// A capture that a connection's session binds it while it is being stored, as HTTP/3 SETTINGS can
// be, leaves the connection kept as long as the session (review round 1 of #128): before, the
// capture cut its keys back to ConnTTL, and they went ten minutes later with nothing dropped.
func TestCaptureStoredWhileItsConnectionIsBound(t *testing.T) {
	ctx, now := context.Background(), time.Now()
	clock := func() time.Time { return now }
	blobs := &putHook{Blobs: NewMemoryBlobs()}
	s := New(NewMemoryBackend(clock), blobs, Options{Now: clock})
	const sid = "s_12345678"
	if _, _, err := s.StartSession(ctx, sid); err != nil {
		t.Fatal(err)
	}
	if err := s.OpenConn(ctx, Conn{ID: "c_1", Transport: "quic", AcceptedAt: now}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.AddCapture(ctx, "c_1", CaptureQUICInitial, "application/octet-stream", []byte("first flight"), nil); err != nil {
		t.Fatal(err)
	}
	blobs.during = func() {
		if err := s.BindConn(ctx, "c_1", sid); err != nil {
			t.Error(err)
		}
	}
	if _, err := s.AddCapture(ctx, "c_1", CaptureHTTP3Settings, "application/octet-stream", []byte("settings"), nil); err != nil {
		t.Fatal(err)
	}
	if err := s.ObserveConn(ctx, "c_1", Observation{Kind: "tls", Signal: "net.tls.resumption", Data: []byte(`{}`)}); err != nil {
		t.Fatal(err)
	}
	now = now.Add(s.opt.ConnTTL + time.Minute)
	conns, err := s.SessionConns(ctx, sid)
	if err != nil {
		t.Fatal(err)
	}
	if len(conns) != 1 || len(conns[0].Captures) != 2 || len(conns[0].Observations) != 1 || conns[0].Dropped != 0 {
		t.Fatalf("after ConnTTL: %+v", conns)
	}
}
