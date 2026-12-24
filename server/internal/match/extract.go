package match

import (
	"crypto/sha256"
	"encoding/hex"
	"math"
	"net/netip"
	"strings"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
)

// ProfileID is the version of the profile that Extract builds (profile_from_evidence).
const ProfileID = "match-profile-v1"

// The normalizers and the noise derivation whose results the profile holds; a session's analysis
// that used others gives no canvas, audio or noise verdict.
const (
	CanvasNorm  = "norm-render.canvas2d-v1"
	AudioNorm   = "norm-audio.offline.compressor-v1"
	SignalHash  = "signal-hash-v1"
	CanvasNoise = "canvas-noise-v1"
)

// Evidence is what Extract reads of one session, decoded as encoding/json decodes into any.
type Evidence struct {
	// Client holds the raw value of each client signal's primary record (evidence-merge-v1: the
	// latest record of the first context in preference order), when that record is ok.
	Client map[string]any
	// Server holds the raw values of the server's own records (net.ip.intel, net.http.headers).
	Server map[string]any
	// Network holds the values of derived/network.json (ja4).
	Network map[string]any
	// Canvas and Audio are the L1 hashes of render.canvas2d under CanvasNorm and of
	// audio.offline.compressor under AudioNorm (SignalHash), and CanvasNoise the canvas-noise-v1
	// verdict: what the session's analysis computed. "" is unknown.
	Canvas, Audio, CanvasNoise string
}

func object(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}

// intOf is a JSON number with an integral value (the profile's _int).
func intOf(m map[string]any, name string) Value {
	f, ok := m[name].(float64)
	if !ok || f != math.Trunc(f) {
		return Value{}
	}
	return NumberValue(f)
}

func numberOf(m map[string]any, name string) Value {
	f, ok := m[name].(float64)
	if !ok {
		return Value{}
	}
	return NumberValue(f)
}

func textOf(m map[string]any, name string) string {
	s, _ := m[name].(string)
	return s
}

// side is the long or the short side of the screen.
func side(screen map[string]any, long bool) Value {
	w, h := intOf(screen, "width"), intOf(screen, "height")
	if w.Kind == Missing || h.Kind == Missing {
		return Value{}
	}
	if long {
		return NumberValue(math.Max(w.Number, h.Number))
	}
	return NumberValue(math.Min(w.Number, h.Number))
}

// ipPrefix is the /24 of an IPv4 address, also in IPv6 form, and the /48 of an IPv6 address.
func ipPrefix(address string) string {
	addr, err := netip.ParseAddr(strings.Trim(address, "[]"))
	// Python's ipaddress refuses a zone that holds % or /, and the network drops the zone.
	if err != nil || strings.ContainsAny(addr.Zone(), "%/") {
		return ""
	}
	addr = addr.WithZone("").Unmap()
	bits := 48
	if addr.Is4() {
		bits = 24
	}
	p, err := addr.Prefix(bits)
	if err != nil {
		return ""
	}
	return p.String()
}

// strings collects the strings of a JSON array; a value that is no array is missing.
func stringSet(v any, member func(any) (string, bool)) Value {
	items, ok := v.([]any)
	if !ok {
		return Value{}
	}
	out := []string{}
	for _, item := range items {
		if s, ok := member(item); ok {
			out = append(out, s)
		}
	}
	return SetValue(out)
}

func plain(item any) (string, bool) {
	s, ok := item.(string)
	return s, ok
}

// digestOf is the profile's digest of a non-empty object or array.
func digestOf(v any) Value {
	switch x := v.(type) {
	case map[string]any:
		if len(x) == 0 {
			return Value{}
		}
	case []any:
		if len(x) == 0 {
			return Value{}
		}
	default:
		return Value{}
	}
	data, err := canonjson.Marshal(v)
	if err != nil {
		return Value{}
	}
	h := sha256.New()
	h.Write([]byte(ProfileID))
	h.Write([]byte{0})
	h.Write(data)
	return TextValue(hex.EncodeToString(h.Sum(nil)[:16]))
}

