// Command nunchi-replay feeds stored evidence back through Nunchi's server pipeline without a
// live client (plan §6.7):
//
//	nunchi-replay verify [-json] [-pubkey KEY] BUNDLE   file digests, Merkle root, signature
//	nunchi-replay flows [-json] CAPTURE                  TCP flows of a pcap or pcapng file
//	nunchi-replay extract -flow N [-server] -o FILE CAPTURE
//	nunchi-replay check [-json] BUNDLE                   stored network extracts vs. captures
//	nunchi-replay recompute -bundle DIR -out DIR [NAME=VERSION ...]
//	nunchi-replay ingest -url URL [-blobs-url URL] [-bundles-url URL] [-duplicates]
//	                     [-allow-host HOST] [-json] BUNDLE
//	nunchi-replay compare [-json] BUNDLE REBUILT          client parts of two bundles (dir or tar)
//
// ingest replays a bundle's payload envelopes, and the blobs they uploaded, through a local ingest
// in replay mode; with -bundles-url it fetches the rebuilt bundle from the admin API and compares
// its client part, which is what envelope replay rebuilds (docs/specs/evidence-bundle.md, "Ingest
// replay mode"): the files under client/, the segments and the missing blobs.
//
// Exit status: 0 when everything matches, 1 when a check failed, 2 for usage and input errors.
// Replay targets Nunchi's own endpoints only: ingest refuses non-loopback hosts unless allowed, and
// refuses bundles with origin synthetic, which never leave the offline pipeline (ADR 0007).
package main

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"sort"
	"strconv"
	"strings"
	"unicode"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/replay"
)

// version is overridden at build time with -ldflags "-X main.version=...".
var version = "0.0.0-dev"

const (
	exitOK = iota
	exitMismatch
	exitError
)

func main() {
	os.Exit(run(context.Background(), os.Args[1:], os.Stdout, os.Stderr))
}

func run(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, "usage: nunchi-replay verify|flows|extract|check|recompute|ingest|compare|version ...")
		return exitError
	}
	commands := map[string]func(context.Context, []string, io.Writer, io.Writer) int{
		"verify":    cmdVerify,
		"flows":     cmdFlows,
		"extract":   cmdExtract,
		"check":     cmdCheck,
		"recompute": cmdRecompute,
		"ingest":    cmdIngest,
		"compare":   cmdCompare,
	}
	switch args[0] {
	case "version", "-version", "--version":
		fmt.Fprintf(stdout, "nunchi-replay %s (registry %s, %d capture modules)\n",
			version, contract.RegistryVersion, len(replay.Modules()))
		return exitOK
	}
	command, ok := commands[args[0]]
	if !ok {
		fmt.Fprintf(stderr, "nunchi-replay: unknown command %q\n", args[0])
		return exitError
	}
	return command(ctx, args[1:], stdout, stderr)
}

func fail(stderr io.Writer, err error) int {
	printLine(stderr, "nunchi-replay: %v", err)
	return exitError
}

func writeJSON(w io.Writer, value any) {
	encoder := json.NewEncoder(w)
	encoder.SetIndent("", "  ")
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(value)
}

func newFlags(name string, stderr io.Writer) *flag.FlagSet {
	flags := flag.NewFlagSet(name, flag.ContinueOnError)
	flags.SetOutput(stderr)
	return flags
}

func parsePublicKey(text string) (ed25519.PublicKey, error) {
	if text == "" {
		return nil, nil
	}
	if data, err := os.ReadFile(text); err == nil {
		text = strings.TrimSpace(string(data))
	}
	key, err := hex.DecodeString(text)
	if err != nil {
		key, err = base64.StdEncoding.DecodeString(text)
	}
	if err != nil || len(key) != ed25519.PublicKeySize {
		return nil, errors.New("-pubkey: expected a 32-byte Ed25519 key in hex or base64, or a file holding one")
	}
	return ed25519.PublicKey(key), nil
}

