package ingest

import (
	"bytes"
	"cmp"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/nunchi-dev/nunchi/server/internal/bundle"
	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/netfp"
	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
	"github.com/nunchi-dev/nunchi/server/internal/syncap"
)

// captureFile names the bundle files of each capture kind (docs/specs/evidence-bundle.md).
var captureFile = map[string]string{
	store.CaptureTLSClientHello: "network/tls-clienthello",
	store.CaptureHTTP2Preface:   "network/h2-preface",
	store.CaptureHTTP1Request:   "network/h1-request",
	store.CaptureTLSRecords:     "network/tls-records",
	store.CaptureQUICInitial:    "network/quic-initial",
	store.CaptureHTTP3Settings:  "network/h3-settings",
}

// blobExt maps client blob media types to file extensions.
var blobExt = map[string]string{
	"image/png":                           "png",
	"application/vnd.nunchi.pcm-f32le":    "f32",
	"application/vnd.nunchi.f32le":        "f32",
	"application/vnd.nunchi.events-f64le": "f64",
	"application/vnd.nunchi.rgba8":        "rgba",
	"audio/wav":                           "wav",
	"application/json":                    "json",
	"application/x-ndjson":                "jsonl",
	"text/plain":                          "txt",
	"application/sdp":                     "sdp",
}

// NetworkDerivedPath is the capture server's derived document (docs/specs/evidence-bundle.md,
// "Derived documents").
const NetworkDerivedPath = "derived/network.json"

// ConnLine is one line of network/connections.jsonl: a connection of the session and the files
// that hold its captures.
type ConnLine struct {
	ConnID     string   `json:"connId"`
	Transport  string   `json:"transport"`
	Listener   string   `json:"listener,omitempty"`
	Local      string   `json:"local"`
	Remote     string   `json:"remote"`
	AcceptedAt string   `json:"acceptedAt"`
	Sessions   []string `json:"sessions"`
	// SessionsOmitted is true when the connection served more than store.MaxConnSessions
	// sessions: Sessions lists the first of them.
	SessionsOmitted bool              `json:"sessionsOmitted,omitempty"`
	Files           map[string]string `json:"files"`
	// SYNPackets are the indices of the connection's SYN packets in network/syn.pcapng.
	SYNPackets []int           `json:"synPackets,omitempty"`
	Captures   []store.Capture `json:"captures"`
	// Dropped counts the captures and observations that the connection's budgets refused
	// (store.MaxConnCaptures and the others).
	Dropped int64 `json:"dropped,omitempty"`
}

// builder accumulates bundle files; contents go to the blob store. written counts the bytes of
// the contents that were not stored before.
type builder struct {
	ctx     context.Context
	blobs   store.Blobs
	files   map[string]contract.FileEntry
	written int64
}

func (b *builder) add(path, mediaType, role string, content []byte, occurrences int) error {
	had, err := b.blobs.Has(b.ctx, store.Digest(content))
	if err != nil {
		return err
	}
	digest, err := b.blobs.Put(b.ctx, content)
	if err != nil {
		return err
	}
	if !had {
		b.written += int64(len(content))
	}
	b.ref(path, mediaType, role, digest, int64(len(content)), occurrences)
	return nil
}

// catalogBytes is about what a stored parts list of n parts takes (store.FSBlobs.PutConcat).
func catalogBytes(n int) int64 { return int64(n)*67 + 32 }

func (b *builder) ref(path, mediaType, role, digest string, size int64, occurrences int) {
	f := contract.FileEntry{Path: path, SHA256: digest, MediaType: mediaType, Bytes: size, Role: role}
	if occurrences > 1 {
		f.Occurrences = occurrences
	}
	b.files[path] = f
}

// jsonLines encodes items as canonical JSON Lines.
func jsonLines[T any](items []T) ([]byte, error) {
	var buf bytes.Buffer
	for _, it := range items {
		line, err := canonjson.Line(it)
		if err != nil {
			return nil, err
		}
		buf.Write(line)
	}
	return buf.Bytes(), nil
}

