package stun

import (
	"encoding/base64"
	"encoding/hex"

	pionstun "github.com/pion/stun/v3"
)

// Record types in network/stun.jsonl (the "type" member of an observation's data).
const (
	TypeMessage  = "message"
	TypeTURNAuth = "turn-auth"
)

// maxMessage is the longest STUN message the module reads and records, in bytes: the size of the
// buffer pion reads datagrams into (turn.ServerConfig.InboundMTU; 1600 is also its default).
// Browsers send requests of about a hundred bytes. The bound keeps a record under 12 KiB of JSON:
// the base64 of the message, and a USERNAME or SOFTWARE value of characters that take six bytes
// each in JSON. The store takes at most probe.MaxObservationBytes per observation.
const maxMessage = 1600

// How a record was tied to a session.
const (
	// AttributedByCredential: the request itself carried the verified TURN username.
	AttributedByCredential = "credential"
	// AttributedBySource: the request came from a source address that authenticated with the
	// session's credentials at the same probe address within the attribution window.
	AttributedBySource = "source-address"
	// Unattributed: no session could be determined.
	Unattributed = "none"
)

// Transaction is one STUN or TURN request as the probe received it: the data of a "stun"
// observation with type "message". The observation's time is when the request arrived.
type Transaction struct {
	Type      string `json:"type"`
	Instance  string `json:"instance"`
	Transport string `json:"transport"`
	// Server is the probe address the request was sent to.
	Server string `json:"server"`
	// Client is the request's source address as the probe saw it: the client's mapped
	// (server-reflexive) address.
	Client        string `json:"client"`
	Method        string `json:"method"`
	MethodCode    uint16 `json:"methodCode"`
	Class         string `json:"class"`
	TransactionID string `json:"transactionId"`
	// Attributes lists the attribute types in wire order.
	Attributes []uint16 `json:"attributes"`
	Username   string   `json:"username,omitempty"`
	Software   string   `json:"software,omitempty"`
	// Raw is the message exactly as received, base64.
	Raw         string `json:"raw"`
	Attribution string `json:"attribution"`
}

// Auth is the outcome of a TURN long-term-credential check: the data of a "stun" observation
// with type "turn-auth".
type Auth struct {
	Type      string `json:"type"`
	Instance  string `json:"instance"`
	Transport string `json:"transport"`
	Server    string `json:"server"`
	Client    string `json:"client"`
	Method    string `json:"method"`
	Username  string `json:"username"`
	Realm     string `json:"realm"`
	Verdict   bool   `json:"verdict"`
}

// decodeTransaction parses a STUN message. It returns false for anything that is not a
// well-formed STUN request or indication of at most maxMessage bytes (responses, ChannelData,
// garbage).
func decodeTransaction(b []byte, instance, server, client string) (Transaction, bool) {
	if len(b) > maxMessage || !pionstun.IsMessage(b) {
		return Transaction{}, false
	}
	raw := append([]byte(nil), b...)
	m := &pionstun.Message{Raw: raw}
	if err := m.Decode(); err != nil {
		return Transaction{}, false
	}
	switch m.Type.Class {
	case pionstun.ClassRequest, pionstun.ClassIndication:
	default:
		return Transaction{}, false
	}
	tx := Transaction{
		Type:          TypeMessage,
		Instance:      instance,
		Transport:     "udp",
		Server:        server,
		Client:        client,
		Method:        m.Type.Method.String(),
		MethodCode:    uint16(m.Type.Method),
		Class:         m.Type.Class.String(),
		TransactionID: hex.EncodeToString(m.TransactionID[:]),
		Attributes:    make([]uint16, 0, len(m.Attributes)),
		Raw:           base64.StdEncoding.EncodeToString(raw),
		Attribution:   Unattributed,
	}
	for _, a := range m.Attributes {
		tx.Attributes = append(tx.Attributes, uint16(a.Type))
	}
	var user pionstun.Username
	if user.GetFrom(m) == nil {
		tx.Username = user.String()
	}
	var sw pionstun.Software
	if sw.GetFrom(m) == nil {
		tx.Software = sw.String()
	}
	return tx, true
}
