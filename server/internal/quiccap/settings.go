package quiccap

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// The client's HTTP/3 SETTINGS are the first frame of its control stream (RFC 9114, section 6.2.1):
// which settings a client sends, in which order and with which values tells its HTTP/3 stack
// apart. quic-go reads them into a map, which loses the order and the settings that it does not
// know, so they are read here from the client's 1-RTT packets, which quic-go gets unchanged.
//
// When quic-go creates a connection, a watch starts for its client address (pinFlow). crypto/tls
// gives the connection's client application traffic secret to the key log (keyLog), keyed by the
// ClientHello's random, which the watch has from the first flight (watchHello). The watch opens the
// client's short-header packets with it, the first maxWatchDatagrams of them, and collects the
// start of each unidirectional stream of the client until one is the control stream and its first
// frame is whole. That frame is the content of the connection's store.CaptureHTTP3Settings
// capture. Nothing else of the packets is kept, and the secret and keys are forgotten with the
// watch: they would open the connection's requests.

// Limits of the watches.
const (
	// maxWatchDatagrams bounds the datagrams of a client that a watch looks at. Browsers send their
	// control stream in their first 1-RTT packet, or in the first few with a packet that was lost.
	maxWatchDatagrams = 24
	// maxWatchPending bounds the datagrams kept until the watch has its keys.
	maxWatchPending = 4
	// maxControlPrefix bounds the bytes of a stream that are read: its type and the SETTINGS frame.
	maxControlPrefix = 2048
	// maxWatchStreams bounds the client's unidirectional streams that are read: the control stream,
	// the two of QPACK and what a client greases with.
	maxWatchStreams = 8
	// maxSettings bounds the settings listed in a meta. Browsers send fewer than ten.
	maxSettings = 64
	// maxStreamID bounds the ids of the streams that are read, far above what a connection may use:
	// the server lets a client open maxUniStreams unidirectional streams, whose ids are below
	// 4*maxUniStreams, and quic-go closes a connection that opens more.
	maxStreamID = 1 << 20
)

// watchTTL is how long a watch lasts once its connection is created: its own timer ends it then.
// A variable for the tests.
var watchTTL = 10 * time.Second

// SettingsMediaType of a store.CaptureHTTP3Settings capture: the start of the client's control
// stream, its stream type and its first frame, as they came.
const SettingsMediaType = "application/octet-stream"

// H3Settings is the meta of a connection's store.CaptureHTTP3Settings capture.
type H3Settings struct {
	Instance string `json:"instance"`
	// StreamID is the id of the client's control stream, below maxStreamID: a JSON number keeps it.
	StreamID uint64 `json:"streamId"`
	// FrameType is the type of the first frame on the stream, 0x4 for SETTINGS (hex, 0x-prefixed);
	// a client that sends another one first breaks the protocol (H3_MISSING_SETTINGS), and has no
	// settings. Empty when the frame's header did not come whole, as Length.
	FrameType string `json:"frameType"`
	// Length is the length of the frame's payload as its header gives it, in decimal: up to
	// 2^62-1, more than JSON numbers keep exactly, as Value. Empty when the frame's header did
	// not come whole.
	Length string `json:"length"`
	// Settings lists the settings in wire order, GREASE and unknown ones included: the first
	// maxSettings of them. SettingsOmitted counts the others, which only a crafted frame has.
	Settings        []Setting `json:"settings"`
	SettingsOmitted int       `json:"settingsOmitted,omitempty"`
	// Complete reports that the whole frame came and parses, and that no byte of it came twice with
	// two values. When it is not, Settings has those that came whole, and the content what came.
	Complete bool `json:"complete"`
}

