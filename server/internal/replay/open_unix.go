//go:build unix

package replay

import (
	"os"
	"syscall"
)

// openNoWait opens path for reading with O_NONBLOCK: a FIFO opens at once instead of waiting for a
// writer, and a regular file reads as it always does.
func openNoWait(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
}
