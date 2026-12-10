package ingest

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net"
	"net/netip"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/ingest/ipintel"
	"github.com/nunchi-dev/nunchi/server/internal/netfp"
	"github.com/nunchi-dev/nunchi/server/internal/store"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap"
)

// The visitor report (docs/specs/visitor-report.md, schemas/visitor-report.schema.json of #43) is
// assembled from the session's sealed evidence bundle, so it never shows what the evidence does not
// hold: the network layer from W3's server records and W4's probe observations, the browser layer
// from the client records, and the analysis layers from the documents the analysis worker uploaded.

// Attribution is a credit an IP data source requires (DB-IP Lite: CC BY 4.0).
type Attribution struct {
	Text    string `json:"text"`
	URL     string `json:"url,omitempty"`
	License string `json:"license,omitempty"`
}

// IPLookup answers what the IP intelligence sources say about an address (ipintel.Resolver).
type IPLookup interface {
	Lookup(addr netip.Addr) (ipintel.Result, error)
}

type object = map[string]any

func okValue(value any, signals ...string) object {
	return object{"status": "ok", "value": value, "signals": signals}
}

func missingValue(reason, detail string, signals ...string) object {
	m := object{"status": "missing", "reason": reason, "signals": signals}
	if detail != "" {
		if len(detail) > 500 {
			detail = detail[:500]
		}
		m["detail"] = detail
	}
	return m
}

// evidenceView is what the report reads from a sealed bundle.
type evidenceView struct {
	manifest *contract.BundleManifest
	records  map[string]object                  // network/signals.jsonl: id → raw
	derived  map[string]string                  // derived/network.json values
	client   map[string][]contract.SignalResult // client/signals.jsonl: id → records, last first per ctx
	skipped  map[string]string                  // signal → skip reason of the latest segment that skipped it
	dropped  map[string]int64                   // network/dropped.json: kind → observations refused past a budget
}

func (s *Service) readFile(ctx context.Context, m *contract.BundleManifest, path string) ([]byte, bool, error) {
	f, ok := fileEntry(m, path)
	if !ok {
		return nil, false, nil
	}
	data, err := s.st.Blobs().Get(ctx, f.SHA256)
	return data, err == nil, err
}

// evidence loads the parts of a session's latest bundle that the report needs; nil without one.
func (s *Service) evidence(ctx context.Context, sid string) (*evidenceView, error) {
	digest, ok, err := s.st.BundleOf(ctx, sid)
	if err != nil || !ok {
		return nil, err
	}
	if ev, ok := s.evidenceCache.get(digest); ok { // report polls read one sealed manifest many times
		return ev, nil
	}
	m, err := s.manifestAt(ctx, digest)
	if err != nil {
		return nil, err
	}
	ev := &evidenceView{manifest: m, records: map[string]object{}, derived: map[string]string{},
		client: map[string][]contract.SignalResult{}, skipped: map[string]string{}}
	if data, ok, err := s.readFile(ctx, m, "network/signals.jsonl"); err != nil {
		return nil, err
	} else if ok {
		for _, line := range bytes.Split(bytes.TrimSpace(data), []byte("\n")) {
			var r ServerRecord
			if json.Unmarshal(line, &r) == nil {
				ev.records[r.ID] = r.Raw
			}
		}
	}
	if data, ok, err := s.readFile(ctx, m, NetworkDerivedPath); err != nil {
		return nil, err
	} else if ok {
		var doc struct {
			Values map[string]string `json:"values"`
		}
		if json.Unmarshal(data, &doc) == nil && doc.Values != nil {
			ev.derived = doc.Values
		}
	}
	if data, ok, err := s.readFile(ctx, m, DroppedPath); err != nil {
		return nil, err
	} else if ok {
		var doc struct {
			Observations map[string]int64 `json:"observations"`
		}
		if json.Unmarshal(data, &doc) == nil {
			ev.dropped = doc.Observations
		}
	}
	if data, ok, err := s.readFile(ctx, m, "client/signals.jsonl"); err != nil {
		return nil, err
	} else if ok {
		// Records in segment order; the last record per (id, ctx) wins (evidence-merge-v1).
		latest := map[string]contract.SignalResult{}
		var order []string
		for _, line := range bytes.Split(bytes.TrimSpace(data), []byte("\n")) {
			var r contract.SignalResult
			if json.Unmarshal(line, &r) != nil {
				continue
			}
			key := r.ID + "\x00" + r.Ctx
			if _, seen := latest[key]; !seen {
				order = append(order, key)
			}
			latest[key] = r
		}
		for _, key := range order {
			r := latest[key]
			ev.client[r.ID] = append(ev.client[r.ID], r)
		}
	}
	for _, seg := range m.Segments {
		data, ok, err := s.readFile(ctx, m, "client/payloads/"+seg.PayloadID+".json")
		if err != nil {
			return nil, err
		}
		if !ok {
			continue
		}
		var env struct {
			Skipped []contract.Skipped `json:"skipped"`
		}
		if json.Unmarshal(data, &env) == nil {
			for _, sk := range env.Skipped {
				if !inWindow(sk) {
					continue
				}
				ev.skipped[sk.ID] = sk.Reason
			}
		}
	}
	s.evidenceCache.put(digest, ev) // read-only from here on
	return ev, nil
}

