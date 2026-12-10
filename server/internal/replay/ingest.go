package replay

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
)

// PayloadsDir holds the payload envelopes of a bundle, one per segment
// (docs/specs/evidence-bundle.md, "Payload envelopes").
const PayloadsDir = "client/payloads/"

// BlobsDir holds the binary artifacts of a bundle, named <sha256>.<ext>.
const BlobsDir = "client/blobs/"

// ReplayHeader marks replayed requests so that ingest can tell them from live traffic, and
// ReceivedAtHeader carries a replayed payload's original receivedAt, which an ingest in replay mode
// uses instead of its clock (docs/specs/evidence-bundle.md, "Ingest replay mode"). SIDHeader and
// NonceHeader authorise a blob upload by the session of the payload that references the blob
// (docs/specs/server-api.md, "Blob uploads").
const (
	ReplayHeader     = "X-Nunchi-Replay"
	ReceivedAtHeader = "X-Nunchi-Received-At"
	SIDHeader        = "Nunchi-Sid"
	NonceHeader      = "Nunchi-Nonce"
)

const defaultTimeout = 30 * time.Second

// StoredPayloads returns the bundle's payload envelopes in segment order, with inline blob data
// restored from client/blobs, ready to be sent again. A payloadId that is not a lowercase UUID is
// refused, as ingest refuses it, and every envelope must hold the payloadId it is named after.
func StoredPayloads(b *Bundle) ([]map[string]any, error) {
	var payloads []map[string]any
	for _, segment := range b.Manifest.Segments {
		if !ValidPayloadID(segment.PayloadID) {
			return nil, fmt.Errorf("segment payloadId %q is not a lowercase UUID", segment.PayloadID)
		}
		p := PayloadsDir + segment.PayloadID + ".json"
		if !b.Has(p) {
			return nil, fmt.Errorf("bundle has no %s: payload envelopes are needed to replay segments", p)
		}
		data, err := b.readJSON(p)
		if err != nil {
			return nil, err
		}
		// The envelope is sent again as canonical JSON of what it decodes to, so it must decode
		// without loss: a lone surrogate would be sent as U+FFFD, a payload the client never sent.
		var payload map[string]any
		if err := decodeJSON(data, &payload, (*json.Decoder).UseNumber); err != nil {
			return nil, fmt.Errorf("%s: %w", p, err)
		}
		if id, _ := payload["payloadId"].(string); id != segment.PayloadID {
			return nil, fmt.Errorf("%s: the envelope holds payloadId %q", p, id)
		}
		if err := restoreBlobs(b, payload); err != nil {
			return nil, fmt.Errorf("%s: %w", p, err)
		}
		payloads = append(payloads, payload)
	}
	if len(payloads) == 0 {
		return nil, errors.New("bundle lists no segments")
	}
	return payloads, nil
}

// blobFile returns the path of the blob with this SHA-256 under client/blobs/.
func blobFile(b *Bundle, digest string) (string, bool) {
	path, ok := b.blobs[digest]
	return path, ok && digest != ""
}

// uploadedBlobs returns the SHA-256 of every blob the payload sent with encoding "upload".
func uploadedBlobs(payload map[string]any) []string {
	var digests []string
	blobs, _ := payload["blobs"].([]any)
	for _, item := range blobs {
		if blob, ok := item.(map[string]any); ok && blob["encoding"] == "upload" {
			digest, _ := blob["sha256"].(string)
			digests = append(digests, digest)
		}
	}
	return digests
}

func restoreBlobs(b *Bundle, payload map[string]any) error {
	blobs, _ := payload["blobs"].([]any)
	for _, item := range blobs {
		blob, ok := item.(map[string]any)
		if !ok || blob["encoding"] != "base64" || blob["data"] != nil {
			continue
		}
		digest, _ := blob["sha256"].(string)
		found, ok := blobFile(b, digest)
		if !ok {
			return fmt.Errorf("blob %s is not in the bundle", digest)
		}
		data, err := b.ReadFile(found)
		if err != nil {
			return err
		}
		blob["data"] = base64.StdEncoding.EncodeToString(data)
	}
	return nil
}

// IngestOptions configures ReplayPayloads.
type IngestOptions struct {
	// URL is the collect endpoint, for example http://127.0.0.1:8443/collect.
	URL string
	// BlobsURL is the blob endpoint that uploaded blobs are sent to, as BlobsURL/<sha256>. When it
	// is empty, it is the blobs endpoint next to URL (.../collect becomes .../blobs).
	BlobsURL string
	// AllowHosts lists extra hosts (compose service names) besides loopback addresses.
	AllowHosts []string
	// Duplicates re-sends every payload once more and expects ingest to report a duplicate.
	Duplicates bool
	Client     *http.Client
}

