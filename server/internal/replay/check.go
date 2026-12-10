package replay

import (
	"bytes"
	"fmt"
)

// CheckItem is the outcome of cross-checking one stored network file against the captures.
type CheckItem struct {
	File   string `json:"file"`
	Status string `json:"status"` // match, mismatch, unverifiable, info
	Detail string `json:"detail"`
}

// CheckNetwork rebuilds the client streams of every capture in the bundle and checks that the
// stored extracts (ClientHello, HTTP/1 request head, HTTP/2 preface) are exactly what the
// captured connections carried, and that the manifest's occurrence counts match.
func CheckNetwork(ev *Evidence) []CheckItem {
	var items []CheckItem
	flows := ev.AllFlows()
	for _, p := range ev.Bundle.Paths() {
		if IsCapture(p) {
			syns, gaps := 0, 0
			for _, flow := range ev.Flows[p] {
				if flow.SYN != nil {
					syns++
				}
				if flow.Gap {
					gaps++
				}
			}
			detail := fmt.Sprintf("%d TCP flows, %d with SYN", len(ev.Flows[p]), syns)
			if gaps > 0 {
				detail += fmt.Sprintf(", %d with missing bytes", gaps)
			}
			items = append(items, CheckItem{File: p, Status: "info", Detail: detail})
		}
	}
	extracts := []struct {
		path    string
		extract func(Flow) ([]byte, bool)
	}{
		{"network/tls-clienthello.bin", func(f Flow) ([]byte, bool) {
			message, _, err := ClientHelloFromStream(f.ClientBytes())
			return message, err == nil
		}},
		{"network/h1-request.bin", func(f Flow) ([]byte, bool) { return RequestHead(f.ClientBytes()) }},
		{"network/h2-preface.bin", func(f Flow) ([]byte, bool) {
			stream := f.ClientBytes()
			return stream, HasH2Preface(stream)
		}},
	}
	for _, x := range extracts {
		entry, ok := ev.Bundle.Entry(x.path)
		if !ok {
			continue
		}
		stored, err := ev.Bundle.ReadFile(x.path)
		if err != nil {
			items = append(items, CheckItem{File: x.path, Status: "mismatch", Detail: err.Error()})
			continue
		}
		candidates, matches := 0, 0
		for _, flow := range flows {
			extracted, ok := x.extract(flow)
			if !ok {
				continue
			}
			candidates++
			if x.path == "network/h2-preface.bin" {
				// The stored file is the preface plus the initial frames: a prefix of the stream.
				if bytes.HasPrefix(extracted, stored) {
					matches++
				}
			} else if bytes.Equal(extracted, stored) {
				matches++
			}
		}
		occurrences := max(entry.Occurrences, 1)
		switch {
		case candidates == 0:
			items = append(items, CheckItem{File: x.path, Status: "unverifiable",
				Detail: "no captured connection carries this protocol in cleartext"})
		case matches == 0:
			items = append(items, CheckItem{File: x.path, Status: "mismatch",
				Detail: fmt.Sprintf("%d captured connections, none carries the stored bytes", candidates)})
		case matches != occurrences:
			items = append(items, CheckItem{File: x.path, Status: "mismatch",
				Detail: fmt.Sprintf("seen on %d connections, manifest occurrences %d", matches, occurrences)})
		default:
			items = append(items, CheckItem{File: x.path, Status: "match",
				Detail: fmt.Sprintf("identical on %d captured connection(s)", matches)})
		}
	}
	return items
}
