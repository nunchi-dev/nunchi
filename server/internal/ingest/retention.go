package ingest

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Retention (docs/specs/demo-api.md, "Retention"): a visit's data is kept for Config.Retention
// after the session started (one hour by default for visitor bundles), or Config.RetentionContributed
// (30 days) once its visitor opts in to the research dataset, and is then deleted. Blobs are
// content-addressed and shared between bundles, so they are collected separately: a blob that no
// kept bundle references and that was not stored within Config.BlobGrace is deleted.

// retainUntil is the end of a session's retention, which starts at from (retainedFrom).
func (s *Service) retainUntil(from time.Time, contributes bool) time.Time {
	if contributes {
		return from.Add(s.cfg.RetentionContributed)
	}
	return from.Add(s.cfg.Retention)
}

// retainedFrom is when a session's retention starts: when the session did. A replayed session
// has the start of the original, which may be long ago, so its retention starts when the replay
// began (noteReplayed): the sweep must not delete what was just rebuilt.
func (s *Service) retainedFrom(ctx context.Context, sess store.Session) (time.Time, error) {
	if !s.cfg.ReplayMode {
		return sess.CreatedAt, nil
	}
	notes, err := s.st.SessionNotes(ctx, sess.SID)
	if err != nil || notes[noteReplayed] == "" {
		return sess.CreatedAt, err
	}
	return time.Parse(time.RFC3339Nano, notes[noteReplayed])
}

// scheduleRetention files a session for deletion at the end of its retention.
func (s *Service) scheduleRetention(ctx context.Context, sess store.Session) error {
	contributes, err := s.st.Contribution(ctx, sess.SID)
	if err != nil {
		return err
	}
	from, err := s.retainedFrom(ctx, sess)
	if err != nil {
		return err
	}
	return s.st.ScheduleRetention(ctx, sess.SID, s.retainUntil(from, contributes))
}

// SweepRetention deletes the sessions whose retention has ended, finishes the deletions that have
// begun, and reports how many sessions it deleted. One that fails keeps none of the others: it
// stays filed, and the next sweep tries it again. The error joins the first few failures.
func (s *Service) SweepRetention(ctx context.Context) (int, error) {
	buckets, err := s.st.DueRetentions(ctx)
	if err != nil {
		return 0, err
	}
	now := s.now()
	deleted, failures := 0, 0
	var errs []error
	failed := func(err error) {
		if failures++; len(errs) < 8 {
			errs = append(errs, err)
		}
	}
	for _, b := range buckets {
		for _, sid := range b.SIDs {
			if ctx.Err() != nil {
				return deleted, errors.Join(append(errs, ctx.Err())...)
			}
			gone, err := s.sweep(ctx, b.Hour, sid, now)
			if gone {
				deleted++
			}
			if err != nil {
				failed(fmt.Errorf("session %s: %w", sid, err))
			}
		}
		// The next sweep begins after the last hour that is finished, so once a session failed no
		// hour is: it may still be filed in its own.
		if failures == 0 && b.Hour.Add(time.Hour).Compare(now) <= 0 {
			if err := s.st.FinishRetentionHour(ctx, b.Hour); err != nil {
				failed(err)
			}
		}
	}
	if failures > len(errs) {
		errs = append(errs, fmt.Errorf("and %d failures more", failures-len(errs)))
	}
	return deleted, errors.Join(errs...)
}

// sweep deletes a session that is filed in the bucket of an hour, if it is due.
func (s *Service) sweep(ctx context.Context, hour time.Time, sid string, now time.Time) (gone bool, err error) {
	// The lock is for those that are due: the others may be busy.
	if due, filed, err := s.due(ctx, sid, now); err != nil || filed && !due {
		return false, err // rescheduled (the visitor opted in) or due later in this hour
	} else if due {
		if gone, err = s.deleteIfDue(ctx, sid, now); err != nil {
			return false, errors.Join(err, s.st.RefileRetention(ctx, hour, sid))
		} else if !gone {
			return false, nil // opted in meanwhile: it stays filed under its new hour
		}
	} // otherwise it was deleted already (by DELETE or a sweep)
	return gone, s.st.UnfileRetention(ctx, hour, sid)
}

// due reports whether a session is to be deleted: when its retention has ended, or its deletion
// has begun. filed is false for a session that is gone.
func (s *Service) due(ctx context.Context, sid string, now time.Time) (due, filed bool, err error) {
	begun, err := s.st.Deleting(ctx, sid)
	if err != nil || begun {
		return begun, begun, err
	}
	until, ok, err := s.st.RetainUntil(ctx, sid)
	return ok && !until.After(now), ok, err
}

