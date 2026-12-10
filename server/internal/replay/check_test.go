package replay

import (
	"bytes"
	"net/netip"
	"testing"
)

func checkStatuses(t *testing.T, files map[string][]byte, occurrences map[string]int) map[string]string {
	t.Helper()
	evidence, err := LoadEvidence(writeBundle(t, files, occurrences, nil), nil)
	if err != nil {
		t.Fatal(err)
	}
	statuses := map[string]string{}
	for _, item := range CheckNetwork(evidence) {
		statuses[item.File] = item.Status
	}
	return statuses
}

func TestCheckNetworkComparesStoredExtracts(t *testing.T) {
	record := realClientHello(t)
	hello := record[5:]
	request := []byte("GET /p.gif HTTP/1.1\r\nHost: lab.example\r\n\r\n")
	second := netip.AddrPortFrom(clientAddr.Addr(), 51001)
	plain := netip.MustParseAddrPort("198.51.100.5:80")
	packets := conversation(clientAddr, serverAddr, 10, split(record, 50), nil)
	packets = append(packets, conversation(second, serverAddr, 20, split(record, 70), nil)...)
	packets = append(packets, conversation(clientAddr, plain, 30, split(request, 10), nil)...)
	capture := pcapngBytes(t, packets)

	files := map[string][]byte{
		"network/handshake.pcapng":    capture,
		"network/tls-clienthello.bin": hello,
		"network/h1-request.bin":      request,
		"network/h2-preface.bin":      []byte(H2Preface),
	}
	statuses := checkStatuses(t, files, map[string]int{"network/tls-clienthello.bin": 2})
	want := map[string]string{
		"network/handshake.pcapng":    "info",
		"network/tls-clienthello.bin": "match",
		"network/h1-request.bin":      "match",
		"network/h2-preface.bin":      "unverifiable",
	}
	for file, status := range want {
		if statuses[file] != status {
			t.Errorf("%s: %s, want %s", file, statuses[file], status)
		}
	}

	// The manifest says the ClientHello was seen once, but the capture holds two connections.
	if got := checkStatuses(t, files, nil)["network/tls-clienthello.bin"]; got != "mismatch" {
		t.Errorf("occurrences: %s", got)
	}
	altered := bytes.Clone(hello)
	altered[10] ^= 1
	files["network/tls-clienthello.bin"] = altered
	if got := checkStatuses(t, files, map[string]int{"network/tls-clienthello.bin": 2})["network/tls-clienthello.bin"]; got != "mismatch" {
		t.Errorf("altered ClientHello: %s", got)
	}
}
