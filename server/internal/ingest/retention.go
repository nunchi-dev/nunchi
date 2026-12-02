package ingest

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Retention (docs/specs/demo-api.md, "Retention"): a visit's data is kept for Config.Retention
// after the session started (one hour by default for visitor bundles), or Config.RetentionContributed
// (30 days) once its visitor opts in to the research dataset, and is then deleted. Blobs are
// content-addressed and shared between bundles, so they are collected separately: a blob that no
// kept bundle references and that was not stored within Config.BlobGrace is deleted.

// retainUntil is the end of a session's retention.
func (s *Service) retainUntil(created time.Time, contributes bool) time.Time {
	if contributes {
		return created.Add(s.cfg.RetentionContributed)
	}
	return created.Add(s.cfg.Retention)
}

// scheduleRetention files a session for deletion at the end of its retention.
func (s *Service) scheduleRetention(ctx context.Context, sid string, created time.Time) error {
	contributes, err := s.st.Contribution(ctx, sid)
	if err != nil {
		return err
	}
	return s.st.ScheduleRetention(ctx, sid, s.retainUntil(created, contributes))
}

// SweepRetention deletes the sessions whose retention has ended and reports how many it deleted.
func (s *Service) SweepRetention(ctx context.Context) (int, error) {
	buckets, err := s.st.DueRetentions(ctx)
	if err != nil {
		return 0, err
	}
	now := s.now()
	deleted := 0
	for _, b := range buckets {
		for _, sid := range b.SIDs {
			until, ok, err := s.st.RetainUntil(ctx, sid)
			if err != nil {
				return deleted, err
			}
			if ok && until.After(now) {
				continue // rescheduled (the visitor opted in) or due later in this hour
			}
			if ok { // without a record the session was deleted already (by DELETE or a sweep)
				if err := s.DeleteSession(ctx, sid); err != nil {
					return deleted, err
				}
				deleted++
			}
			if err := s.st.UnfileRetention(ctx, b.Hour, sid); err != nil {
				return deleted, err
			}
		}
		if b.Hour.Add(time.Hour).Compare(now) <= 0 {
			if err := s.st.FinishRetentionHour(ctx, b.Hour); err != nil {
				return deleted, err
			}
		}
	}
	return deleted, nil
}

// DeleteSession removes a session's state, its bundle and its index entry at once and appends a
// tombstone to the bundle feed. Its blobs go at the next collection unless another bundle
// references them.
func (s *Service) DeleteSession(ctx context.Context, sid string) error {
	unlock := s.lockSession(sid)
	defer unlock()
	if err := s.st.DeleteSession(ctx, sid); err != nil {
		return err
	}
	if s.cfg.IndexDir != "" {
		if err := os.Remove(filepath.Join(s.cfg.IndexDir, store.SafeName(sid))); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	if err := s.st.AppendFeed(ctx, store.FeedItem{SID: sid, Type: store.FeedDeleted}); err != nil {
		s.log.Error("append a tombstone to the bundle feed", "sid", sid, "err", err)
	}
	s.changes.broadcast()
	return nil
}

// CollectBlobs deletes the blobs that no kept bundle references and that were last stored before
// the grace period; it reports how many it deleted. The roots are the manifests of the live
// bundles, every file they list, and the analysis documents and index parts of those sessions.
// Blobs younger than the grace period are kept whatever references them: captures of connections
// not bound to a session yet, uploads whose payload is still on its way, and bundles being sealed.
func (s *Service) CollectBlobs(ctx context.Context) (int, error) {
	cutoff := s.now().Add(-s.cfg.BlobGrace)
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
			if err := s.st.ForgetLiveBundle(ctx, sid); err != nil {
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
				marked[a.Uniqueness], marked[a.Anomalies] = true, true
			}
		}
	}
	deleted := 0
	err = s.st.Blobs().Walk(ctx, func(digest string, storedAt time.Time) error {
		if marked[digest] || !storedAt.Before(cutoff) {
			return nil
		}
		if err := s.st.Blobs().Delete(ctx, digest); err != nil {
			return err
		}
		deleted++
		return nil
	})
	return deleted, err
}

// RunMaintenance sweeps expired sessions every sweepEvery and collects blobs every collectEvery
// until ctx is done.
func (s *Service) RunMaintenance(ctx context.Context, sweepEvery, collectEvery time.Duration) {
	sweep, collect := time.NewTicker(sweepEvery), time.NewTicker(collectEvery)
	defer sweep.Stop()
	defer collect.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-sweep.C:
			if n, err := s.SweepRetention(ctx); err != nil {
				s.log.Error("retention sweep", "err", err)
			} else if n > 0 {
				s.log.Info("retention sweep", "deletedSessions", n)
			}
		case <-collect.C:
			if n, err := s.CollectBlobs(ctx); err != nil {
				s.log.Error("blob collection", "err", err)
			} else if n > 0 {
				s.log.Info("blob collection", "deletedBlobs", n)
			}
		}
	}
}