// Setting is one setting of a SETTINGS frame.
type Setting struct {
	// ID is the identifier in hex, 0x-prefixed.
	ID string `json:"id"`
	// Value is the value in decimal: up to 2^62-1, more than JSON numbers keep exactly.
	Value string `json:"value"`
	// Name is the registered name, when known.
	Name string `json:"name,omitempty"`
	// GREASE marks reserved identifiers of the form 0x1f*N+0x21 (RFC 9114, section 7.2.4.1).
	GREASE bool `json:"grease,omitempty"`
}

// settingNames are the registered settings that browsers send.
var settingNames = map[uint64]string{
	0x01: "SETTINGS_QPACK_MAX_TABLE_CAPACITY",
	0x06: "SETTINGS_MAX_FIELD_SECTION_SIZE",
	0x07: "SETTINGS_QPACK_BLOCKED_STREAMS",
	0x08: "SETTINGS_ENABLE_CONNECT_PROTOCOL",
	0x33: "SETTINGS_H3_DATAGRAM",
	// Draft code points that Firefox still sends.
	0x2b603742: "SETTINGS_ENABLE_WEBTRANSPORT (draft)",
	0xffd277:   "SETTINGS_H3_DATAGRAM (draft)",
}

const (
	streamTypeControl = 0x00
	frameTypeSettings = 0x04
)

// h3watch reads the client's control stream of one connection.
type h3watch struct {
	s       *Server
	key     string // the client address
	version uint32
	timer   *time.Timer // ends the watch watchTTL after it started

	mu        sync.Mutex
	random    []byte     // of the ClientHello, once it is whole
	secrets   [][]byte   // client application traffic secret, until a packet opens with it
	keys      *shortKeys // once a packet opened
	largest   int64      // the largest packet number opened
	pending   [][]byte   // datagrams that came before the secret
	looked    int        // datagrams looked at
	streams   map[uint64]*uniStream
	result    *settingsCapture // once the control stream's first frame came, or could not
	connID    string           // once the connection is recorded
	ctx       context.Context
	recorded  bool // the connection is recorded: the capture goes to connID
	abandoned bool
}

// settingsCapture is a capture ready to be stored.
type settingsCapture struct {
	content []byte
	meta    H3Settings
}

// uniStream is the start of one of the client's unidirectional streams.
type uniStream struct {
	b        []byte
	came     []byte // a bit for each byte of b
	n        int    // how many bytes of b came, up to the first that did not
	conflict bool
}

func (u *uniStream) has(i int) bool { return u.came[i/8]&(1<<(i%8)) != 0 }

func (u *uniStream) add(offset uint64, data []byte) {
	if offset >= maxControlPrefix {
		return
	}
	at := int(offset)
	for i, c := range data[:min(len(data), maxControlPrefix-at)] {
		if i += at; !u.has(i) {
			u.b[i] = c
			u.came[i/8] |= 1 << (i % 8)
		} else if u.b[i] != c {
			u.conflict = true
		}
	}
	for u.n < maxControlPrefix && u.has(u.n) {
		u.n++
	}
}

// newWatch starts the watch of a connection that quic-go has just created. Callers hold s.mu.
func (s *Server) newWatch(key string, prefix netip.Prefix, version uint32) *h3watch {
	w := &h3watch{s: s, key: key, version: version, largest: -1}
	// Its own timer, so that the keys go watchTTL after the connection came and not up to a sweep
	// later (review round 1 of #128).
	w.timer = time.AfterFunc(watchTTL, w.end)
	if old, ok := s.watches.Get(key); ok {
		s.dropWatch(key, old)
	}
	for _, evicted := range s.watches.Add(key, prefix, w) {
		s.dropWatch(evicted.key, evicted)
	}
	s.watching.Store(int64(s.watches.Len()))
	return w
}

// dropWatch forgets a watch and what it holds. Callers hold s.mu.
func (s *Server) dropWatch(key string, w *h3watch) {
	if cur, ok := s.watches.Get(key); ok && cur == w {
		s.watches.Delete(key)
		s.watching.Store(int64(s.watches.Len()))
	}
	if w.timer != nil {
		w.timer.Stop()
	}
	w.mu.Lock()
	if w.random != nil {
		if cur, ok := s.randoms[string(w.random)]; ok && cur == w {
			delete(s.randoms, string(w.random))
		}
	}
	w.forget()
	w.mu.Unlock()
}

