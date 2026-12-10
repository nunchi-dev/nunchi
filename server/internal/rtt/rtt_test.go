package rtt_test

import (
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
	if runtime.GOOS != "linux" {
		if !errors.Is(err, rtt.ErrUnsupported) {
			t.Fatalf("Read on %s = %v, want ErrUnsupported", runtime.GOOS, err)
		}
		return
	}
	if err != nil {
		t.Fatal(err)
	}
	if info.Source != "tcp_info" || info.State != 1 /* TCP_ESTABLISHED */ || info.RcvMSS == 0 {
		t.Errorf("tcp_info = %+v", info)
	}
}

func TestReadRejectsWrappedConn(t *testing.T) {
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()
	if _, err := rtt.Read(a); err == nil {
		t.Errorf("Read accepted a connection without a file descriptor")
	}
}