// clientRaw returns a signal's raw value, preferring the window context, and whether a record
// exists; a failed record gives its error.
func (ev *evidenceView) clientRaw(id string) (object, *contract.SignalResult, bool) {
	recs := ev.client[id]
	if len(recs) == 0 {
		return nil, nil, false
	}
	r := recs[0]
	for _, c := range recs {
		if c.Ctx == "window" {
			r = c
			break
		}
	}
	var raw object
	_ = json.Unmarshal(r.Raw, &raw)
	return raw, &r, true
}

// absence says why a client signal has no usable value, in the report's vocabulary.
// The details are sentences, as clients show them next to the value.
func (ev *evidenceView) absence(id string) object {
	what := cmp.Or(measurementNames[id], "this measurement")
	if _, r, ok := ev.clientRaw(id); ok && !r.OK {
		detail := "The measurement of " + what + " failed."
		if r.Err != nil {
			detail = "The measurement of " + what + " failed: " + r.Err.Name
			if r.Err.Message != "" {
				detail += ": " + r.Err.Message
			}
		}
		return missingValue("error", detail, id)
	}
	switch reason := ev.skipped[id]; {
	case reason == "consent":
		return missingValue("consent", "The consented tier does not include "+what+".", id)
	case reason == "permission":
		return missingValue("consent", "The permission that "+what+" need was not granted.", id)
	case reason == "unsupported":
		return missingValue("unsupported", "The browser does not support "+what+".", id)
	case reason != "":
		return missingValue("unavailable", "The SDK skipped "+what+" ("+reason+").", id)
	}
	return missingValue("unavailable", "The browser has not reported "+what+" yet.", id)
}

// measurementNames name what a client signal measures, for the details of missing values.
var measurementNames = map[string]string{
	"env.navigator":            "the navigator values",
	"render.fonts":             "the installed fonts",
	"render.webgl-params":      "the WebGL parameters",
	"render.canvas2d":          "the canvas images",
	"audio.offline.compressor": "the audio samples",
	"css.system-colors":        "the system colors",
	"media.ice":                "ICE candidates",
}

// ── JSON helpers ────────────────────────────────────────────────────────────────────────────────

func str(m object, key string) (string, bool) {
	v, ok := m[key].(string)
	return v, ok
}

func num(m object, key string) (float64, bool) {
	switch v := m[key].(type) {
	case float64:
		return v, true
	case json.Number:
		f, err := v.Float64()
		return f, err == nil
	case string:
		f, err := strconv.ParseFloat(v, 64)
		return f, err == nil
	}
	return 0, false
}

func sub(m object, key string) object {
	v, _ := m[key].(map[string]any)
	return v
}

func list(m object, key string) []any {
	v, _ := m[key].([]any)
	return v
}

func countryCode(v any) any {
	if s, ok := v.(string); ok && len(s) == 2 && s[0] >= 'A' && s[0] <= 'Z' && s[1] >= 'A' && s[1] <= 'Z' {
		return s
	}
	return nil
}

// ── Network layer ───────────────────────────────────────────────────────────────────────────────

func (s *Service) networkLayer(ev *evidenceView) object {
	return object{
		"ip": s.ipValue(ev), "tls": tlsValue(ev), "http2": http2Value(ev), "tcp": tcpValue(ev),
		"dns": s.dnsValue(ev), "webrtc": webrtcValue(ev),
	}
}

func (s *Service) ipValue(ev *evidenceView) object {
	raw := ev.records[ipintel.Signal]
	addr, _ := str(raw, "ip")
	if raw == nil || addr == "" {
		return missingValue("unavailable", "no client address recorded", ipintel.Signal)
	}
	value := object{"address": addr, "version": raw["ipVersion"], "asn": raw["asn"], "asOrg": raw["asOrg"],
		"country": countryCode(raw["country"]), "connection": connection(raw)}
	if len(s.cfg.IPAttribution) > 0 {
		value["attribution"] = s.cfg.IPAttribution
	}
	return okValue(value, ipintel.Signal)
}

// connection classifies the address by what the IP intelligence sources say.
func connection(raw object) string {
	switch {
	case raw["tor"] == true:
		return "tor"
	case raw["vpn"] == true:
		return "vpn"
	case raw["hosting"] == true:
		return "datacenter"
	}
	switch t, _ := str(raw, "asnType"); t {
	case "hosting":
		return "datacenter"
	case "mobile":
		return "mobile"
	case "residential", "isp":
		return "residential"
	case "business", "education", "government":
		return "business"
	}
	return "unknown"
}

