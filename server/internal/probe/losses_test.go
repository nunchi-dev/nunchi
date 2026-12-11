package probe

import (
	"slices"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// A probe that goes on losing evidence says so every ten seconds, with all that it lost.
func TestLosses(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var mu sync.Mutex // the timer says it from a goroutine of its own
		var said []int
		l := NewLosses(func(n int) {
			mu.Lock()
			defer mu.Unlock()
			said = append(said, n)
		})
		l.Add(0)
		time.Sleep(time.Minute)
		l.Add(1)
		l.Add(2)
		time.Sleep(9 * time.Second)
		l.Add(4)
		synctest.Wait()
		mu.Lock()
		if len(said) != 0 {
			t.Fatalf("said %v too early", said)
		}
		mu.Unlock()
		time.Sleep(2 * time.Second)
		l.Add(8)
		time.Sleep(time.Minute)
		l.Add(16)
		l.Flush()
		l.Flush()
		time.Sleep(time.Minute)
		synctest.Wait()
		mu.Lock()
		defer mu.Unlock()
		if want := []int{7, 8, 16}; !slices.Equal(said, want) {
			t.Fatalf("said %v, want %v", said, want)
		}
	})
}
