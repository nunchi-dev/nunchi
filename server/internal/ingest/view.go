package ingest

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"runtime/debug"
	"slices"
	"strings"
	"sync"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/ingest/ipintel"
	"github.com/nunchi-dev/nunchi/server/internal/netfp"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// A visitor polls the report many times, and everything in it comes from one sealed manifest and
// one analysis. So the server reads those once, under the gate that bounds what is parsed at once
// (Service.parsing), into a small view, and keeps the views of the latest sessions (viewCache).

// maxViewBytes bounds the views that are kept, in bytes of JSON.
const maxViewBytes = 64 * mib

// maxShownRaw is the largest raw value of a client record that the report reads. What the SDK
// sends for a signal that the report shows is a tenth of it.
const maxShownRaw = 256 << 10

// ── Reading only what is shown ──────────────────────────────────────────────────────────────────

// shape says which parts of a JSON value the report reads. Nothing else of the value is decoded.
// The zero shape reads a string, a number, a boolean or null.
type shape struct {
	fields map[string]*shape // the members to read
	every  *shape            // all members, when fields is nil
	each   *shape            // the elements of an array
}

var leaf = &shape{}

func members(names ...string) *shape {
	sh := &shape{fields: map[string]*shape{}}
	for _, name := range names {
		sh.fields[name] = leaf
	}
	return sh
}

// with returns sh reading one member more.
func (sh *shape) with(name string, member *shape) *shape {
	sh.fields[name] = member
	return sh
}

func member(name string, sh *shape) *shape { return members().with(name, sh) }
func every(sh *shape) *shape               { return &shape{every: sh} }
func each(sh *shape) *shape                { return &shape{each: sh} }

// read decodes the parts of raw that sh names; any other array or object is null.
func (sh *shape) read(raw json.RawMessage) any {
	switch raw = bytes.TrimSpace(raw); {
	case len(raw) == 0:
		return nil
	case raw[0] == '{':
		var all map[string]json.RawMessage
		if sh.fields == nil && sh.every == nil || json.Unmarshal(raw, &all) != nil {
			return nil
		}
		out := object{}
		if sh.fields == nil {
			for name, v := range all {
				out[name] = sh.every.read(v)
			}
			return out
		}
		for name, member := range sh.fields {
			if v, ok := all[name]; ok {
				out[name] = member.read(v)
			}
		}
		return out
	case raw[0] == '[':
		var all []json.RawMessage
		if sh.each == nil || json.Unmarshal(raw, &all) != nil {
			return nil
		}
		out := make([]any, len(all))
		for i, v := range all {
			out[i] = sh.each.read(v)
		}
		return out
	}
	var v any
	if json.Unmarshal(raw, &v) != nil {
		return nil
	}
	return v
}

// shownClient are the client records that the report reads, and what it reads of each.
var shownClient = map[string]*shape{
	"env.navigator":            members("userAgent").with("languages", each(leaf)),
	"env.uach":                 members("platform").with("brands", each(members("brand", "version"))),
	"env.intl":                 members("timeZone"),
	"env.screen":               members("width", "height", "availWidth", "availHeight", "devicePixelRatio"),
	"env.hardware":             members("hardwareConcurrency", "deviceMemory"),
	"render.fonts":             member("probeSets", member("fpjs-52", member("baseline", every(each(leaf))).with("fonts", every(each(each(leaf)))))),
	"render.webgl-params":      members("unmaskedVendor", "vendor", "unmaskedRenderer", "renderer"),
	"render.webgpu":            member("adapters", each(member("info", members("vendor", "architecture")))),
	"render.canvas2d":          member("variants", each(members("pngSha256"))).with("variantHashes", each(leaf)),
	"audio.offline.compressor": members("sumAbs", "pcmSha256"),
	"css.system-colors":        member("light", every(leaf)),
	"media.ice":                member("candidates", each(members("address", "type"))),
}

// shownServer are the server records that the report reads, and what it reads of each.
var shownServer = map[string]*shape{
	ipintel.Signal: members("ip", "ipVersion", "prefix", "asn", "asOrg", "asnType", "country", "tor", "vpn", "hosting"),
	"net.tls.clienthello": members("handshakeVersion").with("cipherSuites", each(leaf)).with("extensions", each(leaf)).
		with("keyShareGroups", each(leaf)).with("supportedVersions", each(leaf)).with("alpn", each(leaf)),
	"net.tcp.syn": members("ttl", "mss", "window"),
	"net.dns.resolver": member("resolverNetworks", each(members("network", "asn", "asOrg", "country"))).
		with("observations", each(members("type", "resolver", "seq").
			with("edns", member("options", each(member("ecs", members("address", "sourcePrefix"))))))),
	"media.ice": member("observations", each(members("client"))),
}