var tlsVersionNames = map[uint16]string{0x0304: "TLS 1.3", 0x0303: "TLS 1.2", 0x0302: "TLS 1.1", 0x0301: "TLS 1.0", 0x0300: "SSL 3.0"}

// postQuantumGroups are hybrid key-exchange groups with a post-quantum part.
var postQuantumGroups = []uint16{0x11eb, 0x11ec, 0x11ed, 0x6399, 0x639a}

// hasFile reports whether a manifest lists a file whose path starts with prefix.
func hasFile(m *contract.BundleManifest, prefix string) bool {
	return m != nil && slices.ContainsFunc(m.Files, func(f contract.FileEntry) bool { return strings.HasPrefix(f.Path, prefix) })
}

func tlsValue(ev *evidenceView) object {
	const signal = "net.tls.clienthello"
	raw := ev.records[signal]
	ja4 := ev.derived["ja4"]
	if raw == nil || ja4 == "" {
		switch {
		case raw != nil:
			return missingValue("unavailable", "the TLS ClientHello was parsed, but no JA4 could be computed from it", signal)
		case hasFile(ev.manifest, "network/tls-records"):
			// tlscap could not parse the hello; the bytes read from the connection are kept.
			return missingValue("unavailable", "the TLS ClientHello could not be parsed; its bytes are kept in the bundle", signal)
		case hasFile(ev.manifest, "network/tls-clienthello"): // its record is over MaxConnEntryBytes
			return missingValue("unavailable", "the TLS ClientHello is too large to show; its bytes are kept in the bundle", signal)
		}
		return missingValue("unavailable", "no TLS ClientHello (a cleartext connection)", signal)
	}
	var ch tlscap.Raw
	data, _ := json.Marshal(raw)
	_ = json.Unmarshal(data, &ch)
	nonGREASE := func(values []uint16) []uint16 {
		return slices.DeleteFunc(slices.Clone(values), tlscap.IsGREASE)
	}
	version := ch.HandshakeVersion
	if v := nonGREASE(ch.SupportedVersions); len(v) > 0 {
		version = slices.Max(v)
	}
	versionName, known := tlsVersionNames[version]
	if !known {
		versionName = fmt.Sprintf("0x%04x", version)
	}
	pq := slices.ContainsFunc(ch.KeyShareGroups, func(g uint16) bool { return slices.Contains(postQuantumGroups, g) })
	var ja3 any
	if v := ev.derived["ja3"]; v != "" {
		ja3 = v
	}
	alpn := ch.ALPN
	if alpn == nil {
		alpn = []string{}
	}
	return okValue(object{
		"ja4": ja4, "ja3": ja3, "version": versionName, "cipherSuites": len(nonGREASE(ch.CipherSuites)),
		"extensions": len(nonGREASE(ch.Extensions)), "alpn": alpn, "postQuantum": pq, "family": nil,
	}, signal)
}

func http2Value(ev *evidenceView) object {
	const signal = "net.http2.frames"
	if v := ev.derived["akamaiH2"]; v != "" {
		return okValue(object{"akamai": v, "family": nil}, signal)
	}
	return missingValue("unavailable", "no HTTP/2 connection", signal)
}

func tcpValue(ev *evidenceView) object {
	const signal = "net.tcp.syn"
	raw := ev.records[signal]
	ttl, hasTTL := num(raw, "ttl")
	if raw == nil || !hasTTL {
		return missingValue("unavailable", "no TCP SYN observed (behind a load balancer, or SYN capture off)", signal)
	}
	initial := 255
	for _, t := range []int{64, 128} {
		if int(ttl) <= t {
			initial = t
			break
		}
	}
	osGuess := map[int]string{64: "unknown", 128: "windows", 255: "other"}[initial]
	mss, _ := num(raw, "mss")
	window, _ := num(raw, "window")
	var ja4t any
	if v := ev.derived["ja4t"]; v != "" {
		ja4t = v
	}
	return okValue(object{"ja4t": ja4t, "ttl": int(ttl), "initialTtl": initial, "mss": int(mss), "windowSize": int(window),
		"osGuess": osGuess, "p0f": nil}, signal)
}

// publicResolvers names the operators of well-known public resolvers by ASN.
var publicResolvers = map[float64]string{15169: "Google Public DNS", 13335: "Cloudflare", 19281: "Quad9", 36692: "Cisco OpenDNS", 42: "Quad9", 397232: "Cloudflare"}

func hostOf(v string) (netip.Addr, bool) {
	if host, _, err := net.SplitHostPort(v); err == nil {
		v = host
	}
	a, err := netip.ParseAddr(v)
	return a.Unmap(), err == nil
}

