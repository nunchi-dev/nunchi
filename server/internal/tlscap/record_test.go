package tlscap_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"testing"
	"testing/iotest"

	"github.com/nunchi-dev/nunchi/server/internal/tlscap"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap/tlstest"
)

func chromeMessage() []byte {
	return tlstest.ChromeLike(0x0a0a, 0x1a1a, nil).Message()
}

// helloWithBody returns a ClientHello whose body is exactly n bytes (n >= 54), padded with the
// padding extension. crypto/tls parses it.
func helloWithBody(t testing.TB, n int) []byte {
	t.Helper()
	h := tlstest.Hello{Version: 0x0303, CipherSuites: []uint16{0x1301}, Extensions: []tlstest.Ext{tlstest.Versions(0x0304)}}
	pad := n - (len(h.Message()) - 4) - 4 // the padding extension has a 4-byte header
	h.Extensions = append(h.Extensions, tlstest.Padding(pad))
	msg := h.Message()
	if pad < 0 || len(msg)-4 != n {
		t.Fatalf("cannot build a ClientHello body of %d bytes", n)
	}
	return msg
}

// pattern returns record sizes that repeat sizes and add up to total; the last one may be shorter.
func pattern(total int, sizes ...int) []int {
	var out []int
	for i := 0; total > 0; i++ {
		n := min(sizes[i%len(sizes)], total)
		out = append(out, n)
		total -= n
	}
	return out
}

func concat(parts ...[]byte) []byte { return bytes.Join(parts, nil) }

// wireRecord is one record as framed in a byte stream.
type wireRecord struct {
	contentType byte
	version     uint16
	payload     []byte
}

// splitRecords splits wire into its complete records; a partial last record is left out.
func splitRecords(wire []byte) []wireRecord {
	var out []wireRecord
	for len(wire) >= 5 {
		n := int(wire[3])<<8 | int(wire[4])
		if len(wire) < 5+n {
			break
		}
		out = append(out, wireRecord{wire[0], uint16(wire[1])<<8 | uint16(wire[2]), wire[5 : 5+n]})
		wire = wire[5+n:]
	}
	return out
}

// replayOf is what Capture.Wire holds once ReadClientHello has consumed the bytes in consumed:
// the same bytes without the alerts that a complete, non-empty handshake record followed.
func replayOf(consumed []byte) []byte {
	var out []byte
	alerts := 0 // where the alerts since the last record of another type start in out
	for len(consumed) >= 5 {
		n := 5 + (int(consumed[3])<<8 | int(consumed[4]))
		if len(consumed) < n {
			break
		}
		if consumed[0] == 0x16 && n > 5 {
			out = out[:alerts]
		}
		out = append(out, consumed[:n]...)
		if consumed[0] != 0x15 {
			alerts = len(out)
		}
		consumed = consumed[n:]
	}
	return append(out, consumed...)
}

// checkLayout verifies that c.Records and c.RecordsOmitted describe the complete records in
// consumed, the bytes ReadClientHello consumed, in order, with runs merged and the number of
// entries bounded. complete says that every record in consumed was read in full and accounted
// for, as on success.
func checkLayout(t testing.TB, c *tlscap.Capture, consumed []byte, complete bool) {
	t.Helper()
	if len(c.Records) > tlscap.MaxRecordEntries {
		t.Fatalf("layout has %d entries, more than %d", len(c.Records), tlscap.MaxRecordEntries)
	}
	if c.RecordsOmitted > 0 && len(c.Records) < tlscap.MaxRecordEntries {
		t.Fatalf("%d records omitted from a layout of only %d entries", c.RecordsOmitted, len(c.Records))
	}
	records := splitRecords(consumed)
	i := 0
	for e, entry := range c.Records {
		if entry.Count == 1 || entry.Count < 0 {
			t.Fatalf("entry %d: count %d, want 0 for one record or at least 2", e, entry.Count)
		}
		if e > 0 {
			prev := c.Records[e-1]
			if prev.ContentType == entry.ContentType && prev.Version == entry.Version && prev.Length == entry.Length {
				t.Fatalf("entries %d and %d describe the same run: %+v", e-1, e, c.Records)
			}
		}
		for range max(entry.Count, 1) {
			if i >= len(records) {
				t.Fatalf("layout describes more records than were consumed (%d)", len(records))
			}
			r := records[i]
			contentType := r.contentType
			if contentType == 0x16 {
				contentType = 0
			}
			if got := (tlscap.Record{ContentType: contentType, Version: r.version, Length: len(r.payload)}); got != (tlscap.Record{ContentType: entry.ContentType, Version: entry.Version, Length: entry.Length}) {
				t.Fatalf("record %d is %+v, entry %d says %+v", i, got, e, entry)
			}
			i++
		}
	}
	if accounted := i + c.RecordsOmitted; accounted > len(records) || complete && accounted != len(records) {
		t.Fatalf("layout accounts for %d records (%d described, %d omitted), %d were consumed", accounted, i, c.RecordsOmitted, len(records))
	}
}

