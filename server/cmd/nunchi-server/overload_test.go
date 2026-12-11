package main

import (
	"context"
	"crypto/tls"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/miekg/dns"
	pionstun "github.com/pion/stun/v3"
	"github.com/quic-go/quic-go"
)

// One network does at every probe at once what it can, as fast as it can, with credentials and
// names of its own sessions: it asks the DNS, sends STUN requests, opens QUIC connections and
// loads CSS probes. A visitor of another network is served meanwhile, and its evidence is whole.
func TestOneNetworkFloodsTheProbes(t *testing.T) {
	const flooder, visitor = "127.0.0.1", "127.0.1.1" // two networks, IPv4 /24s
	if pc, err := net.ListenPacket("udp4", visitor+":0"); err != nil {
		t.Skipf("no second loopback address: %v", err)
	} else {
		pc.Close()
	}
	s := startServer(t, nil, append(allProbes(), "-log-level", "error")...)
	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	defer func() { cancel(); wg.Wait() }()
	var sent [4]atomic.Int64
	flood := func(i int, f func()) {
		for range 2 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for ctx.Err() == nil {
					f()
					sent[i].Add(1)
				}
			}()
		}
	}
	mine := s.as(flooder)
	fb := mine.browser()
	plan := fb.plan(fb.tcp, fb.session(fb.tcp))
	u, err := url.Parse(plan.Probes.ResolverProbeURL)
	if err != nil {
		t.Fatal(err)
	}
	udp := func(to net.Addr) *net.UDPConn {
		c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: mine.from})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		go func() { // what it is answered
			buf := make([]byte, 2048)
			for {
				if _, _, err := c.ReadFrom(buf); err != nil && ctx.Err() != nil {
					return
				}
			}
		}()
		return c
	}
	query := new(dns.Msg)
	query.SetQuestion(dns.Fqdn(u.Hostname()), dns.TypeA)
	packed, err := query.Pack()
	if err != nil {
		t.Fatal(err)
	}
	dnsAddr := s.probes.dnsUDP.LocalAddr()
	dnsConn := udp(dnsAddr)
	flood(0, func() { _, _ = dnsConn.WriteTo(packed, dnsAddr) })
	servers := plan.Probes.ICEServers[1]
	stunAddr := s.probes.stunConns[0].LocalAddr()
	stunConn := udp(stunAddr)
	flood(1, func() {
		m := pionstun.MustBuild(pionstun.TransactionID, pionstun.BindingRequest, pionstun.NewUsername(servers.Username))
		_, _ = stunConn.WriteTo(m.Raw, stunAddr)
	})
	flood(2, func() {
		dctx, dcancel := context.WithTimeout(ctx, 200*time.Millisecond)
		defer dcancel()
		c, err := quic.DialAddr(dctx, s.probes.h3Conn.LocalAddr().String(), &tls.Config{InsecureSkipVerify: true, NextProtos: []string{"h3"}}, nil)
		if err == nil {
			defer c.CloseWithError(0, "")
		}
	})
	css := strings.TrimSuffix("/"+plan.Probes.CSSProbeStylesheetURL, "s.css")
	var bit atomic.Int64
	flood(3, func() {
		_, _ = fb.try(fb.tcp, http.MethodGet, fmt.Sprintf("%sh/%d", css, bit.Add(1)%200), nil)
	})

	time.Sleep(time.Second)
	b := s.as(visitor).browser()
	start := time.Now()
	sess := b.session(b.tcp)
	b.plan(b.tcp, sess)
	// It takes a few milliseconds, most of them since the flood comes from this process too.
	if took := time.Since(start); took > 5*time.Second {
		t.Errorf("the session and the plan of a visitor took %v", took)
	}
	// A browser and a resolver send again what is lost.
	var got map[string]int
	for range 5 {
		p := b.plan(b.tcp, sess)
		_ = b.s.gather(p.Probes.ICEServers)
		pu, _ := url.Parse(p.Probes.ResolverProbeURL)
		_, _ = b.s.resolve("udp", pu.Hostname())
		_, _ = b.s.resolve("tcp", pu.Hostname())
		_, _ = b.s.fetch(pu.String(), "", true)
		b.call(b.udp, http.MethodGet, "/"+p.Probes.CSSProbeStylesheetURL, nil)
		time.Sleep(100 * time.Millisecond)
		if got = s.observed(sess.SID); got["dns/query"] > 0 && got["dns/fetch"] > 0 && got["stun/turn-auth"] > 0 && got["css-probes/stylesheet"] > 0 {
			break
		}
	}
	t.Logf("the visit took %v; the flood was %d DNS queries, %d STUN requests, %d QUIC connections, %d CSS loads; the visitor's records: %v",
		time.Since(start), sent[0].Load(), sent[1].Load(), sent[2].Load(), sent[3].Load(), got)
	if got["dns/query"] == 0 || got["dns/fetch"] == 0 || got["stun/turn-auth"] == 0 || got["css-probes/stylesheet"] == 0 {
		t.Errorf("the visitor's evidence is not whole: %v", got)
	}
	if dropped, err := s.store.DroppedObservations(ctx, sess.SID); err != nil || len(dropped) != 0 {
		t.Errorf("observations of the visitor were refused: %v, %v", dropped, err)
	}
	conns, err := s.store.SessionConns(ctx, sess.SID)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range conns {
		if c.Dropped != 0 || len(c.Captures) == 0 {
			t.Errorf("the captures of the visitor's connection: %+v", c)
		}
	}
}
