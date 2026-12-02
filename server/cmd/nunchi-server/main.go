// Command nunchi-server is the capture front server: it terminates TCP and TLS itself so that it
// can record TCP SYN, TLS ClientHello, HTTP/2 and HTTP/3 fingerprints, serves STUN/TURN and the
// authoritative DNS used for resolver probes, and ingests SDK payloads into evidence bundles.
//
// Capture is not implemented yet (tracks W3 and W4).
package main

import (
	"flag"
	"fmt"
	"os"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
)

// version is overridden at build time with -ldflags "-X main.version=...".
var version = "0.0.0-dev"

func main() {
	showVersion := flag.Bool("version", false, "print the version and exit")
	listen := flag.String("listen", ":8443", "address of the capture front server")
	flag.Parse()

	if *showVersion {
		fmt.Printf("nunchi-server %s (registry %s, %d signals)\n", version, contract.RegistryVersion, len(contract.Signals))
		return
	}
	fmt.Fprintf(os.Stderr, "nunchi-server %s: capture is not implemented yet (would listen on %s)\n", version, *listen)
	os.Exit(2)
}