// deleteIfDue deletes a session that is due, as it is under the session lock: an opt-in that
// completed after the sweep read it keeps the session.
func (s *Service) deleteIfDue(ctx context.Context, sid string, now time.Time) (bool, error) {
	unlock := s.lockSession(sid)
	defer unlock()
	if due, _, err := s.due(ctx, sid, now); err != nil || !due {
		return false, err
	}
	begun, err := s.st.Deleting(ctx, sid)
	if err != nil {
		return false, err
	}
	deletion := s.st.DeleteSession // to finish one that the visitor may have begun
	if !begun {
		deletion = s.st.ExpireSession
	}
	if err := s.deleteSessionLocked(ctx, sid, deletion); err != nil {
		return false, err
	}
	return true, nil
}

// SweepReseals reseals the sessions whose probe observations became sealable without a payload:
// those of a page nonce that the server closed when its probe window ended, and those that
// arrived just after their nonce closed (store.ScheduleReseal). It reports how many sessions it
// handled. A session that fails stays filed and is tried again by the next sweep. One whose
// network has spent its storage budget is filed for the budget's next window, and one whose network
// has a turn under way, or no time left for one, for the next sweep (turn.go).
func (s *Service) SweepReseals(ctx context.Context) (int, error) {
	return s.st.SweepReseals(ctx, func(ctx context.Context, sid string) error {
		if wait := s.budgetWait(ctx, sid); wait > 0 {
			return s.st.ScheduleReseal(ctx, sid, s.now().Add(wait))
		}
		notes, err := s.st.SessionNotes(ctx, sid)
		if err != nil {
			return err
		}
		turn, ok := s.networks.try(notes[notePrefix])
		if !ok {
			return s.st.ScheduleReseal(ctx, sid, s.now())
		}
		defer turn.leave()
		_, err = s.RebuildBundle(ctx, sid)
		if errors.Is(err, store.ErrEvidenceMissing) {
			// The session lost evidence that its last bundle holds. That bundle stays, and no
			// later attempt can do better: do not hold the queue for it.
			s.log.Error("reseal after the probe window", "sid", sid, "err", err)
			return nil
		}
		return err
	})
}

// DeleteSession removes a session's state, its bundle and its index entry at once and appends a
// tombstone to the bundle feed. Its blobs go at the next collection unless another bundle
// references them. When it fails the visitor's cookies reach what is left, and the retention sweep
// tries again.
func (s *Service) DeleteSession(ctx context.Context, sid string) error {
	unlock := s.lockSession(sid)
	defer unlock()
	err := s.deleteSessionLocked(ctx, sid, s.st.DeleteSession)
	if errors.Is(err, errUnended) {
		s.log.Error("end a deletion; the retention sweep tries again", "sid", sid, "err", err)
		return nil // what was to be deleted is gone
	}
	return err
}

// errUnended reports a session of which nothing is left but what its visitor's cookies reach it by,
// and its mark: the bundle feed is not told of its deletion yet, for which a full store has no
// memory. It stays filed for the sweep.
var errUnended = errors.New("ingest: the session's data is deleted, but its deletion has not ended")

// finishDeletion completes a deletion of a session that failed half-way, if there was one.
func (s *Service) finishDeletion(ctx context.Context, sid string) error {
	if begun, err := s.st.Deleting(ctx, sid); err != nil || !begun {
		return err
	}
	return s.DeleteSession(ctx, sid)
}

// deleteSessionLocked is DeleteSession for a caller that holds the session lock; deletion is the
// store's part of it. It returns errUnended when only the end of the deletion failed.
//
// The session's data goes first, which gives a full store the memory for the rest. Then the feed is
// told, once, and the index entry goes: while that is there, so are the files of the bundle. What
// the visitor's cookies reach the session by goes last, with the mark that the sweep comes back for:
// the sessions that it replaced are reached through it alone, so a deletion of one of these ends
// first.
func (s *Service) deleteSessionLocked(ctx context.Context, sid string, deletion func(context.Context, string) error) error {
	defer s.views.drop(sid) // what is left of a deletion that fails is not shown either
	if err := deletion(ctx, sid); err != nil {
		return err
	}
	untold := s.st.TellDeletion(ctx, sid)
	if untold == nil {
		s.changes.broadcast()
	}
	if s.cfg.IndexDir != "" {
		if err := os.Remove(filepath.Join(s.cfg.IndexDir, store.SafeName(sid))); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return errors.Join(fmt.Errorf("ingest: the index entry of session %s: %w", sid, err), untold)
		}
	}
	if untold != nil {
		return fmt.Errorf("%w: tell the feed: %w", errUnended, untold)
	}
	replaced, err := s.replacedSessions(ctx, sid)
	if err != nil {
		return err
	}
	for _, t := range replaced { // each is older, and locks none of those that replaced it
		if err := s.finishDeletion(ctx, t); err != nil {
			return err
		}
		if begun, err := s.st.Deleting(ctx, t); err != nil {
			return err
		} else if begun {
			return fmt.Errorf("%w: that of session %s, which it replaced, has not", errUnended, t)
		}
	}
	if err := s.st.FinishDeletion(ctx, sid); err != nil {
		return fmt.Errorf("%w: %w", errUnended, err)
	}
	return nil
}