// The details of a dns value whose queries came from several operators, and of one whose DNS
// observations are incomplete.
const (
	SeveralResolvers = "The DNS queries came from more than one resolver network, so the visitor's resolver cannot be told apart."
	IncompleteDNS    = "Some DNS queries of the resolver probe were not recorded, so the visitor's resolver cannot be told apart."
)

// dnsValue shows the visitor's resolver from the net.dns.resolver record. DNS observations are not
// authenticated: anyone who saw the plaintext name can send more queries, with any ECS, so the
// value comes from the first query (seq 1 of its instance, the earliest in record order). It is
// missing when the queries came from several operators: networks (IPv4 /24, IPv6 /48) of
// different ASNs in resolverNetworks, a network whose ASN is unknown counting on its own. It is
// missing too when a query was not recorded, since the visitor's may be the one left out: an
// observation of type "refused" says so (W4's dnsauth writes one per nonce), and so do DNS
// observations in the bundle's dropped counts. W5's R11 gives no verdict in the same cases.
// The country shows only when every query network has the same one. ecsSubnet is what the first
// query carried: evidence its sender chose, which nobody authenticated, never the visitor's
// network.
func (s *Service) dnsValue(ev *evidenceView) object {
	const signal = "net.dns.resolver"
	raw := ev.records[signal]
	for _, o := range list(raw, "observations") {
		if obs, _ := o.(map[string]any); obs["type"] == "refused" {
			return missingValue("unavailable", IncompleteDNS, signal)
		}
	}
	if ev.dropped[store.ObservationDNS] > 0 {
		return missingValue("unavailable", IncompleteDNS, signal)
	}
	known := map[string]object{} // resolverNetworks entries by network
	for _, n := range list(raw, "resolverNetworks") {
		if e, ok := n.(map[string]any); ok {
			if network, ok := str(e, "network"); ok {
				known[network] = e
			}
		}
	}
	var first object
	var firstAddr netip.Addr
	operators, countries := map[string]bool{}, map[any]bool{}
	for _, o := range list(raw, "observations") {
		obs, _ := o.(map[string]any)
		resolver, _ := str(obs, "resolver")
		addr, isIP := hostOf(resolver)
		if kind, _ := str(obs, "type"); kind != "query" || !isIP {
			continue
		}
		network := queryNetwork(addr).String()
		e := known[network]
		if asn, ok := num(e, "asn"); ok {
			operators["asn "+strconv.FormatFloat(asn, 'f', -1, 64)] = true
		} else {
			operators["network "+network] = true
		}
		countries[countryCode(e["country"])] = true
		if seq, _ := num(obs, "seq"); seq == 1 && first == nil {
			first, firstAddr = obs, addr
		}
	}
	switch {
	case len(operators) == 0:
		return missingValue("unavailable", "no resolver probe reached the authoritative server", signal)
	case len(operators) > 1:
		return missingValue("unavailable", SeveralResolvers, signal)
	case first == nil:
		return missingValue("unavailable", "The first DNS query of the resolver probe was not recorded, so the visitor's resolver cannot be told apart.", signal)
	}
	value := object{"resolver": firstAddr.WithZone("").String(), "asOrg": nil, "country": nil, "operator": nil, "ecsSubnet": nil, "dnssecValidating": nil}
	e := known[queryNetwork(firstAddr).String()]
	if org, ok := str(e, "asOrg"); ok && org != "" {
		value["asOrg"] = org
	}
	if asn, ok := num(e, "asn"); ok {
		if name, ok := publicResolvers[asn]; ok {
			value["operator"] = name
		}
	}
	if len(countries) == 1 {
		for c := range countries {
			value["country"] = c
		}
	}
	for _, opt := range list(sub(first, "edns"), "options") { // ECS of the first query only
		option, _ := opt.(map[string]any)
		if ecs := sub(option, "ecs"); ecs != nil {
			a, _ := str(ecs, "address")
			bits, hasBits := num(ecs, "sourcePrefix")
			if a != "" && hasBits {
				value["ecsSubnet"] = a + "/" + strconv.Itoa(int(bits))
			}
		}
	}
	return okValue(value, signal)
}

var mdnsName = regexp.MustCompile(`(?i)^[0-9a-f-]+\.local$`)

