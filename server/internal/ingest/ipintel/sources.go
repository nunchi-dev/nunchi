package ipintel

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/oschwald/maxminddb-golang"
)

type sourceKind int

const (
	kindASN         sourceKind = iota // MMDB or IPtoASN TSV
	kindGeo                           // MMDB
	kindASNList                       // ASN per line
	kindAddressList                   // address, network or range per line
)

// maxSourceBytes bounds a source file, both as stored and decompressed.
const maxSourceBytes = 1 << 30

var (
	mmdbMarker = []byte("\xAB\xCD\xEFMaxMind.com")
	utf8BOM    = []byte("\xEF\xBB\xBF")
	// torDNSELKeywords are the TorDNSEL exit list lines (CollecTor exit-lists) without an address.
	torDNSELKeywords = []string{"@type", "Downloaded", "ExitNode", "Published", "LastStatus"}
)

// loaded is one source file and its parsed content.
type loaded struct {
	info    SourceInfo
	path    string
	size    int64
	modTime time.Time

	mmdb   *maxminddb.Reader
	ranges []asRange
	addrs  addrSet
	asns   map[uint32]struct{}
}

// changed reports whether the file differs in size or modification time from the loaded one.
func (l *loaded) changed() bool {
	fi, err := os.Stat(l.path)
	return err != nil || fi.Size() != l.size || !fi.ModTime().Equal(l.modTime)
}

func formatTime(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z07:00") }

func load(field, value, path string, kind sourceKind) (*loaded, error) {
	fail := func(err error) (*loaded, error) {
		return nil, fmt.Errorf("ipintel: %s source %s: %w", field, path, err)
	}
	f, err := os.Open(path)
	if err != nil {
		return fail(err)
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return fail(err)
	}
	raw, err := readLimited(f)
	if err != nil {
		return fail(err)
	}
	data := raw
	if len(raw) >= 2 && raw[0] == 0x1f && raw[1] == 0x8b {
		zr, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			return fail(err)
		}
		if data, err = readLimited(zr); err != nil {
			return fail(err)
		}
	}
	sum := sha256.Sum256(raw)
	l := &loaded{path: path, size: fi.Size(), modTime: fi.ModTime(), info: SourceInfo{
		Field: field, Value: value, Name: filepath.Base(path), SHA256: hex.EncodeToString(sum[:]),
		Bytes: int64(len(raw)), UpdatedAt: formatTime(fi.ModTime()),
	}}
	switch {
	case (kind == kindASN || kind == kindGeo) && isMMDB(data):
		db, err := maxminddb.FromBytes(data)
		if err != nil {
			return fail(err)
		}
		l.mmdb, l.info.Format, l.info.DatabaseType = db, "mmdb", db.Metadata.DatabaseType
		if epoch := uint64(db.Metadata.BuildEpoch); epoch > 0 && epoch <= math.MaxInt64 {
			l.info.UpdatedAt = formatTime(time.Unix(int64(epoch), 0))
		}
	case kind == kindGeo:
		return fail(errors.New("not an MMDB file"))
	case kind == kindASN:
		l.info.Format = "ip2asn-tsv"
		l.ranges, l.info.Entries, err = parseIP2ASN(data)
	case kind == kindASNList:
		l.info.Format = "asn-list"
		l.asns, l.info.Entries, err = parseASNList(data)
	default:
		l.info.Format = "address-list"
		l.addrs, l.info.Entries, err = parseAddressList(data)
	}
	if err != nil {
		return fail(err)
	}
	return l, nil
}

func readLimited(r io.Reader) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, maxSourceBytes+1))
	if err == nil && len(data) > maxSourceBytes {
		err = fmt.Errorf("larger than %d bytes", maxSourceBytes)
	}
	return data, err
}

// isMMDB looks for the metadata marker in the last 128 KiB, where the MaxMind DB format puts it.
func isMMDB(data []byte) bool {
	return bytes.Contains(data[max(0, len(data)-128<<10):], mmdbMarker)
}

// ── MMDB ────────────────────────────────────────────────────────────────────────────────────────

type asnHit struct {
	ok      bool
	number  uint32
	org     string
	network netip.Prefix
}

type geoHit struct {
	country, city       *string
	latitude, longitude *float64
	accuracy            *uint32
}

