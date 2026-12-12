# cr-tailscale-helper

Embedded Tailscale (tsnet) helper for the desktop app. It runs an app-scoped
tsnet node in a user-space network stack and forwards one tailnet TCP port to the
existing Node HTTP/WebSocket business listener. There is no system VPN, no
system extension, no Funnel, no subnet routes, no DNS configuration and no
custom control server.

## Launch contract

```text
cr-tailscale-helper --state-dir ABS --hostname NAME --target HOST:PORT --port PORT
```

- `--state-dir`: absolute, persistent, private directory for the node state. It
  is created with `0700` when missing; an existing directory is tightened to
  `0700`. Symlinks, non-directories and the filesystem root are refused.
- `--hostname`: DNS label for the app-scoped node (lowercase letters, digits and
  `-`, at most 63 characters).
- `--target`: the one business listener to forward to. Only a literal loopback
  address or a literal local interface address is accepted; names, wildcards and
  public addresses are rejected.
- `--port`: tailnet TCP port to listen on and forward from.

Stdout carries newline-delimited JSON status snapshots on changes only:

```json
{"state":"starting"}
{"state":"needs-login","authURL":"https://login.tailscale.com/a/..."}
{"state":"running","ipv4":"100.64.0.10"}
{"state":"stopped"}
```

`state` is one of `starting`, `needs-login`, `needs-approval`, `running`,
`stopped`, `unavailable`. `authURL` is only published for the official
`https://login.tailscale.com` interactive login flow; `ipv4` is only published
while the state is `running` and the tailnet listener is accepting. No other
lines are written to stdout.

stdin is a liveness leash only: the helper drains it and terminates cleanly on
EOF. `SIGINT` and `SIGTERM` also terminate cleanly. stderr carries sanitized
diagnostics; auth URLs, account identifiers and auth keys are redacted, and
control characters cannot forge extra log lines.

Authorization is interactive only. `TS_AUTHKEY`, `TS_AUTH_KEY`,
`TS_CONTROL_URL`, `TS_CLIENT_SECRET`, `TS_CLIENT_ID`, `TS_ID_TOKEN` and
`TS_AUDIENCE` are cleared from the process environment before the node starts,
so neither keys nor a custom control server can be injected.

## Implementation notes

- `helper.go` runs `tsnet.Server` with `Dir`/`Hostname`, watches
  `LocalClient().WatchIPNBus(ctx, ipn.NotifyInitialState)`, listens on the
  tailnet only once the backend reports `Running`, and maps backend states onto
  the published snapshots. The node is built by a package-level constructor
  whose production default talks to the official control server; only the
  integration test replaces it (with an in-process control server). No flag or
  environment variable can select a control server.
- Backend events are folded into one tracker that holds the last state, the
  last accepted official auth URL, the tailnet IPv4 and whether the listener is
  bound. `ipnlocal` sends standalone `BrowseToURL` notifications with no state,
  so URL-only events are applied to the tracker and published without waiting
  for another state transition. The URL is dropped once the node is `Running`
  or `Stopped`, and the address is dropped whenever the node stops running.
- The tailnet listener and every proxied connection are torn down as soon as
  the backend leaves `Running` (for example after authorization is lost) and
  rebound when it returns, so a node that is no longer authorized cannot keep
  forwarding traffic.
- The published IPv4 must be in Tailscale's `100.64.0.0/10` range. When the
  node reaches `Running` but the local API has not assigned an address yet (or
  the status query fails), `running` is published without `ipv4` and a bounded,
  backoff-based status poll publishes the address once it appears.
- `proxy.go` forwards accepted tailnet connections to the fixed target with a
  bounded dial timeout, a cap on concurrent establishment attempts, full duplex
  copy, half-close propagation for HTTP/WebSocket, and clean shutdown that
  closes every live connection.
- `status.go` builds and deduplicates snapshots; `sanitize.go` is the stderr
  redactor; `options.go` validates arguments and the state directory.

## Build and test

Requires Go 1.27.4: `tailscale.com@v1.106.3` declares `go 1.27.4` in its own
`go.mod`.

```text
go mod tidy
gofmt -l -w .
go vet ./...
go test ./...
GOOS=darwin GOARCH=arm64 go build -trimpath -o <destination-arm64> .
GOOS=darwin GOARCH=amd64 go build -trimpath -o <destination-amd64> .
```

`TestHelperForwardsTailnetTraffic` is an in-process end-to-end test: a real
tsnet node (behind the constructor seam) is pointed at a `testcontrol` server and
`derpserver` relay on loopback, a second tsnet node dials the published
`100.64/10` address through the helper, and two HTTP request/response turns on
one forwarded TCP connection plus a normal `tsnet` HTTP client request must
reach the business listener. It also restarts the helper with the same state
directory and requires the same address, and checks that both runs end with
`stopped`. It needs no credentials, internet access or tailnet.

## Known gaps

- Unit tests cover argument and state-dir validation, state mapping, CGNAT
  filtering, stdout framing, sanitizing, tracker transitions and the proxy with
  local sockets. The tsnet node itself is covered only by the loopback
  integration test above; neither uses the real Tailscale control plane.
- tsnet uploads node logs to Tailscale's log service by default
  (`tailscaled.log.conf` in the state dir), as any tsnet program does. The
  helper does not disable that build feature.
