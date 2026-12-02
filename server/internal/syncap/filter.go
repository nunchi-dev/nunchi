package syncap

import (
	"fmt"

	"golang.org/x/net/bpf"
)

// asm assembles classic BPF with forward jumps to named labels.
type asm struct {
	ins    []bpf.Instruction
	labels map[string]int
	jumps  []jump
}

type jump struct {
	at      int
	onTrue  string // for an unconditional jump: the target
	onFalse string
}

func (a *asm) emit(i bpf.Instruction) { a.ins = append(a.ins, i) }

func (a *asm) label(name string) { a.labels[name] = len(a.ins) }

// jumpIf emits a conditional jump; an empty label falls through.
func (a *asm) jumpIf(cond bpf.JumpTest, val uint32, onTrue, onFalse string) {
	a.jumps = append(a.jumps, jump{at: len(a.ins), onTrue: onTrue, onFalse: onFalse})
	a.ins = append(a.ins, bpf.JumpIf{Cond: cond, Val: val})
}

// ja emits an unconditional jump.
func (a *asm) ja(target string) {
	a.jumps = append(a.jumps, jump{at: len(a.ins), onTrue: target})
	a.ins = append(a.ins, bpf.Jump{})
}

func (a *asm) assemble() ([]bpf.RawInstruction, error) {
	skip := func(at int, label string, limit int) (int, error) {
		if label == "" {
			return 0, nil
		}
		target, ok := a.labels[label]
		if !ok || target <= at || target-at-1 > limit {
			return 0, fmt.Errorf("syncap: bad jump to %q", label)
		}
		return target - at - 1, nil
	}
	for _, j := range a.jumps {
		switch in := a.ins[j.at].(type) {
		case bpf.JumpIf:
			t, err := skip(j.at, j.onTrue, 255)
			if err != nil {
				return nil, err
			}
			f, err := skip(j.at, j.onFalse, 255)
			if err != nil {
				return nil, err
			}
			in.SkipTrue, in.SkipFalse = uint8(t), uint8(f)
			a.ins[j.at] = in
		case bpf.Jump:
			n, err := skip(j.at, j.onTrue, 1<<16)
			if err != nil {
				return nil, err
			}
			in.Skip = uint32(n)
			a.ins[j.at] = in
		}
	}
	return bpf.Assemble(a.ins)
}

// synFilter builds the socket filter for SOCK_DGRAM packet sockets, where the program sees the
// packet from the IP header on: IPv4 or IPv6 TCP segments with SYN set and ACK clear, not IPv4
// fragments, and a destination port in ports (any port when ports is empty). Accepted packets are
// truncated to snapLen bytes.
func synFilter(ports []uint16, snapLen uint32) ([]bpf.RawInstruction, error) {
	a := &asm{labels: map[string]int{}}
	portCheck := func() {
		for _, p := range ports {
			a.jumpIf(bpf.JumpEqual, uint32(p), "accept", "")
		}
		if len(ports) == 0 {
			a.ja("accept")
		} else {
			a.ja("drop")
		}
	}
	a.emit(bpf.LoadAbsolute{Off: 0, Size: 1})
	a.emit(bpf.ALUOpConstant{Op: bpf.ALUOpAnd, Val: 0xf0})
	a.jumpIf(bpf.JumpEqual, 0x60, "ipv6", "")
	a.jumpIf(bpf.JumpEqual, 0x40, "", "drop")
	// IPv4: TCP, first fragment only, SYN without ACK, destination port.
	a.emit(bpf.LoadAbsolute{Off: 9, Size: 1})
	a.jumpIf(bpf.JumpEqual, 6, "", "drop")
	a.emit(bpf.LoadAbsolute{Off: 6, Size: 2})
	a.jumpIf(bpf.JumpBitsSet, 0x3fff, "drop", "")
	a.emit(bpf.LoadMemShift{Off: 0}) // X = IHL * 4
	a.emit(bpf.LoadIndirect{Off: 13, Size: 1})
	a.emit(bpf.ALUOpConstant{Op: bpf.ALUOpAnd, Val: FlagSYN | FlagACK})
	a.jumpIf(bpf.JumpEqual, FlagSYN, "", "drop")
	a.emit(bpf.LoadIndirect{Off: 2, Size: 2})
	portCheck()
	a.label("ipv6")
	// IPv6 without extension headers: next header TCP, TCP header at offset 40.
	a.emit(bpf.LoadAbsolute{Off: 6, Size: 1})
	a.jumpIf(bpf.JumpEqual, 6, "", "drop")
	a.emit(bpf.LoadAbsolute{Off: 53, Size: 1})
	a.emit(bpf.ALUOpConstant{Op: bpf.ALUOpAnd, Val: FlagSYN | FlagACK})
	a.jumpIf(bpf.JumpEqual, FlagSYN, "", "drop")
	a.emit(bpf.LoadAbsolute{Off: 42, Size: 2})
	portCheck()
	a.label("accept")
	a.emit(bpf.RetConstant{Val: snapLen})
	a.label("drop")
	a.emit(bpf.RetConstant{Val: 0})
	return a.assemble()
}
