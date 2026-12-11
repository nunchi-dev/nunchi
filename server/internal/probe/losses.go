package probe

import (
	"sync"
	"time"
)

// lossesEvery is how long the losses are counted that one line of the log tells of.
const lossesEvery = 10 * time.Second

// Losses counts what a probe drops because more comes than it can take, and says how much that
// was, every ten seconds while it goes on. Evidence that is missing without a word looks like a
// browser that sent none. It is safe for concurrent use.
type Losses struct {
	say func(n int)

	mu    sync.Mutex
	n     int
	timer *time.Timer // runs while n is not zero
}

// NewLosses returns a Losses that calls say with what was lost, from any goroutine.
func NewLosses(say func(n int)) *Losses { return &Losses{say: say} }

// Add counts n more.
func (l *Losses) Add(n int) {
	if n == 0 {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.n += n
	if l.timer == nil {
		l.timer = time.AfterFunc(lossesEvery, l.Flush)
	}
}

// Flush says what is counted now, if anything is: a probe that ends calls it.
func (l *Losses) Flush() {
	l.mu.Lock()
	n := l.n
	l.n = 0
	if l.timer != nil {
		l.timer.Stop()
		l.timer = nil
	}
	l.mu.Unlock()
	if n > 0 {
		l.say(n)
	}
}