// clientRecord is what the report reads of a client record.
type clientRecord struct {
	// OK is whether the record has a value to show: the collector delivered one, and it is not
	// TooLarge.
	OK               bool
	TooLarge         bool
	Err              *contract.SignalError
	StableAcrossRuns *bool
	raw              object
}

// networkKey is the context key of the network that a request came from, as clientPrefix names it.
type networkKey struct{}

// networkOf returns the network whose request ctx is of.
func networkOf(ctx context.Context) string {
	network, _ := ctx.Value(networkKey{}).(string)
	return network
}

// readClient reads client/signals.jsonl: the shown record of each shown signal, which is the last
// one of the window, or else of the context that came first (evidence-merge-v1). some is whether
// there is a record at all.
func readClient(ctx context.Context, data []byte) (client map[string]*clientRecord, some bool, err error) {
	type line struct {
		ID               string                `json:"id"`
		Ctx              string                `json:"ctx"`
		OK               bool                  `json:"ok"`
		Err              *contract.SignalError `json:"err"`
		StableAcrossRuns *bool                 `json:"stableAcrossRuns"`
		Raw              json.RawMessage       `json:"raw"`
	}
	latest := map[string]line{}
	for text := range bytes.Lines(data) {
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
		var l line
		if json.Unmarshal(text, &l) != nil {
			continue
		}
		some = true
		if shownClient[l.ID] == nil {
			continue
		}
		if before, ok := latest[l.ID]; !ok || l.Ctx == "window" || l.Ctx == before.Ctx {
			latest[l.ID] = l
		}
	}
	client = map[string]*clientRecord{}
	for id, l := range latest {
		r := &clientRecord{OK: l.OK, Err: l.Err, StableAcrossRuns: l.StableAcrossRuns, TooLarge: len(l.Raw) > maxShownRaw}
		if r.TooLarge {
			r.OK = false
		} else {
			r.raw, _ = shownClient[id].read(l.Raw).(object)
		}
		client[id] = r
	}
	return client, some, nil
}

// ── Views ───────────────────────────────────────────────────────────────────────────────────────

// bundleView is what the report and re-visit tests show of a sealed manifest.
type bundleView struct {
	consentLevel, registryVersion, merkleRoot string
	files                                     int
	network                                   json.RawMessage // nil without a server record
	browser                                   map[string]json.RawMessage
	canvas                                    object // browser.canvas, whose noise the analysis says
	networkAdapters                           []json.RawMessage
	ip, prefix, userAgent, os                 string
}

func (v *bundleView) size() int64 {
	n := len(v.network) + len(v.ip) + len(v.prefix) + len(v.userAgent) + len(v.os)
	for _, part := range v.browser {
		n += len(part)
	}
	for _, part := range v.networkAdapters {
		n += len(part)
	}
	return int64(n)
}

// bundleView returns the view of a session's latest bundle, nil without one.
func (s *Service) bundleView(ctx context.Context, sid string) (*bundleView, error) {
	digest, ok, err := s.st.BundleOf(ctx, sid)
	if err != nil || !ok {
		return nil, err
	}
	return cachedView(ctx, s, "bundle", sid, digest, func(ctx context.Context) (*bundleView, error) {
		m, err := s.manifestAt(ctx, digest)
		if err != nil {
			return nil, err
		}
		var size int64 // of what evidence reads
		for _, f := range m.Files {
			if f.Path == "client/signals.jsonl" || f.Path == "network/signals.jsonl" || strings.HasPrefix(f.Path, "client/payloads/") {
				size += f.Bytes
			}
		}
		leave, err := s.parsing.enter(ctx, networkOf(ctx), s.cfg.Limits.parseWeight(0, size))
		if err != nil {
			return nil, err
		}
		defer leave()
		ev, err := s.evidence(ctx, m)
		if err != nil {
			return nil, err
		}
		return s.viewOf(ev)
	})
}