// lookupASN reads the AS number and organisation of addr. MMDB records may use the GeoIP2 ASN
// layout (autonomous_system_number, autonomous_system_organization) or the IPinfo layout (asn as
// "AS123", as_name).
func (l *loaded) lookupASN(addr netip.Addr) (asnHit, error) {
	if l.mmdb != nil {
		rec, network, err := l.lookupMMDB(addr)
		if err != nil || rec == nil {
			return asnHit{}, err
		}
		n, ok := asNumber(rec["autonomous_system_number"])
		if !ok {
			n, ok = asNumber(rec["asn"])
		}
		if !ok {
			return asnHit{}, nil
		}
		return asnHit{ok: true, number: n, org: firstString(rec["autonomous_system_organization"], rec["as_name"]), network: network}, nil
	}
	i := sort.Search(len(l.ranges), func(i int) bool { return addr.Less(l.ranges[i].first) }) - 1
	if i < 0 {
		return asnHit{}, nil
	}
	r := l.ranges[i]
	if r.first.BitLen() != addr.BitLen() || r.last.Less(addr) {
		return asnHit{}, nil
	}
	return asnHit{ok: true, number: r.asn, org: r.org, network: blockWithin(addr, r.first, r.last)}, nil
}

// lookupGeo reads the geolocation of addr from GeoIP2 City/Country records (country.iso_code,
// city.names.en, location.*) or IPinfo records (country_code).
func (l *loaded) lookupGeo(addr netip.Addr) (geoHit, error) {
	rec, _, err := l.lookupMMDB(addr)
	if err != nil || rec == nil {
		return geoHit{}, err
	}
	var g geoHit
	if s := firstString(member(rec, "country", "iso_code"), rec["country_code"]); s != "" {
		g.country = &s
	}
	if s := firstString(member(rec, "city", "names", "en")); s != "" {
		g.city = &s
	}
	if f, ok := toFloat(member(rec, "location", "latitude")); ok {
		g.latitude = &f
	}
	if f, ok := toFloat(member(rec, "location", "longitude")); ok {
		g.longitude = &f
	}
	if n, ok := toUint32(member(rec, "location", "accuracy_radius")); ok {
		g.accuracy = &n
	}
	return g, nil
}

func (l *loaded) lookupMMDB(addr netip.Addr) (map[string]any, netip.Prefix, error) {
	if l.mmdb.Metadata.IPVersion == 4 && !addr.Is4() {
		return nil, netip.Prefix{}, nil // an IPv4-only database knows nothing about IPv6
	}
	var rec map[string]any
	network, ok, err := l.mmdb.LookupNetwork(net.IP(addr.AsSlice()), &rec)
	if err != nil {
		return nil, netip.Prefix{}, fmt.Errorf("ipintel: %s: %w", l.info.Name, err)
	}
	if !ok {
		return nil, netip.Prefix{}, nil
	}
	return rec, prefixOf(network), nil
}

func prefixOf(n *net.IPNet) netip.Prefix {
	if n == nil {
		return netip.Prefix{}
	}
	a, ok := netip.AddrFromSlice(n.IP)
	ones, bits := n.Mask.Size()
	if !ok || bits != a.BitLen() {
		return netip.Prefix{}
	}
	if a.Is4In6() && ones >= 96 {
		return netip.PrefixFrom(a.Unmap(), ones-96).Masked()
	}
	return netip.PrefixFrom(a, ones).Masked()
}

// member walks nested MMDB maps.
func member(rec map[string]any, keys ...string) any {
	var v any = rec
	for _, k := range keys {
		m, ok := v.(map[string]any)
		if !ok {
			return nil
		}
		v = m[k]
	}
	return v
}

func firstString(values ...any) string {
	for _, v := range values {
		if s, ok := v.(string); ok && s != "" {
			return s
		}
	}
	return ""
}

// asNumber accepts an unsigned integer or text such as "AS15169" or "15169".
func asNumber(v any) (uint32, bool) {
	s, ok := v.(string)
	if !ok {
		return toUint32(v)
	}
	s = strings.TrimSpace(s)
	if len(s) > 2 && strings.EqualFold(s[:2], "AS") {
		s = s[2:]
	}
	n, err := strconv.ParseUint(s, 10, 32)
	return uint32(n), err == nil
}

