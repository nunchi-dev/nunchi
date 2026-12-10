package ingest

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"sync"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
)

// A request body costs far more memory and time to parse than to send: a few KiB of gzip can hold
// millions of JSON values, and the values are what costs, far more than the bytes. So a payload is
// read once without keeping any of it (peekPayload), which counts its values and finds its session
// and nonce. It is parsed only when it holds at most Limits.MaxValues and the server issued its
// nonce to its session, and only so many values are parsed at once, which bounds the memory. How
// long that takes depends on the shape of the body, so it is measured rather than guessed: the
// gate takes one body of a network at a time, and so much time of each network in a minute.

// errBodyTooLarge reports a body that decompresses to more than its limit.
var errBodyTooLarge = errors.New("the decompressed body is too large")

// requestBody is a request body as it was sent.
type requestBody struct {
	wire []byte
	gz   bool
	max  int64 // of the decompressed bytes
}

// readWire reads a request body without decompressing it: at most wireMax bytes of a gzip body
// (Content-Encoding: gzip, or gzip magic bytes as sendBeacon cannot set headers), or inflatedMax
// bytes of any other.
func readWire(r *http.Request, wireMax, inflatedMax int64) (*requestBody, error) {
	limit := max(wireMax, inflatedMax)
	if r.ContentLength > limit {
		return nil, fail(http.StatusRequestEntityTooLarge, "too-large", "body of %d bytes exceeds %d", r.ContentLength, limit)
	}
	wire, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		return nil, fail(http.StatusBadRequest, "bad-body", "%v", err)
	}
	b := &requestBody{wire: wire, max: inflatedMax}
	b.gz = r.Header.Get("Content-Encoding") == "gzip" || bytes.HasPrefix(wire, []byte{0x1f, 0x8b})
	if b.gz {
		limit = wireMax
	} else {
		limit = inflatedMax
	}
	if int64(len(wire)) > limit {
		return nil, fail(http.StatusRequestEntityTooLarge, "too-large", "body exceeds %d bytes as it was sent", limit)
	}
	return b, nil
}

// open returns a reader of the decompressed body, which ends with errBodyTooLarge past its limit.
func (b *requestBody) open() (io.Reader, error) {
	var r io.Reader = bytes.NewReader(b.wire)
	if b.gz {
		zr, err := gzip.NewReader(r)
		if err != nil {
			return nil, err
		}
		r = zr
	}
	return &limitReader{r: r, left: b.max}, nil
}

// bytes returns the decompressed body, which holds about size bytes.
func (b *requestBody) bytes(size int64) ([]byte, error) {
	if !b.gz {
		return b.wire, nil
	}
	r, err := b.open()
	if err != nil {
		return nil, b.problem(err)
	}
	buf := bytes.NewBuffer(make([]byte, 0, size+bytes.MinRead))
	if _, err := buf.ReadFrom(r); err != nil {
		return nil, b.problem(err)
	}
	return buf.Bytes(), nil
}

// problem is the answer to a body that cannot be read.
func (b *requestBody) problem(err error) error {
	var refused *httpError
	switch {
	case errors.As(err, &refused):
		return err
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return err
	case errors.Is(err, errTooManyValues):
		return fail(http.StatusRequestEntityTooLarge, "too-large", "%v", err)
	case errors.Is(err, errBodyTooLarge):
		return fail(http.StatusRequestEntityTooLarge, "too-large", "decompressed body exceeds %d bytes", b.max)
	}
	return fail(http.StatusBadRequest, "bad-encoding", "%v", err)
}

type limitReader struct {
	r    io.Reader
	left int64
}

func (l *limitReader) Read(p []byte) (int, error) {
	if l.left < 0 {
		return 0, errBodyTooLarge
	}
	if int64(len(p)) > l.left+1 {
		p = p[:l.left+1]
	}
	n, err := l.r.Read(p)
	if l.left -= int64(n); l.left < 0 {
		return 0, errBodyTooLarge
	}
	return n, err
}

// payloadPeek is what peekPayload reads of a payload.
type payloadPeek struct {
	sid, nonce, payloadID string
	// size is the bytes of the decompressed body, and values its JSON values, counted as the "{",
	// "[" and "," outside its strings. Every value but the first follows one of these.
	size, values int64
}

