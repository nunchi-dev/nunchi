package ingest

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/nunchi-dev/nunchi/server/internal/bundle"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/netfp"
	"github.com/nunchi-dev/nunchi/server/internal/store"
	"github.com/nunchi-dev/nunchi/server/internal/syncap"
)

// captureFile names the bundle files of each capture kind (docs/specs/evidence-bundle.md).
var captureFile = map[string]string{
	store.CaptureTLSClientHello: "network/tls-clienthello",
	store.CaptureHTTP2Preface:   "network/h2-preface",
	store.CaptureHTTP1Request:   "network/h1-request",
	store.CaptureQUICInitial:    "network/quic-initial",
}

// blobExt maps client blob media types to file extensions.
var blobExt = map[string]string{
	"image/png":                        "png",
	"application/vnd.nunchi.pcm-f32le": "f32",
	"application/vnd.nunchi.rgba8":     "rgba",
	"audio/wav":                        "wav",
	"application/json":                 "json",
	"application/x-ndjson":             "jsonl",
	"text/plain":                       "txt",
	"application/sdp":                  "sdp",
}

// SegmentLine is one line of client/segments.jsonl: an accepted payload's envelope (everything but
// its signal results and inline blob data) and the number of lines it contributed to
// client/signals.jsonl, in order.
type SegmentLine struct {
	PayloadID   string          `json:"payloadId"`
	ReceivedAt  string          `json:"receivedAt"`
	ConnID      string          `json:"connId,omitempty"`
	SignalCount int             `json:"signalCount"`
	Envelope    json.RawMessage `json:"envelope"`
}

// ConnLine is one line of network/connections.jsonl: a connection of the session and the files
// that hold its captures.
type ConnLine struct {
	ConnID     string            `json:"connId"`
	Transport  string            `json:"transport"`
	Listener   string            `json:"listener,omitempty"`
	Local      string            `json:"local"`
	Remote     string            `json:"remote"`
	AcceptedAt string            `json:"acceptedAt"`
	Sessions   []string          `json:"sessions"`
	Files      map[string]string `json:"files"`
	// SYNPackets are the indices of the connection's SYN packets in network/syn.pcapng.
	SYNPackets []int           `json:"synPackets,omitempty"`
	Captures   []store.Capture `json:"captures"`
}

// Fingerprints is derived/fingerprints.json.
type Fingerprints struct {
	Algorithms  map[string]string `json:"algorithms"`
	Connections []ConnDerived     `json:"connections"`
}

// builder accumulates bundle files; contents go to the blob store.
type builder struct {
	ctx   context.Context
	blobs store.Blobs
	files map[string]contract.FileEntry
}

func (b *builder) add(path, mediaType, role string, content []byte, occurrences int) error {
	digest, err := b.blobs.Put(b.ctx, content)
	if err != nil {
		return err
	}
	b.ref(path, mediaType, role, digest, int64(len(content)), occurrences)
	return nil
}

func (b *builder) ref(path, mediaType, role, digest string, size int64, occurrences int) {
	f := contract.FileEntry{Path: path, SHA256: digest, MediaType: mediaType, Bytes: size, Role: role}
	if occurrences > 1 {
		f.Occurrences = occurrences
	}
	b.files[path] = f
}

func jsonLines[T any](items []T) ([]byte, error) {
	var buf bytes.Buffer
	for _, it := range items {
		line, err := marshalNoEscape(it)
		if err != nil {
			return nil, err
		}
		buf.Write(line)
		buf.WriteByte('\n')
	}
	return buf.Bytes(), nil
}