// header is the first request header name (in lower case) of net.http.headers.
// keptText is a text that the analysis pipeline keeps when it is empty (ja4, a request header), as
// it keeps no other: present, it is a value.
func keptText(s string, present bool) Value {
	if !present {
		return Value{}
	}
	return Value{Kind: Text, Text: s}
}

func header(raw map[string]any, name string) (string, bool) {
	entries, _ := raw["headers"].([]any)
	for _, entry := range entries {
		var key, value any
		switch e := entry.(type) {
		case map[string]any:
			key, value = e["name"], e["value"]
		case []any:
			if len(e) != 2 {
				continue
			}
			key, value = e[0], e[1]
		default:
			continue
		}
		if k, ok := key.(string); ok && strings.ToLower(k) == name {
			s, ok := value.(string)
			return s, ok
		}
	}
	return "", false
}

// cpuArch reads the sign byte of a NaN from engine.math.
func cpuArch(engine map[string]any) string {
	for _, name := range []string{"nanSignByte", "architecture"} {
		switch b := intOf(engine, name); {
		case b.Kind == Missing:
		case b.Number == 255:
			return "x86"
		case b.Number == 127:
			return "arm"
		}
	}
	return ""
}

// webglRenderer is the unmasked renderer of the WebGL 1 context, else its renderer.
func webglRenderer(raw map[string]any) string {
	if s := textOf(raw, "unmaskedRenderer"); s != "" {
		return s
	}
	return textOf(raw, "renderer")
}

// Extract builds the profile of one session (match-profile-v1). storedID is the first-party
// identifier the server read, if any.
func Extract(ev Evidence, storedID string) Profile {
	navigator := object(ev.Client["env.navigator"])
	screen := object(ev.Client["env.screen"])
	hw := object(ev.Client["env.hardware"])
	webgl := object(ev.Client["render.webgl-params"])
	engine := object(ev.Client["engine.math"])
	userAgent := textOf(navigator, "userAgent")
	os, browser, browserVersion := parseUserAgent(userAgent)
	p := Profile{StoredID: storedID}
	set := func(name string, v Value) { p.set(name, v) }

	ja4, hasJA4 := ev.Network["ja4"].(string)
	set("ipPrefix", TextValue(ipPrefix(textOf(object(ev.Server["net.ip.intel"]), "ip"))))
	set("ja4", keptText(ja4, hasJA4))
	set("os", TextValue(os))
	set("browser", TextValue(browser))
	set("browserVersion", TextValue(browserVersion))
	set("cpuArch", TextValue(cpuArch(engine)))
	for _, name := range []string{"colorDepth", "pixelDepth"} {
		set(name, intOf(screen, name))
	}
	set("hardwareConcurrency", intOf(hw, "hardwareConcurrency"))
	set("deviceMemory", numberOf(hw, "deviceMemory"))
	set("maxTouchPoints", intOf(hw, "maxTouchPoints"))
	set("screenLong", side(screen, true))
	set("screenShort", side(screen, false))
	set("webglRenderer", TextValue(webglRenderer(webgl)))
	set("canvas", TextValue(ev.Canvas))
	if detected, ok := detectedFonts(ev.Client["render.fonts"]); ok {
		set("fonts", SetValue(detected))
	}
	set("shaderPrecision", digestOf(webgl["shaderPrecisions"]))
	set("timeZone", TextValue(textOf(object(ev.Client["env.intl"]), "timeZone")))
	if languages, ok := navigator["languages"].([]any); ok {
		set("languages", ListValue(languages))
	}
	set("acceptLanguage", keptText(header(object(ev.Server["net.http.headers"]), "accept-language")))
	set("webglExtensions", stringSet(webgl["extensions"], plain))
	set("webglParameters", digestOf(webgl["parameters"]))
	set("math", digestOf(engine["results"]))
	set("audio", TextValue(ev.Audio))
	if voices, ok := object(ev.Client["audio.speech-voices"])["voices"].([]any); ok {
		set("voices", stringSet(voices, func(item any) (string, bool) {
			v, ok := item.(map[string]any)
			if !ok {
				return "", false
			}
			id, has := v["voiceURI"]
			if !has {
				id = v["name"]
			}
			s, ok := id.(string)
			return s, ok
		}))
	}
	set("plugins", stringSet(navigator["plugins"], func(item any) (string, bool) {
		if m, ok := item.(map[string]any); ok {
			item = m["name"]
		}
		s, ok := item.(string)
		return s, ok
	}))
	for _, name := range []string{"availWidth", "availHeight", "availTop", "outerWidth", "outerHeight", "screenX"} {
		set(name, intOf(screen, name))
	}
	set("userAgent", TextValue(userAgent))
	set("platform", TextValue(textOf(navigator, "platform")))
	set("canvasNoise", TextValue(ev.CanvasNoise))
	p.PrivateMode = object(ev.Client["env.privacy-traces"])["privateMode"] == true
	return p
}