// forget drops the secret, the keys and the packets. Callers hold w.mu.
func (w *h3watch) forget() {
	for _, secret := range w.secrets {
		clear(secret)
	}
	w.secrets, w.keys, w.pending, w.streams = nil, nil, nil, nil
	w.abandoned = true
}

// end stops a watch.
func (w *h3watch) end() {
	w.s.mu.Lock()
	defer w.s.mu.Unlock()
	w.s.dropWatch(w.key, w)
}

// hello notes the ClientHello's random, by which the key log names the connection.
func (w *h3watch) hello(clientHello []byte) {
	if len(clientHello) < 38 {
		return
	}
	random := slices.Clone(clientHello[6:38])
	w.s.mu.Lock()
	defer w.s.mu.Unlock()
	if cur, ok := w.s.watches.Get(w.key); !ok || cur != w {
		return // evicted, or ended
	}
	w.mu.Lock()
	w.random = random
	w.mu.Unlock()
	w.s.randoms[string(random)] = w // as many as there are watches: dropWatch deletes it
}

// keyLog is the tls.Config's KeyLogWriter. crypto/tls writes one line in the NSS key log format to
// it for each secret of each connection; the client application traffic secret of a watched
// connection goes to its watch, and every other line is dropped.
type keyLog struct{ s *Server }

func (l keyLog) Write(line []byte) (int, error) {
	n := len(line)
	label, rest, ok := bytes.Cut(bytes.TrimSpace(line), []byte(" "))
	if !ok || string(label) != "CLIENT_TRAFFIC_SECRET_0" {
		return n, nil
	}
	randomHex, secretHex, ok := bytes.Cut(rest, []byte(" "))
	if !ok || len(randomHex) != 64 {
		return n, nil
	}
	var random [32]byte
	if _, err := hex.Decode(random[:], randomHex); err != nil {
		return n, nil
	}
	l.s.mu.Lock()
	w, ok := l.s.randoms[string(random[:])]
	delete(l.s.randoms, string(random[:]))
	l.s.mu.Unlock()
	if !ok {
		return n, nil
	}
	secret := make([]byte, hex.DecodedLen(len(secretHex)))
	if _, err := hex.Decode(secret, secretHex); err != nil || suitesFor(secret) == nil {
		clear(secret)
		return n, nil
	}
	w.setSecret(secret)
	return n, nil
}

// setSecret hands the watch its secret, and reads the datagrams that came before it.
func (w *h3watch) setSecret(secret []byte) {
	w.mu.Lock()
	if w.abandoned || w.result != nil {
		w.mu.Unlock()
		clear(secret)
		return
	}
	w.secrets = append(w.secrets, secret)
	pending := w.pending
	w.pending = nil
	for _, d := range pending {
		w.read(d)
	}
	done := w.finish()
	w.mu.Unlock()
	done()
}

// watchDatagram feeds a datagram that came from src to its connection's watch. It never modifies b.
func (s *Server) watchDatagram(b []byte, src net.Addr) {
	if s.watching.Load() == 0 || len(b) == 0 {
		return
	}
	s.mu.Lock()
	w, ok := s.watches.Get(src.String())
	s.mu.Unlock()
	if !ok {
		return
	}
	w.mu.Lock()
	if w.abandoned || w.result != nil {
		w.mu.Unlock()
		return
	}
	// The packets before the short-header one are those of the handshake, which a datagram
	// coalesces with it (RFC 9000, section 12.2).
	at := 0
	for at < len(b) && b[at]&0x80 != 0 {
		h, err := parseLongHeader(b[at:])
		if err != nil || h.end == 0 {
			w.mu.Unlock()
			return
		}
		at += h.end
	}
	if at == len(b) {
		w.mu.Unlock()
		return
	}
	if w.looked++; w.looked > maxWatchDatagrams {
		w.result = &settingsCapture{} // nothing to store: the watch gives up
		w.mu.Unlock()
		w.end()
		return
	}
	pkt := slices.Clone(b[at:])
	if len(w.secrets) == 0 && w.keys == nil {
		if len(w.pending) < maxWatchPending {
			w.pending = append(w.pending, pkt)
		}
		w.mu.Unlock()
		return
	}
	w.read(pkt)
	done := w.finish()
	w.mu.Unlock()
	done()
}

