package quiccap

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"slices"
	"sync"
	"syscall"
	"time"

	"github.com/quic-go/quic-go"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
)

// Limits that keep the capture cheap under load or attack.
const (
	minInitialDatagram = 1200 // RFC 9000, section 14.1: smaller client Initials are dropped
	maxFlowDatagrams   = 8
	maxCryptoBytes     = 64 << 10
)

// Packet describes one long-header packet of the client's first flight.
type Packet struct {
	// Datagram is the index of the datagram (in Capture.Datagrams) that carried the packet.
	Datagram int    `json:"datagram"`
	Type     string `json:"type"`
	// Length is the size of the whole packet in bytes.
	Length       int     `json:"length"`
	PacketNumber *uint64 `json:"pn,omitempty"`
	PNLength     int     `json:"pnLength,omitempty"`
	DCID         string  `json:"dcid"`
	SCID         string  `json:"scid"`
	TokenLength  int     `json:"tokenLength"`
	Frames       []Frame `json:"frames,omitempty"`
}

// Capture is the client's first flight of one QUIC connection: one line of network/quic.jsonl
// with kind "initial".
type Capture struct {
	Kind     string `json:"kind"`
	At       string `json:"at"`
	Instance string `json:"instance"`
	Client   string `json:"client"`
	Server   string `json:"server"`
	Version  uint32 `json:"version"`
	// DCID is the Destination Connection ID of the first Initial; the Initial keys derive from it.
	DCID string `json:"dcid"`
	// Datagrams are the UDP payloads that carried the first flight, exactly as received
	// (protected), base64. They are the raw evidence: everything else here is recomputable from
	// them.
	Datagrams []string `json:"datagrams"`
	// DatagramSizes lists the size of every datagram in Datagrams.
	DatagramSizes []int    `json:"datagramSizes"`
	Packets       []Packet `json:"packets"`
	// ClientHello is the reassembled TLS ClientHello handshake message, base64.
	ClientHello string `json:"clientHello"`
	// Complete reports that the whole ClientHello was received.
	Complete bool `json:"complete"`
	// TLSExtensions lists the ClientHello's extension types in wire order.
	TLSExtensions []uint16 `json:"tlsExtensions"`
	ALPN          []string `json:"alpn"`
	SNI           string   `json:"sni"`
	// TransportParametersExtension is the TLS extension that carried the parameters (0x39, or
	// the draft code point 0xffa5).
	TransportParametersExtension uint16               `json:"transportParametersExtension"`
	TransportParameters          []TransportParameter `json:"transportParameters"`
}

// Config configures a Capturer.
type Config struct {
	// Instance labels every record.
	Instance string
	// Sink receives the records.
	Sink probe.Sink
	// MaxFlows bounds the connections tracked before their handshake completes (default 4096).
	MaxFlows int
	// FlowTTL is how long an unclaimed flow is kept (default 30 s).
	FlowTTL time.Duration
	// Logger receives operational errors; slog.Default() when nil.
	Logger *slog.Logger
	// Now returns the current time; time.Now when nil. For tests.
	Now func() time.Time
}

// Capturer records the first flight of every QUIC connection that reaches a wrapped socket.
//
// Wrap the server's UDP socket with Wrap, set http3.Server.ConnContext to ConnContext, and wrap
// the handler with Middleware: the capture is recorded under the probe token of the first
// request on the connection that names a session, or unattributed when the connection closes
// without one.
type Capturer struct {
	cfg Config
	log *slog.Logger

	mu    sync.Mutex
	flows map[string]*flow // by client address, until the connection claims it

	stop chan struct{}
	done chan struct{}
	once sync.Once
}

type flow struct {
	mu       sync.Mutex
	keys     *initialKeys
	odcid    []byte
	capture  Capture
	chunks   []cryptoChunk
	cbytes   int
	started  time.Time
	finished bool // ClientHello complete or flow abandoned
	emitted  bool
}

type ctxKey struct{}