// RebuildBundle assembles the session's evidence bundle from the current state, seals it, stores
// the manifest in the blob store and points the session at it. It returns the number of segments.
// Rebuilding the same state yields the same manifest bytes.
func (s *Service) RebuildBundle(ctx context.Context, sid string) (int, error) {
	unlock := s.lockSession(sid)
	defer unlock()
	m, err := s.assemble(ctx, sid)
	if err != nil || m == nil {
		return 0, err
	}
	data, err := bundle.EncodeManifest(m)
	if err != nil {
		return 0, err
	}
	if err := s.v.Validate(SchemaEvidenceBundle, data); err != nil {
		return 0, fmt.Errorf("ingest: assembled manifest violates the schema: %w", err)
	}
	digest, err := s.st.Blobs().Put(ctx, data)
	if err != nil {
		return 0, err
	}
	if s.cfg.IndexDir != "" {
		if err := writeIndex(s.cfg.IndexDir, sid, digest); err != nil {
			return 0, err
		}
	}
	return len(m.Segments), s.st.SetBundle(ctx, sid, digest)
}

// writeIndex records the latest manifest digest of a session in dir, atomically.
func writeIndex(dir, sid, digest string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	_, werr := tmp.WriteString(digest + "\n")
	cerr := tmp.Close()
	if werr != nil || cerr != nil {
		os.Remove(tmp.Name())
		return errors.Join(werr, cerr)
	}
	return os.Rename(tmp.Name(), filepath.Join(dir, store.SafeName(sid)))
}

// IndexedManifest reads the manifest digest that writeIndex recorded for a session.
func IndexedManifest(dir, sid string) (string, error) {
	data, err := os.ReadFile(filepath.Join(dir, store.SafeName(sid)))
	if err != nil {
		return "", err
	}
	digest := strings.TrimSpace(string(data))
	if !store.ValidDigest(digest) {
		return "", fmt.Errorf("ingest: index entry for %s is corrupt", sid)
	}
	return digest, nil
}

// Manifest returns the session's latest sealed manifest.
func (s *Service) Manifest(ctx context.Context, sid string) (*contract.BundleManifest, bool, error) {
	digest, ok, err := s.st.BundleOf(ctx, sid)
	if err != nil || !ok {
		return nil, ok, err
	}
	data, err := s.st.Blobs().Get(ctx, digest)
	if err != nil {
		return nil, false, err
	}
	var m contract.BundleManifest
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, false, err
	}
	return &m, true, nil
}