// IngestResult is the answer to one replayed request: a payload, its duplicate, or a blob that
// the payload sent with encoding "upload" (Blob is then its SHA-256).
type IngestResult struct {
	PayloadID string `json:"payloadId"`
	Mode      string `json:"mode"`
	Duplicate bool   `json:"duplicate"`
	Blob      string `json:"blob,omitempty"`
	Status    int    `json:"status"`
	Body      string `json:"body"`
	OK        bool   `json:"ok"`
}

// CheckSendable refuses to send a synthetic bundle anywhere, Nunchi's own ingest included: emulator
// output stays in the offline pipeline (docs/adr/0007-environment-emulator.md). Verify, check,
// compare and recompute take synthetic bundles; only sending is refused.
func CheckSendable(b *Bundle) error {
	if b.Manifest.Origin == "synthetic" {
		return errors.New("the bundle's origin is synthetic: emulator output is never sent to an ingest (ADR 0007)")
	}
	return nil
}

// CheckTarget refuses endpoints that are not Nunchi's own: loopback addresses, "localhost" and
// explicitly allowed hosts only (ADR 0004).
func CheckTarget(raw string, allow []string) (*url.URL, error) {
	target, err := url.Parse(raw)
	if err != nil {
		return nil, err
	}
	if target.Scheme != "http" && target.Scheme != "https" {
		return nil, fmt.Errorf("replay target %q: scheme must be http or https", raw)
	}
	host := target.Hostname()
	if host == "localhost" || slices.Contains(allow, host) {
		return target, nil
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		return target, nil
	}
	return nil, fmt.Errorf("replay target %q is not a loopback address; allow the host explicitly if it is a local Nunchi server", host)
}

// blobsEndpoint returns the base URL that uploaded blobs are sent to: explicit when it is set,
// otherwise the blobs endpoint next to the collect endpoint, as docs/specs/server-api.md lays the
// collection API out.
func blobsEndpoint(collect *url.URL, explicit string, allow []string) (*url.URL, error) {
	if explicit != "" {
		return CheckTarget(explicit, allow)
	}
	dir, name := path.Split(collect.Path)
	if name != "collect" {
		return nil, fmt.Errorf("the blob endpoint cannot be derived from %s: set the blobs URL", collect)
	}
	endpoint := *collect
	endpoint.Path, endpoint.RawPath, endpoint.RawQuery = dir+"blobs", "", ""
	return &endpoint, nil
}

// ReplayPayloads sends the bundle's payloads to the collect endpoint in segment order, keeping
// payloadId and attempt, so that ingest rebuilds the same segments. A blob that a payload sent
// with encoding "upload" is sent to the blob endpoint right after its payload, authorised by the
// payload's sid and nonce. A blob that the bundle lacks is sent again only when its upload was
// refused, so that it is refused again. With Duplicates, each payload is sent a second time and must
// be acknowledged as a duplicate (docs/specs/dedup.md, layer 3).
func ReplayPayloads(ctx context.Context, b *Bundle, opts IngestOptions) ([]IngestResult, error) {
	if err := CheckSendable(b); err != nil {
		return nil, err
	}
	target, err := CheckTarget(opts.URL, opts.AllowHosts)
	if err != nil {
		return nil, err
	}
	payloads, err := StoredPayloads(b)
	if err != nil {
		return nil, err
	}
	client := localClient(opts.Client)
	// Check every upload before sending anything: its digest becomes a URL path segment, and the
	// manifest says what became of it (Verify reports one that it does not account for).
	var blobs *url.URL
	for _, payload := range payloads {
		for _, digest := range uploadedBlobs(payload) {
			if !sha256Hex.MatchString(digest) {
				return nil, fmt.Errorf("payload %v: blob sha256 %q is not a lowercase hex SHA-256", payload["payloadId"], digest)
			}
			_, held := blobFile(b, digest)
			if _, missing := b.missingBlob(digest); !held && !missing {
				return nil, fmt.Errorf("payload %v: blob %s is neither a file nor in missingBlobs", payload["payloadId"], digest)
			}
			if blobs == nil {
				if blobs, err = blobsEndpoint(target, opts.BlobsURL, opts.AllowHosts); err != nil {
					return nil, err
				}
			}
		}
	}
	var results []IngestResult
	for i, payload := range payloads {
		receivedAt := b.Manifest.Segments[i].ReceivedAt
		body, err := canonjson.Marshal(payload)
		if err != nil {
			return results, err
		}
		payloadID, _ := payload["payloadId"].(string)
		mode, _ := payload["mode"].(string)
		result, err := post(ctx, client, target.String(), body, receivedAt)
		if err != nil {
			return results, err
		}
		result.PayloadID, result.Mode = payloadID, mode
		result.OK = result.Status >= 200 && result.Status < 300
		results = append(results, result)
		for _, digest := range uploadedBlobs(payload) {
			result, err := upload(ctx, client, b, blobs, payload, digest)
			if err != nil {
				return results, err
			}
			result.PayloadID, result.Mode = payloadID, mode
			results = append(results, result)
		}
		if opts.Duplicates {
			result, err := post(ctx, client, target.String(), body, receivedAt)
			if err != nil {
				return results, err
			}
			result.PayloadID, result.Mode, result.Duplicate = payloadID, mode, true
			result.OK = result.Status >= 200 && result.Status < 300 && strings.Contains(result.Body, `"duplicate"`)
			results = append(results, result)
		}
	}
	return results, nil
}

