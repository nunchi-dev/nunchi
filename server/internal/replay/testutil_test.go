package replay

import (
	"archive/tar"
	"bytes"
	"crypto/sha256"
	"crypto/tls"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
)

var (
	clientAddr = netip.MustParseAddrPort("192.0.2.10:51000")
	serverAddr = netip.MustParseAddrPort("198.51.100.5:443")
	epoch      = time.Date(2026, 12, 2, 9, 15, 0, 0, time.UTC)
)

// tcpFrame builds an Ethernet/IPv4 (or IPv6) TCP frame.
func tcpFrame(src, dst netip.AddrPort, seq, ack uint32, flags uint8, payload []byte) []byte {
	tcp := make([]byte, 20+len(payload))
	binary.BigEndian.PutUint16(tcp[0:], src.Port())
	binary.BigEndian.PutUint16(tcp[2:], dst.Port())
	binary.BigEndian.PutUint32(tcp[4:], seq)
	binary.BigEndian.PutUint32(tcp[8:], ack)
	tcp[12] = 5 << 4
	tcp[13] = flags
	binary.BigEndian.PutUint16(tcp[14:], 64240)
	copy(tcp[20:], payload)
	var ip []byte
	etherType := uint16(0x0800)
	if src.Addr().Is4() {
		ip = make([]byte, 20)
		ip[0] = 0x45
		binary.BigEndian.PutUint16(ip[2:], uint16(20+len(tcp)))
		ip[8] = 64
		ip[9] = 6
		s, d := src.Addr().As4(), dst.Addr().As4()
		copy(ip[12:], s[:])
		copy(ip[16:], d[:])
	} else {
		etherType = 0x86dd
		ip = make([]byte, 40)
		ip[0] = 0x60
		binary.BigEndian.PutUint16(ip[4:], uint16(len(tcp)))
		ip[6] = 6
		ip[7] = 64
		s, d := src.Addr().As16(), dst.Addr().As16()
		copy(ip[8:], s[:])
		copy(ip[24:], d[:])
	}
	frame := make([]byte, 14, 14+len(ip)+len(tcp)+4)
	copy(frame[0:6], []byte{2, 0, 0, 0, 0, 1})
	copy(frame[6:12], []byte{2, 0, 0, 0, 0, 2})
	binary.BigEndian.PutUint16(frame[12:], etherType)
	frame = append(frame, ip...)
	frame = append(frame, tcp...)
	return append(frame, 0, 0, 0, 0) // Ethernet padding must be ignored
}

// conversation builds a capture of one connection: handshake, the client's segments (in the
// given order, with explicit offsets so tests can reorder and retransmit) and a server reply.
type piece struct {
	offset int
	data   []byte
}

func conversation(client, server netip.AddrPort, isn uint32, pieces []piece, reply []byte) []Packet {
	const serverISN = 7000
	at := epoch
	next := func() time.Time { at = at.Add(time.Millisecond); return at }
	packets := []Packet{
		{Time: next(), LinkType: LinkEthernet, Data: tcpFrame(client, server, isn, 0, FlagSYN, nil)},
		{Time: next(), LinkType: LinkEthernet, Data: tcpFrame(server, client, serverISN, isn+1, FlagSYN|FlagACK, nil)},
		{Time: next(), LinkType: LinkEthernet, Data: tcpFrame(client, server, isn+1, serverISN+1, FlagACK, nil)},
	}
	for _, p := range pieces {
		packets = append(packets, Packet{Time: next(), LinkType: LinkEthernet,
			Data: tcpFrame(client, server, isn+1+uint32(p.offset), serverISN+1, FlagACK|FlagPSH, p.data)})
	}
	if reply != nil {
		packets = append(packets, Packet{Time: next(), LinkType: LinkEthernet,
			Data: tcpFrame(server, client, serverISN+1, isn+1, FlagACK|FlagPSH, reply)})
	}
	return packets
}

func split(data []byte, sizes ...int) []piece {
	var pieces []piece
	offset := 0
	for _, size := range sizes {
		pieces = append(pieces, piece{offset, data[offset : offset+size]})
		offset += size
	}
	if offset < len(data) {
		pieces = append(pieces, piece{offset, data[offset:]})
	}
	return pieces
}

