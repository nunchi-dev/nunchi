package replay

import (
	"bytes"
	"net/netip"
	"testing"
)

func flowsOf(t *testing.T, packets []Packet) []Flow {
	t.Helper()
	flows, err := ReadFlows(pcapngBytes(t, packets))
	if err != nil {
		t.Fatal(err)
	}
	return flows
}

func TestReassemblyKeepsSegmentBoundaries(t *testing.T) {
	payload := []byte("0123456789abcdefghij")
	flows := flowsOf(t, conversation(clientAddr, serverAddr, 4294967290, split(payload, 3, 7), []byte("reply")))
	if len(flows) != 1 {
		t.Fatalf("%d flows", len(flows))
	}
	flow := flows[0]
	if flow.Client != clientAddr || flow.Server != serverAddr || flow.SYN == nil || flow.Gap || flow.MidStream {
		t.Fatalf("flow %+v", flow)
	}
	if len(flow.Chunks) != 3 || len(flow.Chunks[0]) != 3 || len(flow.Chunks[1]) != 7 {
		t.Fatalf("chunks %q", flow.Chunks)
	}
	if !bytes.Equal(flow.ClientBytes(), payload) || string(flow.ServerBytes) != "reply" {
		t.Fatalf("streams %q / %q (sequence numbers wrap around 2^32)", flow.ClientBytes(), flow.ServerBytes)
	}
}

func TestReassemblyReordersAndDropsRetransmissions(t *testing.T) {
	payload := []byte("abcdefghijkl")
	pieces := []piece{{4, payload[4:8]}, {0, payload[0:4]}, {2, payload[2:6]}, {8, payload[8:]}, {0, payload[0:4]}}
	flow := flowsOf(t, conversation(clientAddr, serverAddr, 100, pieces, nil))[0]
	if !bytes.Equal(flow.ClientBytes(), payload) {
		t.Fatalf("stream %q", flow.ClientBytes())
	}
	if flow.Gap {
		t.Fatal("no bytes are missing")
	}
}

func TestReassemblyStopsAtHoles(t *testing.T) {
	payload := []byte("abcdefghijkl")
	flow := flowsOf(t, conversation(clientAddr, serverAddr, 100, []piece{{0, payload[:4]}, {8, payload[8:]}}, nil))[0]
	if !flow.Gap || string(flow.ClientBytes()) != "abcd" {
		t.Fatalf("gap=%t stream=%q", flow.Gap, flow.ClientBytes())
	}
}

func TestFlowsWithoutHandshakeAndOverIPv6(t *testing.T) {
	client := netip.MustParseAddrPort("[2001:db8::10]:50000")
	server := netip.MustParseAddrPort("[2001:db8::1]:443")
	packets := conversation(client, server, 9, split([]byte("hello"), 2), nil)[3:] // drop SYN, SYN-ACK, ACK
	flow := flowsOf(t, packets)[0]
	if !flow.MidStream || flow.SYN != nil || flow.Client != client || string(flow.ClientBytes()) != "hello" {
		t.Fatalf("flow %+v stream %q", flow, flow.ClientBytes())
	}
}

func TestSeveralConnectionsAndPortReuse(t *testing.T) {
	other := netip.MustParseAddrPort("192.0.2.11:52000")
	first := conversation(clientAddr, serverAddr, 100, split([]byte("one"), 1), nil)
	second := conversation(other, serverAddr, 200, split([]byte("two"), 1), nil)
	reused := conversation(clientAddr, serverAddr, 900, split([]byte("three"), 2), nil)
	flows := flowsOf(t, append(append(first, second...), reused...))
	if len(flows) != 3 {
		t.Fatalf("%d flows", len(flows))
	}
	got := []string{string(flows[0].ClientBytes()), string(flows[1].ClientBytes()), string(flows[2].ClientBytes())}
	if got[0] != "one" || got[1] != "two" || got[2] != "three" {
		t.Fatalf("streams %q", got)
	}
}

