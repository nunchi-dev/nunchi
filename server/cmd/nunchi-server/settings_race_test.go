package main

import (
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/quic-go/quic-go/http3"
)

// Visitors who come at once each bind an HTTP/3 connection whose SETTINGS are stored apart from its
// requests (review round 1 of #128). Every such connection keeps its captures, the SETTINGS among
// them, as long as it is kept: before, a store that met the binding cut them back to ten minutes.
func TestSettingsOfConcurrentVisitsStay(t *testing.T) {
	mr := miniredis.RunT(t)
	s := startServer(t, nil, "-h3-listen", "127.0.0.1:0", "-redis", "redis://"+mr.Addr()+"/0")
	const visitors, atOnce = 200, 40
	browsers := make([]*browser, visitors)
	for i := range browsers {
		browsers[i] = s.browser()
		// A setting of its own, as Chromium sends a GREASE value of its own on each connection.
		browsers[i].udp.Transport.(*http3.Transport).AdditionalSettings = map[uint64]uint64{0x21 + 0x1f*uint64(i+1000): uint64(i)}
	}
	sem := make(chan struct{}, atOnce)
	var wg sync.WaitGroup
	for _, b := range browsers {
		sem <- struct{}{}
		wg.Go(func() {
			defer func() { <-sem }()
			b.plan(b.udp, b.session(b.tcp))
		})
	}
	wg.Wait()
	eventually(t, "every bound HTTP/3 connection has its SETTINGS", func() bool {
		quic, settings := 0, 0
		for _, key := range mr.Keys() {
			base, ok := strings.CutSuffix(key, ":bound")
			if !ok {
				continue
			}
			if rec, _ := mr.Get(base); !strings.Contains(rec, `"quic"`) {
				continue
			}
			quic++
			if list, _ := mr.List(base + ":captures"); strings.Contains(strings.Join(list, ""), `"h3-settings"`) {
				settings++
			}
		}
		return quic == visitors && settings == visitors
	})
	for _, key := range mr.Keys() {
		base, ok := strings.CutSuffix(key, ":bound")
		if !ok {
			continue
		}
		bound := mr.TTL(key)
		for _, suffix := range []string{":captures", ":capcount", ":capbytes"} {
			if ttl := mr.TTL(base + suffix); ttl < bound-time.Minute {
				t.Errorf("%s%s expires in %v, the connection in %v", base, suffix, ttl, bound)
			}
		}
	}
}
