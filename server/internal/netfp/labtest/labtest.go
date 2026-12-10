// Package labtest turns a recorded lab connection (pcapng plus a TLS key log) back into the byte
// streams the capture modules see, for reference tests and replay: it reassembles the
// client-to-server TCP stream and decrypts TLS 1.3 client records with the client secrets.
// Test support only; it assumes a clean lab capture of one connection.
package labtest

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"slices"
	"strings"

	"github.com/nunchi-dev/nunchi/server/internal/syncap"
)

// Connection is the client side of one recorded TCP connection.
type Connection struct {
	// SYN is the first SYN packet (IP layer).
	SYN *syncap.SYN
	// Stream is the reassembled client-to-server payload.
	Stream []byte
}

// ClientConnection reads a pcapng holding the client-to-server packets of one connection.
func ClientConnection(pcapng []byte) (*Connection, error) {
	packets, err := syncap.ReadPCAPNG(pcapng)
	if err != nil {
		return nil, err
	}
	type segment struct {
		seq     uint32
		payload []byte
	}
	var (
		conn     Connection
		segments []segment
	)
	for _, p := range packets {
		ip, err := syncap.IPPacket(p.LinkType, p.Data)
		if err != nil {
			continue
		}
		s, err := syncap.ParseSYN(ip)
		if err != nil {
			continue
		}
		if s.IsSYN() && conn.SYN == nil {
			conn.SYN = s
			continue
		}
		if s.PayloadLen > 0 {
			segments = append(segments, segment{seq: s.Seq, payload: s.Packet[len(s.Packet)-s.PayloadLen:]})
		}
	}
	if conn.SYN == nil {
		return nil, errors.New("labtest: no SYN in the capture")
	}
	isn := conn.SYN.Seq + 1
	slices.SortStableFunc(segments, func(a, b segment) int {
		return int(int32(a.seq - isn - (b.seq - isn)))
	})
	for _, seg := range segments {
		off := int(seg.seq - isn)
		if off > len(conn.Stream) {
			return nil, fmt.Errorf("labtest: gap in the stream at offset %d", len(conn.Stream))
		}
		if end := off + len(seg.payload); end > len(conn.Stream) {
			conn.Stream = append(conn.Stream, seg.payload[len(conn.Stream)-off:]...)
		}
	}
	return &conn, nil
}

// KeyLog holds NSS key log secrets by label for one client random.
type KeyLog map[string][]byte

// ParseKeyLog reads the lines of an NSS key log ("LABEL client_random secret").
func ParseKeyLog(data []byte) (KeyLog, error) {
	kl := KeyLog{}
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 3 {
			continue
		}
		secret, err := hex.DecodeString(fields[2])
		if err != nil {
			return nil, err
		}
		kl[fields[0]] = secret
	}
	return kl, nil
}

// DecryptClient decrypts the TLS 1.3 records that follow the ClientHello in a client stream: the
// encrypted handshake under CLIENT_HANDSHAKE_TRAFFIC_SECRET, then application data under
// CLIENT_TRAFFIC_SECRET_0. It returns the concatenated application data. cipherSuite is the
// negotiated suite (0x1301 or 0x1302).
func DecryptClient(records []byte, keys KeyLog, cipherSuite uint16) ([]byte, error) {
	var newHash func() hash.Hash
	var keyLen int
	switch cipherSuite {
	case 0x1301:
		newHash, keyLen = sha256.New, 16
	case 0x1302:
		newHash, keyLen = sha512.New384, 32
	default:
		return nil, fmt.Errorf("labtest: cipher suite %#04x not supported", cipherSuite)
	}
	open := func(label string) (*recordKeys, error) {
		secret, ok := keys[label]
		if !ok {
			return nil, fmt.Errorf("labtest: key log lacks %s", label)
		}
		return newRecordKeys(newHash, secret, keyLen)
	}
	hs, err := open("CLIENT_HANDSHAKE_TRAFFIC_SECRET")
	if err != nil {
		return nil, err
	}
	current := hs
	var app []byte
	for len(records) >= 5 {
		typ := records[0]
		length := int(binary.BigEndian.Uint16(records[3:5]))
		if len(records) < 5+length {
			break // the capture ended inside a record
		}
		header, body := records[:5], records[5:5+length]
		records = records[5+length:]
		if typ == 20 { // change_cipher_spec (middlebox compatibility)
			continue
		}
		if typ != 23 {
			return nil, fmt.Errorf("labtest: unexpected record type %d", typ)
		}
		plain, err := current.open(header, body)
		if err != nil {
			return nil, err
		}
		i := len(plain) - 1
		for i >= 0 && plain[i] == 0 {
			i--
		}
		if i < 0 {
			return nil, errors.New("labtest: record without content type")
		}
		inner, content := plain[i], plain[:i]
		switch {
		case current == hs && inner == 22:
			if len(content) > 0 && content[0] == 20 { // Finished: switch to the traffic secret
				if current, err = open("CLIENT_TRAFFIC_SECRET_0"); err != nil {
					return nil, err
				}
			}
		case inner == 23:
			app = append(app, content...)
		}
	}
	return app, nil
}

type recordKeys struct {
	aead cipher.AEAD
	iv   []byte
	seq  uint64
}

// hkdfExpandLabel is HKDF-Expand-Label from RFC 8446, section 7.1, with an empty context.
func hkdfExpandLabel(newHash func() hash.Hash, secret []byte, label string, length int) ([]byte, error) {
	full := "tls13 " + label
	info := binary.BigEndian.AppendUint16(nil, uint16(length))
	info = append(info, byte(len(full)))
	info = append(info, full...)
	info = append(info, 0)
	return hkdf.Expand(newHash, secret, string(info), length)
}

func newRecordKeys(newHash func() hash.Hash, secret []byte, keyLen int) (*recordKeys, error) {
	key, err := hkdfExpandLabel(newHash, secret, "key", keyLen)
	if err != nil {
		return nil, err
	}
	iv, err := hkdfExpandLabel(newHash, secret, "iv", 12)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &recordKeys{aead: aead, iv: iv}, nil
}

func (k *recordKeys) open(header, body []byte) ([]byte, error) {
	nonce := slices.Clone(k.iv)
	var seq [8]byte
	binary.BigEndian.PutUint64(seq[:], k.seq)
	for i := range seq {
		nonce[4+i] ^= seq[i]
	}
	k.seq++
	return k.aead.Open(nil, nonce, body, header)
}