// New returns a Capturer.
func New(cfg Config) (*Capturer, error) {
	if cfg.Sink == nil {
		return nil, errors.New("quiccap: Config.Sink is nil")
	}
	if cfg.MaxFlows <= 0 {
		cfg.MaxFlows = 4096
	}
	if cfg.FlowTTL <= 0 {
		cfg.FlowTTL = 30 * time.Second
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	c := &Capturer{
		cfg:   cfg,
		log:   cfg.Logger,
		flows: map[string]*flow{},
		stop:  make(chan struct{}),
		done:  make(chan struct{}),
	}
	if c.log == nil {
		c.log = slog.Default()
	}
	go c.janitor()
	return c, nil
}

// Close stops the Capturer and records the flows nobody claimed, unattributed.
func (c *Capturer) Close() error {
	c.once.Do(func() {
		close(c.stop)
		<-c.done
		c.mu.Lock()
		flows := c.flows
		c.flows = map[string]*flow{}
		c.mu.Unlock()
		for _, f := range flows {
			c.emit(f, "")
		}
	})
	return nil
}

func (c *Capturer) janitor() {
	defer close(c.done)
	tick := time.NewTicker(c.cfg.FlowTTL / 3)
	defer tick.Stop()
	for {
		select {
		case <-c.stop:
			return
		case <-tick.C:
			now := c.cfg.Now()
			var expired []*flow
			c.mu.Lock()
			for addr, f := range c.flows {
				if now.Sub(f.started) >= c.cfg.FlowTTL {
					expired = append(expired, f)
					delete(c.flows, addr)
				}
			}
			c.mu.Unlock()
			for _, f := range expired {
				c.emit(f, "")
			}
		}
	}
}

// Wrap returns a PacketConn that hands every datagram to the QUIC stack unchanged and captures
// client Initial packets on the way.
func (c *Capturer) Wrap(pc net.PacketConn) net.PacketConn {
	return &capturingConn{PacketConn: pc, c: c}
}

// ConnContext binds the connection's capture to its context. Use it as
// http3.Server.ConnContext (or call it from yours).
func (c *Capturer) ConnContext(ctx context.Context, conn *quic.Conn) context.Context {
	key := conn.RemoteAddr().String()
	c.mu.Lock()
	f := c.flows[key]
	delete(c.flows, key)
	c.mu.Unlock()
	if f == nil {
		return ctx
	}
	context.AfterFunc(conn.Context(), func() { c.emit(f, "") })
	return context.WithValue(ctx, ctxKey{}, f)
}

// Middleware records the capture of the request's connection under the probe token tokenOf
// returns for the request (empty: not known yet). Each capture is recorded once.
func (c *Capturer) Middleware(tokenOf func(*http.Request) string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if f, ok := r.Context().Value(ctxKey{}).(*flow); ok {
			if token := tokenOf(r); token != "" {
				c.emit(f, token)
			}
		}
		next.ServeHTTP(w, r)
	})
}

// emit records f once.
func (c *Capturer) emit(f *flow, token string) {
	f.mu.Lock()
	if f.emitted || len(f.capture.Packets) == 0 {
		f.mu.Unlock()
		return
	}
	f.emitted = true
	rec := f.capture
	f.mu.Unlock()

	obs, err := probe.NewObservation(token, probe.SignalQUIC, probe.FileQUIC, rec)
	if err == nil {
		err = c.cfg.Sink.Observe(context.Background(), obs)
	}
	if err != nil {
		c.log.Error("quiccap: record observation", "instance", c.cfg.Instance, "err", err)
	}
}

// observe processes one received datagram. It never modifies b.
func (c *Capturer) observe(b []byte, src, local net.Addr) {
	if len(b) < minInitialDatagram || b[0]&0x80 == 0 {
		return
	}
	h, err := parseLongHeader(b)
	if err != nil || h.typ != "initial" || len(h.dcid) < 8 {
		return
	}
	key := src.String()
	c.mu.Lock()
	f := c.flows[key]
	c.mu.Unlock()
	if f != nil {
		if f.sameConnection(b, h) {
			f.add(b)
			return
		}
		// A new connection from the same address; the tracked one never completed its handshake.
		c.mu.Lock()
		if c.flows[key] == f {
			delete(c.flows, key)
		}
		c.mu.Unlock()
		c.emit(f, "")
	}
	keys, err := newInitialKeys(h.version, h.dcid)
	if err != nil {
		return
	}
	now := c.cfg.Now()
	nf := &flow{keys: keys, odcid: slices.Clone(h.dcid), started: now}
	nf.capture = Capture{
		Kind:     "initial",
		At:       probe.Timestamp(now),
		Instance: c.cfg.Instance,
		Client:   key,
		Server:   local.String(),
		Version:  h.version,
		DCID:     hex.EncodeToString(h.dcid),
	}
	c.mu.Lock()
	if len(c.flows) >= c.cfg.MaxFlows {
		c.mu.Unlock()
		return
	}
	c.flows[key] = nf
	c.mu.Unlock()
	nf.add(b)
}

// sameConnection reports whether the Initial packet at the start of b belongs to f. After the
// server's first Initial the client switches to a new Destination Connection ID but keeps the
// keys derived from the original one, so membership is decided by decryption.
func (f *flow) sameConnection(b []byte, h longHeader) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	if bytes.Equal(f.odcid, h.dcid) {
		return true
	}
	_, _, _, err := decryptInitial(slices.Clone(b[:h.end]), h, f.keys)
	return err == nil
}