func pcapngBytes(t *testing.T, packets []Packet) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := WritePcapng(&buf, LinkEthernet, packets); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// realClientHello returns the bytes crypto/tls writes as a client: TLS records holding a real
// ClientHello (with GREASE-free Go defaults), as a browser's first flight would look on the wire.
func realClientHello(t *testing.T) []byte {
	t.Helper()
	clientSide, serverSide := net.Pipe()
	defer serverSide.Close()
	go func() {
		conn := tls.Client(clientSide, &tls.Config{ServerName: "lab.example", InsecureSkipVerify: true})
		_ = conn.Handshake()
		_ = conn.Close()
	}()
	_ = serverSide.SetReadDeadline(time.Now().Add(5 * time.Second))
	header := make([]byte, 5)
	if _, err := ioReadFull(serverSide, header); err != nil {
		t.Fatal(err)
	}
	body := make([]byte, int(binary.BigEndian.Uint16(header[3:])))
	if _, err := ioReadFull(serverSide, body); err != nil {
		t.Fatal(err)
	}
	return append(header, body...)
}

func ioReadFull(conn net.Conn, buf []byte) (int, error) {
	n := 0
	for n < len(buf) {
		m, err := conn.Read(buf[n:])
		n += m
		if err != nil {
			return n, err
		}
	}
	return n, nil
}

// rechunk re-frames a single-record handshake message into records of at most size bytes.
func rechunk(record []byte, size int) []byte {
	message := record[5:]
	var out []byte
	for len(message) > 0 {
		n := min(size, len(message))
		header := []byte{record[0], record[1], record[2], byte(n >> 8), byte(n)}
		out = append(out, header...)
		out = append(out, message[:n]...)
		message = message[n:]
	}
	return out
}

// writeBundle writes files and a manifest with correct digests and Merkle root.
func writeBundle(t *testing.T, files map[string][]byte, occurrences map[string]int, mutate func(*contract.BundleManifest)) *Bundle {
	t.Helper()
	root := t.TempDir()
	manifest := contract.BundleManifest{
		BundleVersion: 1, SessionID: "lab_0123456789abcdef", CreatedAt: "2026-12-02T09:15:00.000Z",
		ConsentLevel: "T1", Origin: "lab",
		SDK: contract.Build{Version: "0.0.0", BuildHash: "dev"}, Server: contract.Build{Version: "test", BuildHash: "test"},
		RegistryVersion: contract.RegistryVersion, Collectors: []contract.CollectorRef{},
	}
	paths := make([]string, 0, len(files))
	for p := range files {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	var digests []FileDigest
	for _, p := range paths {
		data := files[p]
		target := filepath.Join(root, filepath.FromSlash(p))
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(target, data, 0o644); err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(data)
		manifest.Files = append(manifest.Files, contract.FileEntry{
			Path: p, SHA256: hex.EncodeToString(sum[:]), MediaType: "application/octet-stream",
			Bytes: int64(len(data)), Role: roleOf(p), Occurrences: occurrences[p],
		})
		digests = append(digests, FileDigest{Path: p, SHA256: hex.EncodeToString(sum[:])})
	}
	rootHash, err := ManifestRoot(&manifest)
	if err != nil {
		t.Fatal(err)
	}
	manifest.MerkleRoot = rootHash
	if mutate != nil {
		mutate(&manifest)
		// A mutation that kept the root gets the root of the fields it left; one that set a root
		// of its own (a wrong one, say) keeps that.
		if manifest.MerkleRoot == rootHash {
			if manifest.MerkleRoot, err = ManifestRoot(&manifest); err != nil {
				t.Fatal(err)
			}
		}
	}
	data, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ManifestName), data, 0o644); err != nil {
		t.Fatal(err)
	}
	bundle, err := OpenBundle(root)
	if err != nil {
		t.Fatal(err)
	}
	return bundle
}

// roleOf is the manifest role of a bundle path.
func roleOf(p string) string {
	switch {
	case strings.HasPrefix(p, BlobsDir):
		return "client-blob"
	case strings.HasPrefix(p, "network/"):
		return "network-raw"
	case strings.HasPrefix(p, "derived/"):
		return "derived-cache"
	}
	return "client-raw"
}

