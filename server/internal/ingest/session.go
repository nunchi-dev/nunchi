package ingest

import (
	"encoding/json"
	"net/http"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// SessionResponse is the body of POST /session.
type SessionResponse struct {
	SID             string `json:"sid"`
	Nonce           string `json:"nonce"`
	NonceExpiresAt  string `json:"nonceExpiresAt"`
	RegistryVersion string `json:"registryVersion"`
}

// handleSession issues (or resumes) the session and a fresh page nonce (plan §6.2). The body
// returns the public session id, which payloads carry; the HttpOnly cookie holds a separate secret
// token, which the store keeps only as its SHA-256 and which never appears in a body, a log or a
// bundle.
func (s *Service) handleSession(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	if !s.allow(ctx, "session-prefix", clientPrefix(r), s.cfg.Rates.SessionPerPrefix) {
		s.respondErr(w, r, fail(http.StatusTooManyRequests, "rate-limited", "too many sessions from this network"))
		return
	}
	sid, token, err := s.sessionFromCookie(r)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	if sid != "" {
		if _, ok, err := s.st.Session(ctx, sid); err != nil {
			s.respondErr(w, r, err)
			return
		} else if !ok {
			sid = "" // expired
		} else if !s.allow(ctx, "session-resume", sid, s.cfg.Rates.SessionPerSession) {
			s.respondErr(w, r, fail(http.StatusTooManyRequests, "rate-limited", "this session was resumed too often"))
			return
		}
	}
	if sid == "" {
		sid = store.NewID("s")
		if token, err = s.st.IssueToken(ctx, sid); err != nil {
			s.respondErr(w, r, err)
			return
		}
	}
	sess, created, err := s.st.StartSession(ctx, sid)
	if err == nil {
		err = s.scheduleRetention(ctx, sid, sess.CreatedAt) // a session without evidence goes too
	}
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	changed := created
	if _, vid, ok := requestVisitor(r); ok {
		// storage.persistence-audit's firstPartyId (W9): the id derived from the visitor cookie the
		// request carries, which only visitors who opted in hold. The cookie's secret value never
		// enters the evidence. It is recorded once per session, however often the session resumes.
		if first, err := s.st.FirstTime(ctx, sid, "first-party:"+vid); err != nil {
			s.log.Warn("record the first-party id", "sid", sid, "err", err)
		} else if first {
			data, _ := json.Marshal(map[string]string{"firstPartyId": vid})
			if err := s.st.ObserveSession(ctx, sid, store.Observation{Kind: FirstPartyKind, Signal: "storage.persistence-audit", Data: data}); err != nil {
				s.log.Warn("record the first-party id", "sid", sid, "err", err)
			}
			changed = true
		}
	}
	nonce, err := s.st.IssueNonce(ctx, sid)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	if s.bindConn(ctx, sid) {
		changed = true
	}
	// The network layer of the visitor report arrives with the first request: seal what the
	// connection already shows (address, ClientHello, SYN, the request itself) before any payload.
	// A resumed session on a connection it already has shows nothing new: no reseal.
	if changed {
		if _, err := s.RebuildBundle(ctx, sid); err != nil {
			s.log.Error("rebuild bundle", "sid", sid, "err", err)
		}
	}
	http.SetCookie(w, &http.Cookie{
		Name: s.cfg.CookieName, Value: token, Path: "/", HttpOnly: true,
		Secure:   s.cfg.SecureCookie || r.TLS != nil || s.cfg.CookieSameSite == http.SameSiteNoneMode,
		SameSite: s.cfg.CookieSameSite, MaxAge: int(s.st.Options().SessionTTL.Seconds()),
	})
	writeJSON(w, http.StatusOK, SessionResponse{
		SID: sid, Nonce: nonce, RegistryVersion: contract.RegistryVersion,
		NonceExpiresAt: formatTime(s.now().Add(s.st.Options().NonceTTL)),
	})
}