// add decrypts the packets of one datagram into the flow.
func (f *flow) add(datagram []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.finished || len(f.capture.Datagrams) >= maxFlowDatagrams {
		return
	}
	idx := len(f.capture.Datagrams)
	f.capture.Datagrams = append(f.capture.Datagrams, base64.StdEncoding.EncodeToString(datagram))
	f.capture.DatagramSizes = append(f.capture.DatagramSizes, len(datagram))

	buf := slices.Clone(datagram)
	for len(buf) > 0 {
		h, err := parseLongHeader(buf)
		if err != nil {
			return // trailing padding or a short-header packet
		}
		p := Packet{
			Datagram:    idx,
			Type:        h.typ,
			Length:      h.end,
			DCID:        hex.EncodeToString(h.dcid),
			SCID:        hex.EncodeToString(h.scid),
			TokenLength: h.tokenLen,
		}
		if h.typ == "initial" {
			pn, pnLen, payload, err := decryptInitial(buf[:h.end], h, f.keys)
			if err == nil {
				p.PacketNumber, p.PNLength = &pn, pnLen
				frames, chunks, _ := parseFrames(payload)
				p.Frames = frames
				for _, ch := range chunks {
					if f.cbytes+len(ch.data) <= maxCryptoBytes {
						f.chunks = append(f.chunks, cryptoChunk{offset: ch.offset, data: slices.Clone(ch.data)})
						f.cbytes += len(ch.data)
					}
				}
			}
		}
		f.capture.Packets = append(f.capture.Packets, p)
		buf = buf[h.end:]
	}
	f.assemble()
}

// assemble rebuilds the CRYPTO stream from offset 0 and, once the ClientHello is complete,
// parses it.
func (f *flow) assemble() {
	slices.SortStableFunc(f.chunks, func(a, b cryptoChunk) int {
		switch {
		case a.offset < b.offset:
			return -1
		case a.offset > b.offset:
			return 1
		}
		return 0
	})
	var stream []byte
	for _, ch := range f.chunks {
		if ch.offset > uint64(len(stream)) {
			break
		}
		if end := ch.offset + uint64(len(ch.data)); end > uint64(len(stream)) {
			stream = append(stream, ch.data[uint64(len(stream))-ch.offset:]...)
		}
	}
	if len(stream) == 0 {
		return
	}
	need := len(stream) + 1
	if len(stream) >= 4 {
		need = 4 + (int(stream[1])<<16 | int(stream[2])<<8 | int(stream[3]))
	}
	if len(stream) > need {
		stream = stream[:need]
	}
	f.capture.ClientHello = base64.StdEncoding.EncodeToString(stream)
	if len(stream) < need {
		return
	}
	f.capture.Complete = true
	f.finished = true
	if s, err := parseClientHello(stream); err == nil {
		f.capture.TLSExtensions = s.Extensions
		f.capture.ALPN = s.ALPN
		f.capture.SNI = s.SNI
		f.capture.TransportParametersExtension = s.ParamsExt
		f.capture.TransportParameters = s.Params
	}
}

// capturingConn is the PacketConn handed to quic-go.
type capturingConn struct {
	net.PacketConn
	c *Capturer
}

func (cc *capturingConn) ReadFrom(p []byte) (int, net.Addr, error) {
	n, addr, err := cc.PacketConn.ReadFrom(p)
	if err == nil {
		cc.c.observe(p[:n], addr, cc.PacketConn.LocalAddr())
	}
	return n, addr, err
}

// SetReadBuffer, SetWriteBuffer and SyscallConn let quic-go size the socket buffers and set the
// DF bit on the underlying socket. The wrapper deliberately does not offer ReadMsgUDP, so quic-go
// reads through ReadFrom and every datagram passes the capture.
func (cc *capturingConn) SetReadBuffer(n int) error {
	if s, ok := cc.PacketConn.(interface{ SetReadBuffer(int) error }); ok {
		return s.SetReadBuffer(n)
	}
	return errors.New("quiccap: socket does not support SetReadBuffer")
}

func (cc *capturingConn) SetWriteBuffer(n int) error {
	if s, ok := cc.PacketConn.(interface{ SetWriteBuffer(int) error }); ok {
		return s.SetWriteBuffer(n)
	}
	return errors.New("quiccap: socket does not support SetWriteBuffer")
}

func (cc *capturingConn) SyscallConn() (syscall.RawConn, error) {
	if s, ok := cc.PacketConn.(interface {
		SyscallConn() (syscall.RawConn, error)
	}); ok {
		return s.SyscallConn()
	}
	return nil, errors.New("quiccap: socket does not support SyscallConn")
}
