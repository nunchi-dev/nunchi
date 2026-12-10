//go:build !unix

package replay

import "os"

// openNoWait opens path for reading. These systems have no FIFOs in a bundle directory to wait on.
func openNoWait(path string) (*os.File, error) {
	return os.Open(path)
}
