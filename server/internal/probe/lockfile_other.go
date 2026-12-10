//go:build !(linux || darwin || freebsd || netbsd || openbsd || dragonfly || windows)

package probe

import (
	"errors"
	"os"
)

var errNoFileLocks = errors.New("probe: DirRecorder needs file locks, which this platform lacks")

func tryLock(*os.File) (bool, error) { return false, errNoFileLocks }

func unlock(*os.File) error { return errNoFileLocks }
