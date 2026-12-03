// Package ipintel looks up what operator-configured IP intelligence sources say about a client
// address, for the net.ip.intel signal (catalog N1): the autonomous system announcing it (number,
// organisation, connection type), its geolocation, and whether it is on a Tor exit, VPN, proxy or
// hosting list.
//
// The sources are files the operator downloads and refreshes; README.md lists sources whose
// licences allow that. Nunchi ships no IP data. A field whose source is not configured is null:
// for the list flags null means "no list", false means "listed nowhere". Every lookup carries the
// identity of the sources it used (file name, SHA-256, build or modification time), and the front
// server records it when it accepts the connection, so the evidence keeps what the data said then.
package ipintel

import (
	"errors"
	"fmt"
	"net/netip"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
)

const (
	// Kind is the observation kind of a lookup (network/ip-intel.jsonl in a bundle).
	Kind = "ip-intel"
	// Signal is the registry signal that lookups feed.
	Signal = "net.ip.intel"
)

// Result fields that address lists set.
const (
	ListTor     = "tor"
	ListVPN     = "vpn"
	ListProxy   = "proxy"
	ListHosting = "hosting"
)

// ListFields are the Result fields an address list can set.
var ListFields = []string{ListTor, ListVPN, ListProxy, ListHosting}

// Result is one lookup: the raw fields of net.ip.intel for one address. Pointer fields are null
// when no configured source gives a value.
type Result struct {
	// IP is the address, without zone and with IPv4-mapped IPv6 addresses unmapped.
	IP        string `json:"ip"`
	IPVersion int    `json:"ipVersion"`
	// Prefix is the /24 (IPv4) or /48 (IPv6) network of IP.
	Prefix string `json:"prefix"`

	// ASN, ASOrg and ASNetwork come from the ASN source. ASNetwork is the network of the matching
	// record (MMDB) or the largest CIDR block of the matching range that holds IP (IPtoASN).
	ASN       *uint32 `json:"asn"`
	ASOrg     *string `json:"asOrg"`
	ASNetwork *string `json:"asNetwork"`
	// ASNType is the type of the first ASN list (in configuration order) that holds ASN.
	ASNType *string `json:"asnType"`

	// Geolocation, from the geo source.
	Country          *string  `json:"country"`
	City             *string  `json:"city"`
	Latitude         *float64 `json:"latitude"`
	Longitude        *float64 `json:"longitude"`
	AccuracyRadiusKm *uint32  `json:"accuracyRadiusKm"`

	// List membership: true when any list configured for the field holds IP.
	Tor     *bool `json:"tor"`
	VPN     *bool `json:"vpn"`
	Proxy   *bool `json:"proxy"`
	Hosting *bool `json:"hosting"`

	// Sources identifies every configured source at lookup time: asn, geo, the ASN lists and the
	// address lists, in configuration order.
	Sources []SourceInfo `json:"sources"`
}

// SourceInfo identifies one loaded source file.
type SourceInfo struct {
	// Field is the Result field the source feeds: asn, geo, asnType, tor, vpn, proxy or hosting.
	Field string `json:"field"`
	// Value is the asnType an ASN list assigns.
	Value string `json:"value,omitempty"`
	// Name is the base name of the file.
	Name string `json:"name"`
	// Format is mmdb, ip2asn-tsv, address-list or asn-list.
	Format string `json:"format"`
	// SHA256 and Bytes describe the file as stored (compressed when it is gzip).
	SHA256 string `json:"sha256"`
	Bytes  int64  `json:"bytes"`
	// Entries counts the ranges, networks or ASNs read (not set for MMDB).
	Entries int `json:"entries,omitempty"`
	// DatabaseType is the MMDB metadata database_type.
	DatabaseType string `json:"databaseType,omitempty"`
	// UpdatedAt is the MMDB build time, or else the file's modification time.
	UpdatedAt string `json:"updatedAt"`
}

