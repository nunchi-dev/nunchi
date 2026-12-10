package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"math/big"
	"net"
	"os"
	"time"
)

// loadOrGenerateCert loads -tls-cert/-tls-key or generates a short-lived self-signed certificate
// for -tls-names. With -lab-spki-file it writes the certificate's SPKI hash in the form Chromium's
// --ignore-certificate-errors-spki-list expects, so a lab browser can trust it.
func loadOrGenerateCert(cfg *config) (tls.Certificate, error) {
	var cert tls.Certificate
	var err error
	if cfg.tlsCert != "" {
		cert, err = tls.LoadX509KeyPair(cfg.tlsCert, cfg.tlsKey)
	} else {
		cert, err = selfSigned(cfg.tlsNames)
	}
	if err != nil {
		return cert, err
	}
	if cfg.labSPKIFile != "" {
		leaf, err := x509.ParseCertificate(cert.Certificate[0])
		if err != nil {
			return cert, err
		}
		sum := sha256.Sum256(leaf.RawSubjectPublicKeyInfo)
		if err := os.WriteFile(cfg.labSPKIFile, []byte(base64.StdEncoding.EncodeToString(sum[:])+"\n"), 0o644); err != nil {
			return cert, err
		}
	}
	return cert, nil
}

func selfSigned(names []string) (tls.Certificate, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 63))
	if err != nil {
		return tls.Certificate{}, err
	}
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: "nunchi-probes lab"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(7 * 24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	for _, n := range names {
		if ip := net.ParseIP(n); ip != nil {
			tmpl.IPAddresses = append(tmpl.IPAddresses, ip)
		} else {
			tmpl.DNSNames = append(tmpl.DNSNames, n)
		}
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, nil
}
