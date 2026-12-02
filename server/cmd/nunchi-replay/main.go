// Command nunchi-replay feeds stored evidence back through Nunchi's server pipeline without a
// live client (plan §6.7):
//
//	nunchi-replay verify [-json] [-pubkey KEY] BUNDLE   file digests, Merkle root, signature
//	nunchi-replay flows [-json] CAPTURE                  TCP flows of a pcap or pcapng file
//	nunchi-replay extract -flow N [-server] -o FILE CAPTURE
//	nunchi-replay check [-json] BUNDLE                   stored network extracts vs. captures
//	nunchi-replay recompute -bundle DIR -out DIR [NAME=VERSION ...]
//	nunchi-replay ingest -url URL [-duplicates] [-allow-host HOST] [-json] BUNDLE
//
// Exit status: 0 when everything matches, 1 when a check failed, 2 for usage and input errors.
// Replay targets Nunchi's own endpoints only: ingest refuses non-loopback hosts unless allowed.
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
	"strings"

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
		fmt.Fprintln(stderr, "usage: nunchi-replay verify|flows|extract|check|recompute|ingest|version ...")
		return exitError
	}
	commands := map[string]func(context.Context, []string, io.Writer, io.Writer) int{
		"verify":    cmdVerify,
		"flows":     cmdFlows,
		"extract":   cmdExtract,
		"check":     cmdCheck,
		"recompute": cmdRecompute,
		"ingest":    cmdIngest,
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
	fmt.Fprintf(stderr, "nunchi-replay: %v\n", err)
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
	pubkey := flags.String("pubkey", "", "Ed25519 public key (hex, base64 or file) to check the signature")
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
			fmt.Fprintln(stdout, problem)
		}
		status := "ok"
		if !report.OK() {
			status = "FAILED"
		}
		fmt.Fprintf(stdout, "%s: %d files, merkle root %s, signature %s\n",
			status, report.Files, report.MerkleRoot, report.Signature)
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
		fmt.Fprintf(stdout, "%3d  %s -> %s  syn=%t  %d bytes in %d segments, %d back  %s%s\n",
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
			fmt.Fprintf(stdout, "%-12s %s: %s\n", item.Status, item.File, item.Detail)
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
		fmt.Fprintf(stderr, "module %s: %v\n", name, failures[name])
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

func cmdIngest(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	flags := newFlags("ingest", stderr)
	target := flags.String("url", "", "collect endpoint of a local Nunchi server")
	duplicates := flags.Bool("duplicates", false, "send every payload twice and expect a duplicate answer")
	asJSON := flags.Bool("json", false, "print JSON")
	var allow listFlag
	flags.Var(&allow, "allow-host", "allow a non-loopback host (repeatable), e.g. a compose service")
	if err := flags.Parse(args); err != nil || flags.NArg() != 1 || *target == "" {
		fmt.Fprintln(stderr, "usage: nunchi-replay ingest -url URL [-duplicates] [-allow-host HOST] [-json] BUNDLE")
		return exitError
	}
	bundle, err := replay.OpenBundle(flags.Arg(0))
	if err != nil {
		return fail(stderr, err)
	}
	results, err := replay.ReplayPayloads(ctx, bundle, replay.IngestOptions{
		URL: *target, AllowHosts: allow, Duplicates: *duplicates,
	})
	if err != nil {
		return fail(stderr, err)
	}
	failed := false
	for _, result := range results {
		failed = failed || !result.OK
	}
	if *asJSON {
		writeJSON(stdout, results)
	} else {
		for _, r := range results {
			kind := "sent     "
			if r.Duplicate {
				kind = "duplicate"
			}
			status := "ok"
			if !r.OK {
				status = "FAILED"
			}
			fmt.Fprintf(stdout, "%s %s %-9s -> %d %s %s\n", kind, r.PayloadID, r.Mode, r.Status, status, r.Body)
		}
	}
	if failed {
		return exitMismatch
	}
	return exitOK
}