// RebuildBundle assembles the session's evidence bundle from the current state, seals it, stores
// the manifest in the blob store and points the session at it. It returns the number of segments.
// Rebuilding the same state yields the same manifest bytes.
func (s *Service) RebuildBundle(ctx context.Context, sid string) (int, error) {
	unlock := s.lockSession(sid)
	defer unlock()
	n, _, err := s.rebuild(ctx, sid)
	return n, err
}

// rebuild is RebuildBundle for a caller that holds the session lock. It also returns the manifest
// digest ("" when there is nothing to bundle). When the manifest changed, it appends a feed item and
// updates the pending analysis list.
func (s *Service) rebuild(ctx context.Context, sid string) (int, string, error) {
	// A late writer (an upload, a bound connection) must not resurrect a deleted session's bundle.
	if exists, err := s.sessionExists(ctx, sid); err != nil || !exists {
		return 0, "", err
	}
	res, err := s.assemble(ctx, sid)
	if err != nil || res == nil {
		return 0, "", err
	}
	m := res.manifest
	data, err := bundle.EncodeManifest(m)
	if err != nil {
		return 0, "", err
	}
	if err := s.v.Validate(SchemaEvidenceBundle, data); err != nil {
		return 0, "", fmt.Errorf("ingest: assembled manifest violates the schema: %w", err)
	}
	prev, hadPrev, err := s.st.BundleOf(ctx, sid)
	if err != nil {
		return 0, "", err
	}
	if hadPrev {
		if err := s.checkNoShrink(ctx, prev, m); err != nil {
			return 0, "", err // the previous bundle stays
		}
	}
	written := res.written
	if had, err := s.st.Blobs().Has(ctx, store.Digest(data)); err != nil {
		return 0, "", err
	} else if !had {
		written += int64(len(data))
	}
	digest, err := s.st.Blobs().Put(ctx, data)
	if err != nil {
		return 0, "", err
	}
	if s.cfg.IndexDir != "" {
		if err := writeIndex(s.cfg.IndexDir, sid, digest); err != nil {
			return 0, "", err
		}
	}
	if err := s.st.SetBundle(ctx, sid, digest); err != nil {
		return 0, "", err
	}
	// The prefix of the network that started the session names it on the pending list and pays
	// for what the reseal stored: read once, and only for one of them.
	changed := !hadPrev || prev != digest
	var prefix string
	if (changed && !res.analysed) || written > 0 {
		prefix = s.prefixOf(ctx, sid)
	}
	if changed {
		s.announce(ctx, sid, digest, res, prefix)
	}
	s.chargeReseal(ctx, sid, written, prefix)
	if err := s.st.ScheduleRetention(ctx, sid, res.retainUntil); err != nil {
		return 0, "", err
	}
	return len(m.Segments), digest, nil
}

// chargeReseal charges what a reseal stored (its new files and manifest) to the storage budget of
// the network that started the session, as payloads and uploads are charged: a session whose
// uploads or probe evidence make the server rewrite its bundle pays for every copy. The charge
// is taken even past the budget, since the evidence is already accepted: until the window ends,
// the network's next payloads, uploads and opt-ins get 429, and its sessions' other reseals wait
// (budgetWait).
func (s *Service) chargeReseal(ctx context.Context, sid string, n int64, prefix string) {
	if n <= 0 || prefix == "" {
		return
	}
	if _, err := s.st.AllowN(ctx, "stored-prefix", prefix, n, s.cfg.Rates.StoredPerPrefix, s.cfg.Rates.StoredWindow); err != nil {
		s.log.Warn("charge a reseal to the storage budget", "sid", sid, "err", err)
	}
}

// prefixOf is the prefix of the network that started a session (notePrefix), or "" for a session
// without one, or when the notes cannot be read.
func (s *Service) prefixOf(ctx context.Context, sid string) string {
	notes, err := s.st.SessionNotes(ctx, sid)
	if err != nil {
		s.log.Warn("read the network of a session", "sid", sid, "err", err)
		return ""
	}
	return notes[notePrefix]
}