// peekPayload reads the session id, the nonce and the id of a payload, the last of each that the
// body's object names, and counts the body's bytes. It keeps no more of the body than these. They are ""
// when they are not strings of a usable length. The body need not be valid JSON: what is read
// decides only whether the body is parsed, and the parsed payload is checked again.
//
// charge is called with the bytes read since its last call, every peekStep bytes and when the
// reading ends or fails. The reading ends with its error, or with errTooManyValues.
func peekPayload(r io.Reader, maxValues int64, charge func(size int64) error) (payloadPeek, error) {
	const longest = 1024 // bytes of a member name or value as it is written
	var (
		out        payloadPeek
		buf        = make([]byte, 32<<10)
		token      []byte // the string being read, at the top level
		name       string // the member whose value comes next
		depth      int
		inString   bool
		escaped    bool
		afterColon bool
		charged    int64 // bytes that charge was called with
	)
	set := func(v string) {
		switch name {
		case "sid":
			out.sid = v
		case "nonce":
			out.nonce = v
		case "payloadId":
			out.payloadID = v
		}
	}
	for {
		n, err := r.Read(buf)
		out.size += int64(n)
		for _, c := range buf[:n] {
			if inString {
				if depth == 1 && len(token) < longest {
					token = append(token, c)
				}
				switch {
				case escaped:
					escaped = false
				case c == '\\':
					escaped = true
				case c == '"':
					inString = false
					if depth != 1 {
						continue
					}
					var text string
					if len(token) >= longest || json.Unmarshal(token, &text) != nil {
						text = ""
					}
					if afterColon {
						set(text)
					} else {
						name = text
					}
				}
				continue
			}
			switch c {
			case ' ', '\t', '\r', '\n':
			case '"':
				inString, token = true, append(token[:0], c)
			case '{', '[':
				if depth == 1 && afterColon {
					set("")
				}
				depth++
				out.values++
			case '}', ']':
				depth--
			case ':':
				if depth == 1 {
					afterColon = true
				}
			case ',':
				out.values++
				if depth == 1 {
					afterColon = false
				}
			default:
				if depth == 1 && afterColon {
					set("")
				}
			}
		}
		if size := out.size - charged; size > 0 && (size >= peekStep || err != nil || out.values > maxValues) {
			if cerr := charge(size); cerr != nil {
				return payloadPeek{}, cerr
			}
			charged = out.size
		}
		switch {
		case out.values > maxValues:
			return payloadPeek{}, errTooManyValues
		case err == io.EOF:
			return out, nil
		case err != nil:
			return payloadPeek{}, err
		}
	}
}

// peekStep is how often peekPayload charges what it read.
const peekStep = 256 << 10

// errTooManyValues reports a payload of more JSON values than Limits.MaxValues.
var errTooManyValues = errors.New("the payload holds too many JSON values")

// parsedValues is how many JSON values are parsed at once, in all requests together.
const parsedValues = 4 * 400_000

// parseWeight is what parsing some JSON counts against parsedValues: its values, or, when it is
// longer than they explain, as many as the largest payload has for its bytes. The text, its
// strings and their copies take memory too.
func (l Limits) parseWeight(values, size int64) int64 {
	return max(values, size*l.MaxValues/l.MaxBody)
}

// gate admits work up to a total weight at once, in the order in which it came, and no network
// keeps it from the others: of each, at most one piece of work is inside or in the queue, and its
// others wait in a line of their own. A network also has a budget of time inside in each minute.
type gate struct {
	mu          sync.Mutex
	free, total int64
	queue       []*gateWork // waiting for room
	lines       map[string]*gateLine
	budget      time.Duration // of a network in a minute; zero for none
	minute      int64         // the one that the lines' spent time is of
	now         func() time.Time
}

// gateLine is the work of one network.
type gateLine struct {
	busy    bool // one is inside or in the queue
	waiting []*gateWork
	spent   time.Duration
}

type gateWork struct {
	line    *gateLine // nil for work of no network
	weight  int64
	decided chan struct{} // closed when it is let in, or turned away with err
	err     error
	since   time.Time // when it was let in
}

func newGate(total int64, budget time.Duration) *gate {
	return &gate{free: total, total: total, budget: budget, lines: map[string]*gateLine{}, now: time.Now}
}

