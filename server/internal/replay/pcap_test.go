package replay

import (
	"bytes"
	"encoding/binary"
	"strings"
	"testing"
	"time"
)

func TestPcapngRoundTrip(t *testing.T) {
	packets := conversation(clientAddr, serverAddr, 1000, split([]byte("hello world"), 5), []byte("ok"))
	data := pcapngBytes(t, packets)
	decoded, err := ReadCapture(data)
	if err != nil {
		t.Fatal(err)
	}
	if len(decoded) != len(packets) {
		t.Fatalf("%d packets, want %d", len(decoded), len(packets))
	}
	for i := range packets {
		if !bytes.Equal(decoded[i].Data, packets[i].Data) || !decoded[i].Time.Equal(packets[i].Time) {
			t.Fatalf("packet %d differs", i)
		}
	}
}

func TestClassicPcapBigEndianNanoseconds(t *testing.T) {
	frame := tcpFrame(clientAddr, serverAddr, 1, 0, FlagSYN, nil)
	var buf bytes.Buffer
	be := binary.BigEndian
	_ = binary.Write(&buf, be, uint32(pcapMagicNano))
	_ = binary.Write(&buf, be, uint16(2))
	_ = binary.Write(&buf, be, uint16(4))
	_ = binary.Write(&buf, be, [3]uint32{0, 0, 65535})
	_ = binary.Write(&buf, be, uint32(LinkEthernet))
	_ = binary.Write(&buf, be, [4]uint32{1764666900, 123456789, uint32(len(frame)), uint32(len(frame))})
	buf.Write(frame)
	packets, err := ReadCapture(buf.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if len(packets) != 1 || packets[0].Time.Nanosecond() != 123456789 || packets[0].LinkType != LinkEthernet {
		t.Fatalf("decoded %+v", packets)
	}
	segment, err := DecodeTCP(packets[0])
	if err != nil || segment.Flags != FlagSYN || segment.Src != clientAddr {
		t.Fatalf("segment %+v, %v", segment, err)
	}
}

// withResolution returns a one-packet pcapng whose interface declares if_tsresol tsresol and whose
// packet carries the timestamp ticks.
func withResolution(t *testing.T, tsresol byte, ticks uint64) []byte {
	t.Helper()
	data := pcapngBytes(t, []Packet{{Time: epoch, LinkType: LinkEthernet, Data: tcpFrame(clientAddr, serverAddr, 1, 0, FlagSYN, nil)}})
	shbLen := binary.LittleEndian.Uint32(data[4:])
	// Body: link type, reserved, snap length, if_tsresol (code 9, length 1, value, padding),
	// opt_endofopt.
	idb := []byte{1, 0, 0, 0, 32, 0, 0, 0, 1, 0, 0, 0, 0, 0, 4, 0, 9, 0, 1, 0, tsresol, 0, 0, 0, 0, 0, 0, 0, 32, 0, 0, 0}
	rest := data[shbLen:]
	idbLen := binary.LittleEndian.Uint32(rest[4:])
	epb := append([]byte(nil), rest[idbLen:]...)
	binary.LittleEndian.PutUint32(epb[12:], uint32(ticks>>32))
	binary.LittleEndian.PutUint32(epb[16:], uint32(ticks))
	return append(append(append([]byte(nil), data[:shbLen]...), idb...), epb...)
}

func TestPcapngTimestampResolutionOption(t *testing.T) {
	for _, c := range []struct {
		name    string
		tsresol byte
		ticks   uint64
		want    time.Time
	}{
		{"nanoseconds", 9, uint64(epoch.Add(42 * time.Nanosecond).UnixNano()), epoch.Add(42 * time.Nanosecond)},
		// Finer than nanoseconds: the sub-second part used to overflow 64 bits.
		{"picoseconds", 12, 10_000_000*1_000_000_000_000 + 999_999_999_999, time.Unix(10_000_000, 999_999_999)},
		{"2^-40", 0x80 | 40, 3<<40 | 1<<39, time.Unix(3, 500_000_000)},
		{"finest base 2", 0x80 | 63, 1 << 63, time.Unix(1, 0)},
		{"finest base 10", 19, 10_000_000_000_000_000_000, time.Unix(1, 0)},
		{"seconds", 0, 1_700_000_000, time.Unix(1_700_000_000, 0)},
	} {
		packets, err := ReadCapture(withResolution(t, c.tsresol, c.ticks))
		if err != nil {
			t.Errorf("%s: %v", c.name, err)
			continue
		}
		if !packets[0].Time.Equal(c.want) {
			t.Errorf("%s: time %v, want %v", c.name, packets[0].Time, c.want.UTC())
		}
	}
}

func TestResolutionsBeyond64BitsAreRejected(t *testing.T) {
	// These used to divide by zero (2^-64 and finer, 10^-64 and finer wrap to 0) or to wrap
	// silently (10^-20 to 10^-63).
	for _, tsresol := range []byte{0x80 | 64, 0xff, 64, 127, 20} {
		_, err := ReadCapture(withResolution(t, tsresol, 1))
		if err == nil || !strings.Contains(err.Error(), "if_tsresol") {
			t.Errorf("if_tsresol %#x: %v", tsresol, err)
		}
	}
	if _, err := ReadCapture(withResolution(t, 0, 1<<63)); err == nil || !strings.Contains(err.Error(), "out of range") {
		t.Errorf("2^63 seconds: %v", err)
	}
}

func TestMalformedCapturesFail(t *testing.T) {
	for name, data := range map[string][]byte{
		"empty":     nil,
		"garbage":   []byte("not a capture at all"),
		"truncated": pcapngBytes(t, conversation(clientAddr, serverAddr, 1, nil, nil))[:40],
	} {
		if _, err := ReadCapture(data); err == nil {
			t.Errorf("%s: no error", name)
		}
	}
}