// checkNoShrink refuses a reseal that would hold less evidence than the bundle it replaces: a
// segment, a client or network file, or observations of a network/<kind>.jsonl file. Evidence
// only grows while a session lives, so less of it means records expired or vanished, and sealing
// that state would make the loss permanent.
func (s *Service) checkNoShrink(ctx context.Context, prevDigest string, m *contract.BundleManifest) error {
	data, err := s.st.Blobs().Get(ctx, prevDigest)
	if errors.Is(err, store.ErrBlobNotFound) {
		return nil // nothing left to compare with
	}
	if err != nil {
		return err
	}
	var prev contract.BundleManifest
	if err := json.Unmarshal(data, &prev); err != nil {
		return fmt.Errorf("ingest: decode the previous manifest: %w", err)
	}
	segs := map[string]bool{}
	for _, seg := range m.Segments {
		segs[seg.PayloadID] = true
	}
	for _, seg := range prev.Segments {
		if !segs[seg.PayloadID] {
			return fmt.Errorf("%w: session %s lost segment %s", store.ErrEvidenceMissing, m.SessionID, seg.PayloadID)
		}
	}
	files := make(map[string]contract.FileEntry, len(m.Files))
	for _, f := range m.Files {
		files[f.Path] = f
	}
	for _, f := range prev.Files {
		if !strings.HasPrefix(f.Path, "client/") && !strings.HasPrefix(f.Path, "network/") {
			continue // derived and index files are replaced, not accumulated
		}
		now, ok := files[f.Path]
		if !ok {
			return fmt.Errorf("%w: session %s lost %s", store.ErrEvidenceMissing, m.SessionID, f.Path)
		}
		if observationFile(f.Path) && now.Bytes < f.Bytes {
			return fmt.Errorf("%w: session %s lost observations in %s", store.ErrEvidenceMissing, m.SessionID, f.Path)
		}
	}
	return nil
}

// observationFile reports a network/<kind>.jsonl file of observations, which only grows.
func observationFile(path string) bool {
	name, ok := strings.CutPrefix(path, "network/")
	return ok && strings.HasSuffix(name, ".jsonl") && name != "signals.jsonl" && name != "connections.jsonl"
}

// announce records a new seal: a feed item, and the session's place on the pending list, with
// the tag of the network of the session's prefix. Failures are logged; the bundle itself is
// stored.
//
// The feed names only sessions whose visitor opted in, now or before (store.AppendFeed): the seal of
// a visit that never did gets no item. When the state cannot be read, the item is written, which
// changes nothing for the feed's readers.
func (s *Service) announce(ctx context.Context, sid, digest string, res *assembled, prefix string) {
	d := digest
	contributes, chosen, err := s.st.ContributionState(ctx, sid)
	if err != nil {
		s.log.Error("read the contribution state", "sid", sid, "err", err)
		chosen = true
	}
	if chosen {
		if err := s.st.AppendFeed(ctx, store.FeedItem{SID: sid, Type: store.FeedSealed, Manifest: &d, Contributes: contributes}); err != nil {
			s.log.Error("append to the bundle feed", "sid", sid, "err", err)
		}
	}
	if res.analysed {
		err = s.st.ClearPending(ctx, sid)
	} else {
		err = s.st.MarkPending(ctx, store.PendingAnalysis{SID: sid, Manifest: digest, Inputs: res.inputs, Network: s.networkTag(prefix)})
	}
	if err != nil {
		s.log.Error("update the pending analysis list", "sid", sid, "err", err)
	}
	s.changes.broadcast()
}

