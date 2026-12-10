package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"
)

// Retention: a session's data is deleted when its retention ends (one hour for a demo visit, 30
// days once its visitor opts in; the ingest service decides). Sessions are filed in hourly buckets
// by the end of their retention; the sweeper reads the buckets up to the current hour.

const (
	retainSweptKey = "retain:swept"
	liveBundlesKey = "bundles:live"
	// retainSlack keeps a retention record and its bucket this long after the end of the retention,
	// so a sweeper that was down catches up.
	retainSlack = 7 * 24 * time.Hour
)

func retainBucket(hour time.Time) string { return "retain:" + hour.UTC().Format("2006010215") }

// RetentionBucket is one hour of sessions whose retention ends in it.
type RetentionBucket struct {
	Hour time.Time
	SIDs []string
}

// ScheduleRetention records when a session's retention ends and files the session for the
// sweeper. A time already past is filed in the current hour, so the next sweep deletes it.
//
// When the retention grows, the session's evidence is kept until it ends (keepSession).
//
// A session whose deletion has begun keeps the end that it has (ErrSessionClosed).
func (s *Store) ScheduleRetention(ctx context.Context, sid string, until time.Time) error {
	if gone, err := s.Deleting(ctx, sid); err != nil {
		return err
	} else if gone {
		return ErrSessionClosed
	}
	until, now := until.UTC(), s.now()
	if err := s.fileRetention(ctx, sid, until, now); err != nil {
		return err
	}
	// Evidence keys outlive any retention the ingest service schedules (evidenceTTL), so this
	// extends nothing for them. A longer retention is extended on every call, not only when it
	// grew, so an extension that failed partway is completed by the next one; and the request
	// that asked for it may go away without stopping it halfway.
	return s.keepSession(context.WithoutCancel(ctx), sid, s.ttlUntil(until, true))
}

func (s *Store) fileRetention(ctx context.Context, sid string, until, now time.Time) error {
	ttl := until.Sub(now) + retainSlack
	hour := until.Truncate(time.Hour)
	if until.Before(now) {
		ttl, hour = retainSlack, now.Truncate(time.Hour)
	}
	// The bucket first: a session is never due without a sweep that finds it.
	if err := s.b.AddMembers(ctx, retainBucket(hour), ttl, sid); err != nil {
		return err
	}
	return s.b.Set(ctx, sessKey(sid, ":retain"), []byte(until.Format(time.RFC3339Nano)), ttl)
}

// RetainUntil returns when a session's retention ends.
func (s *Store) RetainUntil(ctx context.Context, sid string) (time.Time, bool, error) {
	v, ok, err := s.b.Get(ctx, sessKey(sid, ":retain"))
	if err != nil || !ok {
		return time.Time{}, false, err
	}
	t, err := time.Parse(time.RFC3339Nano, string(v))
	return t, err == nil, err
}

// DueRetentions returns the non-empty buckets from the first hour not yet swept (at most a week
// back) to the current hour, oldest first. Call FinishRetentionHour once a past hour is handled;
// the current hour stays open because more of its sessions fall due until it ends.
func (s *Store) DueRetentions(ctx context.Context) ([]RetentionBucket, error) {
	now := s.now()
	current := now.Truncate(time.Hour)
	start := now.Add(-retainSlack).Truncate(time.Hour)
	if v, ok, err := s.b.Get(ctx, retainSweptKey); err != nil {
		return nil, err
	} else if ok {
		if swept, err := time.Parse("2006010215", string(v)); err == nil && swept.Add(time.Hour).After(start) {
			start = swept.Add(time.Hour)
		}
	}
	var out []RetentionBucket
	for hour := start; !hour.After(current); hour = hour.Add(time.Hour) {
		sids, err := s.b.Members(ctx, retainBucket(hour))
		if err != nil {
			return nil, err
		}
		if len(sids) > 0 {
			out = append(out, RetentionBucket{Hour: hour, SIDs: sids})
		}
	}
	return out, nil
}

// UnfileRetention removes a handled session from a bucket that stays open (the current hour).
func (s *Store) UnfileRetention(ctx context.Context, hour time.Time, sid string) error {
	return s.b.RemoveMembers(ctx, retainBucket(hour), sid)
}

// FinishRetentionHour drops a swept bucket and moves the sweep cursor past it.
func (s *Store) FinishRetentionHour(ctx context.Context, hour time.Time) error {
	if err := s.b.Del(ctx, retainBucket(hour)); err != nil {
		return err
	}
	return s.b.Set(ctx, retainSweptKey, []byte(hour.UTC().Format("2006010215")), 0)
}

// Reseals: a session whose evidence becomes sealable at a known later time, without a request
// that would reseal it then, is filed in the bucket of that minute. These are the probe
// observations of a page that sent no payload, which wait until the server closes their nonce
// (ProbeWindow), and observations that arrive just after their nonce's payload
// (LateObservationGrace). SweepReseals hands the sessions of the minutes that are over to the
// ingest service.

