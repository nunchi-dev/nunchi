// Package stun runs the STUN/TURN service used to observe ICE candidates and NAT mapping
// behaviour. Registry: media.ice (M6). Track W4.
//
// New returns a module for nunchi-server (Name, Run); Serve runs it on given sockets. Every STUN
// request the probe can tie to a page is recorded raw through store.Recorder.ObserveNonce as a
// "stun" observation (network/stun.jsonl). TURN requests carry REST-style long-term credentials
// whose username embeds the page nonce ("<expiry>:<nonce>", see Credentials). Plain Binding
// requests carry no credentials; they are attributed to the page that authenticated from the same
// source address at the same probe address shortly before or after (browsers gather the
// server-reflexive and relay candidates of one interface from a single shared socket), and
// dropped otherwise (Dropped counts them).
//
// The probe never relays traffic: an authenticated Allocate is recorded and then refused with
// 486 (Allocation Quota Reached), so the service cannot be used as an open relay. The TURN NONCE
// a client gets is bound to its address (an HMAC cookie), so an authenticated request seen on the
// wire and replayed from another address gets 438 Stale Nonce and is not recorded.
//
// Two instances with different IP addresses (and optionally a second port on one of them) let
// ClassifyMapping derive the NAT mapping behaviour (RFC 4787, section 4.1) of a session from the
// mapped addresses both instances observed.
package stun
