//go:build !linux && !darwin && !windows

package rtt

func readFD(uintptr) (TCPInfo, error) { return TCPInfo{}, ErrUnsupported }
