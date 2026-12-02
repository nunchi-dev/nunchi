// Package probe holds what the W4 probe servers share: the probe token that ties DNS, STUN/TURN,
// CSS-only and QUIC observations to a session, the Observation record they emit and the Sink that
// receives it.
//
// A probe token is derived from the session id with a keyed hash (see Keyring.Token). The page
// that starts the probes knows the session id and puts the token into the probe URLs, DNS names
// and TURN usernames; the probe servers only ever see the token. The bundle writer, which knows
// the session id, recomputes the token to find the session's observations, so the probe servers
// need no shared state with the front server and the session id never leaves the page origin.
package probe