// assemble builds the manifest of a session; nil when there is nothing to bundle.
func (s *Service) assemble(ctx context.Context, sid string) (*contract.BundleManifest, error) {
	sess, ok, err := s.st.Session(ctx, sid)
	if err != nil {
		return nil, err
	}
	segs, err := s.st.Segments(ctx, sid)
	if err != nil {
		return nil, err
	}
	conns, err := s.st.SessionConns(ctx, sid)
	if err != nil {
		return nil, err
	}
	obs, err := s.st.SessionObservations(ctx, sid)
	if err != nil {
		return nil, err
	}
	if len(segs) == 0 && len(conns) == 0 && len(obs) == 0 {
		return nil, nil
	}
	if !ok {
		sess = store.Session{SID: sid, CreatedAt: s.now()}
	}
	b := &builder{ctx: ctx, blobs: s.st.Blobs(), files: map[string]contract.FileEntry{}}
	collectors := map[contract.CollectorRef]bool{}
	serverSignal := func(id string) {
		if m, ok := s.registry[id]; ok {
			collectors[contract.CollectorRef{ID: id, Version: m.Version}] = true
		}
	}

	m := &contract.BundleManifest{
		BundleVersion: 1, SessionID: sid, CreatedAt: formatTime(sess.CreatedAt), ConsentLevel: "T0",
		Origin: s.cfg.Origin, Server: s.cfg.Server, RegistryVersion: contract.RegistryVersion,
		Algorithms: netfp.Algorithms(), RetainUntil: formatTime(sess.CreatedAt.Add(s.cfg.Retention)),
	}
	if s.cfg.Origin != "visitor" && len(s.cfg.Env) > 0 {
		m.Env = s.cfg.Env
	}

	// Client side: one segment per accepted payload.
	if len(segs) > 0 {
		var signals bytes.Buffer
		lines := make([]SegmentLine, 0, len(segs))
		blobRefs := map[string]store.BlobRef{}
		blobCount := map[string]int{}
		perms := map[string]bool{}
		for _, seg := range segs {
			chunk, err := b.blobs.Get(ctx, seg.Signals)
			if err != nil {
				return nil, fmt.Errorf("ingest: signals of %s: %w", seg.PayloadID, err)
			}
			signals.Write(chunk)
			envelope, err := b.blobs.Get(ctx, seg.Envelope)
			if err != nil {
				return nil, fmt.Errorf("ingest: envelope of %s: %w", seg.PayloadID, err)
			}
			lines = append(lines, SegmentLine{PayloadID: seg.PayloadID, ReceivedAt: formatTime(seg.ReceivedAt), ConnID: seg.ConnID, SignalCount: seg.SignalCount, Envelope: envelope})
			m.Segments = append(m.Segments, contract.Segment{PayloadID: seg.PayloadID, Mode: seg.Mode, PlanID: seg.PlanID, ReceivedAt: formatTime(seg.ReceivedAt), Attempt: seg.Attempt})
			for _, c := range seg.Collectors {
				collectors[c] = true
			}
			for _, ref := range seg.Blobs {
				blobRefs[ref.SHA256] = ref
				blobCount[ref.SHA256]++
			}
			for _, p := range seg.GrantedPermissions {
				perms[p] = true
			}
		}
		last := segs[len(segs)-1]
		m.SDK, m.RegistryVersion = last.SDK, last.RegistryVersion
		if last.ConsentLevel != "" {
			m.ConsentLevel = last.ConsentLevel
		} else {
			m.ConsentLevel = defaultConsent
		}
		for p := range perms {
			m.GrantedPermissions = append(m.GrantedPermissions, p)
		}
		slices.Sort(m.GrantedPermissions)
		if err := b.add("client/signals.jsonl", "application/x-ndjson", bundle.RoleClientRaw, signals.Bytes(), 0); err != nil {
			return nil, err
		}
		segData, err := jsonLines(lines)
		if err != nil {
			return nil, err
		}
		if err := b.add("client/segments.jsonl", "application/x-ndjson", bundle.RoleClientRaw, segData, 0); err != nil {
			return nil, err
		}
		for digest, ref := range blobRefs {
			if has, err := b.blobs.Has(ctx, digest); err != nil {
				return nil, err
			} else if !has {
				continue // an upload that has not arrived yet; the next rebuild includes it
			}
			ext := blobExt[ref.MediaType]
			if ext == "" {
				ext = "bin"
			}
			b.ref("client/blobs/"+digest+"."+ext, ref.MediaType, bundle.RoleClientBlob, digest, ref.Bytes, blobCount[digest])
		}
	}

	// Network side: captures grouped by content, SYN packets, connection index, observations.
	if err := s.addNetwork(ctx, b, conns, obs, serverSignal); err != nil {
		return nil, err
	}

	for ref := range collectors {
		m.Collectors = append(m.Collectors, ref)
	}
	slices.SortFunc(m.Collectors, func(a, c contract.CollectorRef) int {
		return cmp.Or(cmp.Compare(a.ID, c.ID), cmp.Compare(a.Version, c.Version))
	})
	if m.Collectors == nil {
		m.Collectors = []contract.CollectorRef{}
	}
	for _, f := range b.files {
		m.Files = append(m.Files, f)
	}
	if err := bundle.Seal(m, s.cfg.Signer); err != nil {
		return nil, err
	}
	return m, nil
}