// baseFonts are the fallback families of the offset probe sets, in their order.
var baseFonts = []string{"monospace", "sans-serif", "serif"}

func isNumber(v any) bool {
	_, ok := v.(float64)
	return ok
}

func pair(v any) ([2]float64, bool) {
	a, ok := v.([]any)
	if !ok || len(a) != 2 || !isNumber(a[0]) || !isNumber(a[1]) {
		return [2]float64{}, false
	}
	return [2]float64{a[0].(float64), a[1].(float64)}, true
}

// fontReference is the baseline of a probe set: the base families' sizes ("offset") or the set of
// base widths ("width").
type fontReference struct {
	offset [][2]float64
	widths map[float64]bool
}

func readReference(baseline any) (fontReference, bool) {
	switch b := baseline.(type) {
	case map[string]any:
		if len(b) != len(baseFonts) {
			return fontReference{}, false
		}
		for _, base := range baseFonts {
			if _, ok := b[base]; !ok {
				return fontReference{}, false
			}
		}
		var pairs [][2]float64
		for _, base := range baseFonts {
			if p, ok := pair(b[base]); ok {
				pairs = append(pairs, p)
			}
		}
		if len(pairs) == len(baseFonts) {
			return fontReference{offset: pairs}, true
		}
		widths := map[float64]bool{}
		for _, base := range baseFonts {
			f, ok := b[base].(float64)
			if !ok {
				return fontReference{}, false
			}
			widths[f] = true
		}
		return fontReference{widths: widths}, true
	case float64:
		return fontReference{widths: map[float64]bool{b: true}}, true
	case []any:
		if len(b) == 0 {
			return fontReference{}, false
		}
		widths := map[float64]bool{}
		for _, item := range b {
			f, ok := item.(float64)
			if !ok {
				return fontReference{}, false
			}
			widths[f] = true
		}
		return fontReference{widths: widths}, true
	}
	return fontReference{}, false
}

// installed says whether a measurement shows the family installed; ok is false for a measurement
// of another shape.
func (r fontReference) installed(measured any) (yes, ok bool) {
	if r.offset != nil {
		items, isList := measured.([]any)
		if !isList || len(items) != len(baseFonts) {
			return false, false
		}
		var pairs [][2]float64
		for _, item := range items {
			p, ok := pair(item)
			if !ok {
				return false, false
			}
			pairs = append(pairs, p)
		}
		for i, p := range pairs {
			if p != r.offset[i] {
				return true, true
			}
		}
		return false, true
	}
	f, isNum := measured.(float64)
	if !isNum {
		return false, false
	}
	return !r.widths[f], true
}

// detectedFonts is fonts-detected-v1: the families that any usable probe set of render.fonts finds
// installed; ok is false when no probe set has a usable shape.
func detectedFonts(raw any) ([]string, bool) {
	sets, _ := object(raw)["probeSets"].(map[string]any)
	if sets == nil {
		return nil, false
	}
	usable := false
	detected := []string{}
	for _, entry := range sets {
		e, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		fonts, isMap := e["fonts"].(map[string]any)
		ref, refOK := readReference(e["baseline"])
		if !isMap || !refOK {
			continue
		}
		usable = true
		for family, measured := range fonts {
			if yes, ok := ref.installed(measured); ok && yes {
				detected = append(detected, family)
			}
		}
	}
	return detected, usable
}