// upload sends one blob that payload sent with encoding "upload": PUT <blobs>/<sha256>, marked as
// replayed and authorised by the payload's sid and nonce.
func upload(ctx context.Context, client *http.Client, b *Bundle, blobs *url.URL, payload map[string]any, digest string) (IngestResult, error) {
	file, ok := blobFile(b, digest)
	if !ok {
		missing, _ := b.missingBlob(digest)
		if missing.Reason != contract.MissingRejected {
			return IngestResult{Blob: digest, OK: true, Body: "not in the bundle: never uploaded, not sent"}, nil
		}
		// The server refused this upload: send one it refuses again, a byte longer than declared,
		// so that the rebuilt bundle lists the blob as rejected too (docs/specs/server-api.md, "Replay
		// mode"). Past the blob limit any length is refused, so no more than that is sent.
		size := min(max(missing.Bytes, 0), MaxBlobBytes) + 1
		result, err := put(ctx, client, blobs, payload, digest, make([]byte, size))
		result.Blob = digest
		result.OK = err == nil && (result.Status == http.StatusBadRequest || result.Status == http.StatusRequestEntityTooLarge)
		return result, err
	}
	data, err := b.ReadFile(file)
	if err != nil {
		return IngestResult{}, err
	}
	result, err := put(ctx, client, blobs, payload, digest, data)
	result.Blob = digest
	result.OK = err == nil && result.Status >= 200 && result.Status < 300
	return result, err
}

// put sends data to the blob endpoint, authorised by the payload's sid and nonce.
func put(ctx context.Context, client *http.Client, blobs *url.URL, payload map[string]any, digest string, data []byte) (IngestResult, error) {
	sid, _ := payload["sid"].(string)
	nonce, _ := payload["nonce"].(string)
	request, err := http.NewRequestWithContext(ctx, http.MethodPut, blobs.JoinPath(digest).String(), bytes.NewReader(data))
	if err != nil {
		return IngestResult{}, err
	}
	request.Header.Set("Content-Type", "application/octet-stream")
	request.Header.Set(ReplayHeader, "1")
	request.Header.Set(SIDHeader, sid)
	request.Header.Set(NonceHeader, nonce)
	return do(client, request)
}

func post(ctx context.Context, client *http.Client, target string, body []byte, receivedAt string) (IngestResult, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(body))
	if err != nil {
		return IngestResult{}, err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set(ReplayHeader, "1")
	request.Header.Set(ReceivedAtHeader, receivedAt)
	return do(client, request)
}

func do(client *http.Client, request *http.Request) (IngestResult, error) {
	response, err := client.Do(request)
	if err != nil {
		return IngestResult{}, err
	}
	defer response.Body.Close()
	answer, err := io.ReadAll(io.LimitReader(response.Body, 1<<16))
	if err != nil {
		return IngestResult{}, err
	}
	body := strings.TrimSpace(string(answer))
	if location := response.Header.Get("Location"); response.StatusCode >= 300 && response.StatusCode < 400 {
		body = "redirect to " + location + " not followed"
	}
	return IngestResult{Status: response.StatusCode, Body: body}, nil
}

// localClient returns client (or a default one) set never to follow redirects. CheckTarget
// approves one URL; a redirect from it could lead anywhere, and a 307 or 308 would carry the
// payload along (ADR 0004). A redirect answer is returned as it is and fails the request.
func localClient(client *http.Client) *http.Client {
	local := http.Client{Timeout: defaultTimeout}
	if client != nil {
		local = *client
	}
	local.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &local
}

// WriteDerived writes data to out/<path>, creating directories.
func WriteDerived(out, p string, data []byte) error {
	target := filepath.Join(out, filepath.FromSlash(p))
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return err
	}
	return os.WriteFile(target, data, 0o644)
}
