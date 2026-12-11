package syncap_test

import (
	"bytes"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/syncap"
	"github.com/nunchi-dev/nunchi/server/internal/syncap/syntest"
)

// FuzzPacket gives the capture any packet, as the kernel does: a SYN's address may be forged.
func FuzzPacket(f *testing.F) {
	f.Add(syntest.LinuxSYN(client4, server4).Bytes())
	f.Add(syntest.LinuxSYN(client6, server6).Bytes())
	withOptions := func(options ...byte) []byte { // a SYN whose options are these
		b := syntest.LinuxSYN(client4, server4).Bytes()
		copy(b[40:60], append(options, make([]byte, 20)...))
		return b
	}
	f.Add(withOptions(2, 0))
	f.Add(withOptions(2, 1, 3, 255))
	f.Add(withOptions(1, 1, 1, 8))
	f.Fuzz(func(t *testing.T, b []byte) {
		s, err := syncap.ParseSYN(b)
		if err != nil {
			return
		}
		s.Raw()
		s.Remote()
		if n := len(s.TCPHeader()); n != s.DataOffset || len(s.Options) > 40 || len(s.Packet) > len(b) {
			t.Fatalf("a header of %d bytes, %d options, a packet of %d in %d", n, len(s.Options), len(s.Packet), len(b))
		}
		var file bytes.Buffer
		if err := syncap.WritePCAPNG(&file, []syncap.Packet{{LinkType: syncap.LinkTypeRaw, Data: s.Packet}}); err != nil {
			t.Fatal(err)
		}
		back, err := syncap.ReadPCAPNG(file.Bytes())
		if err != nil || len(back) != 1 || !bytes.Equal(back[0].Data, s.Packet) {
			t.Fatalf("%v %v", back, err)
		}
	})
}
