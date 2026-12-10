package replay

import (
	"archive/tar"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"reflect"
	"slices"
	"sort"
	"strings"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
)

// ClientPart is what replaying a bundle's payload envelopes and client blobs through ingest
// rebuilds (docs/specs/evidence-bundle.md, "Ingest replay mode"): the files under client/, byte
// for byte, and the manifest's segments and missingBlobs. Nothing else is part of it. The network
// files record the connections of the original session, which the envelopes do not carry; the
// other half of a replay feeds them back through the capture parsers, and the
// storage.session-correlation record it rebuilds also needs the payload nonces of these
// envelopes. Derived files are rebuilt by recompute, and createdAt may precede the first payload.
// The Merkle root covers every file, so it is not compared either.
type ClientPart struct {
	Files    map[string]ClientFile `json:"files"`
	Segments []contract.Segment    `json:"segments"`
	// MissingBlobs are the declared uploads the bundle lacks, with their reasons
	// (nunchi-dev/nunchi#46): the replay rebuilds them too.
	MissingBlobs []contract.MissingBlob `json:"missingBlobs"`
}

// ClientFile is what a replay must reproduce of a client/ file entry.
type ClientFile struct {
	SHA256    string `json:"sha256"`
	Bytes     int64  `json:"bytes"`
	MediaType string `json:"mediaType"`
}

// ClientPartOf returns the client part of a manifest.
func ClientPartOf(m *contract.BundleManifest) ClientPart {
	part := ClientPart{
		Files:        map[string]ClientFile{},
		Segments:     append([]contract.Segment{}, m.Segments...),
		MissingBlobs: append([]contract.MissingBlob{}, m.MissingBlobs...),
	}
	for _, f := range m.Files {
		if strings.HasPrefix(f.Path, "client/") {
			part.Files[f.Path] = ClientFile{SHA256: f.SHA256, Bytes: f.Bytes, MediaType: f.MediaType}
		}
	}
	return part
}

// Diff lists how rebuilt differs from c, the original. An empty list means that the replay
// reproduced the client part.
func (c ClientPart) Diff(rebuilt ClientPart) []string {
	var diffs []string
	paths := make([]string, 0, len(c.Files)+len(rebuilt.Files))
	for p := range c.Files {
		paths = append(paths, p)
	}
	for p := range rebuilt.Files {
		if _, ok := c.Files[p]; !ok {
			paths = append(paths, p)
		}
	}
	sort.Strings(paths)
	for _, p := range paths {
		want, inOriginal := c.Files[p]
		got, inRebuilt := rebuilt.Files[p]
		switch {
		case !inRebuilt:
			diffs = append(diffs, p+": missing from the rebuilt bundle")
		case !inOriginal:
			diffs = append(diffs, p+": not in the original bundle")
		case got != want:
			diffs = append(diffs, fmt.Sprintf("%s: rebuilt %s, original %s", p, got, want))
		}
	}
	for i := range max(len(c.Segments), len(rebuilt.Segments)) {
		switch {
		case i >= len(rebuilt.Segments):
			diffs = append(diffs, fmt.Sprintf("segments[%d] (payload %s): missing from the rebuilt bundle", i, c.Segments[i].PayloadID))
		case i >= len(c.Segments):
			diffs = append(diffs, fmt.Sprintf("segments[%d] (payload %s): not in the original bundle", i, rebuilt.Segments[i].PayloadID))
		case rebuilt.Segments[i] != c.Segments[i]:
			diffs = append(diffs, fmt.Sprintf("segments[%d]: rebuilt %s, original %s", i, segmentText(rebuilt.Segments[i]), segmentText(c.Segments[i])))
		}
	}
	want, got := missingByDigest(c.MissingBlobs), missingByDigest(rebuilt.MissingBlobs)
	digests := slices.Sorted(maps.Keys(want))
	for digest := range got {
		if _, ok := want[digest]; !ok {
			digests = append(digests, digest)
		}
	}
	slices.Sort(digests)
	for _, digest := range digests {
		original, inOriginal := want[digest]
		again, inRebuilt := got[digest]
		switch {
		case !inRebuilt:
			diffs = append(diffs, "missingBlobs "+digest+": missing from the rebuilt bundle")
		case !inOriginal:
			diffs = append(diffs, "missingBlobs "+digest+": not in the original bundle")
		case again != original:
			diffs = append(diffs, fmt.Sprintf("missingBlobs %s: rebuilt %s, original %s", digest, missingText(again), missingText(original)))
		}
	}
	return diffs
}