// read opens one short-header packet and collects the stream data in it. Callers hold w.mu.
func (w *h3watch) read(pkt []byte) {
	var payload []byte
	if w.keys == nil {
		// The first packet that opens tells which cipher suite, of those of the secret's length,
		// the connection uses.
		for _, secret := range w.secrets {
			for _, suite := range suitesFor(secret) {
				k, err := newShortKeys(w.version, suite, secret)
				if err != nil {
					continue
				}
				if pn, p, err := decryptShort(slices.Clone(pkt), w.s.cidLen, w.largest, k); err == nil {
					w.keys, w.largest, payload = k, int64(pn), p
					break
				}
			}
			if w.keys != nil {
				break
			}
		}
		if w.keys == nil {
			return
		}
		for _, secret := range w.secrets {
			clear(secret)
		}
		w.secrets = nil
	} else {
		pn, p, err := decryptShort(pkt, w.s.cidLen, w.largest, w.keys)
		if err != nil {
			return
		}
		w.largest, payload = max(w.largest, int64(pn)), p
	}
	_ = eachStreamFrame(payload, func(f streamFrame) {
		// Only the client's unidirectional streams, and of those not one whose id quic-go would
		// refuse (one past maxUniStreams streams, let alone what a JSON number keeps).
		if f.id%4 != 2 || f.id >= maxStreamID {
			return
		}
		u, ok := w.streams[f.id]
		if !ok {
			if len(w.streams) >= maxWatchStreams {
				return
			}
			if w.streams == nil {
				w.streams = map[uint64]*uniStream{}
			}
			u = &uniStream{b: make([]byte, maxControlPrefix), came: make([]byte, maxControlPrefix/8)}
			w.streams[f.id] = u
		}
		if u.b != nil {
			u.add(f.offset, f.data)
		}
	})
	clear(payload)
	for id, u := range w.streams {
		if u.b == nil {
			continue
		}
		if c, done := u.control(w.s.cfg.Instance, id); done {
			if c != nil {
				w.result = c
				return
			}
			u.b, u.came = nil, nil // another stream type: what comes of it is not read
		}
	}
}

// finish returns what has to happen once the watch has a result: the capture is stored when the
// connection is recorded, and the watch ends. Callers hold w.mu, and call what it returns without.
func (w *h3watch) finish() func() {
	if w.result == nil {
		return func() {}
	}
	c, ctx, id, recorded := w.result, w.ctx, w.connID, w.recorded
	if recorded {
		// What is stored is the store's: the watch keeps no copy until its connection ends.
		w.result = &settingsCapture{}
	}
	return func() {
		w.end()
		if recorded && c.content != nil {
			// Not on the goroutine that reads the datagrams, which a slow store would hold up.
			go w.s.storeSettings(ctx, id, w.key, c)
		}
	}
}

// claim ties the watch to the connection that is recorded as id: its capture is stored for it, now
// if it is ready.
func (w *h3watch) claim(ctx context.Context, id string) {
	w.mu.Lock()
	w.ctx, w.connID, w.recorded = ctx, id, true
	done := w.finish()
	w.mu.Unlock()
	done()
}