func webrtcValue(ev *evidenceView) object {
	const signal = "media.ice"
	raw, rec, hasClient := ev.clientRaw(signal)
	var public, httpIP netip.Addr
	local := "none"
	if hasClient && rec.OK {
		for _, c := range list(raw, "candidates") {
			cand, _ := c.(map[string]any)
			address, _ := str(cand, "address")
			kind, _ := str(cand, "type")
			addr, isIP := hostOf(address)
			switch {
			case kind == "srflx" && isIP && !public.IsValid():
				public = addr
			case kind == "host" && mdnsName.MatchString(address) && local == "none":
				local = "mdns"
			case kind == "host" && isIP && (addr.IsPrivate() || addr.IsLinkLocalUnicast()):
				local = "private-ip"
			}
		}
	}
	for _, o := range list(ev.records[signal], "observations") {
		obs, _ := o.(map[string]any)
		if client, _ := str(obs, "client"); !public.IsValid() {
			if addr, isIP := hostOf(client); isIP {
				public = addr
			}
		}
	}
	if !public.IsValid() && local == "none" {
		if !hasClient {
			return ev.absence(signal)
		}
		return missingValue("blocked", "The browser gathered no ICE candidates.", signal)
	}
	if ip, has := str(ev.records[ipintel.Signal], "ip"); has {
		httpIP, _ = hostOf(ip)
	}
	value := object{"publicIp": nil, "matchesHttpIp": nil, "localCandidates": local}
	if public.IsValid() {
		value["publicIp"] = public.String()
		if httpIP.IsValid() {
			value["matchesHttpIp"] = public == httpIP
		}
	}
	return okValue(value, signal)
}

// ── Browser layer ───────────────────────────────────────────────────────────────────────────────

func browserLayer(ev *evidenceView, analysis *analysisView) object {
	return object{
		"environment": environmentValue(ev), "fonts": fontsValue(ev), "gpu": gpuValue(ev),
		"canvas": canvasValue(ev, analysis), "audio": audioValue(ev), "systemColors": systemColorsValue(ev),
	}
}

var uaBrowsers = []struct {
	name string
	re   *regexp.Regexp
}{
	{"Edge", regexp.MustCompile(`Edg(?:e|A|iOS)?/(\d+)`)},
	{"Opera", regexp.MustCompile(`OPR/(\d+)`)},
	{"Samsung Internet", regexp.MustCompile(`SamsungBrowser/(\d+)`)},
	{"Firefox", regexp.MustCompile(`(?:Firefox|FxiOS)/(\d+)`)},
	{"Chrome", regexp.MustCompile(`(?:Chrome|CriOS)/(\d+)`)},
	{"Safari", regexp.MustCompile(`Version/(\d+)[.\d]* (?:Mobile/\S+ )?Safari/`)},
}

// browserName is the browser and major version from UA Client Hints brands or the User-Agent.
func browserName(uach object, ua string) string {
	brandNames := map[string]string{"Google Chrome": "Chrome", "Microsoft Edge": "Edge"}
	var fallback string
	for _, b := range list(uach, "brands") {
		brand, _ := b.(map[string]any)
		name, _ := str(brand, "brand")
		version, _ := str(brand, "version")
		if name == "" || strings.Contains(name, "Not") && strings.Contains(name, "Brand") {
			continue // GREASE brands such as "Not A(Brand"
		}
		if name == "Chromium" {
			fallback = "Chromium " + version
			continue
		}
		return cmp.Or(brandNames[name], name) + " " + version
	}
	for _, b := range uaBrowsers {
		if m := b.re.FindStringSubmatch(ua); m != nil {
			return b.name + " " + m[1]
		}
	}
	return cmp.Or(fallback, "unknown")
}

// osFamily is the OS family from the UA Client Hints platform or the User-Agent.
func osFamily(platform, ua string) string {
	switch platform {
	case "Windows":
		return "windows"
	case "macOS":
		return "macos"
	case "Linux":
		return "linux"
	case "Android":
		return "android"
	case "Chrome OS", "ChromeOS":
		return "chromeos"
	case "iOS":
		return "ios"
	}
	switch {
	case strings.Contains(ua, "Windows"):
		return "windows"
	case strings.Contains(ua, "Android"):
		return "android"
	case strings.Contains(ua, "iPhone"), strings.Contains(ua, "iPod"):
		return "ios"
	case strings.Contains(ua, "iPad"):
		return "ipados"
	case strings.Contains(ua, "CrOS"):
		return "chromeos"
	case strings.Contains(ua, "Macintosh"), strings.Contains(ua, "Mac OS X"):
		return "macos"
	case strings.Contains(ua, "Linux"):
		return "linux"
	}
	return "other"
}

func size(m object, w, h string) []int {
	width, _ := num(m, w)
	height, _ := num(m, h)
	return []int{max(0, int(width)), max(0, int(height))}
}