func missingByDigest(blobs []contract.MissingBlob) map[string]contract.MissingBlob {
	byDigest := make(map[string]contract.MissingBlob, len(blobs))
	for _, blob := range blobs {
		byDigest[blob.SHA256] = blob
	}
	return byDigest
}

func missingText(blob contract.MissingBlob) string {
	return fmt.Sprintf("%s (%d bytes, %s)", blob.Reason, blob.Bytes, blob.MediaType)
}

func (f ClientFile) String() string {
	return fmt.Sprintf("sha256 %s (%d bytes, %s)", f.SHA256, f.Bytes, f.MediaType)
}

func segmentText(s contract.Segment) string {
	data, err := json.Marshal(s)
	if err != nil {
		return fmt.Sprintf("%+v", s)
	}
	return string(data)
}

// decodeManifest parses a manifest strictly, as OpenBundle does: one JSON object of known fields,
// spelled as the contract spells them, whose text canonical JSON accepts (see decodeJSON). It
// also returns the manifest's fields as written, the input of the Merkle metadata leaf.
func decodeManifest(data []byte, source string) (*contract.BundleManifest, map[string]any, error) {
	var manifest contract.BundleManifest
	if err := decodeJSON(data, &manifest, (*json.Decoder).DisallowUnknownFields); err != nil {
		return nil, nil, fmt.Errorf("%s: manifest: %w", source, err)
	}
	var fields map[string]any
	if err := decodeJSON(data, &fields, (*json.Decoder).UseNumber); err != nil {
		return nil, nil, fmt.Errorf("%s: manifest: %w", source, err)
	}
	if err := checkMembersOf(fields, reflect.TypeFor[contract.BundleManifest](), "manifest"); err != nil {
		return nil, nil, fmt.Errorf("%s: %w", source, err)
	}
	if manifest.BundleVersion != 1 {
		return nil, nil, fmt.Errorf("%s: unsupported bundleVersion %d", source, manifest.BundleVersion)
	}
	if len(manifest.Files) == 0 {
		return nil, nil, fmt.Errorf("%s: manifest lists no files", source)
	}
	if err := checkManifestValues(&manifest, fields); err != nil {
		return nil, nil, fmt.Errorf("%s: %w", source, err)
	}
	return &manifest, fields, nil
}

// checkManifestValues refuses the values that the Python verifier refuses when it opens a
// manifest: a segment mode outside the contract, a payloadId in two segments, a visitor bundle
// without retainUntil and a missingBlobs reason outside nunchi-dev/nunchi#46's.
func checkManifestValues(manifest *contract.BundleManifest, fields map[string]any) error {
	seen := make(map[string]bool, len(manifest.Segments))
	for i, segment := range manifest.Segments {
		if !segmentModes[segment.Mode] {
			return fmt.Errorf("segments[%d] has the unknown mode %q", i, segment.Mode)
		}
		if seen[segment.PayloadID] {
			return fmt.Errorf("payloadId %q is in more than one segment", segment.PayloadID)
		}
		seen[segment.PayloadID] = true
	}
	if _, ok := fields["retainUntil"]; manifest.Origin == "visitor" && !ok {
		return errors.New("visitor bundles must declare retainUntil")
	}
	for i, missing := range manifest.MissingBlobs {
		if missing.Reason != contract.MissingNotReceived && missing.Reason != contract.MissingRejected {
			return fmt.Errorf("missingBlobs[%d] has the unknown reason %q", i, missing.Reason)
		}
	}
	return nil
}