const (
	resealSweptKey = "reseal:swept"
	resealLayout   = "200601021504"
	// resealSlack keeps a bucket this long after its minute, so a sweeper that was down catches up.
	resealSlack = 24 * time.Hour
)

func resealBucket(minute time.Time) string { return "reseal:" + minute.UTC().Format(resealLayout) }

// ScheduleReseal files a session for a reseal once at has passed; a time already past means now.
// The session is filed LateObservationGrace later than asked: whatever was being written when
// the evidence became sealable is stored by then.
func (s *Store) ScheduleReseal(ctx context.Context, sid string, at time.Time) error {
	now := s.now()
	if at.Before(now) {
		at = now
	}
	minute := at.Add(LateObservationGrace).Truncate(time.Minute)
	return s.b.AddMembers(ctx, resealBucket(minute), minute.Sub(now)+resealSlack, sid)
}

// SweepReseals calls reseal for every session filed in a minute that is over, oldest minute
// first, and reports how many it resealed. A session whose reseal fails stays filed: the next
// sweep tries it again, until its bucket expires (resealSlack). The returned error joins those
// failures.
func (s *Store) SweepReseals(ctx context.Context, reseal func(ctx context.Context, sid string) error) (int, error) {
	now := s.now()
	end := now.Truncate(time.Minute) // the current minute still takes sessions
	start := now.Add(-resealSlack).Truncate(time.Minute)
	if v, ok, err := s.b.Get(ctx, resealSweptKey); err != nil {
		return 0, err
	} else if ok {
		if swept, err := time.Parse(resealLayout, string(v)); err == nil && swept.Add(time.Minute).After(start) {
			start = swept.Add(time.Minute)
		}
	}
	var failures []error
	var cursor time.Time // the last minute up to which every session is handled
	done, clean := 0, true
	for minute := start; minute.Before(end); minute = minute.Add(time.Minute) {
		key := resealBucket(minute)
		sids, err := s.b.Members(ctx, key)
		if err != nil {
			return done, errors.Join(append(failures, err)...)
		}
		slices.Sort(sids)
		for _, sid := range sids {
			if err := reseal(ctx, sid); err != nil {
				failures = append(failures, fmt.Errorf("reseal %s: %w", sid, err))
				clean = false
				continue
			}
			if err := s.b.RemoveMembers(ctx, key, sid); err != nil {
				return done, errors.Join(append(failures, err)...)
			}
			done++
		}
		if clean {
			cursor = minute
		}
	}
	if !cursor.IsZero() {
		if err := s.b.Set(ctx, resealSweptKey, []byte(cursor.UTC().Format(resealLayout)), 0); err != nil {
			failures = append(failures, err)
		}
	}
	return done, errors.Join(failures...)
}

// LiveBundles lists the sessions that had a bundle when last seen; a session whose bundle pointer
// expired is dropped with ForgetLiveBundle.
func (s *Store) LiveBundles(ctx context.Context) ([]string, error) {
	return s.b.Members(ctx, liveBundlesKey)
}

// ForgetLiveBundle drops a session from the live bundle list.
func (s *Store) ForgetLiveBundle(ctx context.Context, sid string) error {
	return s.b.RemoveMembers(ctx, liveBundlesKey, sid)
}

// DeleteSession removes everything the store keeps for a session: its record and token, segments
// and payload claims, plans, nonces and their observations, its analysis, bundle pointer and
// retention record. A connection is deleted when no other session uses it, listed or not. The
// session's entries leave the browser's collection state, so a later plan does not skip signals whose evidence is
// gone. Blobs are content-addressed and shared; the ingest service collects the unreferenced ones.
//
// The deletion files the session for the next retention sweep and then marks it (Deleting): from
// the mark on, the session is gone for everything that stores. So a deletion that stops at any
// step, or whose process does, is finished by the sweep, or by the visitor before it: the
// session's tokens still name it.
func (s *Store) DeleteSession(ctx context.Context, sid string) error {
	now := s.now()
	if err := s.fileRetention(ctx, sid, now, now); err != nil {
		return err
	}
	if err := s.b.Set(ctx, sessKey(sid, deletingSuffix), []byte("1"), s.evidenceTTL()); err != nil {
		return err
	}
	return s.deleteMarked(ctx, sid)
}

const deletingSuffix = ":deleting"

// Deleting reports whether a session's deletion has begun and is not complete. Only DeleteSession,
// called again, completes it.
func (s *Store) Deleting(ctx context.Context, sid string) (bool, error) {
	_, ok, err := s.b.Get(ctx, sessKey(sid, deletingSuffix))
	return ok, err
}

