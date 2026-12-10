//go:build !linux

package syncap

// openSource is unavailable outside Linux: the server runs without SYN capture there.
func openSource(Config) (source, error) { return nil, ErrUnsupported }
