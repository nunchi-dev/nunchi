package ipintel

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"math"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// Test data uses documentation prefixes (RFC 5737, RFC 3849) and documentation ASNs (RFC 5398).

const ip2asnTSV = "192.0.2.0\t192.0.2.255\t64496\tZZ\tEXAMPLE-TRANSIT\n" +
	"198.51.100.0\t198.51.100.127\t0\tNone\tNot routed\n" +
	"198.51.100.128\t198.51.100.255\t64497\tZZ\tEXAMPLE-HOSTING\n" +
	"203.0.113.5\t203.0.113.9\t64498\tZZ\tODD-RANGE\n" +
	"2001:db8::\t2001:db8:ffff:ffff:ffff:ffff:ffff:ffff\t64499\tZZ\tEXAMPLE-V6\n"

const addressList = "# generic and TorDNSEL entries\n" +
	"192.0.2.1\n" +
	"192.0.2.16/28   # inline comment\n" +
	"198.51.100.10-198.51.100.20\n" +
	"\"203.0.113.7\",\"label\"\n" +
	"2001:db8:1::/48\n" +
	"::ffff:192.0.2.200\n" +
	"@type tordnsel 1.0\n" +
	"ExitNode 0011BD2485AD45D984EC4159C88FC066E5E3300E\n" +
	"Published 2026-12-01 09:00:00\n" +
	"ExitAddress 203.0.113.99 2026-12-01 10:00:00\n" +
	"not-an-address\n" +
	"198.51.100.21 ; adjacent to the range above\n"

func TestAddressList(t *testing.T) {
	set, n, err := parseAddressList([]byte("\xEF\xBB\xBF" + addressList))
	if err != nil {
		t.Fatal(err)
	}
	if n != 8 {
		t.Errorf("entries = %d, want 8", n)
	}
	for addr, want := range map[string]bool{
		"192.0.2.1": true, "192.0.2.2": false, "192.0.2.16": true, "192.0.2.31": true, "192.0.2.32": false,
		"198.51.100.9": false, "198.51.100.10": true, "198.51.100.21": true, "198.51.100.22": false,
		"203.0.113.7": true, "203.0.113.99": true, "192.0.2.200": true,
		"2001:db8:1:ffff::1": true, "2001:db8:2::1": false, "::": false, "255.255.255.255": false,
	} {
		if got := set.contains(netip.MustParseAddr(addr)); got != want {
			t.Errorf("contains(%s) = %v, want %v", addr, got, want)
		}
	}
	// 198.51.100.10-20 and .21 are adjacent: one range.
	if i := slices.IndexFunc(set, func(r addrRange) bool { return r.first == netip.MustParseAddr("198.51.100.10") }); i < 0 || set[i].last != netip.MustParseAddr("198.51.100.21") {
		t.Errorf("adjacent ranges not merged: %v", set)
	}
	if _, _, err := parseAddressList([]byte("# nothing\nnot-an-address\n")); err == nil {
		t.Error("a list without addresses was accepted")
	}
}

func TestMergeRanges(t *testing.T) {
	r := func(a, b string) addrRange { return addrRange{netip.MustParseAddr(a), netip.MustParseAddr(b)} }
	got := mergeRanges([]addrRange{
		r("10.0.0.5", "10.0.0.9"), r("10.0.0.0", "10.0.0.4"), r("10.0.0.7", "10.0.0.20"),
		r("10.0.1.0", "10.0.1.0"), r("255.255.255.255", "255.255.255.255"), r("::", "::1"), r("::2", "::2"),
	})
	want := addrSet{r("10.0.0.0", "10.0.0.20"), r("10.0.1.0", "10.0.1.0"), r("255.255.255.255", "255.255.255.255"), r("::", "::2")}
	if !slices.Equal(got, want) {
		t.Errorf("merged = %v, want %v", got, want)
	}
}