// enter waits until work of a network is let in, and returns the function that ends it. Work of
// no network ("") is neither lined up nor timed. The error is that of a cancelled ctx, or a 429
// when the network has no time left in this minute. Work heavier than the whole gate takes all of
// it.
func (g *gate) enter(ctx context.Context, network string, weight int64) (leave func(), err error) {
	w := &gateWork{weight: min(max(weight, 1), g.total), decided: make(chan struct{})}
	g.mu.Lock()
	if network != "" {
		w.line = g.line(network)
	}
	g.join(w)
	g.mu.Unlock()
	select {
	case <-w.decided:
	case <-ctx.Done():
		if g.abandon(w) {
			return nil, ctx.Err()
		}
	}
	if w.err != nil {
		return nil, w.err
	}
	return sync.OnceFunc(func() { g.leave(w) }), nil
}

// check returns the error that work of a network gets now when it has no time left.
func (g *gate) check(network string) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.turn()
	return g.over(g.lines[network])
}

// turn starts another minute when it is time. The caller holds mu, as of all that follow.
func (g *gate) turn() {
	minute := g.now().Unix() / 60
	if minute == g.minute {
		return
	}
	g.minute = minute
	for network, l := range g.lines {
		if l.spent = 0; !l.busy { // and so nothing of it waits
			delete(g.lines, network)
		}
	}
}

func (g *gate) line(network string) *gateLine {
	g.turn()
	l := g.lines[network]
	if l == nil {
		l = &gateLine{}
		g.lines[network] = l
	}
	return l
}

func (g *gate) over(l *gateLine) error {
	if l == nil || g.budget <= 0 || l.spent < g.budget {
		return nil
	}
	return &httpError{status: http.StatusTooManyRequests, code: "rate-limited",
		detail:     "what this network sent took its time of parsing for this minute; retry later",
		retryAfter: time.Unix((g.minute+1)*60, 0).Sub(g.now())}
}

// join puts work into the queue, or into its network's line.
func (g *gate) join(w *gateWork) {
	switch l := w.line; {
	case l == nil:
	case l.busy:
		l.waiting = append(l.waiting, w)
		return
	case g.over(l) != nil:
		w.decide(g.over(l))
		return
	default:
		l.busy = true
	}
	g.queue = append(g.queue, w)
	g.admit()
}

func (w *gateWork) decide(err error) {
	w.err = err
	close(w.decided)
}

// admit lets in what fits, in order.
func (g *gate) admit() {
	for len(g.queue) > 0 && g.queue[0].weight <= g.free {
		w := g.queue[0]
		g.queue = g.queue[1:]
		g.free -= w.weight
		w.since = g.now()
		w.decide(nil)
	}
}

// next brings the line forward once none of its work is inside or in the queue.
func (g *gate) next(l *gateLine) {
	if l == nil {
		return
	}
	l.busy = false
	for len(l.waiting) > 0 && !l.busy {
		w := l.waiting[0]
		l.waiting = l.waiting[1:]
		g.join(w)
	}
}

func (g *gate) leave(w *gateWork) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.free += w.weight
	if w.line != nil {
		g.turn()
		w.line.spent += g.now().Sub(w.since)
	}
	g.next(w.line)
	g.admit()
}

// abandon takes away work that was not decided yet, and reports whether it did.
func (g *gate) abandon(w *gateWork) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	select {
	case <-w.decided:
		return false
	default:
	}
	same := func(other *gateWork) bool { return other == w }
	if w.line != nil && slices.ContainsFunc(w.line.waiting, same) {
		w.line.waiting = slices.DeleteFunc(w.line.waiting, same)
		return true
	}
	g.queue = slices.DeleteFunc(g.queue, same)
	g.next(w.line)
	g.admit() // those behind may fit
	return true
}

// parsePayload decompresses, checks and prepares a payload of peek.size bytes that a network sent
// ("" for a replayed one). It writes nothing.
// Of a member name that the body repeats, the last one counts, in what it returns and in what is
// stored (docs/specs/collect-payload.md).
func (s *Service) parsePayload(ctx context.Context, network string, body *requestBody, peek payloadPeek, receivedAt time.Time) (*contract.CollectPayload, *preparedPayload, error) {
	leave, err := s.parsing.enter(ctx, network, s.cfg.Limits.parseWeight(peek.values, peek.size))
	if err != nil {
		return nil, nil, err
	}
	defer leave()
	text, err := body.bytes(peek.size)
	if err != nil {
		return nil, nil, err
	}
	p, stored, err := s.decodePayload(text)
	if err != nil {
		return nil, nil, err
	}
	pp, err := s.preparePayload(ctx, p, stored, receivedAt)
	return p, pp, err
}

