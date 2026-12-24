// Package store keeps the capture server's correlation state: sessions and their page nonces,
// accepted payloads (idempotency), connections with their raw captures, probe observations,
// collection plans and per-browser collection state, and rate-limit counters. Content (raw
// captures, payload chunks, client blobs, bundle manifests) lives in a content-addressed Blobs
// store; the correlation state only holds SHA-256 references.
//
// types.go is the extension point for capture and probe modules (track W4): the Recorder
// interface, the connection, capture and observation types, and the request-context helpers.
// Store holds all logic once, on top of a small key-value Backend with two implementations:
// NewMemoryBackend (single process, tests and labs) and NewRedisBackend (shared, production;
// plan §6.1).
//
// # Keys
//
// These are all the keys of a Backend. Most are in memory for a visit's hour, or for 30 days once
// its visitor opts in, so every one is bounded for a network: what it takes in an hour by the
// rates of the ingest service (ingest.Rates), and what stays for 30 days by the share of what its
// opted-in sessions keep (ingest.Rates.KeptPerPrefix), which counts what the column "counts" says.
// What it keeps of a visit goes with the visit's deletion, or stays and holds no more than ids,
// counts and times. When nobody deletes it and its retention ends, the ids of its re-visit tests
// (revisit:<test>:known) stay for their day as well. A test (cmd/nunchi-server) makes a visit that uses every feature and holds
// what it finds against this table: whoever adds a key adds a line.
//
//	key                              lives                      bounded for a network by                       counts           after a deletion
//
//	sess:{<sid>}                     with its session           600 POST /session a minute                     sessionBytes     goes
//	sess:{<sid>}:analysis            with its session           one a session, from the worker                 sessionBytes     goes
//	sess:{<sid>}:analysis:previous   with its session           one a session                                  sessionBytes     goes
//	sess:{<sid>}:binding             with its session           the connections that it has or had             connBytes        goes
//	sess:{<sid>}:blobs-received      with its session           the uploads that its payloads declare          segmentBytes     goes
//	sess:{<sid>}:blobs-rejected      with its session           the uploads that its payloads declare          segmentBytes     goes
//	sess:{<sid>}:bundle              with its session           one a session                                  sessionBytes     goes
//	sess:{<sid>}:collected           with its session           one a session                                  sessionBytes     goes
//	sess:{<sid>}:collected-signals   with its session           the signals of the registry                    sessionBytes     goes
//	sess:{<sid>}:conns               with its session           128 connections a session                      connBytes        goes
//	sess:{<sid>}:contributes         with its session           one a session                                  sessionBytes     goes
//	sess:{<sid>}:deleting            until the feed is told     one a session                                  sessionBytes     goes
//	sess:{<sid>}:dropped-kinds       with its session           the kinds of observations                      sessionBytes     goes
//	sess:{<sid>}:dropped:<kind>      with its session           the kinds of observations                      sessionBytes     goes
//	sess:{<sid>}:next:<payload>      a day                      64 payloads a session                          segmentBytes     goes
//	sess:{<sid>}:nonces              with its session           30 POST /session a minute, 64 payloads         nonceBytes       goes
//	sess:{<sid>}:notes               with its session           a few fields: 64 sessions that it replaced     sessionBytes     goes
//	sess:{<sid>}:obs                 with its session           30,000 observations a minute, 128 MiB an hour  what it stores   goes
//	sess:{<sid>}:obsbytes            with its session           one a session                                  sessionBytes     goes
//	sess:{<sid>}:obscount            with its session           one a session                                  sessionBytes     goes
//	sess:{<sid>}:payload:<payload>   with its session           64 payloads a session, and those on their way  segmentBytes     goes
//	sess:{<sid>}:replaced-by         with its session           one a session                                  sessionBytes     goes
//	sess:{<sid>}:retain              with its session           one a session                                  sessionBytes     goes
//	sess:{<sid>}:revisit             15 minutes                 one a session                                  revisitBytes     goes
//	sess:{<sid>}:revisits            with its session           MaxRevisits                                    revisitBytes     goes
//	sess:{<sid>}:segments            with its session           1 GiB an hour, at 16 times their size          segmentBytes     goes
//	sess:{<sid>}:tcp                 with its session           one a session                                  sessionBytes     goes
//	sess:{<sid>}:tokens              with its session           MaxTokens                                      sessionBytes     goes
//	sess:{<sid>}:visitors            with its session           MaxVisitors                                    visitorBytes     goes
//
//	nonce:{<nonce>}                  a day                      30 POST /session a minute, 64 payloads         nonceBytes       goes
//	nonce:{<nonce>}:late             with its session           one a nonce                                    nonceBytes       goes
//	nonce:{<nonce>}:obs              with its session           30,000 observations a minute, 128 MiB an hour  what it stores   goes
//	nonce:{<nonce>}:obsbytes         with its session           one a nonce                                    nonceBytes       goes
//	nonce:{<nonce>}:obscount         with its session           one a nonce                                    nonceBytes       goes
//	nonce:{<nonce>}:series           with its session           the series of the probes                       nonceBytes       goes
//	nonce:{<nonce>}:series:<n>:<at>  with its session           MaxSeriesDistinct and a count for each series  nonceBytes       goes
//	nonce:{<nonce>}:use              with its session           one a nonce                                    nonceBytes       goes
//
//	conn:{<conn>}                    with its last session, or  2,400 connections a minute                     connBytes        goes
//	conn:{<conn>}:bound              10 minutes without one     one a connection                               connBytes        goes
//	conn:{<conn>}:capbytes           as above, all              one a connection                               connBytes        goes
//	conn:{<conn>}:capcount           the rest too               one a connection                               connBytes        goes
//	conn:{<conn>}:captures                                      256 MiB of captures an hour                    what it stores   goes
//	conn:{<conn>}:dropped                                       one a connection                               connBytes        goes
//	conn:{<conn>}:dropped-kinds                                 the kinds of observations                      connBytes        goes
//	conn:{<conn>}:dropped:<kind>                                the kinds of observations                      connBytes        goes
//	conn:{<conn>}:obs                                           MaxConnObservations                            what it stores   goes
//	conn:{<conn>}:obsbytes                                      one a connection                               connBytes        goes
//	conn:{<conn>}:obscount                                      one a connection                               connBytes        goes
//	conn:{<conn>}:refs                                          the sessions that come on it                   connBytes        goes
//	conn:{<conn>}:sids                                          MaxConnSessions                                connBytes        goes
//	conn:{<conn>}:sids-full                                     one a connection                               connBytes        goes
//
//	token:<hash>                     a week after its last use  MaxTokens a session                            sessionBytes     goes
//	visitor:{<visitor>}              30 days                    MaxVisitors a session                          visitorBytes     goes
//	revisit:<test>                   15 minutes                 MaxRevisits a session                          what it stores   goes
//	revisit:<test>:known             a day                      MaxRevisits a session                          revisitBytes     goes
//
//	analysis:anomaly-sessions        for good                   one entry a session                            sessionBytes     goes
//	analysis:pending                 for good                   one entry a session                            sessionBytes     goes
//	bundles:live                     for good                   one entry a session                            sessionBytes     goes
//	retain:<hour>                    a week after its hour      one entry a session                            sessionBytes     goes
//	reseal:<minute>                  a day after its minute     one entry a session, until it is resealed      nothing          stays
//
//	feed:{feed}:seq                  for good                   one in all                                     nothing          stays
//	feed:{feed}:<day>                32 days                    the items of its opted-in sessions (feed)      nothing          stays
//	rl:<limit>:<of>:<window>         two windows of its limit   its requests                                   nothing          stays
//	rb:<limit>:<of>:<window>         two windows of its limit   one a limit                                    nothing          stays
//	stats:doc:<f>:<n>:<from>:<to>    45 days                    nothing of a network: the worker writes it     nothing          stays
//	stats:latest:<f>:<n>             45 days                    nothing of a network: the worker writes it     nothing          stays
//	state:epoch                      for good                   one in all                                     nothing          stays
//	retain:swept                     for good                   one in all                                     nothing          stays
//	reseal:swept                     for good                   one in all                                     nothing          stays
//	aof:rewrite                      10 minutes                 one in all                                     nothing          stays
//
// The feed names only sessions whose visitor opted in, now or before (AppendFeed): their seals, one
// for each payload and a few more, their opt-ins and opt-outs, and their deletion. Each opt-in counts
// what the session has against what its network keeps (ingest.Rates.KeptPerPrefix), and one after an
// opt-out the feed items that the two make, which bounds how many sessions and items a network has in
// the feed: with the default rates, about 4,000 sessions in each 30-day window of the share, so up to
// about 8,000 in the feed's 32 days, which two windows can share. A session has a few dozen items of
// about 200 bytes as a rule; one whose visitor opts out and in again takes 2 KiB more of the same
// share each time, so what a network has in the feed is bounded in bytes, not in items. The visits
// that never opt in, most of them, take no room in it.
package store
