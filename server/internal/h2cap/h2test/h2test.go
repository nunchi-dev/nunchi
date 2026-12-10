// Package h2test builds synthetic HTTP/2 client prefaces for tests of h2cap and the Akamai
// adapter. Test support only.
package h2test

import (
	"bytes"

	"golang.org/x/net/http2"
	"golang.org/x/net/http2/hpack"
)

// Header is one header field to encode.
type Header struct{ Name, Value string }

// Frame is one frame to write after the preface.
type Frame func(fr *http2.Framer, enc *hpack.Encoder, buf *bytes.Buffer) error

// Preface encodes the client preface followed by frames.
func Preface(frames ...Frame) []byte {
	var out bytes.Buffer
	out.WriteString(http2.ClientPreface)
	fr := http2.NewFramer(&out, nil)
	var hbuf bytes.Buffer
	enc := hpack.NewEncoder(&hbuf)
	for _, f := range frames {
		if err := f(fr, enc, &hbuf); err != nil {
			panic(err)
		}
	}
	return out.Bytes()
}

// Settings writes a SETTINGS frame with the given (id, value) pairs in order.
func Settings(pairs ...uint32) Frame {
	return func(fr *http2.Framer, _ *hpack.Encoder, _ *bytes.Buffer) error {
		var s []http2.Setting
		for i := 0; i+1 < len(pairs); i += 2 {
			s = append(s, http2.Setting{ID: http2.SettingID(pairs[i]), Val: pairs[i+1]})
		}
		return fr.WriteSettings(s...)
	}
}

// SettingsAck writes a SETTINGS acknowledgement.
func SettingsAck() Frame {
	return func(fr *http2.Framer, _ *hpack.Encoder, _ *bytes.Buffer) error { return fr.WriteSettingsAck() }
}

// WindowUpdate writes a WINDOW_UPDATE frame.
func WindowUpdate(stream, increment uint32) Frame {
	return func(fr *http2.Framer, _ *hpack.Encoder, _ *bytes.Buffer) error {
		return fr.WriteWindowUpdate(stream, increment)
	}
}

// Priority writes a PRIORITY frame; weight is the wire value.
func Priority(stream, dependsOn uint32, exclusive bool, weight uint8) Frame {
	return func(fr *http2.Framer, _ *hpack.Encoder, _ *bytes.Buffer) error {
		return fr.WritePriority(stream, http2.PriorityParam{StreamDep: dependsOn, Exclusive: exclusive, Weight: weight})
	}
}

// Headers writes a HEADERS frame (split into CONTINUATION frames of at most split bytes when
// split > 0). prio is optional priority information carried in the HEADERS frame.
func Headers(stream uint32, endStream bool, prio *http2.PriorityParam, split int, fields ...Header) Frame {
	return func(fr *http2.Framer, enc *hpack.Encoder, hbuf *bytes.Buffer) error {
		hbuf.Reset()
		for _, f := range fields {
			if err := enc.WriteField(hpack.HeaderField{Name: f.Name, Value: f.Value}); err != nil {
				return err
			}
		}
		block := append([]byte(nil), hbuf.Bytes()...)
		first := block
		if split > 0 && len(block) > split {
			first = block[:split]
		}
		p := http2.HeadersFrameParam{StreamID: stream, BlockFragment: first, EndStream: endStream, EndHeaders: len(first) == len(block)}
		if prio != nil {
			p.Priority = *prio
		}
		if err := fr.WriteHeaders(p); err != nil {
			return err
		}
		for rest := block[len(first):]; len(rest) > 0; {
			n := min(split, len(rest))
			if err := fr.WriteContinuation(stream, n == len(rest), rest[:n]); err != nil {
				return err
			}
			rest = rest[n:]
		}
		return nil
	}
}

// Data writes a DATA frame.
func Data(stream uint32, endStream bool, payload []byte) Frame {
	return func(fr *http2.Framer, _ *hpack.Encoder, _ *bytes.Buffer) error {
		return fr.WriteData(stream, endStream, payload)
	}
}

// ChromeRequestHeaders is a Chrome-style GET request (pseudo-header order m,a,s,p).
var ChromeRequestHeaders = []Header{
	{":method", "GET"}, {":authority", "lab.example"}, {":scheme", "https"}, {":path", "/"},
	{"sec-ch-ua", `"Chromium";v="143", "Not A(Brand";v="24"`}, {"sec-ch-ua-mobile", "?0"},
	{"sec-ch-ua-platform", `"Linux"`}, {"upgrade-insecure-requests", "1"},
	{"user-agent", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36"},
	{"accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"},
	{"accept-encoding", "gzip, deflate, br, zstd"}, {"accept-language", "en-US,en;q=0.9"},
	{"priority", "u=0, i"},
}

// Chrome is a Chrome-style preface: Akamai 1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p.
func Chrome() []byte {
	return Preface(
		Settings(1, 65536, 2, 0, 4, 6291456, 6, 262144),
		WindowUpdate(0, 15663105),
		Headers(1, true, &http2.PriorityParam{StreamDep: 0, Exclusive: true, Weight: 255}, 0, ChromeRequestHeaders...),
	)
}

// FirefoxLegacy is a preface in the style of Firefox before 2023, with a PRIORITY tree:
// Akamai 1:65536;4:131072;5:16384|12517377|3:0:0:201,5:0:0:101,7:0:0:1,9:0:7:1,11:0:3:1,13:0:0:241|m,p,a,s.
func FirefoxLegacy() []byte {
	return Preface(
		Settings(1, 65536, 4, 131072, 5, 16384),
		WindowUpdate(0, 12517377),
		Priority(3, 0, false, 200),
		Priority(5, 0, false, 100),
		Priority(7, 0, false, 0),
		Priority(9, 7, false, 0),
		Priority(11, 3, false, 0),
		Priority(13, 0, false, 240),
		Headers(15, true, &http2.PriorityParam{StreamDep: 13, Weight: 41}, 16,
			Header{":method", "GET"}, Header{":path", "/"}, Header{":authority", "lab.example"}, Header{":scheme", "https"},
			Header{"user-agent", "Mozilla/5.0 (X11; Linux x86_64; rv:109.0) Gecko/20100101 Firefox/115.0"}),
	)
}
