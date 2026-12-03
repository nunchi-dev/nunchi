package probe

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// SeriesRecorder is what the DNS probe needs from the evidence store besides store.Recorder (W3
// adds it to the store in #41), so that no probe process keeps the order of a nonce's DNS
// observations or the number of resolver networks they come from: a process forgets both when it
// restarts or makes room in a table, and every instance would count on its own.
//
// ObserveNonceSeries records obs like ObserveNonce, as the next observation of the nonce's series
// (for example "dns"). In the step that stores it, the store writes the observation's place in the
// series, from 1, into obs.Data (a JSON object) as its first member, "seq". The places follow the
// order in which the store took the series' observations: one numbering for every instance and
// across restarts, without gaps, because only stored observations are counted. When distinct is
// not empty, the store takes obs only while distinct is one of the first maxDistinct values that
// the nonce's series has taken, so that its stored observations never have more than maxDistinct
// of them; otherwise it refuses obs (ErrSeriesFull here, W3's error in the store).
type SeriesRecorder interface {
	ObserveNonceSeries(ctx context.Context, nonce string, obs store.Observation, series, distinct string, maxDistinct int) error
}

// Series names the store series an observation joins (see SeriesRecorder): Distinct is the value
// it counts against MaxDistinct, or empty.
type Series struct {
	Name        string
	Distinct    string
	MaxDistinct int
}

// ErrSeriesFull is the refusal of MemoryRecorder and DirRecorder for an observation whose distinct
// value would be one too many for its series. It stands in for the evidence store's (W3, #41).
var ErrSeriesFull = errors.New("probe: the series takes no further distinct values")

// ErrNoSeries is returned for a Recorder without ObserveNonceSeries: a probe that needs the
// store's numbering refuses to run rather than number its observations itself.
var ErrNoSeries = errors.New("probe: the store.Recorder does not implement ObserveNonceSeries")

// withSeq writes n into the JSON object data as its first member, "seq", as the evidence store
// does when it stores an observation of a series.
func withSeq(n int, data json.RawMessage) (json.RawMessage, error) {
	if len(data) < 2 || data[0] != '{' {
		return nil, errors.New("probe: the data of a series observation must be a JSON object")
	}
	head := `{"seq":` + strconv.Itoa(n)
	if data[1] == '}' {
		return json.RawMessage(head + "}"), nil
	}
	out := make(json.RawMessage, 0, len(head)+len(data))
	out = append(out, head...)
	out = append(out, ',')
	return append(out, data[1:]...), nil
}
