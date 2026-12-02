# W3 contract proposal: server capture

- Track: W3 (server capture), branch `track/w3-server-capture`
- Status: draft, updated as the track lands. Contracts (`registry/`, `schemas/`, `docs/specs/`,
  generated code, `.github/`, root configuration) belong to the integration owner; this file lists
  the exact changes W3 needs and the interfaces other tracks can build on today.

## 1. Extension points for probe modules (W4)

Committed in `server/internal/store/types.go` and `server/cmd/nunchi-server/modules.go`.

- **Recorder** (`store.Recorder`): the only dependency a probe module needs. `*store.Store`
  implements it; `nunchi-server` passes it to each module's constructor.

  | Method                                                  | Use                                                                                                        |
  | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
  | `OpenConn(ctx, store.Conn)`                             | register a connection you terminate yourself (QUIC)                                                         |
  | `AddCapture(ctx, connID, kind, mediaType, bytes, meta)` | store raw bytes of a connection (`store.CaptureQUICInitial` for quiccap); content goes to the blob store    |
  | `ObserveConn(ctx, connID, obs)`                         | structured per-connection record                                                                             |
  | `BindConn(ctx, connID, sid)`                            | link a connection to the session whose request it carried (sid cookie of an HTTP/3 request)                 |
  | `ObserveNonce(ctx, nonce, obs)`                         | record a probe hit that carried a page nonce (DNS label, TURN username); joins the session when it is known |
  | `ObserveSession(ctx, sid, obs)`                         | record a probe hit for a known session (CSS probe request with the sid cookie)                               |
  | `NonceSession(ctx, nonce)`                              | resolve a nonce to its session                                                                               |

- **Observation** (`store.Observation`): `{kind, signal, at, connId?, nonce?, data}` where `data`
  is one JSON object. Each kind `K` (`^[a-z0-9][a-z0-9-]{0,31}$`) becomes `network/K.jsonl` in the
  session's bundle, one observation per line. Reserved kinds: `dns` (dnsauth), `stun` (stun),
  `rtt` and `tls` (W3). W4 defines the fields of `data` for its kinds.
- **Module wiring** (`cmd/nunchi-server/modules.go`): a module implements `Runner`
  (`Run(ctx) error`, own listeners: UDP 3478, port 53, UDP 443) and/or `RouteRegistrar`
  (`RegisterRoutes(*http.ServeMux)`, endpoints on the front server). W4 exports a constructor per
  package, for example `stun.New(cfg stun.Config, rec store.Recorder) (*stun.Server, error)`; W3
  adds the flags and the call in `main.go`. `quiccap.New` additionally takes the front server's
  `*tls.Config` and `http.Handler`, so HTTP/3 serves the same routes as HTTP/1.1 and HTTP/2.
- **Request context**: every HTTP request of the front server carries its connection id
  (`store.ConnIDFrom(r.Context())`); quiccap sets it with `store.WithConnID` for HTTP/3 requests.

## 2. Capture interfaces for replay (W6)

Every capture module works on a `net.Conn` or an `io.Reader`, so a pcapng-backed virtual
connection can drive it:

| Package  | Entry point                                                    | Input                                                 |
| -------- | -------------------------------------------------------------- | ----------------------------------------------------- |
| `tlscap` | `ReadClientHello(io.Reader, max) (*Capture, error)`            | client-to-server TCP stream                           |
| `tlscap` | `Peek(net.Conn, max) (*Capture, net.Conn, error)`              | accepted connection; the returned conn replays bytes  |
| `tlscap` | `ParseClientHello(msg)`                                        | `network/tls-clienthello*.bin`                        |
| `netfp`  | `ComputeAll(*Inputs) map[string]Result`, `Algorithms()`        | parsed captures; same code at capture and recompute   |

The HTTP/2, HTTP/1.1 and TCP SYN entry points follow the same pattern and are listed here as they
land.

## 3. Open contract changes

Detailed proposals follow in later revisions of this file: the session, blob-upload and
connection endpoints (W1, W7), bundle files for segments and connections (W5, W6), registry raw
fields for the network signals, embedded schemas for runtime validation, and a `.gitignore`
exception for lab packet captures used as test fixtures.