func TestIP2ASN(t *testing.T) {
	ranges, n, err := parseIP2ASN([]byte(ip2asnTSV))
	if err != nil || n != 4 {
		t.Fatalf("parse = %d ranges, %v", n, err)
	}
	l := &loaded{ranges: ranges}
	for addr, want := range map[string]struct {
		asn          uint32
		org, network string
	}{
		"192.0.2.77":     {64496, "EXAMPLE-TRANSIT", "192.0.2.0/24"},
		"198.51.100.5":   {}, // not routed
		"198.51.100.200": {64497, "EXAMPLE-HOSTING", "198.51.100.128/25"},
		"203.0.113.5":    {64498, "ODD-RANGE", "203.0.113.5/32"},
		"203.0.113.6":    {64498, "ODD-RANGE", "203.0.113.6/31"},
		"203.0.113.8":    {64498, "ODD-RANGE", "203.0.113.8/31"},
		"203.0.113.10":   {},
		"2001:db8::1":    {64499, "EXAMPLE-V6", "2001:db8::/32"},
		"2001:db9::1":    {},
	} {
		hit, err := l.lookupASN(netip.MustParseAddr(addr))
		if err != nil {
			t.Fatal(err)
		}
		if want.asn == 0 {
			if hit.ok {
				t.Errorf("%s: unexpected hit %+v", addr, hit)
			}
			continue
		}
		if !hit.ok || hit.number != want.asn || hit.org != want.org || hit.network.String() != want.network {
			t.Errorf("%s = %+v, want %+v", addr, hit, want)
		}
	}
	// The -u32 variant writes IPv4 addresses as integers.
	ranges, _, err = parseIP2ASN([]byte("3221225984\t3221226239\t64496\tZZ\tEXAMPLE-TRANSIT\n"))
	if err != nil || ranges[0].first != netip.MustParseAddr("192.0.2.0") || ranges[0].last != netip.MustParseAddr("192.0.2.255") {
		t.Errorf("u32 = %+v, %v", ranges, err)
	}
	if _, _, err := parseIP2ASN([]byte("198.51.100.0\t198.51.100.127\t0\tNone\tNot routed\n")); err == nil {
		t.Error("a file without routed ranges was accepted")
	}
}

func TestASNList(t *testing.T) {
	set, n, err := parseASNList([]byte("ASN,Entity\n64496,\"Example Transit, Inc.\"\nAS64497\n\"64498\",\"Quoted\"\n# comment\nbogus\n"))
	if err != nil || n != 3 {
		t.Fatalf("parse = %d, %v", n, err)
	}
	for _, asn := range []uint32{64496, 64497, 64498} {
		if _, ok := set[asn]; !ok {
			t.Errorf("ASN %d missing", asn)
		}
	}
}

func TestBasic(t *testing.T) {
	for in, want := range map[string]Result{
		"192.0.2.10":           {IP: "192.0.2.10", IPVersion: 4, Prefix: "192.0.2.0/24"},
		"::ffff:198.51.100.7":  {IP: "198.51.100.7", IPVersion: 4, Prefix: "198.51.100.0/24"},
		"2001:db8:1:2::3":      {IP: "2001:db8:1:2::3", IPVersion: 6, Prefix: "2001:db8:1::/48"},
		"fe80::1%eth0":         {IP: "fe80::1", IPVersion: 6, Prefix: "fe80::/48"},
		"2001:db8:ffff:ff::ff": {IP: "2001:db8:ffff:ff::ff", IPVersion: 6, Prefix: "2001:db8:ffff::/48"},
	} {
		got := Basic(netip.MustParseAddr(in))
		if got.IP != want.IP || got.IPVersion != want.IPVersion || got.Prefix != want.Prefix || got.Sources == nil {
			t.Errorf("Basic(%s) = %+v, want %+v", in, got, want)
		}
	}
}