func toUint32(v any) (uint32, bool) {
	var n int64 = -1
	switch x := v.(type) {
	case uint64:
		if x <= math.MaxUint32 {
			n = int64(x)
		}
	case uint32:
		n = int64(x)
	case uint16:
		n = int64(x)
	case int:
		n = int64(x)
	case int32:
		n = int64(x)
	case int64:
		n = x
	}
	if n < 0 || n > math.MaxUint32 {
		return 0, false
	}
	return uint32(n), true
}

func toFloat(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, !math.IsNaN(x) && !math.IsInf(x, 0)
	case float32:
		f := float64(x)
		return f, !math.IsNaN(f) && !math.IsInf(f, 0)
	}
	return 0, false
}

// ── IPtoASN TSV ─────────────────────────────────────────────────────────────────────────────────

// asRange is one line of an IPtoASN file: range_start, range_end, AS_number, country_code,
// AS_description, tab-separated.
type asRange struct {
	first, last netip.Addr
	asn         uint32
	org         string
}

// parseIP2ASN reads the IPtoASN TSV formats (ip2asn-v4, -v6, -combined, and -v4-u32 with integer
// addresses). Ranges of AS 0 ("Not routed") are left out.
func parseIP2ASN(data []byte) ([]asRange, int, error) {
	var out []asRange
	orgs := map[string]string{}
	invalid := 0
	for raw := range bytes.Lines(bytes.TrimPrefix(data, utf8BOM)) {
		line := strings.TrimRight(string(raw), "\r\n")
		if strings.TrimSpace(line) == "" || line[0] == '#' {
			continue
		}
		f := strings.Split(line, "\t")
		if len(f) < 3 {
			invalid++
			continue
		}
		first, ok1 := ip2asnAddr(f[0])
		last, ok2 := ip2asnAddr(f[1])
		asn, err := strconv.ParseUint(strings.TrimSpace(f[2]), 10, 32)
		if !ok1 || !ok2 || err != nil || first.BitLen() != last.BitLen() || last.Less(first) {
			invalid++
			continue
		}
		if asn == 0 {
			continue
		}
		org := ""
		if len(f) >= 5 {
			org = strings.TrimSpace(f[4])
			if interned, seen := orgs[org]; seen {
				org = interned
			} else {
				orgs[org] = org
			}
		}
		out = append(out, asRange{first: first, last: last, asn: uint32(asn), org: org})
	}
	if len(out) == 0 {
		return nil, 0, fmt.Errorf("no routed ranges (%d invalid lines)", invalid)
	}
	slices.SortStableFunc(out, func(a, b asRange) int { return a.first.Compare(b.first) })
	return out, len(out), nil
}

func ip2asnAddr(s string) (netip.Addr, bool) {
	s = strings.TrimSpace(s)
	if n, err := strconv.ParseUint(s, 10, 32); err == nil {
		return netip.AddrFrom4([4]byte{byte(n >> 24), byte(n >> 16), byte(n >> 8), byte(n)}), true
	}
	a, err := netip.ParseAddr(s)
	if err != nil || a.Zone() != "" {
		return netip.Addr{}, false
	}
	return a.Unmap(), true
}

// ── Address lists ───────────────────────────────────────────────────────────────────────────────

type addrRange struct{ first, last netip.Addr }

// addrSet is a sorted list of disjoint, non-adjacent ranges.
type addrSet []addrRange

func (s addrSet) contains(a netip.Addr) bool {
	i := sort.Search(len(s), func(i int) bool { return a.Less(s[i].first) }) - 1
	return i >= 0 && s[i].first.BitLen() == a.BitLen() && !s[i].last.Less(a)
}

// parseAddressList reads one address, network (CIDR) or range (first-last) per line. Text after
// '#' or ';' is a comment, the first field of comma- or space-separated lines is used, and TorDNSEL
// exit lists are understood ("ExitAddress <ip> ..."). It returns the merged set and the number of
// entries read.
func parseAddressList(data []byte) (addrSet, int, error) {
	var ranges []addrRange
	invalid := 0
	for raw := range bytes.Lines(bytes.TrimPrefix(data, utf8BOM)) {
		line := string(raw)
		if i := strings.IndexAny(line, "#;"); i >= 0 {
			line = line[:i]
		}
		fields := strings.FieldsFunc(line, separator)
		if len(fields) == 0 {
			continue
		}
		tok := fields[0]
		if tok == "ExitAddress" && len(fields) > 1 {
			tok = fields[1]
		} else if slices.Contains(torDNSELKeywords, tok) {
			continue
		}
		r, ok := parseRange(strings.Trim(tok, `"'`))
		if !ok {
			invalid++
			continue
		}
		ranges = append(ranges, r)
	}
	if len(ranges) == 0 {
		return nil, 0, fmt.Errorf("no addresses (%d invalid lines)", invalid)
	}
	n := len(ranges)
	return mergeRanges(ranges), n, nil
}