func cmdVerify(_ context.Context, args []string, stdout, stderr io.Writer) int {
	flags := newFlags("verify", stderr)
	asJSON := flags.Bool("json", false, "print a JSON report")
	pubkey := flags.String("pubkey", "", "Ed25519 public key (hex, base64 or file): the bundle must carry a valid signature by it, whose keyId is the key's id")
	if err := flags.Parse(args); err != nil || flags.NArg() != 1 {
		fmt.Fprintln(stderr, "usage: nunchi-replay verify [-json] [-pubkey KEY] BUNDLE")
		return exitError
	}
	key, err := parsePublicKey(*pubkey)
	if err != nil {
		return fail(stderr, err)
	}
	bundle, err := replay.OpenBundle(flags.Arg(0))
	if err != nil {
		return fail(stderr, err)
	}
	report := bundle.Verify(key)
	if *asJSON {
		writeJSON(stdout, struct {
			OK bool `json:"ok"`
			replay.VerifyReport
		}{report.OK(), report})
	} else {
		for _, problem := range report.Problems {
			fmt.Fprintln(stdout, printable(problem.String()))
		}
		status := "ok"
		if !report.OK() {
			status = "FAILED"
		}
		signature := report.Signature
		if report.KeyID != "" {
			signature += " (key " + printable(report.KeyID) + ")"
		}
		fmt.Fprintf(stdout, "%s: %d files, merkle root %s, signature %s\n",
			status, report.Files, report.MerkleRoot, signature)
	}
	if !report.OK() {
		return exitMismatch
	}
	return exitOK
}

type flowSummary struct {
	Index       int    `json:"index"`
	Client      string `json:"client"`
	Server      string `json:"server"`
	SYN         bool   `json:"syn"`
	ClientBytes int    `json:"clientBytes"`
	Segments    int    `json:"segments"`
	ServerBytes int    `json:"serverBytes"`
	Gap         bool   `json:"gap"`
	Protocol    string `json:"protocol"`
}

func classify(stream []byte) string {
	if _, _, err := replay.ClientHelloFromStream(stream); err == nil {
		return "tls"
	}
	if replay.HasH2Preface(stream) {
		return "h2c"
	}
	if _, ok := replay.RequestHead(stream); ok {
		return "http/1"
	}
	if len(stream) == 0 {
		return "none"
	}
	return "unknown"
}

func readFlows(path string) ([]replay.Flow, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return replay.ReadFlows(data)
}

func cmdFlows(_ context.Context, args []string, stdout, stderr io.Writer) int {
	flags := newFlags("flows", stderr)
	asJSON := flags.Bool("json", false, "print JSON")
	if err := flags.Parse(args); err != nil || flags.NArg() != 1 {
		fmt.Fprintln(stderr, "usage: nunchi-replay flows [-json] CAPTURE")
		return exitError
	}
	flows, err := readFlows(flags.Arg(0))
	if err != nil {
		return fail(stderr, err)
	}
	summaries := make([]flowSummary, 0, len(flows))
	for i, flow := range flows {
		stream := flow.ClientBytes()
		summaries = append(summaries, flowSummary{
			Index: i, Client: flow.Client.String(), Server: flow.Server.String(), SYN: flow.SYN != nil,
			ClientBytes: len(stream), Segments: len(flow.Chunks), ServerBytes: len(flow.ServerBytes),
			Gap: flow.Gap, Protocol: classify(stream),
		})
	}
	if *asJSON {
		writeJSON(stdout, summaries)
		return exitOK
	}
	for _, s := range summaries {
		gap := ""
		if s.Gap {
			gap = " GAP"
		}
		printLine(stdout, "%3d  %s -> %s  syn=%t  %d bytes in %d segments, %d back  %s%s",
			s.Index, s.Client, s.Server, s.SYN, s.ClientBytes, s.Segments, s.ServerBytes, s.Protocol, gap)
	}
	return exitOK
}

func cmdExtract(_ context.Context, args []string, stdout, stderr io.Writer) int {
	flags := newFlags("extract", stderr)
	index := flags.Int("flow", 0, "flow index (see flows)")
	server := flags.Bool("server", false, "extract the server-to-client stream")
	out := flags.String("o", "", "output file")
	if err := flags.Parse(args); err != nil || flags.NArg() != 1 || *out == "" {
		fmt.Fprintln(stderr, "usage: nunchi-replay extract -flow N [-server] -o FILE CAPTURE")
		return exitError
	}
	flows, err := readFlows(flags.Arg(0))
	if err != nil {
		return fail(stderr, err)
	}
	if *index < 0 || *index >= len(flows) {
		return fail(stderr, fmt.Errorf("flow %d out of range (0..%d)", *index, len(flows)-1))
	}
	data := flows[*index].ClientBytes()
	if *server {
		data = flows[*index].ServerBytes
	}
	if err := os.WriteFile(*out, data, 0o644); err != nil {
		return fail(stderr, err)
	}
	fmt.Fprintf(stdout, "wrote %s (%d bytes)\n", *out, len(data))
	return exitOK
}

