// Package stun runs the STUN/TURN service used to observe ICE candidates and NAT mapping
// behaviour. Registry: media.ice (M6). Track W4.
//
// Every STUN request the probe receives is recorded raw (one line of network/stun.jsonl). TURN
// requests carry REST-style long-term credentials whose username embeds the session's probe token
// ("<expiry>:<token>", see Credentials), which ties them to a session. Plain Binding requests carry
// no credentials; they are attributed to the session that authenticated from the same source
// address at the same probe address shortly before or after (browsers gather server-reflexive
// and relay candidates of one interface from a single shared socket), or recorded unattributed.
//
// The probe never relays traffic: an authenticated Allocate is recorded and then refused with
// 486 (Allocation Quota Reached), so the service cannot be used as an open relay.
//
// Two instances with different IP addresses (and optionally a second port on one of them) let
// ClassifyMapping derive the NAT mapping behaviour (RFC 4787, section 4.1) of a session from the
// mapped addresses both instances observed.
package stun