// requiredMembers are the members that each object of a manifest must have
// (schemas/evidence-bundle.schema.json, "required"; MissingBlob from nunchi-dev/nunchi#46).
// encoding/json leaves a missing member at its zero value, which the Python verifier refuses.
var requiredMembers = map[reflect.Type][]string{
	reflect.TypeFor[contract.BundleManifest](): {"bundleVersion", "sessionId", "createdAt", "consentLevel", "sdk", "server", "registryVersion", "collectors", "files", "merkleRoot"},
	reflect.TypeFor[contract.Build]():          {"version", "buildHash"},
	reflect.TypeFor[contract.CollectorRef]():   {"id", "version"},
	reflect.TypeFor[contract.Segment]():        {"payloadId", "mode", "receivedAt"},
	reflect.TypeFor[contract.FileEntry]():      {"path", "sha256", "mediaType", "bytes", "role"},
	reflect.TypeFor[contract.MissingBlob]():    {"sha256", "bytes", "mediaType", "reason"},
	reflect.TypeFor[contract.Signature]():      {"alg", "keyId", "value"},
}

// segmentModes are the modes a segment may have, as for a payload.
var segmentModes = map[string]bool{"full": true, "delta": true, "heartbeat": true}

// checkMembersOf refuses what encoding/json takes into a field of type t and the Python verifier
// refuses: a member whose name matches a field only when letter case is ignored ("ALG" for
// "alg"), a null, a required member left out, and a negative number (each is a version, a count or
// a size). Free-form content (json.RawMessage, such as env) is not checked.
func checkMembersOf(value any, t reflect.Type, path string) error {
	if value == nil {
		// encoding/json leaves a null at the zero value; the schema has no null anywhere.
		return fmt.Errorf("%s is null", path)
	}
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	switch t.Kind() {
	case reflect.Struct:
		object, ok := value.(map[string]any)
		if !ok {
			return nil // decoding into the struct reports the type
		}
		fields := make(map[string]reflect.Type)
		jsonFields(t, fields)
		// In name order, so that the member reported is the same on every run.
		for _, name := range slices.Sorted(maps.Keys(object)) {
			item := object[name]
			fieldType, ok := fields[name]
			if !ok {
				return fmt.Errorf("%s: member %q is not spelled as the contract spells it", path, name)
			}
			if err := checkMembersOf(item, fieldType, path+"."+name); err != nil {
				return err
			}
		}
		for _, name := range requiredMembers[t] {
			if _, ok := object[name]; !ok {
				return fmt.Errorf("%s lacks the member %q", path, name)
			}
		}
	case reflect.Slice:
		items, ok := value.([]any)
		if !ok || t.Elem().Kind() == reflect.Uint8 {
			return nil // json.RawMessage holds no members of the contract
		}
		for i, item := range items {
			if err := checkMembersOf(item, t.Elem(), fmt.Sprintf("%s[%d]", path, i)); err != nil {
				return err
			}
		}
	case reflect.Map:
		object, ok := value.(map[string]any)
		if !ok {
			return nil
		}
		for _, name := range slices.Sorted(maps.Keys(object)) {
			if err := checkMembersOf(object[name], t.Elem(), path+"."+name); err != nil {
				return err
			}
		}
	case reflect.Int, reflect.Int64:
		number, _ := value.(json.Number)
		if n, err := number.Int64(); err == nil && n < 0 {
			return fmt.Errorf("%s is negative", path)
		}
	}
	return nil
}

