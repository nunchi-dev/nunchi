package ingest

import (
	"context"
	"net/http"
	"slices"
	"sync"
	"time"
)

// What a client's document costs to handle depends on its shape, and each limit on what a body
// holds leaves a shape that costs more. So the cost is not guessed. Once the bytes of a request
// are read, everything the server does with what its client sent, now or earlier, happens in the
// turn of the client's network (clientPrefix): one piece of work at a time, and so much time in a
// minute. And a network's requests hold so much memory at once, of bodies still being read or
// waiting for their turn. So what one network sends costs the others little, whatever it is.
//
// POST /plan takes no turn, since a page waits only 1.5 s for it. It reads a few KiB, and of its
// session only small records (needsFullRun, updateCollected).

// networks are the networks with something under way, or that had in this minute.
type networks struct {
	mu     sync.Mutex
	m      map[string]*network
	minute int64
	now    func() time.Time
	time   time.Duration // of a network's turns in a minute
	bytes  int64         // that a network's requests hold at once
	most   int           // requests of a network in a minute
	probes int           // requests of a network for probe resources in a minute
	taken  int           // probe observations of a network's sessions in a minute
	conns  int           // of a network that are open at once
	opens  int           // connections that a network opens in a minute
}

// network is what one network has under way. Its limits count in this process.
type network struct {
	busy     bool // it has a turn under way
	waiting  []*turn
	spent    time.Duration // in turns, in this minute
	requests int           // in this minute
	probes   int           // requests for probe resources in this minute
	taken    int           // probe observations of its sessions in this minute
	held     int64         // bytes
	conns    int           // open connections
	opened   int           // in this minute
}

// turn is one piece of work of a network.
type turn struct {
	all     *networks
	n       *network // nil for work of no network, which neither waits nor counts
	must    bool     // it is done whatever time its network spent
	decided chan struct{}
	err     error
	since   time.Time
	ended   bool
}

func newNetworks(r Rates) *networks {
	return &networks{m: map[string]*network{}, now: time.Now, time: r.TimePerPrefix, bytes: r.HeldPerPrefix, most: r.RequestsPerPrefix,
		probes: r.ProbeRequestsPerPrefix, taken: r.ObservationsPerPrefix, conns: r.ConnsPerPrefix, opens: r.NewConnsPerPrefix}
}

// tick starts another minute when it is time. The caller holds mu, as for get, left, over and next.
func (ns *networks) tick() {
	minute := ns.now().Unix() / 60
	if minute == ns.minute {
		return
	}
	ns.minute = minute
	for name, n := range ns.m {
		n.spent, n.requests, n.probes, n.taken, n.opened = 0, 0, 0, 0, 0
		if !n.busy && n.held == 0 && n.conns == 0 { // and so nothing of it waits
			delete(ns.m, name)
		}
	}
}

func (ns *networks) get(name string) *network {
	ns.tick()
	n := ns.m[name]
	if n == nil {
		n = &network{}
		ns.m[name] = n
	}
	return n
}

// left is how long the minute still runs.
func (ns *networks) left() time.Duration { return time.Unix((ns.minute+1)*60, 0).Sub(ns.now()) }

func (ns *networks) over(n *network) error {
	if ns.time <= 0 || n.spent < ns.time {
		return nil
	}
	return &httpError{status: http.StatusTooManyRequests, code: "rate-limited", retryAfter: ns.left(),
		detail: "what this network sent took its time for this minute; retry later"}
}

// check returns the error that a turn of a network gets now when the network has no time left.
func (ns *networks) check(name string) error {
	if name == "" {
		return nil
	}
	ns.mu.Lock()
	defer ns.mu.Unlock()
	return ns.over(ns.get(name))
}

// enter waits for a turn of a network. The error is that of a cancelled ctx, or a 429 when the
// network has no time left in this minute and the work need not be done.
func (ns *networks) enter(ctx context.Context, name string, must bool) (*turn, error) {
	t := &turn{all: ns, must: must, decided: make(chan struct{})}
	if name == "" {
		return t, nil
	}
	ns.mu.Lock()
	t.n = ns.get(name)
	t.n.waiting = append(t.n.waiting, t)
	ns.next(t.n)
	ns.mu.Unlock()
	select {
	case <-t.decided:
	case <-ctx.Done():
		if ns.abandon(t) {
			return nil, ctx.Err()
		}
	}
	if t.err != nil {
		return nil, t.err
	}
	return t, nil
}

// try takes a turn of a network unless it has one under way or no time left.
func (ns *networks) try(name string) (*turn, bool) {
	t := &turn{all: ns, decided: make(chan struct{})}
	if name == "" {
		return t, true
	}
	ns.mu.Lock()
	defer ns.mu.Unlock()
	t.n = ns.get(name)
	if t.n.busy || ns.over(t.n) != nil {
		return nil, false
	}
	t.n.busy, t.since = true, ns.now()
	return t, true
}