// control reads the start of a stream. It reports whether there is no more to read of it: either
// it is not the control stream (nil), or it is and its first frame came (the capture), whole or
// not.
func (u *uniStream) control(instance string, id uint64) (*settingsCapture, bool) {
	b := u.b[:u.n]
	typ, l, err := readVarint(b)
	if err != nil {
		return nil, false
	}
	if typ != streamTypeControl {
		return nil, true
	}
	at := l
	ft, l1, err := readVarint(b[at:])
	if err != nil {
		return u.cut(instance, id, at, nil), u.conflict || u.n == maxControlPrefix
	}
	length, l2, err := readVarint(b[at+l1:])
	if err != nil {
		return u.cut(instance, id, at, nil), u.conflict || u.n == maxControlPrefix
	}
	meta := H3Settings{StreamID: id, FrameType: fmt.Sprintf("0x%x", ft), Length: strconv.FormatUint(length, 10)}
	start := at + l1 + l2
	end := uint64(start) + length
	whole := end <= uint64(u.n)
	if !whole && !u.conflict && u.n < maxControlPrefix {
		return nil, false // more is to come
	}
	payload := b[start:min(uint64(u.n), end)]
	if ft == frameTypeSettings {
		var ok bool
		meta.Settings, meta.SettingsOmitted, ok = parseSettings(payload)
		meta.Complete = whole && ok && !u.conflict && meta.SettingsOmitted == 0
	} else {
		meta.Settings, meta.Complete = []Setting{}, whole && !u.conflict
	}
	return u.cut(instance, id, start+len(payload), &meta), true
}

// cut returns the capture of the first n bytes of the stream, with meta, or with what can be told
// when the frame's header itself did not come whole.
func (u *uniStream) cut(instance string, id uint64, n int, meta *H3Settings) *settingsCapture {
	if meta == nil {
		meta = &H3Settings{StreamID: id, Settings: []Setting{}}
	}
	meta.Instance = instance
	return &settingsCapture{content: slices.Clone(u.b[:n]), meta: *meta}
}

// parseSettings reads the settings of a SETTINGS frame's payload in order. It returns the first
// maxSettings of those that came whole, how many others did, and whether that is the whole payload.
func parseSettings(p []byte) (out []Setting, omitted int, whole bool) {
	out = []Setting{}
	for len(p) > 0 {
		id, l1, err := readVarint(p)
		if err != nil {
			return out, omitted, false
		}
		value, l2, err := readVarint(p[l1:])
		if err != nil {
			return out, omitted, false
		}
		p = p[l1+l2:]
		if len(out) == maxSettings {
			omitted++
			continue
		}
		out = append(out, Setting{
			ID: fmt.Sprintf("0x%x", id), Value: strconv.FormatUint(value, 10),
			Name: settingNames[id], GREASE: id >= 0x21 && (id-0x21)%0x1f == 0,
		})
	}
	return out, omitted, true
}

// storeSettings records a connection's settings capture.
func (s *Server) storeSettings(ctx context.Context, id, remote string, c *settingsCapture) {
	metaSize := settingsMetaSize(c.meta)
	if admit := s.cfg.AdmitCapture; admit != nil && !admit(ctx, id, remote, len(c.content)+metaSize) {
		return
	}
	if keep := s.cfg.KeepLate; keep != nil && !keep(ctx, id, metaSize) {
		return
	}
	switch _, err := s.rec.AddCapture(ctx, id, store.CaptureHTTP3Settings, SettingsMediaType, c.content, c.meta); {
	case err == nil:
	case errors.Is(err, store.ErrConnFull):
		s.log.Debug("quiccap: store settings", "conn", id, "err", err)
	default:
		s.log.Error("quiccap: store settings", "conn", id, "err", err)
	}
}

// settingsMetaSize returns the length of the JSON form of m.
func settingsMetaSize(m H3Settings) int {
	b, err := json.Marshal(m)
	if err != nil {
		return math.MaxInt
	}
	return len(b)
}
