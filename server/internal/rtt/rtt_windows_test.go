//go:build windows

package rtt

import (
	"testing"
	"unsafe"
)

// TCP_INFO_v0 as mstcpip.h lays it out on 64-bit and 32-bit Windows alike.
func TestTCPInfoV0Layout(t *testing.T) {
	var ti tcpInfoV0
	for name, c := range map[string][2]uintptr{
		"size":            {unsafe.Sizeof(ti), 88},
		"RttUs":           {unsafe.Offsetof(ti.RttUs), 20},
		"BytesOut":        {unsafe.Offsetof(ti.BytesOut), 48},
		"TimeoutEpisodes": {unsafe.Offsetof(ti.TimeoutEpisodes), 80},
		"SynRetrans":      {unsafe.Offsetof(ti.SynRetrans), 84},
	} {
		if c[0] != c[1] {
			t.Errorf("%s = %d, want %d", name, c[0], c[1])
		}
	}
}