func (s *Service) viewOf(ev *evidenceView) (*bundleView, error) {
	m := ev.manifest
	v := &bundleView{consentLevel: m.ConsentLevel, registryVersion: m.RegistryVersion, merkleRoot: m.MerkleRoot, files: len(m.Files)}
	var errs []error
	encode := func(value any) json.RawMessage {
		data, err := json.Marshal(value)
		errs = append(errs, err)
		return data
	}
	if len(ev.records) > 0 {
		v.network = encode(s.networkLayer(ev))
	}
	if ev.hasClient {
		v.browser = map[string]json.RawMessage{}
		for name, part := range browserLayer(ev) {
			v.browser[name] = encode(part)
		}
		v.canvas = canvasValue(ev)
	}
	for _, entry := range networkAdapters(ev) {
		v.networkAdapters = append(v.networkAdapters, encode(entry))
	}
	ip := ev.records[ipintel.Signal]
	v.ip, _ = str(ip, "ip")
	v.prefix, _ = str(ip, "prefix")
	if nav, rec, has := ev.clientRaw("env.navigator"); has && rec.OK {
		v.userAgent, _ = str(nav, "userAgent")
		uach, _, _ := ev.clientRaw("env.uach")
		platform, _ := str(uach, "platform")
		v.os = osFamily(platform, v.userAgent)
	}
	return v, errors.Join(errs...)
}

// browserReport returns the report's browser layer, with the canvas noise that the analysis found.
func (v *bundleView) browserReport(analysis *analysisView) object {
	out := object{}
	for name, part := range v.browser {
		out[name] = part
	}
	if value := sub(v.canvas, "value"); analysis != nil && analysis.noise != "" && value != nil {
		value = object{"hash": value["hash"], "variants": value["variants"], "noise": analysis.noise}
		out["canvas"] = object{"status": v.canvas["status"], "value": value, "signals": v.canvas["signals"]}
	}
	return out
}

// analysisView is what the report and re-visit tests show of the analysis worker's documents of a
// session: of the current analysis, or of the one retired when new evidence arrived, until the
// next.
type analysisView struct {
	layers         map[string]store.LayerPrint // nil without fingerprints
	signals        map[string]store.SignalPrint
	noise          string // of the canvas, "" when the analysis says none of the known ones
	verdicts       json.RawMessage
	verdictsAlgo   string
	uniqueness     json.RawMessage
	client, models []json.RawMessage // entries of adapters[], the models by fidelity
}

func (v *analysisView) size() int64 {
	n := len(v.verdicts) + len(v.uniqueness)
	for _, part := range append(slices.Clone(v.client), v.models...) {
		n += len(part)
	}
	for _, sig := range v.signals {
		n += len(sig.Hash) + len(sig.Norm) + 64
	}
	for _, l := range v.layers {
		n += 128
		for _, m := range l.Missing {
			n += len(m)
		}
	}
	return int64(n)
}

// analysisFor returns the view of a session's analysis, nil without one.
func (s *Service) analysisFor(ctx context.Context, sid string) (*analysisView, error) {
	a, ok, err := s.st.Analysis(ctx, sid)
	if err == nil && !ok {
		a, ok, err = s.st.PreviousAnalysis(ctx, sid)
	}
	if err != nil || !ok {
		return nil, err
	}
	key, total := a.Uniqueness, int64(0)
	for _, f := range a.Files {
		key += " " + f.SHA256
		total += f.Bytes
	}
	return cachedView(ctx, s, "analysis", sid, key, func(ctx context.Context) (*analysisView, error) {
		leave, err := s.parsing.enter(ctx, networkOf(ctx), s.cfg.Limits.parseWeight(0, total))
		if err != nil {
			return nil, err
		}
		defer leave()
		return s.readAnalysis(ctx, a)
	})
}

func (s *Service) readAnalysis(ctx context.Context, a store.Analysis) (*analysisView, error) {
	view := &analysisView{}
	// load decodes the members of a document that into has. The worker's documents are canonical
	// JSON, checked at their upload; a member of another type than the report reads is left out.
	load := func(digest string, into any) error {
		data, err := s.st.Blobs().Get(ctx, digest)
		if err != nil {
			return err
		}
		var mismatch *json.UnmarshalTypeError
		if err := json.Unmarshal(data, into); err != nil && !errors.As(err, &mismatch) {
			return err
		}
		return nil
	}
	for _, f := range a.Files {
		var err error
		switch f.Path {
		case DerivedFingerprintsPath:
			err = view.readFingerprints(func(into any) error { return load(f.SHA256, into) })
		case DerivedAnomaliesPath:
			var doc struct {
				Verdicts   json.RawMessage `json:"verdicts"`
				Algorithms struct {
					Verdicts string `json:"verdicts"`
				} `json:"algorithms"`
			}
			if err = load(f.SHA256, &doc); bytes.HasPrefix(doc.Verdicts, []byte("{")) {
				view.verdicts, view.verdictsAlgo = doc.Verdicts, cmp.Or(doc.Algorithms.Verdicts, "verdicts-v1")
			}
		case DerivedAdaptersPath:
			var doc struct {
				Adapters []json.RawMessage `json:"adapters"`
			}
			err = load(f.SHA256, &doc)
			view.readAdapters(doc.Adapters)
		}
		if err != nil {
			return nil, err
		}
	}
	if a.Uniqueness != "" {
		var doc json.RawMessage
		if err := load(a.Uniqueness, &doc); err != nil {
			return nil, err
		}
		if string(doc) != "null" {
			view.uniqueness = doc
		}
	}
	return view, nil
}

