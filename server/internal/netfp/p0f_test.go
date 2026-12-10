package netfp

import (
	"net/netip"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/syncap"
	"github.com/nunchi-dev/nunchi/server/internal/syncap/syntest"
)

var (
	p0fClient  = netip.MustParseAddrPort("192.0.2.10:51000")
	p0fServer  = netip.MustParseAddrPort("198.51.100.1:443")
	p0fClient6 = netip.MustParseAddrPort("[2001:db8::10]:51000")
	p0fServer6 = netip.MustParseAddrPort("[2001:db8::1]:443")
)

func p0fOf(t *testing.T, s syntest.SYN) string {
	t.Helper()
	syn, err := syncap.ParseSYN(s.Bytes())
	if err != nil {
		t.Fatalf("ParseSYN: %v", err)
	}
	return mustValue(t, computeP0F(&Inputs{SYN: syn}))
}

func TestP0FSignatures(t *testing.T) {
	linux := syntest.LinuxSYN(p0fClient, p0fServer)
	windows := syntest.WindowsSYN(p0fClient, p0fServer)

	mac := syntest.SYN{Src: p0fClient, Dst: p0fServer, TTL: 64, DF: true, Flags: 0xc2, Window: 65535, Seq: 0x7e1d2c3b,
		Options: syntest.Opts(syntest.MSS(1460), syntest.NOP(), syntest.WS(6), syntest.NOP(), syntest.NOP(),
			syntest.TS(1, 0), syntest.SACKOK(), syntest.EOL(), syntest.EOL())}

	v6 := syntest.LinuxSYN(p0fClient6, p0fServer6)
	v6.FlowLabel, v6.Window = 0x12345, 64800
	v6.Options = syntest.Opts(syntest.MSS(1440), syntest.SACKOK(), syntest.TS(7, 0), syntest.NOP(), syntest.WS(7))

	odd := syntest.SYN{Src: p0fClient, Dst: p0fServer, TTL: 90, IPID: 0, Seq: 0, Ack: 0x01000000, Flags: 0x2a, Urgent: 1,
		Window: 4380, MBZ: true, TOS: 0x01, Payload: []byte("tfo"),
		Options: syntest.Opts(syntest.MSS(1460), syntest.WS(15), syntest.TS(0, 5))}

	cases := []struct {
		name string
		syn  syntest.SYN
		want string
	}{
		{"linux", linux, "4:64+0:0:1460:mss*44,7:mss,sok,ts,nop,ws:df,id+:0"},
		{"windows", windows, "4:128+0:0:1460:mss*44,8:mss,nop,ws,nop,nop,sok:df,id+:0"},
		{"macos with ECN", mac, "4:64+0:0:1460:65535,6:mss,nop,ws,nop,nop,ts,sok,eol+1:df,ecn:0"},
		{"ipv6", v6, "6:64+0:0:1440:mss*45,7:mss,sok,ts,nop,ws:flow:0"},
		// TTL 90 is 38 hops from 128, beyond MAX_DIST; window 4380 is 3 * 1460; ack+ only sees the
		// first ACK byte (0x01); URG and PSH flags; the option padding reads as EOL; payload +.
		{"quirks", odd, "4:90+?:0:1460:mss*3,15:mss,ws,ts,eol+2:id-,ecn,0+,seq-,ack+,urgf+,pushf+,ts1-,ts2+,exws:+"},
	}
	for _, tc := range cases {
		if got := p0fOf(t, tc.syn); got != tc.want {
			t.Errorf("%s:\n got %s\nwant %s", tc.name, got, tc.want)
		}
	}
}

func TestP0FOptionCornerCases(t *testing.T) {
	base := syntest.LinuxSYN(p0fClient, p0fServer)
	cases := []struct {
		name string
		opts []byte
		want string
	}{
		// Non-zero byte after EOL: flagged, except when it is the very last byte (p0f's loop
		// increments past the byte it tests).
		{"eol non-zero", []byte{2, 4, 5, 180, 0, 0, 7, 0}, "4:64+0:0:1460:mss*44,0:mss,eol+3:df,id+,opt+:0"},
		{"eol non-zero last", []byte{2, 4, 5, 180, 0, 0, 0, 7}, "4:64+0:0:1460:mss*44,0:mss,eol+3:df,id+:0"},
		{"bad mss length", []byte{2, 5, 5, 180, 1, 1, 1, 1}, "4:64+0:0:1460:mss*44,0:mss,nop,nop,nop,nop:df,id+,bad:0"},
		{"truncated option", []byte{1, 1, 1, 8, 10, 0, 0, 0}, "4:64+0:0:0:64240,0:nop,nop,nop,ts:df,id+,bad:0"},
		{"unknown option", []byte{30, 4, 0, 0}, "4:64+0:0:0:64240,0:?30:df,id+:0"},
	}
	for _, tc := range cases {
		s := base
		s.Options = tc.opts
		if got := p0fOf(t, s); got != tc.want {
			t.Errorf("%s:\n got %s\nwant %s", tc.name, got, tc.want)
		}
	}
}

func TestP0FMissingAndInvalid(t *testing.T) {
	if r := computeP0F(&Inputs{}); r.Value != nil || r.Missing[0] != SignalTCPSYN {
		t.Errorf("missing = %+v", r)
	}
	bad := &syncap.SYN{Packet: []byte{0x45, 0, 0}}
	if r := computeP0F(&Inputs{SYN: bad}); r.Value != nil {
		t.Errorf("invalid packet produced %v", *r.Value)
	}
}

func FuzzP0F(f *testing.F) {
	f.Add(syntest.LinuxSYN(p0fClient, p0fServer).Bytes())
	f.Add(syntest.WindowsSYN(p0fClient6, p0fServer6).Bytes())
	f.Fuzz(func(t *testing.T, pkt []byte) {
		if pk, err := parseP0F(pkt); err == nil {
			_ = p0fSignature(pk)
		}
	})
}
