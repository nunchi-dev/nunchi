package replay

import (
	"errors"
	"io"
	"net"
	"os"
	"testing"
	"time"
)

func TestConnReplaysSegmentsAndRecordsWrites(t *testing.T) {
	flow := &Flow{Client: clientAddr, Server: serverAddr, Chunks: [][]byte{[]byte("abc"), []byte("defg")}}
	conn := NewConn(flow, false)
	buf := make([]byte, 16)
	n, err := conn.Read(buf)
	if err != nil || string(buf[:n]) != "abc" {
		t.Fatalf("first read %q, %v (one read per segment)", buf[:n], err)
	}
	small := make([]byte, 2)
	n, _ = conn.Read(small)
	if string(small[:n]) != "de" {
		t.Fatalf("partial read %q", small[:n])
	}
	n, _ = conn.Read(buf)
	if string(buf[:n]) != "fg" || !conn.Consumed() {
		t.Fatalf("rest %q", buf[:n])
	}
	if _, err := conn.Read(buf); !errors.Is(err, io.EOF) {
		t.Fatalf("end of stream: %v", err)
	}
	if _, err := conn.Write([]byte("server hello")); err != nil || string(conn.Written()) != "server hello" {
		t.Fatalf("write: %v", err)
	}
	if conn.RemoteAddr().String() != clientAddr.String() || conn.LocalAddr().String() != serverAddr.String() {
		t.Fatalf("addresses %v %v", conn.RemoteAddr(), conn.LocalAddr())
	}
	_ = conn.Close()
	if _, err := conn.Read(buf); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("read after close: %v", err)
	}
}

func TestHoldOpenConnsBlockUntilDeadlineOrClose(t *testing.T) {
	conn := NewConn(&Flow{Client: clientAddr, Server: serverAddr}, true)
	_ = conn.SetReadDeadline(time.Now().Add(20 * time.Millisecond))
	if _, err := conn.Read(make([]byte, 1)); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("deadline: %v", err)
	}
	_ = conn.SetReadDeadline(time.Time{})
	go func() { time.Sleep(10 * time.Millisecond); _ = conn.Close() }()
	if _, err := conn.Read(make([]byte, 1)); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("close: %v", err)
	}
}

func TestListenerAcceptsInOrderAndReportsDone(t *testing.T) {
	flows := []Flow{
		{Client: clientAddr, Server: serverAddr, Chunks: [][]byte{[]byte("1")}},
		{Client: clientAddr, Server: serverAddr, Chunks: [][]byte{[]byte("2")}},
	}
	listener := NewListener(flows, false)
	if listener.Addr().String() != serverAddr.String() {
		t.Fatalf("addr %v", listener.Addr())
	}
	for _, want := range []string{"1", "2"} {
		conn, err := listener.Accept()
		if err != nil {
			t.Fatal(err)
		}
		data, _ := io.ReadAll(conn)
		if string(data) != want {
			t.Fatalf("conn %q, want %q", data, want)
		}
		_ = conn.Close()
	}
	select {
	case <-listener.Done():
	case <-time.After(time.Second):
		t.Fatal("Done not closed after every connection closed")
	}
	_ = listener.Close()
	if _, err := listener.Accept(); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("accept after close: %v", err)
	}
}