// jsonFields adds the member names encoding/json gives the fields of the struct type t, with
// the fields of embedded structs promoted.
func jsonFields(t reflect.Type, fields map[string]reflect.Type) {
	for i := range t.NumField() {
		field := t.Field(i)
		name, _, _ := strings.Cut(field.Tag.Get("json"), ",")
		switch {
		case name == "-":
		case field.Anonymous && name == "" && field.Type.Kind() == reflect.Struct:
			jsonFields(field.Type, fields)
		case field.IsExported():
			if name == "" {
				name = field.Name
			}
			fields[name] = field.Type
		}
	}
}

// ReadTarManifest reads a bundle archived as a tar (the admin API's export, docs/specs/server-api.md)
// and returns its manifest after checking every file the archive holds against it: each listed
// file present with its size and SHA-256, and nothing unlisted.
func ReadTarManifest(r io.Reader, source string) (*contract.BundleManifest, error) {
	type observed struct {
		sha256 string
		bytes  int64
	}
	archive := tar.NewReader(r)
	var manifest *contract.BundleManifest
	files := map[string]observed{}
	for {
		header, err := archive.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("%s: %w", source, err)
		}
		switch header.Typeflag {
		case tar.TypeDir:
			continue
		case tar.TypeReg:
		default:
			return nil, fmt.Errorf("%s: %s is not a regular file", source, header.Name)
		}
		if header.Name == ManifestName {
			data, err := io.ReadAll(io.LimitReader(archive, MaxJSONFileBytes+1))
			if err != nil {
				return nil, fmt.Errorf("%s: %w", source, err)
			}
			if len(data) > MaxJSONFileBytes {
				return nil, fmt.Errorf("%s: manifest.json exceeds %d bytes", source, MaxJSONFileBytes)
			}
			if manifest, _, err = decodeManifest(data, source); err != nil {
				return nil, err
			}
			continue
		}
		if err := CheckPath(header.Name); err != nil {
			return nil, fmt.Errorf("%s: %w", source, err)
		}
		if _, ok := files[header.Name]; ok {
			return nil, fmt.Errorf("%s: %s appears twice", source, header.Name)
		}
		hash := sha256.New()
		n, err := io.Copy(hash, archive)
		if err != nil {
			return nil, fmt.Errorf("%s: %s: %w", source, header.Name, err)
		}
		files[header.Name] = observed{sha256: hex.EncodeToString(hash.Sum(nil)), bytes: n}
	}
	if manifest == nil {
		return nil, fmt.Errorf("%s: the archive holds no manifest.json", source)
	}
	listed := map[string]bool{}
	for _, entry := range manifest.Files {
		listed[entry.Path] = true
		got, ok := files[entry.Path]
		switch {
		case !ok:
			return nil, fmt.Errorf("%s: %s is listed but not in the archive", source, entry.Path)
		case got.sha256 != entry.SHA256 || got.bytes != entry.Bytes:
			return nil, fmt.Errorf("%s: %s does not match its manifest entry", source, entry.Path)
		}
	}
	for p := range files {
		if !listed[p] {
			return nil, fmt.Errorf("%s: %s is in the archive but not in the manifest", source, p)
		}
	}
	return manifest, nil
}

// FetchBundle downloads a session's bundle from the admin API of a local Nunchi server
// (GET <bundlesURL>/<sid>, docs/specs/server-api.md) and returns its manifest, checked against the
// files that came with it. Like every replay target, bundlesURL must be a loopback address or an
// explicitly allowed host, and redirects are not followed.
func FetchBundle(ctx context.Context, client *http.Client, bundlesURL, sid string, allow []string) (*contract.BundleManifest, error) {
	base, err := CheckTarget(bundlesURL, allow)
	if err != nil {
		return nil, err
	}
	client = localClient(client)
	target := base.JoinPath(sid)
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return nil, err
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		answer, _ := io.ReadAll(io.LimitReader(response.Body, 512))
		return nil, fmt.Errorf("GET %s: %d %s", target, response.StatusCode, strings.TrimSpace(string(answer)))
	}
	return ReadTarManifest(response.Body, target.String())
}