func (v *analysisView) readFingerprints(load func(any) error) error {
	var doc struct {
		Layers map[string]struct {
			Algo    string            `json:"algo"`
			Missing []json.RawMessage `json:"missing"`
			Value   *string           `json:"value"`
		} `json:"layers"`
		Signals map[string]struct {
			Window struct {
				OK   *bool   `json:"ok"`
				Hash *string `json:"hash"`
				Norm string  `json:"norm"`
				V    float64 `json:"v"`
			} `json:"window"`
		} `json:"signals"`
		Derived map[string]struct {
			NoiseVerdict struct {
				Value string `json:"value"`
			} `json:"noiseVerdict"`
		} `json:"derived"`
	}
	if err := load(&doc); err != nil {
		return err
	}
	if doc.Layers != nil {
		v.layers = map[string]store.LayerPrint{}
	}
	for _, name := range layerNames {
		l, ok := doc.Layers[name]
		if !ok {
			continue
		}
		print := store.LayerPrint{Algo: l.Algo, Value: l.Value, Missing: []string{}}
		for _, m := range l.Missing {
			var text string
			if json.Unmarshal(m, &text) != nil {
				text = string(m)
			}
			print.Missing = append(print.Missing, text)
		}
		slices.Sort(print.Missing)
		v.layers[name] = print
	}
	v.signals = map[string]store.SignalPrint{}
	for id, sig := range doc.Signals {
		if w := sig.Window; w.Hash != nil && (w.OK == nil || *w.OK) {
			v.signals[id] = store.SignalPrint{Hash: *w.Hash, Norm: w.Norm, V: int(w.V)}
		}
	}
	if n := doc.Derived["render.canvas2d"].NoiseVerdict.Value; slices.Contains([]string{"none", "per-call", "per-site", "unknown"}, n) {
		v.noise = n
	}
	return nil
}

// maxAdapters bounds the report's adapters[].
const maxAdapters = 64

// readAdapters keeps the client entries and the models, B before C.
func (v *analysisView) readAdapters(entries []json.RawMessage) {
	type model struct {
		fidelity string
		entry    json.RawMessage
	}
	var models []model
	for _, entry := range entries {
		var kind struct {
			Layer    string `json:"layer"`
			Fidelity string `json:"fidelity"`
		}
		_ = json.Unmarshal(entry, &kind)
		switch {
		case kind.Layer == "client" && len(v.client) < maxAdapters:
			v.client = append(v.client, entry)
		case kind.Layer == "model":
			models = append(models, model{kind.Fidelity, entry})
		}
	}
	slices.SortStableFunc(models, func(a, b model) int { return cmp.Compare(a.fidelity, b.fidelity) })
	for _, m := range models[:min(len(models), maxAdapters)] {
		v.models = append(v.models, m.entry)
	}
}

// adaptersReport orders the client entries, W3's network entries and the models.
func adaptersReport(v *bundleView, analysis *analysisView) []json.RawMessage {
	out := slices.Concat(analysis.client, v.networkAdapters, analysis.models)
	return out[:min(len(out), maxAdapters)]
}

// ── Cache ───────────────────────────────────────────────────────────────────────────────────────

type sized interface{ size() int64 }

// cachedView returns the view of one kind that a session has of some content, named by key. It is
// built once for all who ask for it meanwhile, and no further when none of them waits any more.
func cachedView[V interface {
	comparable
	sized
}](ctx context.Context, s *Service, kind, sid, key string, build func(context.Context) (V, error)) (V, error) {
	var none V
	got, err := s.views.load(ctx, sid, kind, key, func(ctx context.Context) (sized, error) {
		v, err := build(ctx)
		if err != nil || v == none {
			return nil, err
		}
		return v, nil
	})
	// A session that was deleted while its view was built leaves none behind.
	if err == nil {
		var exists bool
		if exists, err = s.sessionExists(ctx, sid); err == nil && !exists {
			s.views.drop(sid)
		}
	}
	v, _ := got.(V)
	return v, err
}

// viewCache holds one view of each kind for the sessions that were looked at last, within max
// bytes together.
type viewCache struct {
	mu      sync.Mutex
	max     int64
	used    int64
	views   map[string]map[string]*viewEntry // by session and kind
	oldest  []*viewEntry                     // in the order they were built; the gone ones too
	flights map[string]*viewFlight
}

