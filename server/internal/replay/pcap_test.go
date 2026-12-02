package replay

import (
	"bytes"
	"encoding/binary"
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

func TestPcapngTimestampResolutionOption(t *testing.T) {
	data := pcapngBytes(t, []Packet{{Time: epoch, LinkType: LinkEthernet, Data: tcpFrame(clientAddr, serverAddr, 1, 0, FlagSYN, nil)}})
	// Rewrite the interface block with if_tsresol = 9 (nanoseconds) and nanosecond ticks.
	shbLen := binary.LittleEndian.Uint32(data[4:])
	// Body: link type, reserved, snap length, if_tsresol (code 9, length 1, value 9, padding),
	// opt_endofopt.
	idb := []byte{1, 0, 0, 0, 32, 0, 0, 0, 1, 0, 0, 0, 0, 0, 4, 0, 9, 0, 1, 0, 9, 0, 0, 0, 0, 0, 0, 0, 32, 0, 0, 0}
	rest := data[shbLen:]
	idbLen := binary.LittleEndian.Uint32(rest[4:])
	epb := append([]byte(nil), rest[idbLen:]...)
	ticks := uint64(epoch.Add(42 * time.Nanosecond).UnixNano())
	binary.LittleEndian.PutUint32(epb[12:], uint32(ticks>>32))
	binary.LittleEndian.PutUint32(epb[16:], uint32(ticks))
	rebuilt := append(append(append([]byte(nil), data[:shbLen]...), idb...), epb...)
	packets, err := ReadCapture(rebuilt)
	if err != nil {
		t.Fatal(err)
	}
	if !packets[0].Time.Equal(epoch.Add(42 * time.Nanosecond)) {
		t.Fatalf("time %v", packets[0].Time)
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