// next gives turns to those that wait, when none is under way.
func (ns *networks) next(n *network) {
	for len(n.waiting) > 0 && !n.busy {
		t := n.waiting[0]
		n.waiting = n.waiting[1:]
		if !t.must {
			t.err = ns.over(n)
		}
		if t.err == nil {
			n.busy, t.since = true, ns.now()
		}
		close(t.decided)
	}
}

// abandon takes away a turn that still waits, and reports whether it did.
func (ns *networks) abandon(t *turn) bool {
	ns.mu.Lock()
	defer ns.mu.Unlock()
	select {
	case <-t.decided:
		return false
	default:
	}
	t.n.waiting = slices.DeleteFunc(t.n.waiting, func(other *turn) bool { return other == t })
	return true
}

// leave ends a turn, once, and counts its time.
func (t *turn) leave() {
	if t == nil || t.n == nil {
		return
	}
	ns := t.all
	ns.mu.Lock()
	defer ns.mu.Unlock()
	if t.ended {
		return
	}
	t.ended = true
	ns.tick()
	t.n.spent += ns.now().Sub(t.since)
	t.n.busy = false
	ns.next(t.n)
}

// over reports whether the network of a turn has no time left, with what the turn took so far.
func (t *turn) over() bool {
	if t == nil || t.n == nil || t.all.time <= 0 {
		return false
	}
	t.all.mu.Lock()
	defer t.all.mu.Unlock()
	t.all.tick()
	return t.n.spent+t.all.now().Sub(t.since) >= t.all.time
}

// waits calls f, whose time does not count: it waits for work of others.
func (t *turn) waits(f func()) {
	if t == nil || t.n == nil {
		f()
		return
	}
	start := t.all.now()
	f()
	t.since = t.since.Add(t.all.now().Sub(start))
}

// ── Requests ────────────────────────────────────────────────────────────────────────────────────

// requestBytes is what a request holds besides its body, about: a goroutine, its buffers and what
// its handler reads of the session.
const requestBytes = 16 << 10

// probeRequestBytes is that of a request for a probe resource, which has no body and reads nothing
// of the session.
const probeRequestBytes = 4 << 10

// request is a request under way. The bytes that it holds count until it ends.
type request struct {
	all  *networks
	name string // of its network; "" for a replayed one, which no limit counts
	held int64
}

type (
	requestKey struct{}
	turnKey    struct{}
)

func requestOf(ctx context.Context) *request {
	r, _ := ctx.Value(requestKey{}).(*request)
	return r
}

func turnOf(ctx context.Context) *turn {
	t, _ := ctx.Value(turnKey{}).(*turn)
	return t
}

// begin counts a request of a network. The caller ends it.
func (ns *networks) begin(name string) (*request, error) {
	return ns.start(name, func(n *network) bool { n.requests++; return ns.most <= 0 || n.requests <= ns.most }, requestBytes)
}

// beginProbe is begin for a request for a probe resource. A page makes about a hundred of them,
// so they count apart, and take nothing from the requests of the API.
func (ns *networks) beginProbe(name string) (*request, error) {
	return ns.start(name, func(n *network) bool { n.probes++; return ns.probes <= 0 || n.probes <= ns.probes }, probeRequestBytes)
}

func (ns *networks) start(name string, count func(*network) bool, bytes int64) (*request, error) {
	r := &request{all: ns, name: name}
	if name == "" {
		return r, nil
	}
	ns.mu.Lock()
	within, left := count(ns.get(name)), ns.left()
	ns.mu.Unlock()
	if !within {
		return nil, &httpError{status: http.StatusTooManyRequests, code: "rate-limited", retryAfter: left,
			detail: "too many requests from this network; retry later"}
	}
	return r, r.hold(bytes)
}

// observe counts a probe observation of a network's session, and reports whether it is one of
// those that a minute takes.
func (ns *networks) observe(name string) bool {
	ns.mu.Lock()
	defer ns.mu.Unlock()
	n := ns.get(name)
	n.taken++
	return ns.taken <= 0 || n.taken <= ns.taken
}

// hold counts n more bytes that a request holds, or returns the 429 of a network whose requests
// hold too much. It is for the goroutine of the request alone, as end is.
func (r *request) hold(n int64) error {
	if r == nil || r.name == "" {
		return nil
	}
	ns := r.all
	ns.mu.Lock()
	defer ns.mu.Unlock()
	net := ns.get(r.name)
	if ns.bytes > 0 && n > 0 && net.held+n > ns.bytes {
		return &httpError{status: http.StatusTooManyRequests, code: "rate-limited", retryAfter: heldRetry,
			detail: "the requests of this network that are under way hold too much; retry later"}
	}
	net.held += n
	r.held += n
	return nil
}

