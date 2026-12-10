//go:build !linux

package rtt

func readFD(uintptr) (TCPInfo, error) { return TCPInfo{}, ErrUnsupported }