// payloadText is the canonical JSON of a payload as it is stored.
type payloadText struct {
	lines []byte // its signal records, one a line
	doc   []byte // the payload without the data of its inline blobs, and a line feed
	// size is what the payload limits count (store.Segment.Bytes): the larger of the body's
	// decompressed size and the size of its canonical form, which is what ingest stores
	// (docs/specs/collect-payload.md, "Limits"). A number spelled 1e20 counts its 21 digits.
	size int64
}

// decodePayload checks the text of a payload against the limits and the schema, and decodes it.
func (s *Service) decodePayload(text []byte) (*contract.CollectPayload, *payloadText, error) {
	invalid := func(format string, args ...any) error {
		return fail(http.StatusBadRequest, "invalid-payload", format, args...)
	}
	if err := canonjson.CheckDepth(text, MaxPayloadDepth); err != nil {
		return nil, nil, invalid("the payload is not I-JSON: %v", err)
	}
	value, err := decodeRounded(text)
	if err != nil {
		return nil, nil, invalid("%v", err)
	}
	doc, _ := value.(map[string]any)
	if err := s.checkPayloadLimits(doc); err != nil {
		return nil, nil, err
	}
	if err := checkLengths(doc); err != nil {
		return nil, nil, invalid("%v", err)
	}
	if err := s.v.ValidateValue(SchemaCollectPayload, value); err != nil {
		return nil, nil, invalid("%v", err)
	}
	p, stored, err := canonicalPayload(doc)
	if err != nil {
		return nil, nil, invalid("%v", err)
	}
	stored.size = max(stored.size, int64(len(text)))
	return p, stored, nil
}

// canonicalPayload writes a decoded payload in canonical form, each part of it once, and decodes
// the typed payload from that: of a member name that the body repeated only the last is left,
// where encoding/json would mix the repeated arrays and objects of the body.
func canonicalPayload(doc map[string]any) (*contract.CollectPayload, *payloadText, error) {
	doc = maps.Clone(doc)
	stored := &payloadText{}
	var lines bytes.Buffer
	signals := slices.Clone(list(doc, "signals"))
	for i, sig := range signals {
		text, err := canonjson.Marshal(sig)
		if err != nil {
			return nil, nil, err
		}
		signals[i] = canonjson.Text(text)
		lines.Write(text)
		lines.WriteByte('\n')
	}
	stored.lines, doc["signals"] = lines.Bytes(), signals
	blobs := slices.Clone(list(doc, "blobs"))
	data := make([]string, len(blobs)) // of the inline ones, which the stored document leaves out
	for i, v := range blobs {
		blob, _ := v.(map[string]any)
		text, isText := str(blob, "data")
		if blob["encoding"] != "base64" || !isText {
			continue
		}
		canon, err := canonjson.Marshal(text)
		if err != nil {
			return nil, nil, err
		}
		// A blob object has other members, so its data adds one comma.
		stored.size += int64(len(`,"data":`) + len(canon))
		blob = maps.Clone(blob)
		delete(blob, "data")
		blobs[i], data[i] = blob, text
	}
	if doc["blobs"] != nil {
		doc["blobs"] = blobs
	}
	var err error
	if stored.doc, err = canonjson.Line(doc); err != nil {
		return nil, nil, err
	}
	stored.size += int64(len(stored.doc) - 1)
	p := &contract.CollectPayload{}
	if err := json.Unmarshal(stored.doc, p); err != nil {
		return nil, nil, err
	}
	for i, text := range data {
		if text != "" {
			p.Blobs[i].Data = text
		}
	}
	return p, stored, nil
}

// checkLengths refuses a payload with an array that is longer than its schema allows and that
// checkPayloadLimits does not know. The schema library goes on into an array that is too long, and
// keeps an error for each of its elements.
func checkLengths(doc map[string]any) error {
	grants := list(doc, "grantedPermissions")
	if n := len(grants); n > 64 {
		return fmt.Errorf("grantedPermissions has %d elements, more than 64", n)
	}
	for i, v := range grants { // the schema library compares each with each, deeply
		if _, ok := v.(string); !ok {
			return fmt.Errorf("grantedPermissions[%d] is not a string", i)
		}
	}
	for i, v := range list(doc, "signals") {
		sig, _ := v.(map[string]any)
		if n := len(list(sig, "blobRefs")); n > 32 {
			return fmt.Errorf("signals[%d].blobRefs has %d elements, more than 32", i, n)
		}
	}
	return nil
}