func environmentValue(ev *evidenceView) object {
	nav, rec, has := ev.clientRaw("env.navigator")
	if !has || !rec.OK {
		return ev.absence("env.navigator")
	}
	signals := []string{"env.navigator"}
	part := func(id string) object {
		raw, rec, has := ev.clientRaw(id)
		if !has || !rec.OK {
			return nil
		}
		signals = append(signals, id)
		return raw
	}
	uach, intl, screen, hw := part("env.uach"), part("env.intl"), part("env.screen"), part("env.hardware")
	ua, _ := str(nav, "userAgent")
	languages := []string{}
	switch v := nav["languages"].(type) {
	case []any:
		for _, l := range v {
			if s, ok := l.(string); ok {
				languages = append(languages, s)
			}
		}
	case string:
		languages = append(languages, v)
	}
	timeZone, _ := str(intl, "timeZone")
	dpr, hasDPR := num(screen, "devicePixelRatio")
	if !hasDPR || dpr <= 0 {
		dpr = 1
	}
	var cores, memory any
	if v, has := num(hw, "hardwareConcurrency"); has && v >= 1 {
		cores = int(v)
	}
	if v, has := num(hw, "deviceMemory"); has && v > 0 {
		memory = v
	}
	platform, _ := str(uach, "platform")
	return okValue(object{
		"userAgent": ua, "browser": browserName(uach, ua), "os": osFamily(platform, ua), "languages": languages,
		"timeZone": timeZone, "screen": size(screen, "width", "height"), "availableScreen": size(screen, "availWidth", "availHeight"),
		"devicePixelRatio": dpr, "hardwareConcurrency": cores, "deviceMemory": memory,
	}, signals...)
}

// fontsValue applies fonts-detected-v1 to FingerprintJS's probe set: a family is installed when
// one of its three measurements differs from the base font's.
func fontsValue(ev *evidenceView) object {
	const signal = "render.fonts"
	raw, rec, has := ev.clientRaw(signal)
	if !has || !rec.OK {
		return ev.absence(signal)
	}
	set := sub(sub(raw, "probeSets"), "fpjs-52")
	baseline, fonts := sub(set, "baseline"), sub(set, "fonts")
	if baseline == nil || fonts == nil {
		return missingValue("error", "render.fonts has no probeSets.fpjs-52 baseline and fonts", signal)
	}
	bases := []string{"monospace", "sans-serif", "serif"}
	detected := []string{}
	for name, m := range fonts {
		measures, _ := m.([]any)
		for i, base := range bases {
			if i < len(measures) && !slices.Equal(numbers(measures[i]), numbers(baseline[base])) {
				detected = append(detected, name)
				break
			}
		}
	}
	slices.Sort(detected)
	return okValue(object{"detected": detected, "tested": len(fonts)}, signal)
}

func numbers(v any) []float64 {
	items, _ := v.([]any)
	out := make([]float64, 0, len(items))
	for _, x := range items {
		if f, ok := num(object{"v": x}, "v"); ok {
			out = append(out, f)
		}
	}
	return out
}

var softwareRenderer = regexp.MustCompile(`(?i)swiftshader|llvmpipe|softpipe|software|basic render`)

func gpuValue(ev *evidenceView) object {
	const signal = "render.webgl-params"
	raw, rec, has := ev.clientRaw(signal)
	if !has || !rec.OK {
		return ev.absence(signal)
	}
	text := func(keys ...string) any {
		for _, k := range keys {
			if v, ok := str(raw, k); ok && v != "" {
				return v
			}
		}
		return nil
	}
	vendor, renderer := text("unmaskedVendor", "vendor"), text("unmaskedRenderer", "renderer")
	signals := []string{signal}
	var webgpu any
	if gpu, rec, has := ev.clientRaw("render.webgpu"); has && rec.OK {
		signals = append(signals, "render.webgpu")
		if adapters := list(gpu, "adapters"); len(adapters) > 0 {
			first, _ := adapters[0].(map[string]any)
			info := sub(first, "info")
			v, hasV := str(info, "vendor")
			a, hasA := str(info, "architecture")
			if hasV && hasA {
				webgpu = object{"vendor": v, "architecture": a}
			}
		}
	}
	r, _ := renderer.(string)
	return okValue(object{"vendor": vendor, "renderer": renderer, "webgpu": webgpu, "software": softwareRenderer.MatchString(r)}, signals...)
}

func canvasValue(ev *evidenceView, analysis *analysisView) object {
	const signal = "render.canvas2d"
	raw, rec, has := ev.clientRaw(signal)
	if !has || !rec.OK {
		return ev.absence(signal)
	}
	var hash string
	variants := list(raw, "variants")
	for _, v := range variants {
		variant, _ := v.(map[string]any)
		if h, ok := str(variant, "pngSha256"); ok && h != "" {
			hash = h
			break
		}
	}
	if hashes := list(raw, "variantHashes"); hash == "" && len(hashes) > 0 { // version 1
		hash, _ = hashes[0].(string)
		variants = hashes
	}
	if hash == "" {
		return missingValue("error", "render.canvas2d has no PNG of a reference variant", signal)
	}
	noise := "unknown"
	if analysis != nil {
		if v, ok := str(sub(sub(sub(analysis.fingerprints, "derived"), signal), "noiseVerdict"), "value"); ok &&
			slices.Contains([]string{"none", "per-call", "per-site", "unknown"}, v) {
			noise = v
		}
	}
	return okValue(object{"hash": hash, "variants": len(variants), "noise": noise}, signal)
}