// synWithData is a client SYN that carries data (TCP Fast Open).
func synWithData(isn uint32, data string) Packet {
	return Packet{Time: epoch, LinkType: LinkEthernet, Data: tcpFrame(clientAddr, serverAddr, isn, 0, FlagSYN, []byte(data))}
}

func TestDataInASYNStartsTheStream(t *testing.T) {
	const isn = 5000
	synAck := Packet{Time: epoch, LinkType: LinkEthernet, Data: tcpFrame(serverAddr, clientAddr, 9000, isn+6, FlagSYN|FlagACK, nil)}
	rest := Packet{Time: epoch, LinkType: LinkEthernet, Data: tcpFrame(clientAddr, serverAddr, isn+6, 9001, FlagACK|FlagPSH, []byte(" WORLD"))}
	for name, packets := range map[string][]Packet{
		"accepted":      {synWithData(isn, "HELLO"), synAck, rest},
		"retransmitted": {synWithData(isn, "HELLO"), synWithData(isn, "HELLO"), synAck, rest},
		"syn only":      {synWithData(isn, "HELLO")},
	} {
		flows := flowsOf(t, packets)
		want := "HELLO WORLD"
		if name == "syn only" {
			want = "HELLO"
		}
		if len(flows) != 1 || string(flows[0].ClientBytes()) != want || flows[0].Gap {
			t.Errorf("%s: %d flows, stream %q, gap %t; want %q", name, len(flows), flows[0].ClientBytes(), flows[0].Gap, want)
		}
	}
}

func TestPortReuseWithoutDataStartsANewFlow(t *testing.T) {
	// The earlier connection carried no data: connect and close, or a SYN-only capture.
	first := conversation(clientAddr, serverAddr, 100, nil, nil)
	second := conversation(clientAddr, serverAddr, 900000, split([]byte("second"), 3), nil)
	flows := flowsOf(t, append(first, second...))
	if len(flows) != 2 || flows[0].SYN.Seq != 100 || flows[1].SYN.Seq != 900000 {
		t.Fatalf("%d flows: %+v", len(flows), flows)
	}
	if string(flows[0].ClientBytes()) != "" || string(flows[1].ClientBytes()) != "second" || flows[1].Gap {
		t.Fatalf("streams %q and %q", flows[0].ClientBytes(), flows[1].ClientBytes())
	}

	syn := func(isn uint32) Packet {
		return Packet{Time: epoch, LinkType: LinkEthernet, Data: tcpFrame(clientAddr, serverAddr, isn, 0, FlagSYN, nil)}
	}
	if flows := flowsOf(t, []Packet{syn(100), syn(900000)}); len(flows) != 2 {
		t.Fatalf("SYN-only capture of two connections: %d flows", len(flows))
	}
	if flows := flowsOf(t, []Packet{syn(100), syn(100)}); len(flows) != 1 {
		t.Fatalf("a retransmitted SYN is the same connection: %d flows", len(flows))
	}
	midStream := conversation(clientAddr, serverAddr, 7, split([]byte("abc"), 3), nil)[3:]
	flows = flowsOf(t, append(midStream, conversation(clientAddr, serverAddr, 900000, split([]byte("xyz"), 3), nil)...))
	if len(flows) != 2 || !flows[0].MidStream || string(flows[0].ClientBytes()) != "abc" || string(flows[1].ClientBytes()) != "xyz" {
		t.Fatalf("a SYN after a mid-stream flow: %d flows", len(flows))
	}
}

func TestNonTCPFramesAreSkipped(t *testing.T) {
	udp := tcpFrame(clientAddr, serverAddr, 1, 0, FlagSYN, nil)
	udp[14+9] = 17 // IPv4 protocol UDP
	arp := make([]byte, 42)
	arp[12], arp[13] = 0x08, 0x06
	packets := append([]Packet{{Time: epoch, LinkType: LinkEthernet, Data: udp}, {Time: epoch, LinkType: LinkEthernet, Data: arp}},
		conversation(clientAddr, serverAddr, 1, split([]byte("x"), 1), nil)...)
	if flows := flowsOf(t, packets); len(flows) != 1 {
		t.Fatalf("%d flows", len(flows))
	}
}