func writeFile(t *testing.T, dir, name string, data []byte) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func gzipped(t *testing.T, data []byte) []byte {
	t.Helper()
	var b bytes.Buffer
	zw := gzip.NewWriter(&b)
	zw.Write(data)
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

const buildEpoch = 1764633600

func testDatabases(t *testing.T, dir string) (asnDB, cityDB, ipinfoDB string) {
	asnDB = writeFile(t, dir, "asn.mmdb", buildMMDB(t, 6, "GeoLite2-ASN", []mmdbEntry{
		{netip.MustParsePrefix("192.0.2.0/24"), map[string]any{"autonomous_system_number": uint32(64496), "autonomous_system_organization": "Example Transit"}},
		{netip.MustParsePrefix("2001:db8::/32"), map[string]any{"autonomous_system_number": uint32(64499), "autonomous_system_organization": "Example IPv6"}},
	}))
	cityDB = writeFile(t, dir, "city.mmdb.gz", gzipped(t, buildMMDB(t, 6, "DBIP-City-Lite", []mmdbEntry{
		{netip.MustParsePrefix("192.0.2.0/25"), map[string]any{
			"country":  map[string]any{"iso_code": "KR", "names": map[string]any{"en": "South Korea"}},
			"city":     map[string]any{"names": map[string]any{"en": "Seoul", "ko": "서울"}},
			"location": map[string]any{"latitude": 37.5665, "longitude": 126.978, "accuracy_radius": uint16(20)},
		}},
	})))
	ipinfoDB = writeFile(t, dir, "ipinfo_lite.mmdb", buildMMDB(t, 4, "ipinfo_lite.mmdb", []mmdbEntry{
		{netip.MustParsePrefix("198.51.100.0/24"), map[string]any{"asn": "AS64497", "as_name": "Example Hosting", "country_code": "DE", "country": "Germany"}},
	}))
	return asnDB, cityDB, ipinfoDB
}

func TestMMDBSources(t *testing.T) {
	dir := t.TempDir()
	asnDB, cityDB, ipinfoDB := testDatabases(t, dir)
	r, err := Open(Config{ASN: asnDB, Geo: cityDB})
	if err != nil {
		t.Fatal(err)
	}
	res, err := r.Lookup(netip.MustParseAddr("192.0.2.10"))
	if err != nil {
		t.Fatal(err)
	}
	if res.ASN == nil || *res.ASN != 64496 || *res.ASOrg != "Example Transit" || *res.ASNetwork != "192.0.2.0/24" {
		t.Errorf("ASN fields = %v %v %v", res.ASN, res.ASOrg, res.ASNetwork)
	}
	if res.Country == nil || *res.Country != "KR" || *res.City != "Seoul" || *res.Latitude != 37.5665 || *res.Longitude != 126.978 || *res.AccuracyRadiusKm != 20 {
		t.Errorf("geo fields = %v %v %v %v %v", res.Country, res.City, res.Latitude, res.Longitude, res.AccuracyRadiusKm)
	}
	if len(res.Sources) != 2 || res.Sources[1].Format != "mmdb" || res.Sources[1].DatabaseType != "DBIP-City-Lite" ||
		res.Sources[1].UpdatedAt != formatTime(time.Unix(buildEpoch, 0)) || res.Sources[1].Name != "city.mmdb.gz" {
		t.Errorf("sources = %+v", res.Sources)
	}
	res, _ = r.Lookup(netip.MustParseAddr("192.0.2.200")) // in the ASN database, outside the city one
	if res.ASN == nil || res.Country != nil || res.City != nil {
		t.Errorf("192.0.2.200 = %+v", res)
	}
	res, _ = r.Lookup(netip.MustParseAddr("2001:db8:5::1"))
	if res.ASN == nil || *res.ASN != 64499 || *res.ASNetwork != "2001:db8::/32" || res.Country != nil {
		t.Errorf("2001:db8:5::1 = %+v", res)
	}

	// The IPinfo layout, and an IPv6 lookup in an IPv4-only database.
	r, err = Open(Config{ASN: ipinfoDB, Geo: ipinfoDB})
	if err != nil {
		t.Fatal(err)
	}
	res, err = r.Lookup(netip.MustParseAddr("198.51.100.7"))
	if err != nil || res.ASN == nil || *res.ASN != 64497 || *res.ASOrg != "Example Hosting" || *res.Country != "DE" || res.City != nil || *res.ASNetwork != "198.51.100.0/24" {
		t.Errorf("IPinfo lookup = %+v, %v", res, err)
	}
	if res, err = r.Lookup(netip.MustParseAddr("2001:db8::1")); err != nil || res.ASN != nil || res.Country != nil {
		t.Errorf("IPv6 in an IPv4 database = %+v, %v", res, err)
	}
	if _, err := Open(Config{Geo: writeFile(t, dir, "geo.tsv", []byte(ip2asnTSV))}); err == nil {
		t.Error("a TSV file was accepted as a geolocation source")
	}
}

func TestResolver(t *testing.T) {
	dir := t.TempDir()
	cfg := Config{
		ASN: writeFile(t, dir, "ip2asn-combined.tsv.gz", gzipped(t, []byte(ip2asnTSV))),
		ASNTypes: []Source{
			{"hosting", writeFile(t, dir, "hosting-asns.csv", []byte("ASN,Entity\n64497,\"Example Hosting\"\n64499,\"Example IPv6\"\n"))},
			{"education", writeFile(t, dir, "edu-asns.txt", []byte("AS64497\nAS64496\n"))},
		},
		Lists: []Source{
			{ListTor, writeFile(t, dir, "torbulkexitlist", []byte("192.0.2.1\n"))},
			{ListVPN, writeFile(t, dir, "vpn-a.txt", []byte("198.51.100.200\n"))},
			{ListVPN, writeFile(t, dir, "vpn-b.txt", []byte("2001:db8::/48\n"))},
			{ListHosting, writeFile(t, dir, "cloud.txt", []byte("203.0.113.0/24\n"))},
		},
	}
	r, err := Open(cfg)
	if err != nil {
		t.Fatal(err)
	}
	res, err := r.Lookup(netip.MustParseAddr("198.51.100.200"))
	if err != nil {
		t.Fatal(err)
	}
	got, _ := json.Marshal(res)
	var doc map[string]any
	json.Unmarshal(got, &doc)
	sources := doc["sources"].([]any)
	delete(doc, "sources")
	want := map[string]any{
		"ip": "198.51.100.200", "ipVersion": float64(4), "prefix": "198.51.100.0/24",
		"asn": float64(64497), "asOrg": "EXAMPLE-HOSTING", "asNetwork": "198.51.100.128/25", "asnType": "hosting",
		"country": nil, "city": nil, "latitude": nil, "longitude": nil, "accuracyRadiusKm": nil,
		"tor": false, "vpn": true, "proxy": nil, "hosting": false,
	}
	for k, v := range want {
		if doc[k] != v {
			t.Errorf("%s = %v, want %v", k, doc[k], v)
		}
	}
	if len(doc) != len(want) {
		t.Errorf("fields = %v", doc)
	}
	if len(sources) != 7 {
		t.Fatalf("sources = %v", sources)
	}
	tsv, _ := os.ReadFile(cfg.ASN)
	sum := sha256.Sum256(tsv)
	if s := sources[0].(map[string]any); s["field"] != "asn" || s["format"] != "ip2asn-tsv" || s["sha256"] != hex.EncodeToString(sum[:]) ||
		s["entries"] != float64(4) || s["name"] != "ip2asn-combined.tsv.gz" || s["bytes"] != float64(len(tsv)) {
		t.Errorf("asn source = %v", s)
	}
	if s := sources[1].(map[string]any); s["field"] != "asnType" || s["value"] != "hosting" || s["format"] != "asn-list" || s["entries"] != float64(2) {
		t.Errorf("asnType source = %v", s)
	}
	if s := sources[4].(map[string]any); s["field"] != "vpn" || s["format"] != "address-list" || s["name"] != "vpn-a.txt" {
		t.Errorf("vpn source = %v", s)
	}

	// The second VPN list, the second ASN type list and the tor list.
	res, _ = r.Lookup(netip.MustParseAddr("2001:db8::1"))
	if !*res.VPN || *res.Tor || *res.ASNType != "hosting" {
		t.Errorf("2001:db8::1 = %+v", res)
	}
	res, _ = r.Lookup(netip.MustParseAddr("192.0.2.1"))
	if !*res.Tor || *res.VPN || *res.ASNType != "education" || *res.ASN != 64496 {
		t.Errorf("192.0.2.1 = %+v", res)
	}
	// Without an ASN, asnType stays null.
	res, _ = r.Lookup(netip.MustParseAddr("203.0.113.200"))
	if res.ASN != nil || res.ASNType != nil || !*res.Hosting {
		t.Errorf("203.0.113.200 = %+v", res)
	}
}

func TestRefresh(t *testing.T) {
	dir := t.TempDir()
	path := writeFile(t, dir, "tor.txt", []byte("192.0.2.1\n"))
	r, err := Open(Config{Lists: []Source{{ListTor, path}}})
	if err != nil {
		t.Fatal(err)
	}
	listed := func(addr string) bool {
		res, _ := r.Lookup(netip.MustParseAddr(addr))
		return *res.Tor
	}
	if err := r.Refresh(); err != nil || !listed("192.0.2.1") {
		t.Fatalf("refresh without change: %v", err)
	}
	snap := r.Snapshot()
	writeFile(t, dir, "tor.txt", []byte("192.0.2.2\n192.0.2.3\n"))
	later := time.Now().Add(time.Hour)
	os.Chtimes(path, later, later)
	if err := r.Refresh(); err != nil || listed("192.0.2.1") || !listed("192.0.2.3") {
		t.Fatalf("refresh after change: %v", err)
	}
	// A snapshot taken before keeps answering from the sources it pinned, and names them.
	if res, _ := snap.Lookup(netip.MustParseAddr("192.0.2.1")); !*res.Tor || snap.Sources()[0].Entries != 1 || res.Sources[0].Entries != 1 {
		t.Errorf("the snapshot moved to the refreshed sources: %+v", res)
	}
	if got := r.Sources()[0].Entries; got != 2 {
		t.Errorf("entries after refresh = %d", got)
	}
	writeFile(t, dir, "tor.txt", []byte("garbage\n"))
	later = later.Add(time.Hour)
	os.Chtimes(path, later, later)
	if err := r.Refresh(); err == nil || !listed("192.0.2.3") {
		t.Errorf("a broken file replaced the previous list (err %v)", err)
	}
}

func TestOpenErrors(t *testing.T) {
	dir := t.TempDir()
	list := writeFile(t, dir, "list.txt", []byte("192.0.2.1\n"))
	for name, cfg := range map[string]Config{
		"unknown list field": {Lists: []Source{{"residential", list}}},
		"bad asn type":       {ASNTypes: []Source{{"Hosting!", list}}},
		"missing file":       {ASN: filepath.Join(dir, "missing.mmdb")},
		"empty list":         {Lists: []Source{{ListTor, writeFile(t, dir, "empty.txt", nil)}}},
		"bad gzip":           {ASN: writeFile(t, dir, "bad.gz", []byte{0x1f, 0x8b, 0, 1, 2})},
	} {
		if _, err := Open(cfg); err == nil {
			t.Errorf("%s: Open succeeded", name)
		}
	}
	if s, err := ParseSource("vpn=/tmp/a=b.txt"); err != nil || s.Value != "vpn" || s.Path != "/tmp/a=b.txt" {
		t.Errorf("ParseSource = %+v, %v", s, err)
	}
	if _, err := ParseSource("vpn"); err == nil {
		t.Error("ParseSource accepted a value without a path")
	}
	if !(Config{}).Empty() || (Config{Geo: "x"}).Empty() {
		t.Error("Empty is wrong")
	}
}

// ── A minimal MaxMind DB writer (format 2.0, 24-bit records) for the tests ──────────────────────

type mmdbEntry struct {
	prefix netip.Prefix
	data   map[string]any
}

func buildMMDB(t *testing.T, ipVersion int, dbType string, entries []mmdbEntry) []byte {
	t.Helper()
	type node struct{ child, data [2]int }
	empty := node{child: [2]int{-1, -1}, data: [2]int{-1, -1}}
	nodes := []node{empty}
	var data bytes.Buffer
	for _, e := range entries {
		offset := data.Len()
		encodeMMDB(&data, e.data)
		var key [16]byte
		addr, bits := e.prefix.Addr(), e.prefix.Bits()
		switch {
		case ipVersion == 4:
			a := addr.As4()
			copy(key[:], a[:])
		case addr.Is4(): // IPv4 lives at ::a.b.c.d/96+n in an IPv6 tree
			a := addr.As4()
			copy(key[12:], a[:])
			bits += 96
		default:
			key = addr.As16()
		}
		n := 0
		for i := range bits {
			bit := int(key[i/8]>>(7-i%8)) & 1
			if i == bits-1 {
				nodes[n].data[bit] = offset
				break
			}
			if nodes[n].child[bit] < 0 {
				nodes = append(nodes, empty)
				nodes[n].child[bit] = len(nodes) - 1
			}
			n = nodes[n].child[bit]
		}
	}
	count := len(nodes)
	record := func(n node, side int) int {
		switch {
		case n.child[side] >= 0:
			return n.child[side]
		case n.data[side] >= 0:
			return count + 16 + n.data[side]
		}
		return count
	}
	var out bytes.Buffer
	for _, n := range nodes {
		l, r := record(n, 0), record(n, 1)
		out.Write([]byte{byte(l >> 16), byte(l >> 8), byte(l), byte(r >> 16), byte(r >> 8), byte(r)})
	}
	out.Write(make([]byte, 16))
	out.Write(data.Bytes())
	out.Write(mmdbMarker)
	encodeMMDB(&out, map[string]any{
		"node_count": uint32(count), "record_size": uint16(24), "ip_version": uint16(ipVersion),
		"database_type": dbType, "languages": []any{"en"}, "binary_format_major_version": uint16(2),
		"binary_format_minor_version": uint16(0), "build_epoch": uint64(buildEpoch),
		"description": map[string]any{"en": "test database"},
	})
	return out.Bytes()
}

func encodeMMDB(b *bytes.Buffer, v any) {
	control := func(typ, size int) {
		var ext []byte
		s := size
		switch {
		case size >= 65821:
			s, ext = 31, []byte{byte((size - 65821) >> 16), byte((size - 65821) >> 8), byte(size - 65821)}
		case size >= 285:
			s, ext = 30, []byte{byte((size - 285) >> 8), byte(size - 285)}
		case size >= 29:
			s, ext = 29, []byte{byte(size - 29)}
		}
		if typ <= 7 {
			b.WriteByte(byte(typ<<5 | s))
		} else {
			b.WriteByte(byte(s))
			b.WriteByte(byte(typ - 7))
		}
		b.Write(ext)
	}
	writeUint := func(typ int, n uint64) {
		var buf [8]byte
		binary.BigEndian.PutUint64(buf[:], n)
		trimmed := bytes.TrimLeft(buf[:], "\x00")
		control(typ, len(trimmed))
		b.Write(trimmed)
	}
	switch x := v.(type) {
	case string:
		control(2, len(x))
		b.WriteString(x)
	case float64:
		control(3, 8)
		b.Write(binary.BigEndian.AppendUint64(nil, math.Float64bits(x)))
	case uint16:
		writeUint(5, uint64(x))
	case uint32:
		writeUint(6, uint64(x))
	case uint64:
		writeUint(9, x)
	case map[string]any:
		control(7, len(x))
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			encodeMMDB(b, k)
			encodeMMDB(b, x[k])
		}
	case []any:
		control(11, len(x))
		for _, e := range x {
			encodeMMDB(b, e)
		}
	default:
		panic("encodeMMDB: unsupported type")
	}
}

func TestMMDBWriterRoundTrip(t *testing.T) {
	// A record long enough to need the extended size encodings.
	long := strings.Repeat("x", 300)
	path := writeFile(t, t.TempDir(), "long.mmdb", buildMMDB(t, 4, "test", []mmdbEntry{
		{netip.MustParsePrefix("192.0.2.0/24"), map[string]any{"autonomous_system_number": uint32(64496), "autonomous_system_organization": long}},
	}))
	r, err := Open(Config{ASN: path})
	if err != nil {
		t.Fatal(err)
	}
	if res, err := r.Lookup(netip.MustParseAddr("192.0.2.1")); err != nil || res.ASOrg == nil || *res.ASOrg != long {
		t.Errorf("long string = %v, %v", res.ASOrg, err)
	}
}
