package ingest

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"github.com/nunchi-dev/nunchi/server/internal/h1cap"
	"github.com/nunchi-dev/nunchi/server/internal/h2cap"
	"github.com/nunchi-dev/nunchi/server/internal/netfp"
	"github.com/nunchi-dev/nunchi/server/internal/store"
	"github.com/nunchi-dev/nunchi/server/internal/syncap"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap"
)

// TLSMeta is the meta of a tls-clienthello capture: the records that carried the message (runs of
// equal records counted, alerts marked) and how many records the layout left out.
type TLSMeta struct {
	Records        []tlscap.Record `json:"records"`
	RecordsOmitted int             `json:"recordsOmitted,omitempty"`
}

// ConnDerived is everything derived from one connection's raw captures. It is a pure function of
// those captures, recomputed for derived/fingerprints.json and GET /conn.
type ConnDerived struct {
	ConnID    string `json:"connId"`
	Transport string `json:"transport"`
	Listener  string `json:"listener,omitempty"`
	// TLS is the decoded ClientHello with its record layout.
	TLS *TLSDerived `json:"tls,omitempty"`
	// HTTP2 is the decoded HTTP/2 preface capture.
	HTTP2 *h2cap.Preface `json:"http2,omitempty"`
	// HTTP1 is the decoded first HTTP/1.x request head.
	HTTP1 *h1cap.Request `json:"http1,omitempty"`
	// TCP is the decoded SYN (the first one when the client retransmitted it).
	TCP *TCPDerived `json:"tcp,omitempty"`
	// Fingerprints holds every enabled netfp adapter's result.
	Fingerprints map[string]netfp.Result `json:"fingerprints"`
	// Errors lists captures that did not decode.
	Errors []string `json:"errors,omitempty"`
}

// TLSDerived is the TLS part of ConnDerived.
type TLSDerived struct {
	Records        []tlscap.Record `json:"records"`
	RecordsOmitted int             `json:"recordsOmitted,omitempty"`
	ClientHello    tlscap.Raw      `json:"clientHello"`
}

// TCPDerived is the TCP part of ConnDerived.
type TCPDerived struct {
	SYN      syncap.Raw `json:"syn"`
	SYNCount int        `json:"synCount"`
}

// deriveConn decodes a connection's captures and computes its fingerprints.
func deriveConn(ctx context.Context, rec store.ConnRecord, blobs store.Blobs) (ConnDerived, error) {
	d := ConnDerived{ConnID: rec.ID, Transport: rec.Transport, Listener: rec.Listener}
	in := &netfp.Inputs{QUIC: rec.Transport == "quic"}
	seen := map[string]bool{}
	synCount := 0
	for _, c := range rec.Captures {
		if c.Kind == store.CaptureSYN {
			synCount++
		}
		if seen[c.Kind] {
			continue // a connection has one capture per kind; SYN retransmissions repeat it
		}
		seen[c.Kind] = true
		content, err := blobs.Get(ctx, c.SHA256)
		if err != nil {
			return d, fmt.Errorf("ingest: capture %s of %s: %w", c.Kind, rec.ID, err)
		}
		switch c.Kind {
		case store.CaptureTLSClientHello:
			var meta TLSMeta
			_ = json.Unmarshal(c.Meta, &meta)
			ch, err := tlscap.ParseClientHello(content)
			if err != nil {
				d.Errors = append(d.Errors, "tls-clienthello: "+err.Error())
				continue
			}
			var recordVersion uint16 // of the first handshake record; warning alerts may precede it
			for _, r := range meta.Records {
				if r.ContentType == 0 {
					recordVersion = r.Version
					break
				}
			}
			if meta.Records == nil {
				meta.Records = []tlscap.Record{}
			}
			in.ClientHello = ch
			d.TLS = &TLSDerived{Records: meta.Records, RecordsOmitted: meta.RecordsOmitted, ClientHello: ch.Raw(recordVersion)}
		case store.CaptureQUICInitial:
			// The capture's content is the ClientHello (quiccap), for ja4Quic. The other fields of
			// net.http3.quic are in its meta, and net.tls.clienthello is of TLS over TCP.
			var meta struct {
				Complete *bool `json:"complete"`
			}
			if _ = json.Unmarshal(c.Meta, &meta); meta.Complete != nil && !*meta.Complete {
				d.Errors = append(d.Errors, "quic-initial: the ClientHello is not complete, or not the one of the handshake")
				continue
			}
			ch, err := tlscap.ParseClientHello(content)
			if err != nil {
				d.Errors = append(d.Errors, "quic-initial: "+err.Error())
				continue
			}
			in.ClientHello = ch
		case store.CaptureHTTP2Preface:
			p, err := h2cap.ParsePreface(content)
			if err != nil {
				d.Errors = append(d.Errors, "h2-preface: "+err.Error())
				continue
			}
			in.HTTP2, d.HTTP2 = p, p
		case store.CaptureHTTP1Request:
			req, err := h1cap.ParseRequest(content)
			if err != nil {
				d.Errors = append(d.Errors, "h1-request: "+err.Error())
				continue
			}
			d.HTTP1 = req
		case store.CaptureSYN:
			syn, err := syncap.ParseSYN(content)
			if err != nil {
				d.Errors = append(d.Errors, "syn: "+err.Error())
				continue
			}
			in.SYN = syn
			d.TCP = &TCPDerived{SYN: syn.Raw()}
		}
	}
	if d.TCP != nil {
		d.TCP.SYNCount = synCount
	}
	d.Fingerprints = netfp.ComputeAll(in)
	return d, nil
}

// handleConn answers GET /conn with the network fingerprints of the requesting connection, the
// "what the site sees" view of the demo.
func (s *Service) handleConn(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	connID, ok := store.ConnIDFrom(ctx)
	if !ok {
		s.respondErr(w, r, fail(http.StatusNotFound, "no-connection", "this request did not arrive through the capture front server"))
		return
	}
	ctx, turn, err := s.turn(ctx, false)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	defer turn.leave()
	rec, ok, err := s.st.ConnRecord(ctx, connID)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	if !ok {
		s.respondErr(w, r, fail(http.StatusNotFound, "no-connection", "connection %s is not recorded", connID))
		return
	}
	d, err := s.derivedConn(ctx, rec, s.st.Blobs())
	var data []byte
	if err == nil {
		data, err = encodeJSON(d)
	}
	if err == nil {
		err = requestOf(ctx).hold(int64(len(data)))
	}
	turn.leave()
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	writeEncoded(w, http.StatusOK, data)
}

// derivedConn is deriveConn with a cache keyed by the connection's captures. A rebuild then
// re-derives only connections whose captures changed, not every connection of the session again.
func (s *Service) derivedConn(ctx context.Context, rec store.ConnRecord, blobs store.Blobs) (ConnDerived, error) {
	var key strings.Builder
	key.WriteString(rec.ID)
	size := int64(2 << 10)
	for _, c := range rec.Captures {
		size += c.Bytes
		key.WriteString("|" + c.Kind + ":" + c.SHA256)
	}
	if d, ok := s.derivedCache.get(key.String()); ok {
		return d, nil
	}
	d, err := deriveConn(ctx, rec, blobs)
	if err == nil {
		s.derivedCache.put(key.String(), d, size)
	}
	return d, err
}