// Source assigns a file to a value: an asnType for ASN lists, a Result field for address lists.
type Source struct {
	Value string
	Path  string
}

// ParseSource parses "value=path", the form of the command-line flags.
func ParseSource(s string) (Source, error) {
	value, path, ok := strings.Cut(s, "=")
	if !ok || value == "" || path == "" {
		return Source{}, fmt.Errorf("ipintel: %q is not value=path", s)
	}
	return Source{Value: value, Path: path}, nil
}

// Config names the source files. Every source is optional.
type Config struct {
	// ASN is an MMDB file with ASN records or an IPtoASN TSV file; either may be gzip-compressed.
	ASN string
	// Geo is an MMDB file with geolocation records; it may be gzip-compressed.
	Geo string
	// ASNTypes are ASN lists; each assigns its Value as asnType to the ASNs it holds.
	ASNTypes []Source
	// Lists are address lists; each sets the Result field named by its Value (ListFields). Several
	// lists for one field are merged.
	Lists []Source
}

// Empty reports whether no source is configured.
func (c Config) Empty() bool {
	return c.ASN == "" && c.Geo == "" && len(c.ASNTypes) == 0 && len(c.Lists) == 0
}

var typeRE = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)

func (c Config) validate() error {
	for _, s := range c.ASNTypes {
		if !typeRE.MatchString(s.Value) {
			return fmt.Errorf("ipintel: ASN type %q must match %s", s.Value, typeRE)
		}
		if s.Path == "" {
			return fmt.Errorf("ipintel: ASN type %q has no file", s.Value)
		}
	}
	for _, s := range c.Lists {
		if !slices.Contains(ListFields, s.Value) {
			return fmt.Errorf("ipintel: list field %q is not one of %s", s.Value, strings.Join(ListFields, ", "))
		}
		if s.Path == "" {
			return fmt.Errorf("ipintel: list %q has no file", s.Value)
		}
	}
	return nil
}

// Resolver answers lookups from the configured sources. It is safe for concurrent use; Refresh
// swaps in sources whose files changed while lookups continue on the previous ones.
type Resolver struct {
	cfg   Config
	mu    sync.Mutex // serialises Refresh
	state atomic.Pointer[state]
}

type state struct {
	asn, geo *loaded // nil when not configured
	asnTypes []*loaded
	lists    []*loaded
}

// Open loads every configured source; it fails if any cannot be read or parsed.
func Open(cfg Config) (*Resolver, error) {
	if err := cfg.validate(); err != nil {
		return nil, err
	}
	r := &Resolver{cfg: cfg}
	st, err := r.reload(&state{}, true)
	if err != nil {
		return nil, err
	}
	r.state.Store(st)
	return r, nil
}

// Refresh reloads the sources whose files changed size or modification time. A source that fails
// to reload keeps its previous content; the errors are returned together.
func (r *Resolver) Refresh() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	st, err := r.reload(r.state.Load(), false)
	r.state.Store(st)
	return err
}

// reload returns a state with every source loaded (all) or with the changed ones reloaded.
func (r *Resolver) reload(old *state, all bool) (*state, error) {
	var errs []error
	get := func(cur *loaded, field, value, path string, kind sourceKind) *loaded {
		if !all && cur != nil && !cur.changed() {
			return cur
		}
		l, err := load(field, value, path, kind)
		if err != nil {
			errs = append(errs, err)
			return cur
		}
		return l
	}
	at := func(list []*loaded, i int) *loaded {
		if i < len(list) {
			return list[i]
		}
		return nil
	}
	st := &state{}
	if r.cfg.ASN != "" {
		st.asn = get(old.asn, "asn", "", r.cfg.ASN, kindASN)
	}
	if r.cfg.Geo != "" {
		st.geo = get(old.geo, "geo", "", r.cfg.Geo, kindGeo)
	}
	for i, s := range r.cfg.ASNTypes {
		st.asnTypes = append(st.asnTypes, get(at(old.asnTypes, i), "asnType", s.Value, s.Path, kindASNList))
	}
	for i, s := range r.cfg.Lists {
		st.lists = append(st.lists, get(at(old.lists, i), s.Value, "", s.Path, kindAddressList))
	}
	return st, errors.Join(errs...)
}

