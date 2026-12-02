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
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// PayloadsDir holds the payload envelopes of a bundle, one per segment
// (docs/proposals/W6-contract.md, item 1).
const PayloadsDir = "client/payloads/"

// ReplayHeader marks replayed requests so that ingest can tell them from live traffic, and
// ReceivedAtHeader carries the segment's original receivedAt, which an ingest in replay mode uses
// instead of its clock so that the rebuilt bundle is identical (docs/proposals/W6-contract.md).
const (
	ReplayHeader     = "X-Nunchi-Replay"
	ReceivedAtHeader = "X-Nunchi-Received-At"
)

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
		data, err := b.ReadFile(p)
		if err != nil {
			return nil, err
		}
		decoder := json.NewDecoder(bytes.NewReader(data))
		decoder.UseNumber()
		var payload map[string]any
		if err := decoder.Decode(&payload); err != nil {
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

func restoreBlobs(b *Bundle, payload map[string]any) error {
	blobs, _ := payload["blobs"].([]any)
	for _, item := range blobs {
		blob, ok := item.(map[string]any)
		if !ok || blob["encoding"] != "base64" || blob["data"] != nil {
			continue
		}
		digest, _ := blob["sha256"].(string)
		var found string
		for _, p := range b.Paths() {
			if strings.HasPrefix(p, "client/blobs/"+digest+".") {
				found = p
				break
			}
		}
		if found == "" {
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
	// AllowHosts lists extra hosts (compose service names) besides loopback addresses.
	AllowHosts []string
	// Duplicates re-sends every payload once more and expects ingest to report a duplicate.
	Duplicates bool
	Client     *http.Client
}

// IngestResult is the answer to one replayed send.
type IngestResult struct {
	PayloadID string `json:"payloadId"`
	Mode      string `json:"mode"`
	Duplicate bool   `json:"duplicate"`
	Status    int    `json:"status"`
	Body      string `json:"body"`
	OK        bool   `json:"ok"`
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

// ReplayPayloads sends the bundle's payloads to the collect endpoint in segment order, keeping
// payloadId and attempt, so that ingest rebuilds the same segments. With Duplicates, each payload
// is sent a second time and must be acknowledged as a duplicate (docs/specs/dedup.md, layer 3).
func ReplayPayloads(ctx context.Context, b *Bundle, opts IngestOptions) ([]IngestResult, error) {
	target, err := CheckTarget(opts.URL, opts.AllowHosts)
	if err != nil {
		return nil, err
	}
	payloads, err := StoredPayloads(b)
	if err != nil {
		return nil, err
	}
	client := opts.Client
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	var results []IngestResult
	for i, payload := range payloads {
		receivedAt := b.Manifest.Segments[i].ReceivedAt
		body, err := CanonicalJSON(payload)
		if err != nil {
			return results, err
		}
		sends := []bool{false}
		if opts.Duplicates {
			sends = append(sends, true)
		}
		for _, duplicate := range sends {
			result, err := send(ctx, client, target.String(), body, receivedAt)
			if err != nil {
				return results, err
			}
			result.PayloadID, _ = payload["payloadId"].(string)
			result.Mode, _ = payload["mode"].(string)
			result.Duplicate = duplicate
			result.OK = result.Status >= 200 && result.Status < 300
			if duplicate {
				result.OK = result.OK && strings.Contains(result.Body, `"duplicate"`)
			}
			results = append(results, result)
		}
	}
	return results, nil
}

func send(ctx context.Context, client *http.Client, target string, body []byte, receivedAt string) (IngestResult, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(body))
	if err != nil {
		return IngestResult{}, err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set(ReplayHeader, "1")
	request.Header.Set(ReceivedAtHeader, receivedAt)
	response, err := client.Do(request)
	if err != nil {
		return IngestResult{}, err
	}
	defer response.Body.Close()
	answer, err := io.ReadAll(io.LimitReader(response.Body, 1<<16))
	if err != nil {
		return IngestResult{}, err
	}
	return IngestResult{Status: response.StatusCode, Body: strings.TrimSpace(string(answer))}, nil
}

// WriteDerived writes data to out/<path>, creating directories.
func WriteDerived(out, p string, data []byte) error {
	target := filepath.Join(out, filepath.FromSlash(p))
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return err
	}
	return os.WriteFile(target, data, 0o644)
}