func TestReadClientHelloSingleRecord(t *testing.T) {
	msg := chromeMessage()
	wire := tlstest.Records(msg, 0x0301)
	c, err := tlscap.ReadClientHello(bytes.NewReader(wire), 0)
	if err != nil {
		t.Fatalf("ReadClientHello: %v", err)
	}
	if !bytes.Equal(c.Message, msg) {
		t.Errorf("message differs from the encoded ClientHello")
	}
	if !bytes.Equal(c.Wire, wire) {
		t.Errorf("wire bytes differ: got %d bytes, want %d", len(c.Wire), len(wire))
	}
	if len(c.Records) != 1 || c.Records[0] != (tlscap.Record{Version: 0x0301, Length: len(msg)}) || c.RecordsOmitted != 0 {
		t.Errorf("records = %+v, omitted %d", c.Records, c.RecordsOmitted)
	}
	if c.RecordVersion() != 0x0301 {
		t.Errorf("RecordVersion = %#x", c.RecordVersion())
	}
}

// A ClientHello can span several records, and each record several TCP segments (post-quantum key
// shares push Chrome's ClientHello beyond one MSS). OneByteReader models the worst case.
func TestReadClientHelloFragmentedRecordsAndSegments(t *testing.T) {
	msg := chromeMessage()
	wire := tlstest.Records(msg, 0x0301, 3, 100) // first record shorter than the handshake header
	c, err := tlscap.ReadClientHello(iotest.OneByteReader(bytes.NewReader(wire)), 0)
	if err != nil {
		t.Fatalf("ReadClientHello: %v", err)
	}
	if !bytes.Equal(c.Message, msg) || !bytes.Equal(c.Wire, wire) {
		t.Fatalf("reassembly failed: message %d/%d bytes, wire %d/%d bytes", len(c.Message), len(msg), len(c.Wire), len(wire))
	}
	want := []tlscap.Record{{Version: 0x0301, Length: 3}, {Version: 0x0301, Length: 100}, {Version: 0x0301, Length: len(msg) - 103}}
	if len(c.Records) != len(want) {
		t.Fatalf("records = %+v, want %+v", c.Records, want)
	}
	for i := range want {
		if c.Records[i] != want[i] {
			t.Errorf("record %d = %+v, want %+v", i, c.Records[i], want[i])
		}
	}
}

func TestReadClientHelloLeavesFollowingBytes(t *testing.T) {
	msg := chromeMessage()
	wire := tlstest.Records(msg, 0x0303)
	stream := bytes.NewReader(append(append([]byte(nil), wire...), "\x14\x03\x03\x00\x01\x01"...))
	if _, err := tlscap.ReadClientHello(stream, 0); err != nil {
		t.Fatalf("ReadClientHello: %v", err)
	}
	rest, _ := io.ReadAll(stream)
	if string(rest) != "\x14\x03\x03\x00\x01\x01" {
		t.Errorf("ReadClientHello consumed bytes after the ClientHello: rest = %q", rest)
	}
}