// CollectBlobs deletes the blobs that no kept bundle references and that were last stored before
// the grace period; it reports how many it deleted. What a process that died left of a blob that it
// was storing goes as well, once it is as old. The roots are:
//   - the manifests of the live bundles, every file they list, and the analysis documents and
//     index parts of those sessions;
//   - what a rebuild of a live session reads besides its manifest files: each segment's payload,
//     signal chunk and uploaded blobs, and the captures of its connections;
//   - every bundle that the on-disk index (IndexDir) names and whose retention has not ended, as
//     an in-memory backend forgets the live bundles when the server restarts;
//   - the parts of every kept concatenation (Blobs.PutConcat), such as client/signals.jsonl.
//
// A session is live from its start, before its first bundle: a seal that failed, or a process
// that stopped between a commit and its seal, leaves committed inputs that a later seal reads.
//
// Blobs younger than the grace period are kept whatever references them: captures of connections
// not bound to a session yet, uploads whose payload is still on its way, and bundles being sealed.
//
// Collection takes no lock against requests. A session that starts to reference a stored blob
// while it runs (a new session bound to an old connection, a payload declaring an upload that is
// already stored) stores or touches it, and the blob is deleted only if its stored time is still
// before the cutoff when it goes (Blobs.DeleteIfOlder). So no run deletes a blob that a live
// session references when the run ends.
// Nothing is collected until the backend's state is older than the grace period
// (store.StateEpoch): right after a restart or a flush, the live set is not complete yet.
func (s *Service) CollectBlobs(ctx context.Context) (int, error) {
	cutoff := s.now().Add(-s.cfg.BlobGrace)
	unfinished := s.st.Blobs().DropUnfinished(ctx, cutoff)
	deleted, err := s.collectBlobs(ctx, cutoff)
	return deleted, errors.Join(unfinished, err)
}

func (s *Service) collectBlobs(ctx context.Context, cutoff time.Time) (int, error) {
	epoch, err := s.st.StateEpoch(ctx)
	if err != nil {
		return 0, err
	}
	if epoch.After(cutoff) {
		return 0, nil
	}
	sids, err := s.st.LiveBundles(ctx)
	if err != nil {
		return 0, err
	}
	marked := map[string]bool{}
	for _, sid := range sids {
		digest, ok, err := s.st.BundleOf(ctx, sid)
		if err != nil {
			return 0, err
		}
		if !ok {
			live, err := s.sessionExists(ctx, sid)
			if err != nil {
				return 0, err
			}
			if !live {
				if err := s.st.ForgetLiveBundle(ctx, sid); err != nil {
					return 0, err
				}
				continue
			}
			// Not sealed yet: its inputs are what its first seal will read.
			if err := s.markSessionInputs(ctx, sid, marked); err != nil {
				return 0, err
			}
			continue
		}
		marked[digest] = true
		m, err := s.manifestAt(ctx, digest)
		if errors.Is(err, store.ErrBlobNotFound) {
			s.log.Error("a live bundle's manifest is missing", "sid", sid, "manifest", digest)
			continue
		}
		if err != nil {
			return 0, err
		}
		for _, f := range m.Files {
			marked[f.SHA256] = true
		}
		for _, get := range []func(context.Context, string) (store.Analysis, bool, error){s.st.Analysis, s.st.PreviousAnalysis} {
			a, ok, err := get(ctx, sid)
			if err != nil {
				return 0, err
			}
			if ok {
				for _, f := range a.Files {
					marked[f.SHA256] = true
				}
				for _, d := range []string{a.Uniqueness, a.Anomalies} { // empty when not uploaded
					if d != "" {
						marked[d] = true
					}
				}
			}
		}
		if err := s.markSessionInputs(ctx, sid, marked); err != nil {
			return 0, err
		}
	}
	stuck, err := s.markIndexed(ctx, marked)
	if err != nil {
		return 0, err
	}
	// A kept concatenation keeps its parts. Parts are never concatenations themselves. A key that
	// is not a digest names no blob, and must not stop the collection.
	for digest := range maps.Clone(marked) {
		if !store.ValidDigest(digest) {
			continue
		}
		parts, ok, err := s.st.Blobs().Parts(ctx, digest)
		if err != nil {
			return 0, err
		}
		if ok {
			for _, p := range parts {
				marked[p] = true
			}
		}
	}
	deleted := 0
	err = s.st.Blobs().Walk(ctx, func(digest string, storedAt time.Time) error {
		if marked[digest] || !storedAt.Before(cutoff) {
			return nil
		}
		// The stored time is read again as the blob goes: a session that started to reference it
		// after the live set was read has stored or touched it since (Blobs.Touch).
		gone, err := s.st.Blobs().DeleteIfOlder(ctx, digest, cutoff)
		if gone {
			deleted++
		}
		return err
	})
	return deleted, errors.Join(stuck, err)
}