func (s *Store) deleteMarked(ctx context.Context, sid string) error {
	segs, err := s.Segments(ctx, sid)
	if err != nil {
		return err
	}
	nonces, err := s.b.Members(ctx, sessKey(sid, ":nonces"))
	if err != nil {
		return err
	}
	plans, err := s.b.Members(ctx, sessKey(sid, ":plans"))
	if err != nil {
		return err
	}
	var keys []string
	revisit, err := s.deleteRevisit(ctx, sid)
	if err != nil {
		return err
	}
	keys = append(keys, revisit...)
	for _, suffix := range []string{"", deletingSuffix, ":analysis", ":analysis:previous", ":binding", ":blobs-received", ":blobs-rejected", ":browser", ":bundle", ":conns", ":contributes", ":dropped-kinds", ":nonces", ":notes", ":obs", ":obsbytes", ":obscount", ":plans", ":replaced-by", ":retain", ":revisit", ":segments", ":tokens"} {
		keys = append(keys, sessKey(sid, suffix))
	}
	dropped, err := s.b.Members(ctx, sessKey(sid, ":dropped-kinds"))
	if err != nil {
		return err
	}
	for _, kind := range dropped {
		keys = append(keys, sessKey(sid, ":dropped:"+kind))
	}
	for _, seg := range segs {
		keys = append(keys, sessKey(sid, ":payload:"+part(seg.PayloadID)), sessKey(sid, ":next:"+part(seg.PayloadID)))
		if seg.PlanID != "" {
			plans = append(plans, seg.PlanID)
		}
	}
	var records []string // of its nonces
	for _, n := range nonces {
		records = append(records, nonceKey(n, ""), nonceKey(n, ":obs"), nonceKey(n, ":use"), nonceKey(n, ":late"), nonceKey(n, ":obscount"), nonceKey(n, ":obsbytes"))
	}
	for _, id := range plans {
		keys = append(keys, "plan:"+part(id))
	}
	tokens, err := s.b.Members(ctx, sessKey(sid, ":tokens"))
	if err != nil {
		return err
	}
	keys = append(keys, tokens...)
	// What a retry finds the rest by goes last, with the session's record and the mark: the lists
	// of the nonces and connections, the tokens and the retention record. So a step that fails
	// leaves a session that can be deleted again, by the sweep or the visitor, until everything is
	// gone.
	var errs []error
	step := func(err error) {
		if err != nil {
			errs = append(errs, err)
		}
	}
	// A nonce's records go in one step: an observation written while the session is deleted finds
	// its nonce gone and removes itself, with its series (ObserveNonce). The series that were
	// there go after that step.
	step(s.del(ctx, records))
	var series []string
	for _, n := range nonces {
		list, err := s.seriesKeys(ctx, n)
		step(err)
		if len(list) > 1 { // more than the key of their names
			series = append(series, list...)
		}
	}
	step(s.del(ctx, series))
	// The connections are read once the session is marked: one that binds a connection meanwhile
	// has noted it by then, or finds the mark and leaves it again (BindConn).
	var conns []string
	for _, list := range []string{":conns", ":binding"} {
		ids, err := s.b.Members(ctx, sessKey(sid, list))
		step(err)
		conns = append(conns, ids...)
	}
	slices.Sort(conns)
	for _, id := range slices.Compact(conns) {
		step(s.leaveConn(ctx, id, sid))
	}
	step(errors.Join(s.forgetBrowserSignals(ctx, sid), s.ClearPending(ctx, sid), s.ForgetAnomalySession(ctx, sid), s.ForgetLiveBundle(ctx, sid)))
	if len(errs) > 0 {
		return errors.Join(errs...)
	}
	return s.b.Del(ctx, keys...)
}

// del deletes keys, if there are any.
func (s *Store) del(ctx context.Context, keys []string) error {
	if len(keys) == 0 {
		return nil
	}
	return s.b.Del(ctx, keys...)
}

// forgetBrowserSignals drops the signal states that a session contributed to its browser's
// collection state, and the state itself when nothing is left.
func (s *Store) forgetBrowserSignals(ctx context.Context, sid string) error {
	key, ok, err := s.SessionBrowser(ctx, sid)
	if err != nil || !ok {
		return err
	}
	signalsKey := "browser:" + part(key) + ":signals"
	fields, err := s.b.Fields(ctx, signalsKey)
	if err != nil {
		return err
	}
	var drop []string
	for id, raw := range fields {
		var st SignalState
		if json.Unmarshal(raw, &st) == nil && st.SID == sid {
			drop = append(drop, id)
		}
	}
	if len(drop) == len(fields) {
		return s.b.Del(ctx, "browser:"+part(key), signalsKey)
	}
	return s.b.DelFields(ctx, signalsKey, drop...)
}

const stateEpochKey = "state:epoch"

// StateEpoch returns when the backend's correlation state began; the first call records it. A
// fresh in-memory backend (a restart) or a flushed Redis starts a new epoch. Blob collection waits
// a grace period after it, so that it never sweeps while the live bundles are not all known yet.
func (s *Store) StateEpoch(ctx context.Context) (time.Time, error) {
	if _, err := s.b.SetNX(ctx, stateEpochKey, []byte(s.now().Format(time.RFC3339Nano)), 0); err != nil {
		return time.Time{}, err
	}
	v, ok, err := s.b.Get(ctx, stateEpochKey)
	if err != nil {
		return time.Time{}, err
	}
	t, perr := time.Parse(time.RFC3339Nano, string(v))
	if !ok || perr != nil {
		return s.now(), nil // unreadable: as young as it gets
	}
	return t, nil
}