func audioValue(ev *evidenceView) object {
	const signal = "audio.offline.compressor"
	raw, rec, has := ev.clientRaw(signal)
	if !has || !rec.OK {
		return ev.absence(signal)
	}
	sum, hasSum := num(raw, "sumAbs")
	pcm, hasPCM := str(raw, "pcmSha256")
	if !hasSum || !hasPCM || math.IsNaN(sum) {
		return missingValue("error", "audio.offline.compressor has no sumAbs and pcmSha256", signal)
	}
	var stable any
	if rec.StableAcrossRuns != nil {
		stable = *rec.StableAcrossRuns
	}
	return okValue(object{"sumAbs": sum, "pcmSha256": pcm, "cpuClass": "unknown", "stableAcrossRuns": stable}, signal)
}

func systemColorsValue(ev *evidenceView) object {
	const signal = "css.system-colors"
	raw, rec, has := ev.clientRaw(signal)
	if !has || !rec.OK {
		return ev.absence(signal)
	}
	light := sub(raw, "light")
	if light == nil {
		return missingValue("error", "css.system-colors has no light scheme", signal)
	}
	colors := []object{}
	for _, keyword := range sortedKeys(light) {
		if v, ok := light[keyword].(string); ok {
			colors = append(colors, object{"keyword": keyword, "value": v})
		}
	}
	return okValue(object{"colors": colors, "tested": len(light)}, signal)
}

func sortedKeys(m object) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}

// ── Analysis layers ─────────────────────────────────────────────────────────────────────────────

// analysisView holds the analysis worker's documents of a session: the current analysis, or the
// one retired when new evidence arrived, until the next.
type analysisView struct {
	fingerprints, anomalies, adapters object
	uniqueness                        any
	hasUniqueness                     bool
}

func (s *Service) analysisFor(ctx context.Context, sid string) (*analysisView, error) {
	a, ok, err := s.st.Analysis(ctx, sid)
	if err == nil && !ok {
		a, ok, err = s.st.PreviousAnalysis(ctx, sid)
	}
	if err != nil || !ok {
		return nil, err
	}
	view := &analysisView{}
	load := func(digest string, into any) error {
		data, err := s.st.Blobs().Get(ctx, digest)
		if err != nil {
			return err
		}
		return json.Unmarshal(data, into)
	}
	for _, f := range a.Files {
		var doc object
		if err := load(f.SHA256, &doc); err != nil {
			return nil, err
		}
		switch f.Path {
		case DerivedFingerprintsPath:
			view.fingerprints = doc
		case DerivedAnomaliesPath:
			view.anomalies = doc
		case DerivedAdaptersPath:
			view.adapters = doc
		}
	}
	if a.Uniqueness != "" {
		if err := load(a.Uniqueness, &view.uniqueness); err != nil {
			return nil, err
		}
		view.hasUniqueness = true
	}
	return view, nil
}

// networkAdapterOrder is the report's order of network entries (visitor-report.md).
var networkAdapterOrder = []string{"ja4", "akamaiH2", "ja3", "ja3n", "peetprint", "p0f", "ja4t", "ja4h"}

var networkAdapterTargets = map[string][2]string{ // id → service, source
	"ja4":       {"JA4", "https://github.com/FoxIO-LLC/ja4"},
	"akamaiH2":  {"Akamai HTTP/2 fingerprint", "https://www.blackhat.com/docs/eu-17/materials/eu-17-Shuster-Passive-Fingerprinting-Of-HTTP2-Clients-wp.pdf"},
	"ja3":       {"JA3", "https://github.com/salesforce/ja3"},
	"ja3n":      {"JA3N", "https://github.com/salesforce/ja3"},
	"peetprint": {"PeetPrint", "https://tls.peet.ws"},
	"p0f":       {"p0f", "https://lcamtuf.coredump.cx/p0f3/"},
	"ja4t":      {"JA4T", "https://github.com/FoxIO-LLC/ja4"},
	"ja4h":      {"JA4H sections a to c (HTTP client)", "https://github.com/FoxIO-LLC/ja4"},
}

var spdx = map[string]string{"BSD-3-Clause": "BSD-3-Clause"}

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

// adaptersLayer orders the client entries, W3's network entries and the models (B before C).
func adaptersLayer(ev *evidenceView, analysis *analysisView) []any {
	var clientEntries, models []any
	for _, e := range list(analysis.adapters, "adapters") {
		entry, _ := e.(map[string]any)
		switch entry["layer"] {
		case "client":
			clientEntries = append(clientEntries, entry)
		case "model":
			models = append(models, entry)
		}
	}
	slices.SortStableFunc(models, func(a, b any) int {
		fa, _ := a.(map[string]any)["fidelity"].(string)
		fb, _ := b.(map[string]any)["fidelity"].(string)
		return strings.Compare(fa, fb)
	})
	out := append(append(clientEntries, networkAdapters(ev)...), models...)
	if len(out) > 64 {
		out = out[:64]
	}
	return out
}

// ── Report ──────────────────────────────────────────────────────────────────────────────────────

