package replay

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
)

// errNotRegular refuses a bundle path that is a directory, a FIFO, a device or a socket. Only a
// regular file's size says how much reading it returns: a FIFO waits for a writer and /dev/zero
// never ends, so nothing else is read.
var errNotRegular = errors.New("not a regular file")

// openRegular opens path when it is a regular file and returns it with the size of the open file.
// Symbolic links are followed, as both verifiers follow them. Where the system allows, the file
// is opened without blocking (openNoWait), so that a FIFO is refused at once instead of waiting
// for a writer.
func openRegular(path string) (*os.File, int64, error) {
	f, err := openNoWait(path)
	if err != nil {
		return nil, 0, err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, 0, err
	}
	if !info.Mode().IsRegular() {
		f.Close()
		return nil, 0, &os.PathError{Op: "open", Path: path, Err: errNotRegular}
	}
	return f, info.Size(), nil
}

// readJSONFile reads a bundle JSON file: a regular file of at most MaxJSONFileBytes. It is
// measured before it is read, and no more than one byte past the limit is read even if the file
// grows meanwhile.
func readJSONFile(path string) ([]byte, error) {
	f, size, err := openRegular(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if err := checkJSONSize(size); err != nil {
		return nil, err
	}
	data, err := io.ReadAll(io.LimitReader(f, MaxJSONFileBytes+1))
	if err != nil {
		return nil, err
	}
	if err := checkJSONSize(int64(len(data))); err != nil {
		return nil, err
	}
	return data, nil
}

// hashFile returns the size and SHA-256 of the regular file at path, read as a stream. A file
// whose size is not listed is not read: its size already tells. Otherwise no more than its size
// and one byte is read, as a procfs file reports size 0 and still returns data.
func hashFile(path string, listed int64) (int64, string, error) {
	f, size, err := openRegular(path)
	if err != nil {
		return 0, "", err
	}
	defer f.Close()
	if size != listed {
		return size, "", nil
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, size+1))
	if err != nil {
		return 0, "", err
	}
	return n, hex.EncodeToString(h.Sum(nil)), nil
}