type viewEntry struct {
	sid, kind, key string
	view           sized
	size           int64
	gone           bool
}

type viewFlight struct {
	waiting int // how many wait for it
	cancel  context.CancelFunc
	done    chan struct{}
	view    sized
	err     error
}

// viewOverhead is what a view takes besides its JSON, about.
const viewOverhead = 1 << 10

func (c *viewCache) load(ctx context.Context, sid, kind, key string, build func(context.Context) (sized, error)) (sized, error) {
	id := sid + "\x00" + kind + "\x00" + key
	c.mu.Lock()
	if e := c.views[sid][kind]; e != nil && e.key == key {
		view := e.view
		c.mu.Unlock()
		return view, nil
	}
	f := c.flights[id]
	if f == nil {
		f = &viewFlight{done: make(chan struct{})}
		var building context.Context
		building, f.cancel = context.WithCancel(context.WithoutCancel(ctx))
		if c.flights == nil {
			c.flights = map[string]*viewFlight{}
		}
		c.flights[id] = f
		go func() {
			defer f.cancel()
			view, err := buildView(building, build)
			c.mu.Lock()
			defer c.mu.Unlock()
			if f.view, f.err = view, err; err == nil && view != nil {
				c.put(&viewEntry{sid: sid, kind: kind, key: key, view: view, size: view.size() + viewOverhead})
			}
			c.land(id, f)
			close(f.done)
		}()
	}
	f.waiting++
	c.mu.Unlock()
	select {
	case <-f.done:
		return f.view, f.err
	case <-ctx.Done():
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if f.waiting--; f.waiting == 0 {
		f.cancel()
		c.land(id, f) // whoever asks for the view now starts again
	}
	return nil, ctx.Err()
}

// land ends a flight. The caller holds mu.
func (c *viewCache) land(id string, f *viewFlight) {
	if c.flights[id] == f {
		delete(c.flights, id)
	}
}

// buildView calls build, and turns a panic into an error, as net/http does for a handler.
func buildView(ctx context.Context, build func(context.Context) (sized, error)) (view sized, err error) {
	defer func() {
		if p := recover(); p != nil {
			view, err = nil, fmt.Errorf("ingest: build a view: panic: %v\n%s", p, debug.Stack())
		}
	}()
	return build(ctx)
}

// put adds a view in place of the session's last one of its kind. The caller holds mu.
func (c *viewCache) put(e *viewEntry) {
	c.remove(c.views[e.sid][e.kind])
	if e.size > c.max {
		return
	}
	for c.used+e.size > c.max {
		c.remove(c.oldest[0])
		c.oldest = c.oldest[1:]
	}
	if c.views == nil {
		c.views = map[string]map[string]*viewEntry{}
	}
	if c.views[e.sid] == nil {
		c.views[e.sid] = map[string]*viewEntry{}
	}
	c.views[e.sid][e.kind] = e
	c.used += e.size
	if c.oldest = append(c.oldest, e); len(c.oldest) > 64 && len(c.oldest) > 4*len(c.views) {
		c.oldest = slices.DeleteFunc(c.oldest, func(e *viewEntry) bool { return e.gone })
	}
}

func (c *viewCache) remove(e *viewEntry) {
	if e == nil || e.gone {
		return
	}
	e.gone, e.view = true, nil
	c.used -= e.size
	if delete(c.views[e.sid], e.kind); len(c.views[e.sid]) == 0 {
		delete(c.views, e.sid)
	}
}

// drop forgets the views of a session.
func (c *viewCache) drop(sid string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, e := range c.views[sid] {
		c.remove(e)
	}
}

// networkAdapters lists the network entries of adapters[] from derived/network.json, so the capture
// server stays their only producer.
func networkAdapters(ev *evidenceView) []any {
	var out []any
	for _, id := range networkAdapterOrder {
		a, found := netfp.Lookup(id)
		if !found || !a.Enabled {
			continue
		}
		target := networkAdapterTargets[id]
		var license any
		if l, ok := spdx[a.SpecLicense]; ok {
			license = l
		}
		entry := object{
			"id": a.Algo, "fidelity": "A", "layer": "network", "components": object{}, "notes": []string{},
			"target": object{"service": target[0], "version": a.Algo, "license": license, "source": target[1]},
			"value":  nil, "missing": []any{},
		}
		if v := ev.derived[id]; v != "" {
			entry["value"] = v
		} else {
			entry["missing"] = []any{object{"signal": a.Requires[0], "reason": "unavailable", "detail": "not-collected"}}
		}
		out = append(out, entry)
	}
	return out
}