// readAll returns the content of every file the bundle lists.
func readAll(t *testing.T, b *Bundle) map[string][]byte {
	t.Helper()
	files := map[string][]byte{}
	for _, p := range b.Paths() {
		data, err := b.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		files[p] = data
	}
	return files
}

// writeTar writes manifest.json and then files in path order, as the admin API exports a bundle.
func writeTar(t *testing.T, manifest []byte, files map[string][]byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	archive := tar.NewWriter(&buf)
	add := func(name string, data []byte) {
		header := &tar.Header{Name: name, Mode: 0o600, Size: int64(len(data)), Typeflag: tar.TypeReg, Format: tar.FormatPAX}
		if err := archive.WriteHeader(header); err != nil {
			t.Fatal(err)
		}
		if _, err := archive.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	if manifest != nil {
		add(ManifestName, manifest)
	}
	paths := make([]string, 0, len(files))
	for p := range files {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	for _, p := range paths {
		add(p, files[p])
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// listing returns m listing exactly files: entries of m keep their media type and role, new
// paths get the role of their directory, and the Merkle root is recomputed.
func listing(t *testing.T, m contract.BundleManifest, files map[string][]byte) contract.BundleManifest {
	t.Helper()
	known := map[string]contract.FileEntry{}
	for _, entry := range m.Files {
		known[entry.Path] = entry
	}
	paths := make([]string, 0, len(files))
	for p := range files {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	m.Files = nil
	var digests []FileDigest
	for _, p := range paths {
		entry, ok := known[p]
		if !ok {
			entry = contract.FileEntry{Path: p, MediaType: "application/octet-stream", Role: roleOf(p)}
		}
		entry.SHA256, entry.Bytes = digestOf(files[p]), int64(len(files[p]))
		m.Files = append(m.Files, entry)
		digests = append(digests, FileDigest{Path: p, SHA256: entry.SHA256})
	}
	root, err := ManifestRoot(&m)
	if err != nil {
		t.Fatal(err)
	}
	m.MerkleRoot = root
	return m
}

// archiveOf returns a consistent bundle tar: the manifest, listing exactly files, and the files.
func archiveOf(t *testing.T, m contract.BundleManifest, files map[string][]byte) []byte {
	t.Helper()
	manifest, err := json.Marshal(listing(t, m, files))
	if err != nil {
		t.Fatal(err)
	}
	return writeTar(t, manifest, files)
}

// segmentsBundle writes a three-segment bundle (full, delta, heartbeat) shaped like the lab
// fixture, so that tests do not depend on repro/fixtures being in the tree.
func segmentsBundle(t *testing.T) *Bundle {
	t.Helper()
	files := map[string][]byte{
		"client/signals.jsonl": []byte(`{"ctx":"window","id":"env.navigator","ok":true,"raw":{"platform":"Linux x86_64"},"v":1}` + "\n"),
	}
	var segments []contract.Segment
	for i, mode := range []string{"full", "delta", "heartbeat"} {
		id := "0192f4a1-0000-7000-8000-00000000000" + string(rune('1'+i))
		files[PayloadsDir+id+".json"] = []byte(`{"mode":"` + mode + `","nonce":"n_0123456789abcde` + string(rune('a'+i)) + `","payloadId":"` + id + `","sid":"lab_0123456789abcdef"}` + "\n")
		segments = append(segments, contract.Segment{PayloadID: id, Mode: mode, ReceivedAt: "2026-12-02T09:15:0" + string(rune('0'+i)) + ".000Z", Attempt: 1})
	}
	return writeBundle(t, files, nil, func(m *contract.BundleManifest) { m.Segments = segments })
}

// labFixture is the multi-segment lab bundle written by `nunchi run --plan ...` (repro/python).
func labFixture(t *testing.T) string {
	t.Helper()
	dir := filepath.Join("..", "..", "..", "repro", "fixtures", "bundles", "lab-chromium-segments")
	if _, err := os.Stat(filepath.Join(dir, ManifestName)); err != nil {
		t.Skipf("lab fixture not available: %v", err)
	}
	return dir
}