func cmdCheck(_ context.Context, args []string, stdout, stderr io.Writer) int {
	flags := newFlags("check", stderr)
	asJSON := flags.Bool("json", false, "print JSON")
	if err := flags.Parse(args); err != nil || flags.NArg() != 1 {
		fmt.Fprintln(stderr, "usage: nunchi-replay check [-json] BUNDLE")
		return exitError
	}
	bundle, err := replay.OpenBundle(flags.Arg(0))
	if err != nil {
		return fail(stderr, err)
	}
	evidence, err := replay.LoadEvidence(bundle, nil)
	if err != nil {
		return fail(stderr, err)
	}
	items := replay.CheckNetwork(evidence)
	if *asJSON {
		writeJSON(stdout, items)
	} else {
		if len(items) == 0 {
			fmt.Fprintln(stdout, "no network evidence in this bundle")
		}
		for _, item := range items {
			printLine(stdout, "%-12s %s: %s", item.Status, item.File, item.Detail)
		}
	}
	for _, item := range items {
		if item.Status == "mismatch" {
			return exitMismatch
		}
	}
	return exitOK
}

func cmdRecompute(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	flags := newFlags("recompute", stderr)
	bundlePath := flags.String("bundle", "", "bundle directory")
	out := flags.String("out", "", "directory that receives derived/network.json")
	if err := flags.Parse(args); err != nil || *bundlePath == "" || *out == "" {
		fmt.Fprintln(stderr, "usage: nunchi-replay recompute -bundle DIR -out DIR [NAME=VERSION ...]")
		return exitError
	}
	overrides := map[string]string{}
	for _, arg := range flags.Args() {
		name, version, ok := strings.Cut(arg, "=")
		if !ok || name == "" || version == "" {
			return fail(stderr, fmt.Errorf("expected NAME=VERSION, got %q", arg))
		}
		overrides[name] = version
	}
	bundle, err := replay.OpenBundle(*bundlePath)
	if err != nil {
		return fail(stderr, err)
	}
	evidence, err := replay.LoadEvidence(bundle, overrides)
	if err != nil {
		return fail(stderr, err)
	}
	modules := replay.Modules()
	data, failures, err := replay.Recompute(ctx, evidence, modules)
	if err != nil {
		return fail(stderr, err)
	}
	names := make([]string, 0, len(failures))
	for name := range failures {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		printLine(stderr, "module %s: %v", name, failures[name])
	}
	if data == nil {
		fmt.Fprintf(stdout, "no network derivations (%d capture modules registered)\n", len(modules))
	} else {
		if err := replay.WriteDerived(*out, replay.NetworkDerivedPath, data); err != nil {
			return fail(stderr, err)
		}
		fmt.Fprintf(stdout, "wrote %s (%d bytes)\n", replay.NetworkDerivedPath, len(data))
	}
	if len(failures) > 0 {
		return exitMismatch
	}
	return exitOK
}

type listFlag []string

func (l *listFlag) String() string     { return strings.Join(*l, ",") }
func (l *listFlag) Set(v string) error { *l = append(*l, v); return nil }

// clientComparison is the outcome of comparing the client part of a rebuilt bundle with the
// original's.
type clientComparison struct {
	Identical   bool     `json:"identical"`
	Files       int      `json:"files"`
	Segments    int      `json:"segments"`
	Differences []string `json:"differences"`
}

func compareClientParts(original, rebuilt *contract.BundleManifest) clientComparison {
	want := replay.ClientPartOf(original)
	differences := want.Diff(replay.ClientPartOf(rebuilt))
	if differences == nil {
		differences = []string{}
	}
	return clientComparison{
		Identical: len(differences) == 0, Files: len(want.Files), Segments: len(want.Segments),
		Differences: differences,
	}
}

func printComparison(w io.Writer, c clientComparison) {
	for _, difference := range c.Differences {
		printLine(w, "differs: %s", difference)
	}
	if c.Identical {
		fmt.Fprintf(w, "rebuilt bundle: client part identical (%d files, %d segments)\n", c.Files, c.Segments)
	} else {
		fmt.Fprintf(w, "rebuilt bundle: client part differs (%d differences)\n", len(c.Differences))
	}
}

// openVerified opens a bundle directory and refuses it unless every file matches its manifest.
func openVerified(dir string) (*replay.Bundle, error) {
	bundle, err := replay.OpenBundle(dir)
	if err != nil {
		return nil, err
	}
	if report := bundle.Verify(nil); !report.OK() {
		return nil, fmt.Errorf("%s does not verify (%d problems, first: %s)", dir, len(report.Problems), report.Problems[0])
	}
	return bundle, nil
}

// loadChecked reads the manifest of a bundle directory or tar archive whose files match it.
func loadChecked(p string) (*contract.BundleManifest, error) {
	info, err := os.Stat(p)
	if err != nil {
		return nil, err
	}
	if info.IsDir() {
		bundle, err := openVerified(p)
		if err != nil {
			return nil, err
		}
		return &bundle.Manifest, nil
	}
	file, err := os.Open(p)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	return replay.ReadTarManifest(file, p)
}