// The layout JSON of a ClientHello framed as browsers frame it, in one record or in a full record
// and a shorter one, is the one the Record type had before it described runs and alerts.
func TestRecordLayoutJSONUnchanged(t *testing.T) {
	type oldRecord struct {
		Version uint16 `json:"version"`
		Length  int    `json:"length"`
	}
	cases := []struct {
		name    string
		msg     []byte
		version uint16
		sizes   []int
	}{
		{"one record, version 0x0301", chromeMessage(), 0x0301, nil},
		{"one record, version 0x0303", chromeMessage(), 0x0303, nil},
		{"two records", helloWithBody(t, 20000), 0x0301, []int{16384}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			wire := tlstest.Records(tc.msg, tc.version, tc.sizes...)
			c, err := tlscap.ReadClientHello(bytes.NewReader(wire), 0)
			if err != nil {
				t.Fatalf("ReadClientHello: %v", err)
			}
			var old []oldRecord
			for _, r := range splitRecords(wire) {
				old = append(old, oldRecord{Version: r.version, Length: len(r.payload)})
			}
			got, err := json.Marshal(c.Records)
			if err != nil {
				t.Fatal(err)
			}
			want, _ := json.Marshal(old)
			if !bytes.Equal(got, want) {
				t.Errorf("layout JSON = %s, want %s", got, want)
			}
		})
	}
	c, _ := tlscap.ReadClientHello(bytes.NewReader(tlstest.Records(chromeMessage(), 0x0301)), 0)
	if got, _ := json.Marshal(c.Records); string(got) != `[{"version":769,"length":`+jsonInt(len(chromeMessage()))+`}]` {
		t.Errorf("layout JSON = %s", got)
	}
}

