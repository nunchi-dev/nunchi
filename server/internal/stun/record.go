package stun

import (
	"encoding/base64"
	"encoding/hex"
	"time"

	pionstun "github.com/pion/stun/v3"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
)

// Record kinds in network/stun.jsonl.
const (
	KindSTUN     = "stun"
	KindTURNAuth = "turn-auth"
)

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

// Transaction is one STUN or TURN request as the probe received it: one line of
// network/stun.jsonl with kind "stun".
type Transaction struct {
	Kind      string `json:"kind"`
	At        string `json:"at"`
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

// Auth is the outcome of a TURN long-term-credential check: one line of network/stun.jsonl with
// kind "turn-auth".
type Auth struct {
	Kind      string `json:"kind"`
	At        string `json:"at"`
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
// well-formed STUN request or indication (responses, ChannelData, garbage).
func decodeTransaction(b []byte, at time.Time, instance, server, client string) (Transaction, bool) {
	if !pionstun.IsMessage(b) {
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
		Kind:          KindSTUN,
		At:            probe.Timestamp(at),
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