func cmdIngest(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	flags := newFlags("ingest", stderr)
	target := flags.String("url", "", "collect endpoint of a local Nunchi server in replay mode")
	blobs := flags.String("blobs-url", "", "blob endpoint for uploaded blobs (default: .../blobs next to -url)")
	bundles := flags.String("bundles-url", "", "admin bundle endpoint (.../admin/v1/bundles): fetch the rebuilt bundle and compare its client part")
	duplicates := flags.Bool("duplicates", false, "send every payload twice and expect a duplicate answer")
	asJSON := flags.Bool("json", false, "print JSON")
	var allow listFlag
	flags.Var(&allow, "allow-host", "allow a non-loopback host (repeatable), e.g. a compose service")
	if err := flags.Parse(args); err != nil || flags.NArg() != 1 || *target == "" {
		fmt.Fprintln(stderr, "usage: nunchi-replay ingest -url URL [-blobs-url URL] [-bundles-url URL] [-duplicates] [-allow-host HOST] [-json] BUNDLE")
		return exitError
	}
	bundle, err := openVerified(flags.Arg(0))
	if err != nil {
		return fail(stderr, err)
	}
	if *bundles != "" {
		if _, err := replay.CheckTarget(*bundles, allow); err != nil {
			return fail(stderr, err)
		}
	}
	results, err := replay.ReplayPayloads(ctx, bundle, replay.IngestOptions{
		URL: *target, BlobsURL: *blobs, AllowHosts: allow, Duplicates: *duplicates,
	})
	if err != nil {
		return fail(stderr, err)
	}
	failed := false
	for _, result := range results {
		failed = failed || !result.OK
	}
	var comparison *clientComparison
	if *bundles != "" {
		rebuilt, err := replay.FetchBundle(ctx, nil, *bundles, bundle.Manifest.SessionID, allow)
		if err != nil {
			return fail(stderr, err)
		}
		c := compareClientParts(&bundle.Manifest, rebuilt)
		comparison = &c
		failed = failed || !c.Identical
	}
	if *asJSON {
		writeJSON(stdout, struct {
			Sends   []replay.IngestResult `json:"sends"`
			Rebuilt *clientComparison     `json:"rebuilt,omitempty"`
		}{results, comparison})
	} else {
		for _, r := range results {
			kind, subject := "sent     ", fmt.Sprintf("%s %-9s", r.PayloadID, r.Mode)
			switch {
			case r.Blob != "":
				kind, subject = "blob     ", r.Blob
			case r.Duplicate:
				kind = "duplicate"
			}
			status := "ok"
			if !r.OK {
				status = "FAILED"
			}
			printLine(stdout, "%s %s -> %d %s %s", kind, subject, r.Status, status, r.Body)
		}
		if comparison != nil {
			printComparison(stdout, *comparison)
		}
	}
	if failed {
		return exitMismatch
	}
	return exitOK
}

func cmdCompare(_ context.Context, args []string, stdout, stderr io.Writer) int {
	flags := newFlags("compare", stderr)
	asJSON := flags.Bool("json", false, "print JSON")
	if err := flags.Parse(args); err != nil || flags.NArg() != 2 {
		fmt.Fprintln(stderr, "usage: nunchi-replay compare [-json] BUNDLE REBUILT")
		return exitError
	}
	original, err := loadChecked(flags.Arg(0))
	if err != nil {
		return fail(stderr, err)
	}
	rebuilt, err := loadChecked(flags.Arg(1))
	if err != nil {
		return fail(stderr, err)
	}
	comparison := compareClientParts(original, rebuilt)
	if *asJSON {
		writeJSON(stdout, comparison)
	} else {
		printComparison(stdout, comparison)
	}
	if !comparison.Identical {
		return exitMismatch
	}
	return exitOK
}

// printLine writes one line of a text report through printable: the paths, media types, payload
// ids, modes, problem details and server answers in it come from bundles and servers.
func printLine(w io.Writer, format string, args ...any) {
	fmt.Fprintln(w, printable(fmt.Sprintf(format, args...)))
}

// printable writes the characters of text that a terminal acts on (control and format characters,
// such as ESC, CR or a bidirectional override) as escapes, so that text from a bundle cannot
// rewrite the verdict printed next to it.
func printable(text string) string {
	var b strings.Builder
	for _, r := range text {
		if unicode.IsPrint(r) {
			b.WriteRune(r)
			continue
		}
		quoted := strconv.QuoteRune(r)
		b.WriteString(quoted[1 : len(quoted)-1])
	}
	return b.String()
}