func jsonInt(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

// crypto/tls reads handshake records of any record-layer version below 0x1000 before it has
// negotiated a version, and does not require the records of one message to agree.
func TestReadClientHelloRecordVersions(t *testing.T) {
	msg := chromeMessage()
	for _, version := range []uint16{0x0000, 0x0200, 0x0300, 0x0304, 0x0fff} {
		wire := tlstest.Records(msg, version, 100)
		c, err := tlscap.ReadClientHello(bytes.NewReader(wire), 0)
		if err != nil {
			t.Fatalf("version %#04x: %v", version, err)
		}
		want := []tlscap.Record{{Version: version, Length: 100}, {Version: version, Length: len(msg) - 100}}
		if !bytes.Equal(c.Message, msg) || !slices.Equal(c.Records, want) || c.RecordVersion() != version {
			t.Errorf("version %#04x: records %+v, record version %#04x", version, c.Records, c.RecordVersion())
		}
	}

	wire := concat(tlstest.Records(msg[:10], 0x0000), tlstest.Records(msg[10:20], 0x0303), tlstest.Records(msg[20:], 0x0301))
	c, err := tlscap.ReadClientHello(bytes.NewReader(wire), 0)
	if err != nil {
		t.Fatalf("mixed versions: %v", err)
	}
	want := []tlscap.Record{{Version: 0x0000, Length: 10}, {Version: 0x0303, Length: 10}, {Version: 0x0301, Length: len(msg) - 20}}
	if !bytes.Equal(c.Message, msg) || !slices.Equal(c.Records, want) || c.RecordVersion() != 0 {
		t.Errorf("mixed versions: records %+v, record version %#04x", c.Records, c.RecordVersion())
	}

	for _, version := range []uint16{0x1000, 0xfefd} {
		c, err := tlscap.ReadClientHello(bytes.NewReader(tlstest.Records(msg, version)), 0)
		if !errors.Is(err, tlscap.ErrNotTLS) || len(c.Wire) != 5 {
			t.Errorf("version %#04x: error %v, wire %d bytes; want ErrNotTLS after the header", version, err, len(c.Wire))
		}
	}
}

func TestReadClientHelloSkipsWarningAlert(t *testing.T) {
	msg := chromeMessage()
	alert := []byte{0x15, 0x03, 0x01, 0x00, 0x02, 0x01, 0x5a} // warning user_canceled
	records := tlstest.Records(msg, 0x0303)
	c, err := tlscap.ReadClientHello(bytes.NewReader(concat(alert, records)), 0)
	if err != nil {
		t.Fatalf("ReadClientHello: %v", err)
	}
	// crypto/tls drops the alert, so the replay leaves it out.
	if !bytes.Equal(c.Message, msg) || !bytes.Equal(c.Wire, records) {
		t.Fatalf("message %d/%d bytes, wire %d/%d bytes", len(c.Message), len(msg), len(c.Wire), len(records))
	}
	want := []tlscap.Record{{ContentType: 21, Version: 0x0301, Length: 2}, {Version: 0x0303, Length: len(msg)}}
	if !slices.Equal(c.Records, want) {
		t.Errorf("records = %+v, want %+v", c.Records, want)
	}
	if c.RecordVersion() != 0x0303 {
		t.Errorf("RecordVersion = %#04x, want the handshake record's 0x0303", c.RecordVersion())
	}
	got, _ := json.Marshal(c.Records)
	if wantJSON := `[{"contentType":21,"version":769,"length":2},{"version":771,"length":` + jsonInt(len(msg)) + `}]`; string(got) != wantJSON {
		t.Errorf("layout JSON = %s, want %s", got, wantJSON)
	}
}

// crypto/tls skips 16 warning alerts in a row and fails on the 17th; a handshake record starts the
// count again. Wire leaves out the alerts that a handshake record followed and keeps the others,
// so that crypto/tls, reading the replay, fails on the same 17th alert.
func TestReadClientHelloWarningLimit(t *testing.T) {
	msg := chromeMessage()
	warning := tlstest.Alert(0x0301, 1, 90)
	warnings := func(n int) []byte { return bytes.Repeat(warning, n) }
	frag := func(b []byte) []byte { return tlstest.Records(b, 0x0301) }

	wire := concat(warnings(16), frag(msg[:3]), warnings(16), frag(msg[3:10]), warnings(16), frag(msg[10:]))
	c, err := tlscap.ReadClientHello(bytes.NewReader(wire), 0)
	if err != nil {
		t.Fatalf("16 warnings before each fragment: %v", err)
	}
	alerts := tlscap.Record{ContentType: 21, Version: 0x0301, Length: 2, Count: 16}
	want := []tlscap.Record{
		alerts, {Version: 0x0301, Length: 3},
		alerts, {Version: 0x0301, Length: 7},
		alerts, {Version: 0x0301, Length: len(msg) - 10},
	}
	if !bytes.Equal(c.Message, msg) || !slices.Equal(c.Records, want) {
		t.Errorf("records = %+v, want %+v", c.Records, want)
	}
	if fragments := concat(frag(msg[:3]), frag(msg[3:10]), frag(msg[10:])); !bytes.Equal(c.Wire, fragments) {
		t.Errorf("wire holds %d bytes, want the %d of the fragments alone", len(c.Wire), len(fragments))
	}
	checkLayout(t, c, wire, true)

	for _, tc := range []struct {
		name       string
		wire, want []byte
	}{
		{"before the first fragment", concat(warnings(17), frag(msg)), warnings(17)},
		{"between fragments", concat(frag(msg[:3]), warnings(17), frag(msg[3:])), concat(frag(msg[:3]), warnings(17))},
		{"after 16 skipped ones", concat(warnings(16), frag(msg[:3]), warnings(17), frag(msg[3:])), concat(frag(msg[:3]), warnings(17))},
	} {
		r := bytes.NewReader(tc.wire)
		c, err := tlscap.ReadClientHello(r, 0)
		if !errors.Is(err, tlscap.ErrAlert) {
			t.Errorf("17 warnings %s: error %v, want ErrAlert", tc.name, err)
		}
		// Like crypto/tls, tlscap reads the 17th alert in full before it gives up.
		if !bytes.Equal(c.Wire, tc.want) {
			t.Errorf("17 warnings %s: wire holds %d bytes, want %d", tc.name, len(c.Wire), len(tc.want))
		}
		checkLayout(t, c, tc.wire[:len(tc.wire)-r.Len()], true)
	}
}

// crypto/tls's server accepts a ClientHello body of up to 65536 bytes (maxHandshake): the limit
// is on the body, not on the body and its 4-byte header.
func TestReadClientHelloBodyLimit(t *testing.T) {
	cases := []struct {
		body, maxLen int
		want         error
	}{
		{tlscap.DefaultMaxClientHello, 0, nil},
		{tlscap.DefaultMaxClientHello + 1, 0, tlscap.ErrTooLarge},
		{1000, 1000, nil},
		{1001, 1000, tlscap.ErrTooLarge},
	}
	for _, tc := range cases {
		msg := helloWithBody(t, tc.body)
		wire := tlstest.Records(msg, 0x0301, 16384, 16384, 16384, 16384)
		c, err := tlscap.ReadClientHello(bytes.NewReader(wire), tc.maxLen)
		if !errors.Is(err, tc.want) {
			t.Errorf("body %d, limit %d: error %v, want %v", tc.body, tc.maxLen, err, tc.want)
			continue
		}
		if tc.want != nil {
			continue
		}
		if !bytes.Equal(c.Message, msg) {
			t.Errorf("body %d: message differs", tc.body)
		}
		if _, err := tlscap.ParseClientHello(c.Message); err != nil {
			t.Errorf("body %d: ParseClientHello: %v", tc.body, err)
		}
	}
}

// A ClientHello of the largest size crypto/tls accepts, sent as one-byte records (which
// crypto/tls also accepts), takes one layout entry and a bounded number of allocations.
func TestReadClientHelloOneByteRecords(t *testing.T) {
	msg := helloWithBody(t, tlscap.DefaultMaxClientHello)
	wire := tlstest.Records(msg, 0x0301, pattern(len(msg), 1)...)
	c, err := tlscap.ReadClientHello(bytes.NewReader(wire), 0)
	if err != nil {
		t.Fatalf("ReadClientHello: %v", err)
	}
	if !bytes.Equal(c.Message, msg) || !bytes.Equal(c.Wire, wire) {
		t.Fatalf("message %d/%d bytes, wire %d/%d bytes", len(c.Message), len(msg), len(c.Wire), len(wire))
	}
	want := []tlscap.Record{{Version: 0x0301, Length: 1, Count: len(msg)}}
	if !slices.Equal(c.Records, want) || c.RecordsOmitted != 0 {
		t.Errorf("records = %+v, omitted %d; want %+v", c.Records, c.RecordsOmitted, want)
	}
	if got, _ := json.Marshal(c.Records); string(got) != `[{"version":769,"length":1,"count":65540}]` {
		t.Errorf("layout JSON = %s", got)
	}
	checkLayout(t, c, wire, true)

	// The wire buffer grows geometrically, so the allocations do not depend on the 65540 records.
	allocs := testing.AllocsPerRun(3, func() {
		if _, err := tlscap.ReadClientHello(bytes.NewReader(wire), 0); err != nil {
			t.Fatal(err)
		}
	})
	if allocs > 100 {
		t.Errorf("%v allocations for %d records", allocs, len(msg))
	}
}

// alertsBeforeEachByte frames msg as one-byte records, each after 16 warning alerts: 118 bytes per
// message byte, which crypto/tls's server accepts.
func alertsBeforeEachByte(msg []byte) []byte {
	alerts := bytes.Repeat(tlstest.Alert(0x0301, 1, 90), 16)
	out := make([]byte, 0, len(msg)*(len(alerts)+6))
	for i := range msg {
		out = append(out, alerts...)
		out = append(out, tlstest.Record(0x16, 0x0301, msg[i:i+1])...)
	}
	return out
}

// Sixteen warning alerts before every one-byte record, which crypto/tls's server accepts, take
// 7.7 MB for the largest ClientHello. ReadClientHello captures the message and leaves the alerts
// out of Wire, which holds the one-byte records alone and stays within its bound; Records still
// describes the alerts. Commit c58c161 bounded Wire by refusing the stream once Wire would pass
// the bound, so crypto/tls served it without a capture (review finding server-tls-http-r3-1).
func TestReadClientHelloAlertsBeforeEachByte(t *testing.T) {
	alerts := tlscap.Record{ContentType: 21, Version: 0x0301, Length: 2, Count: 16}
	oneByte := tlscap.Record{Version: 0x0301, Length: 1}
	for _, maxLen := range []int{tlscap.DefaultMaxClientHello, 1000} {
		bound := tlscap.MaxWire(maxLen)
		msg := helloWithBody(t, maxLen)
		wire := alertsBeforeEachByte(msg)
		if len(wire) <= bound {
			t.Fatalf("limit %d: the stream of %d bytes does not pass the bound %d", maxLen, len(wire), bound)
		}
		c, err := tlscap.ReadClientHello(bytes.NewReader(wire), maxLen)
		if err != nil || !bytes.Equal(c.Message, msg) {
			t.Fatalf("limit %d: error %v, message %d/%d bytes", maxLen, err, len(c.Message), len(msg))
		}
		if records := tlstest.Records(msg, 0x0301, pattern(len(msg), 1)...); !bytes.Equal(c.Wire, records) {
			t.Errorf("limit %d: wire holds %d bytes, want the %d of the one-byte records", maxLen, len(c.Wire), len(records))
		}
		// The buffer behind Wire did not grow with the alerts either.
		if len(c.Wire) > bound || cap(c.Wire) > 2*bound {
			t.Errorf("limit %d: wire holds %d bytes in a buffer of %d, bound %d", maxLen, len(c.Wire), cap(c.Wire), bound)
		}
		// Each byte takes two entries, its alerts and its record, until the layout is full.
		if omitted := 17 * (len(msg) - tlscap.MaxRecordEntries/2); len(c.Records) != tlscap.MaxRecordEntries ||
			c.Records[0] != alerts || c.Records[1] != oneByte || c.RecordsOmitted != omitted {
			t.Errorf("limit %d: %d entries from %+v, %d omitted; want %d from %+v, %d omitted", maxLen,
				len(c.Records), c.Records[:min(len(c.Records), 2)], c.RecordsOmitted, tlscap.MaxRecordEntries, []tlscap.Record{alerts, oneByte}, omitted)
		}
		checkLayout(t, c, wire, true)
	}
}

// Alternating record lengths cannot be merged into runs; the layout stops at MaxRecordEntries
// entries and counts the rest, and the message is still reassembled.
func TestReadClientHelloAlternatingRecords(t *testing.T) {
	msg := helloWithBody(t, tlscap.DefaultMaxClientHello)
	sizes := pattern(len(msg), 1, 2)
	wire := tlstest.Records(msg, 0x0301, sizes...)
	c, err := tlscap.ReadClientHello(bytes.NewReader(wire), 0)
	if err != nil {
		t.Fatalf("ReadClientHello: %v", err)
	}
	if !bytes.Equal(c.Message, msg) || !bytes.Equal(c.Wire, wire) {
		t.Fatalf("message %d/%d bytes, wire %d/%d bytes", len(c.Message), len(msg), len(c.Wire), len(wire))
	}
	if len(c.Records) != tlscap.MaxRecordEntries || c.RecordsOmitted != len(sizes)-tlscap.MaxRecordEntries {
		t.Errorf("%d entries, %d omitted; want %d and %d", len(c.Records), c.RecordsOmitted, tlscap.MaxRecordEntries, len(sizes)-tlscap.MaxRecordEntries)
	}
	for i, r := range c.Records {
		if r != (tlscap.Record{Version: 0x0301, Length: sizes[i]}) {
			t.Fatalf("entry %d = %+v, want length %d", i, r, sizes[i])
		}
	}
	if layout, _ := json.Marshal(c.Records); len(layout) > 2048 {
		t.Errorf("layout JSON is %d bytes", len(layout))
	}
	checkLayout(t, c, wire, true)
}

// A record that repeats the last entry extends it even when the layout is full, but once a
// record has been omitted nothing is merged any more: Records describes a prefix of the records.
func TestReadClientHelloLayoutCap(t *testing.T) {
	msg := chromeMessage()
	var sizes []int
	for i := range tlscap.MaxRecordEntries - 1 {
		sizes = append(sizes, 1+i%2) // 1, 2, 1, ..., 1
	}
	sizes = append(sizes, 3, 3, 3, 4, 3) // a run of three fills the last entry; 4 and 3 are omitted
	wire := tlstest.Records(msg, 0x0301, sizes...)
	c, err := tlscap.ReadClientHello(bytes.NewReader(wire), 0)
	if err != nil {
		t.Fatalf("ReadClientHello: %v", err)
	}
	last := tlscap.Record{Version: 0x0301, Length: 3, Count: 3}
	if len(c.Records) != tlscap.MaxRecordEntries || c.Records[len(c.Records)-1] != last {
		t.Fatalf("%d entries, last %+v; want %d entries, last %+v", len(c.Records), c.Records[len(c.Records)-1], tlscap.MaxRecordEntries, last)
	}
	if c.RecordsOmitted != 3 { // the 4, the 3 after it and the remainder of the message
		t.Errorf("omitted %d records, want 3", c.RecordsOmitted)
	}
	if !bytes.Equal(c.Message, msg) {
		t.Errorf("message differs")
	}
	checkLayout(t, c, wire, true)
}

func TestReadClientHelloErrors(t *testing.T) {
	msg := chromeMessage()
	serverHello := append([]byte{2}, msg[1:]...)
	huge := []byte{0x16, 0x03, 0x01, 0x00, 0x04, 0x01, 0x01, 0x00, 0x01} // claims a body of 65537 bytes
	records := tlstest.Records(msg, 0x0301)
	warning := tlstest.Alert(0x0301, 1, 90)
	cases := []struct {
		name     string
		in       []byte
		max      int
		want     error
		wantWire int
	}{
		{"plain HTTP", []byte("GET / HTTP/1.1\r\nHost: x\r\n\r\n"), 0, tlscap.ErrNotTLS, 5},
		{"SSLv2 hello", []byte{0x80, 0x2e, 0x01, 0x03, 0x01, 0x00}, 0, tlscap.ErrNotTLS, 5},
		{"record version 0x1000", []byte{0x16, 0x10, 0x00, 0x00, 0x01, 0x01}, 0, tlscap.ErrNotTLS, 5},
		{"change_cipher_spec first", tlstest.Record(0x14, 0x0301, []byte{1}), 0, tlscap.ErrNotTLS, 5},
		{"change_cipher_spec after a warning", concat(warning, tlstest.Record(0x14, 0x0301, []byte{1})), 0, tlscap.ErrNotTLS, 12},
		{"application data between fragments", concat(tlstest.Records(msg[:10], 0x0301), tlstest.Record(0x17, 0x0303, []byte{0}), tlstest.Records(msg[10:], 0x0301)), 0, tlscap.ErrNotTLS, 20},
		{"server hello", tlstest.Records(serverHello, 0x0301), 0, tlscap.ErrNotClientHello, -1},
		{"too large", huge, 0, tlscap.ErrTooLarge, len(huge)},
		{"over custom limit", records, 64, tlscap.ErrTooLarge, -1},
		{"fatal alert", concat(tlstest.Alert(0x0301, 2, 40), records), 0, tlscap.ErrAlert, 7},
		{"fatal alert between fragments", concat(tlstest.Records(msg[:10], 0x0301), tlstest.Alert(0x0301, 2, 40), tlstest.Records(msg[10:], 0x0301)), 0, tlscap.ErrAlert, 22},
		{"fatal alert after a skipped warning", concat(warning, tlstest.Records(msg[:10], 0x0301), tlstest.Alert(0x0301, 2, 40), tlstest.Records(msg[10:], 0x0301)), 0, tlscap.ErrAlert, 22},
		{"warning close_notify", concat(tlstest.Alert(0x0301, 1, 0), records), 0, tlscap.ErrAlert, 7},
		{"alert level 3", concat(tlstest.Alert(0x0301, 3, 90), records), 0, tlscap.ErrAlert, 7},
		{"alert of three bytes", concat(tlstest.Record(0x15, 0x0301, []byte{1, 90, 0}), records), 0, tlscap.ErrAlert, 5},
		{"empty alert", concat(tlstest.Record(0x15, 0x0301, nil), records), 0, tlscap.ErrAlert, 5},
		{"truncated alert", warning[:6], 0, io.ErrUnexpectedEOF, 6},
		{"truncated record", records[:40], 0, io.ErrUnexpectedEOF, 40},
		{"truncated header", []byte{0x16, 0x03}, 0, io.ErrUnexpectedEOF, 2},
		{"truncated after a warning", warning, 0, io.ErrUnexpectedEOF, 7},
		{"empty", nil, 0, io.EOF, 0},
		{"zero-length record", []byte{0x16, 0x03, 0x01, 0x00, 0x00}, 0, nil, 5},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			in := bytes.NewReader(tc.in)
			c, err := tlscap.ReadClientHello(in, tc.max)
			if err == nil {
				t.Fatalf("ReadClientHello succeeded, want an error")
			}
			if tc.want != nil && !errors.Is(err, tc.want) {
				t.Errorf("error = %v, want %v", err, tc.want)
			}
			if c == nil {
				t.Fatalf("capture is nil on error")
			}
			if tc.wantWire >= 0 && len(c.Wire) != tc.wantWire {
				t.Errorf("wire = %d bytes, want %d", len(c.Wire), tc.wantWire)
			}
			// The front server stores Wire when Peek fails: it must hold every consumed byte but the
			// warning alerts that a handshake record followed, which Records describes.
			consumed := tc.in[:len(tc.in)-in.Len()]
			if want := replayOf(consumed); !bytes.Equal(c.Wire, want) {
				t.Errorf("wire holds %d bytes, want %d: the %d consumed without the skipped alerts", len(c.Wire), len(want), len(consumed))
			}
			checkLayout(t, c, consumed, false)
		})
	}
}