// networkTag is what the pending list calls the network of a prefix (notePrefix): the
// same 16 hex digits for every session of the network, and "" for a session without one. The
// worker takes the tags in turn, so that a network which opens many sessions holds up its own and
// not the visitors of the others.
//
// The tag is a keyed digest of the prefix, and the key is drawn with the Service and kept
// nowhere. So a tag says nothing of the network to whoever reads the list or the store, and
// another process, or this one after a restart, gives the network another: its sessions that are
// listed by both then take two turns for a while, which costs the others little. The tag goes
// into no bundle, document or log.
func (s *Service) networkTag(prefix string) string {
	if prefix == "" {
		return ""
	}
	m := hmac.New(sha256.New, s.tagKey[:])
	m.Write([]byte(prefix))
	return hex.EncodeToString(m.Sum(nil)[:8])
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

// assembled is a sealed manifest with the digest of its analysis inputs, and whether the stored
// analysis documents of those inputs are in it.
type assembled struct {
	manifest    *contract.BundleManifest
	inputs      string
	analysed    bool
	retainUntil time.Time
	written     int64 // bytes of the files that the assembly stored new
}

// assemble builds the manifest of a session; nil when there is nothing to bundle. The analysis
// worker's documents are included when they were computed from the current inputs; otherwise they
// are stale and dropped.
func (s *Service) assemble(ctx context.Context, sid string) (*assembled, error) {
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
	// Probe observations of a nonce that can still claim a payload wait for it: a bundle never
	// names an open nonce, so nothing read from one adds evidence (store.SealableObservations).
	// They wait at most until the nonce's probe window ends: the store then closes the nonce.
	obs, _, err := s.st.SealableObservations(ctx, sid)
	if err != nil {
		return nil, err
	}
	ids, err := s.visitorObservations(ctx, sid)
	if err != nil {
		return nil, err
	}
	obs = append(obs, ids...)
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

	contributes, err := s.st.Contribution(ctx, sid)
	if err != nil {
		return nil, err
	}
	from, err := s.retainedFrom(ctx, sess)
	if err != nil {
		return nil, err
	}
	retainUntil := s.retainUntil(from, contributes)
	m := &contract.BundleManifest{
		BundleVersion: 1, SessionID: sid, CreatedAt: formatTime(sess.CreatedAt), ConsentLevel: "T0",
		Origin: s.cfg.Origin, Server: s.cfg.Server, RegistryVersion: contract.RegistryVersion,
		RetainUntil: formatTime(retainUntil),
	}
	if s.cfg.Origin != "visitor" && len(s.cfg.Env) > 0 {
		m.Env = s.cfg.Env
	}
	if err := s.addClient(b, m, segs, collectors); err != nil {
		return nil, err
	}
	algorithms, err := s.addNetwork(ctx, b, conns, obs, referencedNonces(segs, obs), serverSignal)
	if err != nil {
		return nil, err
	}
	if err := s.addDropped(ctx, b, sid, conns); err != nil {
		return nil, err
	}
	res := &assembled{manifest: m, retainUntil: retainUntil, written: b.written}
	files := make([]contract.FileEntry, 0, len(b.files))
	for _, f := range b.files {
		files = append(files, f)
	}
	if res.inputs, err = AnalysisInputs(&contract.BundleManifest{Files: files, Segments: m.Segments, MissingBlobs: m.MissingBlobs}); err != nil {
		return nil, err
	}
	analysis, ok, err := s.st.Analysis(ctx, sid)
	if err != nil {
		return nil, err
	}
	switch {
	case ok && analysis.Inputs == res.inputs:
		for _, f := range analysis.Files {
			b.ref(f.Path, "application/json", bundle.RoleDerivedCache, f.SHA256, f.Bytes, 0)
		}
		if algorithms == nil {
			algorithms = map[string]string{}
		}
		maps.Copy(algorithms, analysis.Algorithms)
		res.analysed = true
	case ok:
		if err := s.st.RetireAnalysis(ctx, sid); err != nil {
			return nil, err
		}
	}
	if len(algorithms) > 0 {
		m.Algorithms = algorithms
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
	return res, nil
}

// referencedNonces returns the page nonces that the session's evidence uses, sorted: those of its
// payloads and of its sealable probe observations. Every one is closed: used by a payload, closed
// by the server when its probe window ended without one, or expired unused. A nonce that was
// issued but never used (the follow-up nonce of the last payload) is left out, so that a replay
// rebuilds the same bytes and no listed nonce can add evidence.
func referencedNonces(segs []store.Segment, obs []store.Observation) []string {
	set := map[string]bool{}
	for _, seg := range segs {
		if seg.Nonce != "" {
			set[seg.Nonce] = true
		}
	}
	for _, o := range obs {
		if o.Nonce != "" {
			set[o.Nonce] = true
		}
	}
	out := make([]string, 0, len(set))
	for n := range set {
		out = append(out, n)
	}
	slices.Sort(out)
	return out
}

// addClient writes the client side: client/signals.jsonl (every segment's records in segment
// order), client/payloads/<payloadId>.json and the client blobs the session holds. Every other
// blob that a payload declares is listed in missingBlobs: rejected when an upload of it was
// refused, else not-received. A declared blob is described by its first declaration.
func (s *Service) addClient(b *builder, m *contract.BundleManifest, segs []store.Segment, collectors map[contract.CollectorRef]bool) error {
	if len(segs) == 0 {
		return nil
	}
	signals := make([]string, 0, len(segs))
	blobRefs := map[string]store.BlobRef{} // first declaration of each digest
	blobCount := map[string]int{}
	inline := map[string]bool{}
	windows := map[string]time.Time{} // digest → end of the last UploadWindow of a payload declaring it
	perms := map[string]bool{}
	for _, seg := range segs {
		signals = append(signals, seg.Signals)
		size, ok, err := b.blobs.Size(b.ctx, seg.Payload)
		if err == nil && !ok {
			err = store.ErrBlobNotFound
		}
		if err != nil {
			return fmt.Errorf("ingest: payload %s: %w", seg.PayloadID, err)
		}
		b.ref("client/payloads/"+seg.PayloadID+".json", "application/json", bundle.RoleClientRaw, seg.Payload, size, 0)
		m.Segments = append(m.Segments, contract.Segment{PayloadID: seg.PayloadID, Mode: seg.Mode, PlanID: seg.PlanID, ReceivedAt: formatTime(seg.ReceivedAt), Attempt: seg.Attempt})
		for _, c := range seg.Collectors {
			collectors[c] = true
		}
		for _, ref := range seg.Blobs {
			if _, seen := blobRefs[ref.SHA256]; !seen {
				blobRefs[ref.SHA256] = ref
			}
			blobCount[ref.SHA256]++
			if ref.Encoding != "upload" {
				inline[ref.SHA256] = true
			} else if end := seg.ReceivedAt.Add(UploadWindow); end.After(windows[ref.SHA256]) {
				windows[ref.SHA256] = end
			}
		}
		for _, p := range seg.GrantedPermissions {
			perms[p] = true
		}
	}
	last := segs[len(segs)-1]
	m.SDK, m.RegistryVersion = last.SDK, last.RegistryVersion
	// The highest consented tier of the payloads: the bundle still holds a T3 record when a later
	// page's payload names T1.
	for _, seg := range segs {
		if tier := cmp.Or(seg.ConsentLevel, defaultConsent); tierRank[tier] > tierRank[m.ConsentLevel] {
			m.ConsentLevel = tier
		}
	}
	for p := range perms {
		m.GrantedPermissions = append(m.GrantedPermissions, p)
	}
	slices.Sort(m.GrantedPermissions)
	// client/signals.jsonl is the segments' signal lines in order. The blob store keeps it as the
	// list of their chunks, so a reseal after each payload stores the new chunk, not another copy
	// of every earlier one.
	b.written += catalogBytes(len(signals))
	digest, size, err := b.blobs.PutConcat(b.ctx, signals)
	if err != nil {
		return fmt.Errorf("ingest: client signals: %w", err)
	}
	b.ref("client/signals.jsonl", "application/x-ndjson", bundle.RoleClientRaw, digest, size, 0)
	received, rejected, err := s.st.BlobOutcomes(b.ctx, m.SessionID)
	if err != nil {
		return err
	}
	now := s.now()
	var heal []string
	for _, digest := range slices.Sorted(maps.Keys(blobRefs)) {
		ref := blobRefs[digest]
		size, has, err := b.blobs.Size(b.ctx, digest)
		if err != nil {
			return err
		}
		held := inline[digest] || received[digest]
		if !held && has && now.Before(windows[digest]) {
			// Stored while a declaring payload's window runs, but not recorded: an upload that
			// raced the payload's acceptance, or a record that failed.
			held = true
			heal = append(heal, digest)
		}
		if !held {
			reason := contract.MissingNotReceived
			if rejected[digest] {
				reason = contract.MissingRejected
			}
			m.MissingBlobs = append(m.MissingBlobs, contract.MissingBlob{SHA256: digest, Bytes: ref.Bytes, MediaType: ref.MediaType, Reason: reason})
			continue
		}
		if !has {
			return fmt.Errorf("%w: session %s lost blob %s", store.ErrEvidenceMissing, m.SessionID, digest)
		}
		// The size of the stored content, never the payload's declaration: a manifest entry that
		// disagrees with its file would make every export of the bundle fail.
		ext := cmp.Or(blobExt[ref.MediaType], "bin")
		b.ref("client/blobs/"+digest+"."+ext, ref.MediaType, bundle.RoleClientBlob, digest, size, blobCount[digest])
	}
	return s.st.MarkBlobsReceived(b.ctx, m.SessionID, heal...)
}

// addNetwork writes the network side and derived/network.json and returns the derived
// algorithms for manifest.algorithms.
func (s *Service) addNetwork(ctx context.Context, b *builder, conns []store.ConnRecord, obs []store.Observation, nonces []string, serverSignal func(string)) (map[string]string, error) {
	type distinct struct {
		path        string
		occurrences int
		capture     store.Capture
	}
	byContent := map[string]map[string]*distinct{} // kind → digest → file
	order := map[string][]string{}                 // kind → digests in order of first observation
	var synPackets []syncap.Packet
	var connLines []ConnLine
	var derived []connEvidence

	for _, rec := range conns {
		line := ConnLine{
			ConnID: rec.ID, Transport: rec.Transport, Listener: rec.Listener, Local: rec.Local, Remote: rec.Remote,
			AcceptedAt: formatTime(rec.AcceptedAt), Sessions: rec.Sessions, SessionsOmitted: rec.SessionsOmitted,
			Files: map[string]string{}, Captures: rec.Captures, Dropped: rec.Dropped,
		}
		counted := map[string]bool{}
		for _, c := range rec.Captures {
			if c.Kind == store.CaptureSYN {
				content, err := b.blobs.Get(ctx, c.SHA256)
				if err != nil {
					return nil, err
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
				base := cmp.Or(captureFile[c.Kind], "network/"+c.Kind)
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
		dc, err := s.derivedConn(ctx, rec, b.blobs)
		if err != nil {
			return nil, err
		}
		derived = append(derived, connEvidence{rec: rec, derived: dc})
		obs = append(obs, rec.Observations...)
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
			return nil, err
		}
		if err := b.add("network/syn.pcapng", syncap.MediaTypePCAPNG, bundle.RoleNetworkRaw, pcap.Bytes(), 0); err != nil {
			return nil, err
		}
	}
	if len(connLines) > 0 {
		data, err := jsonLines(connLines)
		if err != nil {
			return nil, err
		}
		if err := b.add("network/connections.jsonl", "application/x-ndjson", bundle.RoleNetworkRaw, data, 0); err != nil {
			return nil, err
		}
	}
	slices.SortStableFunc(obs, func(a, c store.Observation) int { return a.At.Compare(c.At) })
	byKind := map[string][]store.Observation{}
	for _, o := range obs {
		byKind[o.Kind] = append(byKind[o.Kind], o)
	}
	for kind, list := range byKind {
		data, err := jsonLines(list)
		if err != nil {
			return nil, err
		}
		if err := b.add("network/"+kind+".jsonl", "application/x-ndjson", bundle.RoleNetworkRaw, data, 0); err != nil {
			return nil, err
		}
	}

	records, err := s.serverRecords(derived, byKind, nonces)
	if err != nil {
		return nil, err
	}
	if len(records) > 0 {
		for _, r := range records {
			serverSignal(r.ID)
		}
		data, err := jsonLines(records)
		if err != nil {
			return nil, err
		}
		if err := b.add("network/signals.jsonl", "application/x-ndjson", bundle.RoleNetworkRaw, data, 0); err != nil {
			return nil, err
		}
	}
	var probes []probeValue
	if algo, css := cssBits(s.cfg.Probes.CSSCatalogs, byKind[probe.KindCSSProbes]); algo != "" {
		pv := probeValue{key: cssBitsKey, algo: algo}
		if css != nil {
			pv.value = css
		}
		probes = append(probes, pv)
	}
	if algo, nat := natMapping(s.cfg.Probes.ICEServers != nil, byKind[probe.KindSTUN]); algo != "" {
		pv := probeValue{key: natMappingKey, algo: algo}
		if nat != nil {
			pv.value = nat
		}
		probes = append(probes, pv)
	}
	if len(derived) == 0 && !slices.ContainsFunc(probes, func(p probeValue) bool { return p.value != nil }) {
		return nil, nil
	}
	doc, algorithms, err := networkDerived(derived, probes)
	if err != nil {
		return nil, err
	}
	if err := b.add(NetworkDerivedPath, "application/json", bundle.RoleDerivedCache, doc, 0); err != nil {
		return nil, err
	}
	return algorithms, nil
}

// DroppedPath lists, by kind, the observations that the budgets of the session, of its nonces and
// of its connections refused (store.DroppedObservations, ConnRecord.DroppedObservations):
// network/<kind>.jsonl, and the records built from it, lack them. An observation that came for a
// closed nonce is not among them.
const DroppedPath = "network/dropped.json"

// addDropped writes DroppedPath when budgets refused observations of the session.
func (s *Service) addDropped(ctx context.Context, b *builder, sid string, conns []store.ConnRecord) error {
	dropped, err := s.st.DroppedObservations(ctx, sid)
	if err != nil {
		return err
	}
	for _, c := range conns {
		for kind, n := range c.DroppedObservations {
			dropped[kind] += n
		}
	}
	if len(dropped) == 0 {
		return nil
	}
	doc, err := canonjson.Line(map[string]any{"observations": dropped})
	if err != nil {
		return err
	}
	return b.add(DroppedPath, "application/json", bundle.RoleNetworkRaw, doc, 0)
}

// probeValue is a value of derived/network.json that the observations of one of the server's
// probes give: key is its registry derived name, and value is nil when the session has nothing
// for it, which lists the algorithm alone.
type probeValue struct {
	key, algo string
	value     any
}

// networkDerived builds derived/network.json: every enabled adapter's algorithm, and its value
// from the session's primary connection for that adapter, the first connection of the adapter's
// transport (TCP, or QUIC for ja4Quic), in network/connections.jsonl order, whose captures give
// the adapter a value. probes are the values derived from the observations of the server's probes
// (cssBits, natMapping), each listed when the server runs its probe. A session without
// connections, which has derived/network.json only for its probe values, lists no adapter: there
// is nothing for them to compute from.
func networkDerived(conns []connEvidence, probes []probeValue) ([]byte, map[string]string, error) {
	algorithms := map[string]string{}
	if len(conns) > 0 {
		algorithms = netfp.Algorithms()
	}
	values := map[string]any{}
	for id := range algorithms {
		a, _ := netfp.Lookup(id)
		for _, c := range conns {
			if c.rec.Transport != a.Transport {
				continue
			}
			// A value that is not text is no value: one adapter must never stop a seal.
			if r, ok := c.derived.Fingerprints[id]; ok && r.Value != nil && utf8.ValidString(*r.Value) {
				values[id] = *r.Value
				break
			}
		}
	}
	for _, p := range probes {
		algorithms[p.key] = p.algo
		if p.value != nil {
			values[p.key] = p.value
		}
	}
	doc, err := canonjson.Line(map[string]any{"algorithms": algorithms, "derivedVersion": 1, "values": values})
	return doc, algorithms, err
}