// markSessionInputs marks the blobs a rebuild of a live session reads besides the files its
// manifest lists: each segment's payload, signal chunk and blobs, and its connections' captures.
func (s *Service) markSessionInputs(ctx context.Context, sid string, marked map[string]bool) error {
	segs, err := s.st.Segments(ctx, sid)
	if err != nil {
		return err
	}
	for _, seg := range segs {
		marked[seg.Payload], marked[seg.Signals] = true, true
		for _, b := range seg.Blobs {
			marked[b.SHA256] = true
		}
	}
	conns, err := s.st.SessionConns(ctx, sid)
	if errors.Is(err, store.ErrEvidenceMissing) {
		s.log.Error("a live session lost a connection; its captures are not marked", "sid", sid, "err", err)
		return nil
	}
	if err != nil {
		return err
	}
	for _, c := range conns {
		for _, cp := range c.Captures {
			marked[cp.SHA256] = true
		}
	}
	return nil
}

// markIndexed marks every bundle that the on-disk index names and whose retention has not ended,
// with all its files. An entry whose retention ended is removed, and its blobs go with the next
// collection: the sweeper would have deleted the session, had the backend still known it. One that
// cannot be removed keeps its blobs, and those alone: stuck tells of it.
func (s *Service) markIndexed(ctx context.Context, marked map[string]bool) (stuck, err error) {
	if s.cfg.IndexDir == "" {
		return nil, nil
	}
	entries, err := os.ReadDir(s.cfg.IndexDir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		if e.IsDir() || strings.HasPrefix(e.Name(), ".tmp-") {
			continue
		}
		path := filepath.Join(s.cfg.IndexDir, e.Name())
		data, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		digest := strings.TrimSpace(string(data))
		if !store.ValidDigest(digest) || marked[digest] {
			continue
		}
		m, err := s.manifestAt(ctx, digest)
		if errors.Is(err, store.ErrBlobNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if until, err := time.Parse(time.RFC3339Nano, m.RetainUntil); err == nil && !until.After(s.now()) {
			err := os.Remove(path)
			if err == nil || errors.Is(err, fs.ErrNotExist) {
				continue
			}
			stuck = errors.Join(stuck, err)
		}
		marked[digest] = true
		for _, f := range m.Files {
			marked[f.SHA256] = true
		}
	}
	return stuck, nil
}

// RunMaintenance sweeps expired sessions and seals late probe evidence every sweepEvery, and
// collects blobs every collectEvery, until ctx is done.
func (s *Service) RunMaintenance(ctx context.Context, sweepEvery, collectEvery time.Duration) {
	go s.runCollections(ctx, collectEvery) // it takes long when there is much: the sweeps go on
	go s.runRewrites(ctx, store.RewriteEvery)
	sweep := time.NewTicker(sweepEvery)
	defer sweep.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-sweep.C:
			n, err := s.SweepRetention(ctx)
			if err != nil {
				s.log.Error("retention sweep", "err", err)
			}
			if n > 0 {
				s.log.Info("retention sweep", "deletedSessions", n)
			}
			if _, err := s.SweepReseals(ctx); err != nil {
				s.log.Error("reseal sweep", "err", err)
			}
		}
	}
}

// runRewrites has the store's file written anew, without what was deleted. With the interval of
// the sweep and the time that it takes, what was deleted is gone from there within about a quarter
// of an hour. It logs when that begins to fail, and when it works again.
func (s *Service) runRewrites(ctx context.Context, every time.Duration) {
	rewrite := time.NewTicker(every)
	defer rewrite.Stop()
	failing := false
	for {
		did, err := s.st.RewriteLog(ctx)
		if ctx.Err() != nil {
			return
		}
		if failed := did.Failed || err != nil; failed != failing {
			if failing = failed; failed {
				s.log.Error("Redis does not write its append-only file anew: what was deleted may stay in it", "err", err)
			} else {
				s.log.Info("Redis writes its append-only file anew again")
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-rewrite.C:
		}
	}
}

func (s *Service) runCollections(ctx context.Context, every time.Duration) {
	collect := time.NewTicker(every)
	defer collect.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-collect.C:
			if n, err := s.CollectBlobs(ctx); err != nil {
				s.log.Error("blob collection", "err", err)
			} else if n > 0 {
				s.log.Info("blob collection", "deletedBlobs", n)
			}
		}
	}
}
