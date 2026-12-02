package replay

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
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

// readAsync starts a Read and returns where its error arrives.
func readAsync(conn *Conn) <-chan error {
	result := make(chan error, 1)
	go func() {
		_, err := conn.Read(make([]byte, 1))
		result <- err
	}()
	return result
}

func awaitRead(t *testing.T, result <-chan error, want error, within time.Duration) {
	t.Helper()
	select {
	case err := <-result:
		if !errors.Is(err, want) {
			t.Fatalf("read returned %v, want %v", err, want)
		}
	case <-time.After(within):
		t.Fatalf("read still blocked after %v, want %v", within, want)
	}
}

func TestDeadlineChangesWakeABlockedRead(t *testing.T) {
	conn := NewConn(&Flow{Client: clientAddr, Server: serverAddr}, true)
	// A deadline moved into the past ends a Read that is already blocked, as net/http's
	// abortPendingRead expects after every request.
	pending := readAsync(conn)
	time.Sleep(20 * time.Millisecond)
	_ = conn.SetReadDeadline(time.Unix(1, 0))
	awaitRead(t, pending, os.ErrDeadlineExceeded, time.Second)

	// A deadline pushed into the future replaces the one a blocked Read started with.
	_ = conn.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
	pending = readAsync(conn)
	time.Sleep(10 * time.Millisecond)
	_ = conn.SetReadDeadline(time.Now().Add(time.Hour))
	select {
	case err := <-pending:
		t.Fatalf("read returned %v under an extended deadline", err)
	case <-time.After(150 * time.Millisecond):
	}
	_ = conn.Close()
	awaitRead(t, pending, net.ErrClosed, time.Second)
}

func TestAPassedDeadlineFailsReadsEvenWithDataLeft(t *testing.T) {
	conn := NewConn(&Flow{Client: clientAddr, Server: serverAddr, Chunks: [][]byte{[]byte("abc")}}, false)
	_ = conn.SetReadDeadline(time.Now().Add(-time.Second))
	if _, err := conn.Read(make([]byte, 8)); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("read past the deadline: %v", err)
	}
	_ = conn.SetReadDeadline(time.Time{})
	buf := make([]byte, 8)
	if n, err := conn.Read(buf); err != nil || string(buf[:n]) != "abc" {
		t.Fatalf("read after clearing the deadline: %q, %v", buf[:n], err)
	}
}

func TestAnHTTPServerFinishesOnHoldOpenConns(t *testing.T) {
	flows := []Flow{{Client: clientAddr, Server: serverAddr, Chunks: [][]byte{[]byte("GET /probe HTTP/1.1\r\nHost: lab.example\r\n\r\n")}}}
	handlerErr := make(chan error, 1)
	server := &http.Server{
		IdleTimeout: 50 * time.Millisecond,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			time.Sleep(20 * time.Millisecond) // long enough to notice a cancelled request context
			handlerErr <- r.Context().Err()
			_, _ = w.Write([]byte("probe ok"))
		}),
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	start := time.Now()
	listener, err := Serve(ctx, flows, true, server.Serve)
	if err != nil {
		t.Fatalf("Serve: %v after %v", err, time.Since(start))
	}
	if err := <-handlerErr; err != nil {
		t.Fatalf("the request context ended while the handler ran: %v", err)
	}
	if written := string(listener.Accepted()[0].Written()); !strings.HasPrefix(written, "HTTP/1.1 200 OK") || !strings.HasSuffix(written, "probe ok") {
		t.Fatalf("response %q", written)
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