func separator(r rune) bool { return r == ',' || unicode.IsSpace(r) }

func parseRange(s string) (addrRange, bool) {
	if strings.Contains(s, "/") {
		p, err := netip.ParsePrefix(s)
		if err != nil {
			return addrRange{}, false
		}
		p = p.Masked()
		if a := p.Addr(); a.Is4In6() && p.Bits() >= 96 {
			p = netip.PrefixFrom(a.Unmap(), p.Bits()-96)
		}
		return addrRange{p.Addr(), lastAddr(p)}, true
	}
	if a, b, ok := strings.Cut(s, "-"); ok {
		first, err1 := netip.ParseAddr(a)
		last, err2 := netip.ParseAddr(b)
		if err1 != nil || err2 != nil || first.Zone() != "" || last.Zone() != "" {
			return addrRange{}, false
		}
		first, last = first.Unmap(), last.Unmap()
		if first.BitLen() != last.BitLen() || last.Less(first) {
			return addrRange{}, false
		}
		return addrRange{first, last}, true
	}
	a, err := netip.ParseAddr(s)
	if err != nil || a.Zone() != "" {
		return addrRange{}, false
	}
	a = a.Unmap()
	return addrRange{a, a}, true
}

// mergeRanges sorts ranges and merges the overlapping and adjacent ones, in place.
func mergeRanges(rs []addrRange) addrSet {
	slices.SortFunc(rs, func(a, b addrRange) int {
		if c := a.first.Compare(b.first); c != 0 {
			return c
		}
		return a.last.Compare(b.last)
	})
	out := rs[:0]
	for _, r := range rs {
		if n := len(out); n > 0 {
			cur := &out[n-1]
			if cur.last.BitLen() == r.first.BitLen() && (r.first.Compare(cur.last) <= 0 || r.first == cur.last.Next()) {
				if cur.last.Less(r.last) {
					cur.last = r.last
				}
				continue
			}
		}
		out = append(out, r)
	}
	return slices.Clip(out)
}

// lastAddr returns the last address of p.
func lastAddr(p netip.Prefix) netip.Addr {
	a := p.Addr()
	if a.Is4() {
		b := a.As4()
		for i := p.Bits(); i < 32; i++ {
			b[i/8] |= 0x80 >> (i % 8)
		}
		return netip.AddrFrom4(b)
	}
	b := a.As16()
	for i := p.Bits(); i < 128; i++ {
		b[i/8] |= 0x80 >> (i % 8)
	}
	return netip.AddrFrom16(b)
}

// blockWithin returns the largest CIDR block that holds addr and lies within [first, last].
func blockWithin(addr, first, last netip.Addr) netip.Prefix {
	for bits := 0; bits < addr.BitLen(); bits++ {
		p, _ := addr.Prefix(bits)
		if !p.Addr().Less(first) && !last.Less(lastAddr(p)) {
			return p
		}
	}
	return netip.PrefixFrom(addr, addr.BitLen())
}

// ── ASN lists ───────────────────────────────────────────────────────────────────────────────────

// parseASNList reads one ASN per line ("AS15169" or "15169"), taking the first field of comma- or
// space-separated lines, so CSV files such as "ASN,Entity" work; '#' starts a comment.
func parseASNList(data []byte) (map[uint32]struct{}, int, error) {
	set := map[uint32]struct{}{}
	invalid := 0
	for raw := range bytes.Lines(bytes.TrimPrefix(data, utf8BOM)) {
		line := string(raw)
		if i := strings.IndexByte(line, '#'); i >= 0 {
			line = line[:i]
		}
		fields := strings.FieldsFunc(line, separator)
		if len(fields) == 0 {
			continue
		}
		n, ok := asNumber(strings.Trim(fields[0], `"'`))
		if !ok {
			invalid++
			continue
		}
		set[n] = struct{}{}
	}
	if len(set) == 0 {
		return nil, 0, fmt.Errorf("no ASNs (%d invalid lines)", invalid)
	}
	return set, len(set), nil
}
