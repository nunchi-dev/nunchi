package replay

import (
	"errors"
	"net/netip"
	"sort"
)

// Flow is one TCP connection rebuilt from a capture.
type Flow struct {
	Client netip.AddrPort
	Server netip.AddrPort
	// SYN is the client's first SYN (nil when the capture started mid-connection).
	SYN *Segment
	// Chunks is the client-to-server byte stream in order, one chunk per TCP segment, with
	// retransmitted bytes removed. Capture modules see these chunks as separate reads.
	Chunks [][]byte
	// ServerBytes is the server-to-client stream, reassembled the same way.
	ServerBytes []byte
	// Gap is true when bytes are missing (lost in the capture); the stream stops there.
	Gap bool
	// MidStream is true when no SYN was captured and the client was guessed.
	MidStream bool
}

// ClientBytes returns the whole client-to-server stream.
func (f *Flow) ClientBytes() []byte {
	var out []byte
	for _, chunk := range f.Chunks {
		out = append(out, chunk...)
	}
	return out
}

type flowKey struct{ a, b netip.AddrPort }

func keyOf(s Segment) flowKey {
	if s.Src.Addr().Less(s.Dst.Addr()) || (s.Src.Addr() == s.Dst.Addr() && s.Src.Port() < s.Dst.Port()) {
		return flowKey{s.Src, s.Dst}
	}
	return flowKey{s.Dst, s.Src}
}

// ReadFlows decodes a capture and reassembles its TCP flows.
func ReadFlows(data []byte) ([]Flow, error) {
	packets, err := ReadCapture(data)
	if err != nil {
		return nil, err
	}
	segments := make([]Segment, 0, len(packets))
	for _, packet := range packets {
		segment, err := DecodeTCP(packet)
		if errors.Is(err, ErrNotTCP) {
			continue
		}
		if err != nil {
			return nil, err
		}
		segments = append(segments, segment)
	}
	return Reassemble(segments), nil
}

// Reassemble groups segments into flows, in order of each flow's first segment, and rebuilds
// both byte streams. A new SYN on a 4-tuple whose previous connection carried data starts a new
// flow (port reuse).
func Reassemble(segments []Segment) []Flow {
	type state struct {
		flow     *Flow
		segments []Segment
	}
	var order []*state
	open := make(map[flowKey]*state)
	for _, segment := range segments {
		key := keyOf(segment)
		current := open[key]
		isSYN := segment.Flags&FlagSYN != 0 && segment.Flags&FlagACK == 0
		if current != nil && isSYN && current.flow.SYN != nil && hasPayload(current.segments) {
			current = nil // reused 4-tuple
		}
		if current == nil {
			current = &state{flow: &Flow{}}
			open[key] = current
			order = append(order, current)
		}
		if isSYN && current.flow.SYN == nil {
			syn := segment
			current.flow.SYN = &syn
			current.flow.Client, current.flow.Server = segment.Src, segment.Dst
		}
		current.segments = append(current.segments, segment)
	}
	flows := make([]Flow, 0, len(order))
	for _, st := range order {
		flow := st.flow
		if flow.SYN == nil {
			flow.MidStream = true
			first := st.segments[0]
			flow.Client, flow.Server = first.Src, first.Dst
		}
		var toServer, toClient []Segment
		for _, segment := range st.segments {
			if segment.Src == flow.Client {
				toServer = append(toServer, segment)
			} else {
				toClient = append(toClient, segment)
			}
		}
		var gap bool
		flow.Chunks, gap = stream(toServer, initialSeq(toServer))
		flow.Gap = gap
		serverChunks, serverGap := stream(toClient, initialSeq(toClient))
		flow.Gap = flow.Gap || serverGap
		for _, chunk := range serverChunks {
			flow.ServerBytes = append(flow.ServerBytes, chunk...)
		}
		flows = append(flows, *flow)
	}
	return flows
}

func hasPayload(segments []Segment) bool {
	for _, segment := range segments {
		if len(segment.Payload) > 0 {
			return true
		}
	}
	return false
}

// initialSeq is the sequence number of the first data byte: ISN+1 after a SYN, otherwise the
// lowest sequence number seen (relative to the first segment, modulo 2^32).
func initialSeq(segments []Segment) uint32 {
	for _, segment := range segments {
		if segment.Flags&FlagSYN != 0 {
			return segment.Seq + 1
		}
	}
	var base uint32
	found := false
	for _, segment := range segments {
		if len(segment.Payload) == 0 {
			continue
		}
		if !found || int32(segment.Seq-base) < 0 {
			base, found = segment.Seq, true
		}
	}
	return base
}

// stream orders data segments by offset from start, drops bytes already delivered
// (retransmissions; the first copy wins) and stops at the first hole.
func stream(segments []Segment, start uint32) ([][]byte, bool) {
	type piece struct {
		offset int64
		data   []byte
	}
	var pieces []piece
	for _, segment := range segments {
		if len(segment.Payload) == 0 {
			continue
		}
		offset := int64(int32(segment.Seq - start))
		pieces = append(pieces, piece{offset, segment.Payload})
	}
	sort.SliceStable(pieces, func(i, j int) bool { return pieces[i].offset < pieces[j].offset })
	var (
		chunks [][]byte
		next   int64
	)
	for _, p := range pieces {
		end := p.offset + int64(len(p.data))
		if end <= next {
			continue // fully retransmitted
		}
		if p.offset > next {
			return chunks, true // hole: bytes missing from the capture
		}
		chunks = append(chunks, p.data[next-p.offset:])
		next = end
	}
	return chunks, false
}
