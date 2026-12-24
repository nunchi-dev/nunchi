package rtt_test

import (
	"encoding/json"
	"errors"
	"net"
	"runtime"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/rtt"
)

func TestReadLoopbackConnection(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	accepted := make(chan net.Conn, 1)
	go func() {
		c, err := ln.Accept()
		if err == nil {
			accepted <- c
		}
		close(accepted)
	}()
	client, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	server := <-accepted
	if server == nil {
		t.Fatal("accept failed")
	}
	defer server.Close()
	if _, err := client.Write([]byte("x")); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 1)
	if _, err := server.Read(buf); err != nil {
		t.Fatal(err)
	}

	info, err := rtt.Read(server)
	want, ok := map[string]struct {
		source      string
		established uint8
	}{
		"linux":   {rtt.SourceTCPInfo, 1},
		"darwin":  {rtt.SourceTCPConnectionInfo, 4},
		"windows": {rtt.SourceSIOTCPInfo, 4},
	}[runtime.GOOS]
	if !ok {
		if !errors.Is(err, rtt.ErrUnsupported) {
			t.Fatalf("Read on %s = %v, want ErrUnsupported", runtime.GOOS, err)
		}
		return
	}
	if err != nil {
		t.Fatal(err)
	}
	if info.Source != want.source || info.State != want.established || info.SndMSS == 0 {
		t.Errorf("%s = %+v", want.source, info)
	}
	// What the source has is never listed as unavailable, and the rest is zero.
	got, _ := json.Marshal(info)
	var members map[string]any
	if err := json.Unmarshal(got, &members); err != nil {
		t.Fatal(err)
	}
	for _, name := range info.Unavailable {
		if v, ok := members[name]; !ok || v != float64(0) {
			t.Errorf("%s is unavailable but reads %v", name, v)
		}
	}
	if runtime.GOOS == "linux" && len(info.Unavailable) > 0 {
		t.Errorf("Linux lacks %v", info.Unavailable)
	}
	t.Logf("%s", got)
}

func TestReadRejectsWrappedConn(t *testing.T) {
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()
	if _, err := rtt.Read(a); err == nil {
		t.Errorf("Read accepted a connection without a file descriptor")
	}
}