// Sources returns the identity of every loaded source.
func (r *Resolver) Sources() []SourceInfo {
	return r.state.Load().sources()
}

func (st *state) sources() []SourceInfo {
	out := []SourceInfo{}
	for _, l := range st.all() {
		out = append(out, l.info)
	}
	return out
}

func (st *state) all() []*loaded {
	out := make([]*loaded, 0, 2+len(st.asnTypes)+len(st.lists))
	for _, group := range [][]*loaded{{st.asn, st.geo}, st.asnTypes, st.lists} {
		for _, l := range group {
			if l != nil {
				out = append(out, l)
			}
		}
	}
	return out
}

// Basic returns the fields known from the address alone, every source field null.
func Basic(addr netip.Addr) Result {
	addr = addr.Unmap().WithZone("")
	version, bits := 6, 48
	if addr.Is4() {
		version, bits = 4, 24
	}
	prefix, _ := addr.Prefix(bits)
	return Result{IP: addr.String(), IPVersion: version, Prefix: prefix.String(), Sources: []SourceInfo{}}
}

// Lookup returns what the sources say about addr. Lookup errors of a source (a damaged MMDB)
// leave its fields null and are returned for logging.
func (r *Resolver) Lookup(addr netip.Addr) (Result, error) { return r.state.Load().lookup(addr) }

// Snapshot pins the sources loaded now. Every lookup through it answers from them, whatever a
// Refresh swaps in meanwhile, so Sources names exactly the sources its answers came from.
type Snapshot struct{ st *state }

// Snapshot returns the sources loaded now.
func (r *Resolver) Snapshot() *Snapshot { return &Snapshot{st: r.state.Load()} }

// Lookup is Resolver.Lookup against the pinned sources.
func (s *Snapshot) Lookup(addr netip.Addr) (Result, error) { return s.st.lookup(addr) }

// Sources returns the identity of the pinned sources.
func (s *Snapshot) Sources() []SourceInfo { return s.st.sources() }

func (st *state) lookup(addr netip.Addr) (Result, error) {
	res := Basic(addr)
	addr = addr.Unmap().WithZone("")
	res.Sources = st.sources()
	var errs []error

	if st.asn != nil {
		asn, err := st.asn.lookupASN(addr)
		if err != nil {
			errs = append(errs, err)
		}
		if asn.ok {
			res.ASN = &asn.number
			if asn.org != "" {
				res.ASOrg = &asn.org
			}
			if asn.network.IsValid() {
				s := asn.network.String()
				res.ASNetwork = &s
			}
			for _, l := range st.asnTypes {
				if _, hit := l.asns[asn.number]; hit {
					v := l.info.Value
					res.ASNType = &v
					break
				}
			}
		}
	}
	if st.geo != nil {
		geo, err := st.geo.lookupGeo(addr)
		if err != nil {
			errs = append(errs, err)
		}
		res.Country, res.City, res.Latitude, res.Longitude, res.AccuracyRadiusKm = geo.country, geo.city, geo.latitude, geo.longitude, geo.accuracy
	}
	for _, l := range st.lists {
		hit := l.addrs.contains(addr)
		var field **bool
		switch l.info.Field {
		case ListTor:
			field = &res.Tor
		case ListVPN:
			field = &res.VPN
		case ListProxy:
			field = &res.Proxy
		case ListHosting:
			field = &res.Hosting
		default:
			continue
		}
		if *field == nil || hit {
			*field = &hit
		}
	}
	return res, errors.Join(errs...)
}
