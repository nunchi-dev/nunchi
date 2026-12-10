package replay

import (
	"bytes"
	"errors"
	"testing"
)

func TestReadClientHelloAcrossRecordsAndSegments(t *testing.T) {
	record := realClientHello(t)
	want := record[5:]
	for name, stream := range map[string][]byte{
		"one record":      record,
		"64-byte records": rechunk(record, 64),
		"1-byte records":  rechunk(record, 1),
	} {
		// Deliver the stream in 7-byte TCP segments through a replayed connection.
		var chunks [][]byte
		for i := 0; i < len(stream); i += 7 {
			chunks = append(chunks, stream[i:min(i+7, len(stream))])
		}
		conn := NewConn(&Flow{Client: clientAddr, Server: serverAddr, Chunks: chunks}, false)
		message, version, err := ReadClientHello(conn)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if !bytes.Equal(message, want) || version != uint16(record[1])<<8|uint16(record[2]) {
			t.Fatalf("%s: message differs or version %x", name, version)
		}
	}
}

func TestReadClientHelloRejectsOtherStreams(t *testing.T) {
	for name, stream := range map[string][]byte{
		"http":  []byte("GET / HTTP/1.1\r\n\r\n"),
		"empty": nil,
		"alert": {21, 3, 3, 0, 2, 2, 40},
	} {
		if _, _, err := ClientHelloFromStream(stream); !errors.Is(err, ErrNoClientHello) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, _, err := ClientHelloFromStream([]byte{22, 3, 1, 0, 10, 1, 0}); err == nil {
		t.Error("truncated record accepted")
	}
}

func TestRequestHeadAndH2Preface(t *testing.T) {
	stream := []byte("GET /p.gif HTTP/1.1\r\nHost: lab.example\r\nAccept: */*\r\n\r\nbody")
	head, ok := RequestHead(stream)
	if !ok || string(head) != "GET /p.gif HTTP/1.1\r\nHost: lab.example\r\nAccept: */*\r\n\r\n" {
		t.Fatalf("head %q", head)
	}
	if _, ok := RequestHead([]byte("GET / HTTP/1.1\r\nHost: x\r\n")); ok {
		t.Fatal("incomplete head accepted")
	}
	if _, ok := RequestHead([]byte(H2Preface)); ok {
		t.Fatal("HTTP/2 preface taken for HTTP/1")
	}
	if !HasH2Preface([]byte(H2Preface+"\x00\x00\x12\x04")) || HasH2Preface(stream) {
		t.Fatal("preface detection")
	}
}