// buildReport assembles the visitor report of a session; ok is false when the session is unknown.
// vid is the firstPartyId of the request's visitor cookie, or "".
func (s *Service) buildReport(ctx context.Context, sid, vid string) (object, bool, error) {
	state, stored, err := s.storageState(ctx, sid, vid)
	if err != nil || !stored {
		return nil, false, err
	}
	report := object{
		"reportVersion": 1, "sessionId": sid, "generatedAt": formatTime(s.now()), "source": "live",
		"registryVersion": contract.RegistryVersion, "consentLevel": "T0", "algorithms": object{},
		"network": nil, "browser": nil, "verdicts": nil, "uniqueness": nil, "adapters": nil,
		"storage": state, "evidence": nil,
	}
	ev, err := s.evidence(ctx, sid)
	if err != nil {
		return nil, false, err
	}
	analysis, err := s.analysisFor(ctx, sid)
	if err != nil {
		return nil, false, err
	}
	if ev == nil {
		return report, true, nil
	}
	m := ev.manifest
	report["consentLevel"] = cmp.Or(m.ConsentLevel, "T0")
	report["registryVersion"] = cmp.Or(m.RegistryVersion, contract.RegistryVersion)
	if len(m.Files) > 0 {
		report["evidence"] = object{"merkleRoot": m.MerkleRoot, "files": len(m.Files)}
	}
	if len(ev.records) > 0 {
		report["network"] = s.networkLayer(ev)
	}
	if len(ev.client) > 0 {
		report["browser"] = browserLayer(ev, analysis)
	}
	algorithms := report["algorithms"].(object)
	if analysis != nil {
		if v := sub(analysis.anomalies, "verdicts"); v != nil {
			report["verdicts"] = v
			algo, _ := sub(analysis.anomalies, "algorithms")["verdicts"].(string)
			algorithms["verdicts"] = cmp.Or(algo, "verdicts-v1")
		}
		if analysis.hasUniqueness && analysis.uniqueness != nil {
			report["uniqueness"] = analysis.uniqueness
			algorithms["uniqueness"], algorithms["units"] = "visitor-uniqueness-v1", "units-browser-instance-v1"
		}
		report["adapters"] = adaptersLayer(ev, analysis)
	}
	return report, true, nil
}

// storageState is the storage state of a session (visitor-report.md, "Storage state"); stored is
// false when the server keeps nothing about it.
func (s *Service) storageState(ctx context.Context, sid, vid string) (object, bool, error) {
	nothing := object{"stored": false, "contributing": false, "retainUntil": nil, "revisitTest": nil, "earlierContributions": nil}
	if sid == "" {
		return nothing, false, nil
	}
	until, ok, err := s.retainUntilOf(ctx, sid)
	if err != nil || !ok {
		return nothing, false, err
	}
	contributing, err := s.st.Contribution(ctx, sid)
	if err != nil {
		return nil, false, err
	}
	earlier, err := s.earlierContributions(ctx, sid, vid)
	if err != nil {
		return nil, false, err
	}
	state := object{"stored": true, "contributing": contributing, "retainUntil": formatTime(until), "revisitTest": nil, "earlierContributions": earlier}
	if t, open, err := s.st.SessionRevisit(ctx, sid); err != nil {
		return nil, false, err
	} else if open {
		state["revisitTest"] = object{"testId": t.ID, "createdAt": formatTime(t.CreatedAt), "expiresAt": formatTime(t.ExpiresAt)}
	}
	return state, true, nil
}

// earlierContributions summarises the sessions that the visitor contributed on earlier visits and
// that the visitor cookie reaches (vid is its firstPartyId): how many are still in the dataset and
// when the last of them is deleted. It is nil when there is none. Sessions that left the dataset
// are dropped from the visitor's list on the way.
func (s *Service) earlierContributions(ctx context.Context, sid, vid string) (any, error) {
	if vid == "" {
		return nil, nil
	}
	sids, err := s.st.VisitorSessions(ctx, vid)
	if err != nil {
		return nil, err
	}
	count, last := 0, time.Time{}
	for _, t := range sids {
		if t == sid {
			continue
		}
		contributing, err := s.st.Contribution(ctx, t)
		if err != nil {
			return nil, err
		}
		if begun, err := s.st.Deleting(ctx, t); err != nil {
			return nil, err
		} else if begun {
			continue // the list reaches what is left of it
		}
		until, ok, err := s.st.RetainUntil(ctx, t)
		if err != nil {
			return nil, err
		}
		if !contributing || !ok || !until.After(s.now()) {
			if err := s.st.RemoveVisitorSession(ctx, vid, t); err != nil {
				return nil, err
			}
			continue
		}
		count++
		if until.After(last) {
			last = until
		}
	}
	if count == 0 {
		return nil, nil
	}
	return object{"sessions": count, "retainUntil": formatTime(last)}, nil
}