func (s *Service) addNetwork(ctx context.Context, b *builder, conns []store.ConnRecord, obs []store.Observation, serverSignal func(string)) error {
	type distinct struct {
		path        string
		occurrences int
		capture     store.Capture
	}
	byContent := map[string]map[string]*distinct{} // kind → digest → file
	order := map[string][]string{}                 // kind → digests in order of first observation
	var synPackets []syncap.Packet
	var connLines []ConnLine
	var derived []ConnDerived

	for _, rec := range conns {
		line := ConnLine{
			ConnID: rec.ID, Transport: rec.Transport, Listener: rec.Listener, Local: rec.Local, Remote: rec.Remote,
			AcceptedAt: formatTime(rec.AcceptedAt), Sessions: rec.Sessions, Files: map[string]string{}, Captures: rec.Captures,
		}
		counted := map[string]bool{}
		for _, c := range rec.Captures {
			if c.Kind == store.CaptureSYN {
				content, err := b.blobs.Get(ctx, c.SHA256)
				if err != nil {
					return err
				}
				line.SYNPackets = append(line.SYNPackets, len(synPackets))
				synPackets = append(synPackets, syncap.Packet{LinkType: syncap.LinkTypeRaw, Data: content, At: c.At})
				line.Files[c.Kind] = "network/syn.pcapng"
				continue
			}
			if byContent[c.Kind] == nil {
				byContent[c.Kind] = map[string]*distinct{}
			}
			d := byContent[c.Kind][c.SHA256]
			if d == nil {
				base := captureFile[c.Kind]
				if base == "" {
					base = "network/" + c.Kind
				}
				path := base + ".bin"
				if n := len(order[c.Kind]); n > 0 {
					path = base + "-" + strconv.Itoa(n+1) + ".bin"
				}
				d = &distinct{path: path, capture: c}
				byContent[c.Kind][c.SHA256] = d
				order[c.Kind] = append(order[c.Kind], c.SHA256)
			}
			if !counted[c.Kind+c.SHA256] {
				d.occurrences++
				counted[c.Kind+c.SHA256] = true
			}
			line.Files[c.Kind] = d.path
		}
		connLines = append(connLines, line)
		dc, err := deriveConn(ctx, rec, b.blobs)
		if err != nil {
			return err
		}
		derived = append(derived, dc)

		for kind := range line.Files {
			switch kind {
			case store.CaptureTLSClientHello:
				serverSignal("net.tls.clienthello")
				serverSignal("net.tls.resumption")
			case store.CaptureHTTP2Preface:
				serverSignal("net.http2.frames")
				serverSignal("net.http.headers")
			case store.CaptureHTTP1Request:
				serverSignal("net.http.headers")
			case store.CaptureSYN:
				serverSignal("net.tcp.syn")
			case store.CaptureQUICInitial:
				serverSignal("net.http3.quic")
			}
		}
		for _, o := range rec.Observations {
			obs = append(obs, o)
		}
	}
	for kind, digests := range order {
		for _, digest := range digests {
			d := byContent[kind][digest]
			b.ref(d.path, d.capture.MediaType, bundle.RoleNetworkRaw, digest, d.capture.Bytes, d.occurrences)
		}
	}
	if len(synPackets) > 0 {
		var pcap bytes.Buffer
		if err := syncap.WritePCAPNG(&pcap, synPackets); err != nil {
			return err
		}
		if err := b.add("network/syn.pcapng", syncap.MediaTypePCAPNG, bundle.RoleNetworkRaw, pcap.Bytes(), 0); err != nil {
			return err
		}
	}
	if len(connLines) > 0 {
		serverSignal("storage.session-correlation")
		data, err := jsonLines(connLines)
		if err != nil {
			return err
		}
		if err := b.add("network/connections.jsonl", "application/x-ndjson", bundle.RoleNetworkRaw, data, 0); err != nil {
			return err
		}
	}
	slices.SortStableFunc(obs, func(a, c store.Observation) int { return a.At.Compare(c.At) })
	byKind := map[string][]store.Observation{}
	for _, o := range obs {
		byKind[o.Kind] = append(byKind[o.Kind], o)
		if o.Signal != "" {
			serverSignal(o.Signal)
		}
	}
	for kind, list := range byKind {
		data, err := jsonLines(list)
		if err != nil {
			return err
		}
		if err := b.add("network/"+kind+".jsonl", "application/x-ndjson", bundle.RoleNetworkRaw, data, 0); err != nil {
			return err
		}
	}
	if len(derived) > 0 {
		data, err := marshalNoEscape(Fingerprints{Algorithms: netfp.Algorithms(), Connections: derived})
		if err != nil {
			return err
		}
		if err := b.add("derived/fingerprints.json", "application/json", bundle.RoleDerivedCache, append(data, '\n'), 0); err != nil {
			return err
		}
	}
	return nil
}