// heldRetry is when a request may come again that found its network's bytes all held.
const heldRetry = 10 * time.Second

func (r *request) end() { _ = r.hold(-r.held) }

// counted calls next for a request of a network within its limits, and fail otherwise. POST /plan
// counts itself, and a preflight is none.
func (s *Service) counted(w http.ResponseWriter, r *http.Request, fail func(http.ResponseWriter, *http.Request, error), next http.Handler) {
	name := clientPrefix(r)
	if replay, err := s.replayRequest(r); err == nil && replay { // its harness is on this machine
		name = ""
	}
	req, err := s.networks.begin(name)
	if err != nil {
		fail(w, r, err)
		return
	}
	defer req.end()
	next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), requestKey{}, req)))
}

// turn waits for a turn of the network whose request ctx is of. The returned context is for what is
// done in it. No one waits for a turn with a session locked: a turn may wait for the lock.
func (s *Service) turn(ctx context.Context, must bool) (context.Context, *turn, error) {
	name := ""
	if r := requestOf(ctx); r != nil {
		name = r.name
	}
	t, err := s.networks.enter(ctx, name, must)
	if err != nil {
		return ctx, nil, err
	}
	return context.WithValue(ctx, turnKey{}, t), t, nil
}

// parse waits until JSON of a weight (Limits.parseWeight) may be parsed, and returns the function
// that ends the parsing. The wait is not of the turn of ctx.
func (s *Service) parse(ctx context.Context, weight int64) (leave func(), err error) {
	turnOf(ctx).waits(func() { leave, err = s.parsing.enter(ctx, weight) })
	return leave, err
}

// ── Connections ─────────────────────────────────────────────────────────────────────────────────

// AdmitConn reports whether the front server serves a connection from a remote address, which
// counts as open until done is called. Each takes memory, whether a request comes on it or not. It
// reads no store: every network's connections wait for it.
func (s *Service) AdmitConn(remote string) (done func(), ok bool) {
	ns, name := s.networks, prefixOf(remote)
	ns.mu.Lock()
	defer ns.mu.Unlock()
	n := ns.get(name)
	n.opened++
	if ns.conns > 0 && n.conns >= ns.conns || ns.opens > 0 && n.opened > ns.opens {
		return nil, false
	}
	n.conns++
	return func() {
		ns.mu.Lock()
		defer ns.mu.Unlock()
		n.conns--
	}, true
}

// KeepLateCapture is quiccap.Config.KeepLate: a capture that comes once its connection may be bound
// counts among what the networks of the sessions that keep their evidence keep, as keepConn counts
// those that were there when the connection was bound (review round 1 of #128). Without room it is
// not stored, and counts among those that the connection dropped. n is what its record holds beside
// the content.
func (s *Service) KeepLateCapture(ctx context.Context, connID string, n int) bool {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
	defer cancel()
	rec, ok, err := s.st.ConnRecord(ctx, connID)
	if err != nil {
		s.log.Warn("look up a connection for a late capture", "conn", connID, "err", err)
		return true
	}
	if !ok {
		return true // AddCapture tells
	}
	for _, sid := range rec.Sessions {
		network, err := s.keepsFor(ctx, sid)
		if err != nil {
			s.log.Warn("look up what a session keeps", "sid", sid, "err", err)
			continue
		}
		if network != "" && !s.reserveKept(ctx, network, captureBytes+int64(n)) {
			if err := s.st.RefuseCapture(ctx, connID); err != nil {
				s.log.Warn("count a capture that is not stored", "conn", connID, "err", err)
			}
			return false
		}
	}
	return true
}

// AdmitCapture reports whether a capture of n bytes of a connection from a remote address is
// stored, which it is while the captures of its network are within Rates.CapturedPerPrefix. One
// that is not counts among what the connection dropped.
func (s *Service) AdmitCapture(ctx context.Context, connID, remote string, n int) bool {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
	defer cancel()
	ok, err := s.st.AllowN(ctx, "captured-prefix", prefixOf(remote), int64(n), s.cfg.Rates.CapturedPerPrefix, s.cfg.Rates.StoredWindow)
	if err != nil {
		s.log.Warn("rate limit check failed", "name", "captured-prefix", "err", err)
		return true
	}
	if !ok {
		if err := s.st.RefuseCapture(ctx, connID); err != nil {
			s.log.Warn("count a capture that is not stored", "conn", connID, "err", err)
		}
	}
	return ok
}
