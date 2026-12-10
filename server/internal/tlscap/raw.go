package tlscap

// Raw is the registry view of net.tls.clienthello (registry/signals.yaml): the decoded fields in
// wire order with GREASE values kept, plus the resumption fields of net.tls.resumption. Lists
// are never null so that the JSON shape does not depend on which extensions were present; the
// extensions list tells whether an extension was sent.
type Raw struct {
	RecordVersion       uint16   `json:"recordVersion"`
	HandshakeVersion    uint16   `json:"handshakeVersion"`
	CipherSuites        []uint16 `json:"cipherSuites"`
	Extensions          []uint16 `json:"extensions"`
	SupportedGroups     []uint16 `json:"supportedGroups"`
	KeyShareGroups      []uint16 `json:"keyShareGroups"`
	SignatureAlgorithms []uint16 `json:"signatureAlgorithms"`
	SupportedVersions   []uint16 `json:"supportedVersions"`
	ALPN                []string `json:"alpn"`
	ECPointFormats      []int    `json:"ecPointFormats"`
	SNIPresent          bool     `json:"sniPresent"`
	PaddingLength       *int     `json:"paddingLength"`

	// Fields beyond the registry list (proposed in docs/proposals/W3-contract.md).
	KeyShares               []KeyShare    `json:"keyShares"`
	SignatureAlgorithmsCert []uint16      `json:"signatureAlgorithmsCert"`
	PSKKeyExchangeModes     []int         `json:"pskKeyExchangeModes"`
	CompressCertificate     []uint16      `json:"compressCertificate"`
	ApplicationSettings     []string      `json:"applicationSettings"`
	DelegatedCredentials    []uint16      `json:"delegatedCredentials"`
	RecordSizeLimit         *uint16       `json:"recordSizeLimit"`
	ECH                     *ECH          `json:"ech"`
	CompressionMethods      []int         `json:"compressionMethods"`
	SessionIDLength         int           `json:"sessionIdLength"`
	SessionTicketLength     int           `json:"sessionTicketLength"`
	PSKIdentities           []PSKIdentity `json:"pskIdentities"`
	EarlyData               bool          `json:"earlyData"`
	MalformedExtensions     []uint16      `json:"malformedExtensions"`
	TrailingData            int           `json:"trailingData"`
	// SessionIDTooLong flags a session id above 32 bytes (sessionIdLength has its length). Unlike
	// the fields above it is omitted when false, so that the view of a well-formed ClientHello
	// keeps its shape.
	SessionIDTooLong bool `json:"sessionIdTooLong,omitempty"`
}

// Raw returns the registry view. recordVersion is the record-layer version of the first handshake
// record (Capture.RecordVersion); pass 0 when only the handshake message is available.
func (ch *ClientHello) Raw(recordVersion uint16) Raw {
	raw := Raw{
		RecordVersion:           recordVersion,
		HandshakeVersion:        ch.Version,
		CipherSuites:            nonNil(ch.CipherSuites),
		Extensions:              nonNil(ch.ExtensionTypes()),
		SupportedGroups:         nonNil(ch.SupportedGroups),
		SignatureAlgorithms:     nonNil(ch.SignatureAlgorithms),
		SupportedVersions:       nonNil(ch.SupportedVersions),
		ALPN:                    nonNil(ch.ALPN),
		ECPointFormats:          ints(ch.ECPointFormats),
		SNIPresent:              ch.Has(ExtServerName),
		PaddingLength:           ch.PaddingLength,
		KeyShares:               nonNil(ch.KeyShares),
		SignatureAlgorithmsCert: nonNil(ch.SignatureAlgorithmsCert),
		PSKKeyExchangeModes:     ints(ch.PSKKeyExchangeModes),
		CompressCertificate:     nonNil(ch.CompressCertificate),
		ApplicationSettings:     nonNil(ch.ApplicationSettings),
		DelegatedCredentials:    nonNil(ch.DelegatedCredentials),
		ECH:                     ch.ECH,
		CompressionMethods:      ints(ch.CompressionMethods),
		SessionIDLength:         len(ch.SessionID),
		SessionTicketLength:     ch.SessionTicketLength,
		PSKIdentities:           nonNil(ch.PSKIdentities),
		EarlyData:               ch.Has(ExtEarlyData),
		MalformedExtensions:     nonNil(ch.Malformed),
		TrailingData:            ch.TrailingData,
		SessionIDTooLong:        ch.SessionIDTooLong,
	}
	raw.KeyShareGroups = make([]uint16, len(ch.KeyShares))
	for i, ks := range ch.KeyShares {
		raw.KeyShareGroups[i] = ks.Group
	}
	if ch.Has(ExtRecordSizeLimit) {
		limit := ch.RecordSizeLimit
		raw.RecordSizeLimit = &limit
	}
	return raw
}

func nonNil[T any](v []T) []T {
	if v == nil {
		return []T{}
	}
	return v
}

func ints(b []uint8) []int {
	v := make([]int, len(b))
	for i, x := range b {
		v[i] = int(x)
	}
	return v
}
