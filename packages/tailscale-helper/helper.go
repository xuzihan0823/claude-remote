package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"sync"
	"time"

	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tsnet"
)

const (
	statusQueryTimeout  = 5 * time.Second
	ipv4PollAttempts    = 15
	ipv4PollInitialWait = 250 * time.Millisecond
	ipv4PollMaxWait     = 8 * time.Second
	unbindTimeout       = 10 * time.Second
)

// newTailnetServer builds the app-scoped tsnet node. The production default
// talks to the official control server and is the only value reachable from
// flags or the environment; the variable exists so the integration test can
// point a real tsnet node at an in-process test control server.
var newTailnetServer = func(opts Options, logf func(format string, a ...any)) *tsnet.Server {
	return &tsnet.Server{
		Dir:      opts.StateDir,
		Hostname: opts.Hostname,
		Logf:     logf,
		UserLogf: logf,
	}
}

// statusClient is the read-only part of the local API the helper needs.
type statusClient interface {
	StatusWithoutPeers(ctx context.Context) (*ipnstate.Status, error)
}

func readStatus(ctx context.Context, client statusClient) (*ipnstate.Status, error) {
	statusCtx, cancel := context.WithTimeout(ctx, statusQueryTimeout)
	defer cancel()
	return client.StatusWithoutPeers(statusCtx)
}

// unsafeTailscaleEnv lists the environment variables tsnet consults for
// non-interactive or non-default setups. The helper only supports interactive
// authorization against the official control server, so they are cleared
// before the node starts even if the supervisor's restricted environment ever
// leaks one of them.
var unsafeTailscaleEnv = []string{
	"TS_AUTHKEY",
	"TS_AUTH_KEY",
	"TS_CONTROL_URL",
	"TS_CLIENT_SECRET",
	"TS_CLIENT_ID",
	"TS_ID_TOKEN",
	"TS_AUDIENCE",
}

func clearUnsafeTailscaleEnv() {
	for _, key := range unsafeTailscaleEnv {
		os.Unsetenv(key)
	}
}

func authNeeded(state ipn.State) bool {
	return state == ipn.NeedsLogin || state == ipn.NeedsMachineAuth
}

// tracker owns the helper's view of the node: the last backend state, the last
// accepted interactive auth URL, the tailnet IPv4 and whether the forwarding
// listener is bound. Snapshots are published while holding mu so concurrent
// producers cannot publish out of order.
type tracker struct {
	mu        sync.Mutex
	state     ipn.State
	authURL   string
	ipv4      string
	listening bool
	halted    bool
}

func newTracker() *tracker {
	return &tracker{state: ipn.NoState}
}

// setState records a backend state transition. The auth URL is dropped once the
// node is authorized (Running) or stopped, and the address is dropped whenever
// the node is no longer running, because it may be reassigned after re-login.
func (t *tracker) setState(state ipn.State) (changed bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.state == state {
		return false
	}
	t.state = state
	if state == ipn.Running || state == ipn.Stopped {
		t.authURL = ""
	}
	if state != ipn.Running {
		t.ipv4 = ""
	}
	return true
}

// setAuthURL records an official interactive auth URL. URLs are only kept while
// the node actually needs authorization, so a late or replayed URL cannot
// outlive the login flow it belongs to.
func (t *tracker) setAuthURL(raw string) (changed bool) {
	official := officialAuthURL(raw)
	if official == "" {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if !authNeeded(t.state) || t.authURL == official {
		return false
	}
	t.authURL = official
	return true
}

func (t *tracker) setIPv4(raw string) (changed bool) {
	addr := tailnetIPv4(raw)
	if addr == "" {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.ipv4 == addr {
		return false
	}
	t.ipv4 = addr
	return true
}

func (t *tracker) setListening(listening bool) {
	t.mu.Lock()
	t.listening = listening
	t.mu.Unlock()
}

func (t *tracker) currentState() ipn.State {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.state
}

func (t *tracker) running() bool {
	return t.currentState() == ipn.Running
}

func (t *tracker) needsAuthURL() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return authNeeded(t.state) && t.authURL == ""
}

func (t *tracker) publish(emitter *Emitter) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.halted {
		return nil
	}
	return emitter.Emit(snapshotFor(t.state, t.authURL, t.ipv4, t.listening))
}

// halt stops further tracker publishes. The final status line is written by the
// shutdown path, so a status poll racing with teardown cannot publish a stale
// running snapshot after the helper has stopped.
func (t *tracker) halt() {
	t.mu.Lock()
	t.halted = true
	t.mu.Unlock()
}

type binding struct {
	ln     net.Listener
	cancel context.CancelFunc
	done   chan struct{}
}

type runner struct {
	opts    Options
	emitter *Emitter
	logf    func(format string, a ...any)
	tr      *tracker
	proxy   *Proxy
	srv     *tsnet.Server
	status  statusClient
	fail    func(error)

	bind *binding
}

// bindListener forwards the tailnet port and starts the IPv4 poller. The
// listener is only created once the backend reports Running, so a node that
// loses authorization stops accepting and the proxied connections are closed.
func (r *runner) bindListener(ctx context.Context) error {
	ln, err := r.srv.Listen("tcp", fmt.Sprintf(":%d", r.opts.Port))
	if err != nil {
		return fmt.Errorf("listening on tailnet port %d: %w", r.opts.Port, err)
	}
	bindCtx, cancel := context.WithCancel(ctx)
	b := &binding{ln: ln, cancel: cancel, done: make(chan struct{})}
	r.bind = b
	r.tr.setListening(true)
	go func() {
		defer close(b.done)
		if serveErr := r.proxy.Serve(bindCtx, ln); serveErr != nil {
			r.fail(fmt.Errorf("forwarding tailnet connections: %w", serveErr))
		}
	}()
	go r.pollIPv4(bindCtx)
	return nil
}

func (r *runner) unbind() {
	b := r.bind
	if b == nil {
		return
	}
	r.bind = nil
	r.tr.setListening(false)
	b.cancel()
	b.ln.Close()
	select {
	case <-b.done:
	case <-time.After(unbindTimeout):
		r.logf("cr-tailscale-helper: timed out closing the tailnet listener")
	}
}

// pollIPv4 publishes the node address as soon as the local API reports one. It
// runs after the node reports Running, so a status query that fails or returns
// no IPv4 yet does not leave the supervisor waiting for an update that never
// comes; retries are bounded and the next state change starts them again.
func (r *runner) pollIPv4(ctx context.Context) {
	wait := ipv4PollInitialWait
	for attempt := 1; attempt <= ipv4PollAttempts; attempt++ {
		if ctx.Err() != nil {
			return
		}
		status, err := readStatus(ctx, r.status)
		if err != nil {
			r.logf("cr-tailscale-helper: reading tailnet status: %v", err)
		} else if ipv4 := firstTailnetIPv4(status.TailscaleIPs); ipv4 != "" {
			if r.tr.setIPv4(ipv4) {
				if emitErr := r.tr.publish(r.emitter); emitErr != nil {
					r.logf("cr-tailscale-helper: publishing tailnet status: %v", emitErr)
				}
			}
			return
		}
		select {
		case <-time.After(wait):
		case <-ctx.Done():
			return
		}
		if wait < ipv4PollMaxWait {
			wait *= 2
			if wait > ipv4PollMaxWait {
				wait = ipv4PollMaxWait
			}
		}
	}
	r.logf("cr-tailscale-helper: tailnet IPv4 is not assigned yet; waiting for the next state change")
}

// applyNotify folds one watch notification into the tracker. The backend also
// sends bare BrowseToURL notifications that carry no state, so an auth URL must
// update the tracker without waiting for another state transition.
func (r *runner) applyNotify(ctx context.Context, notify ipn.Notify) {
	if notify.State != nil {
		r.tr.setState(*notify.State)
	}
	if notify.BrowseToURL != nil {
		r.tr.setAuthURL(*notify.BrowseToURL)
	}
	if r.tr.needsAuthURL() {
		if status, statusErr := readStatus(ctx, r.status); statusErr != nil {
			r.logf("cr-tailscale-helper: reading tailnet status: %v", statusErr)
		} else {
			r.tr.setAuthURL(status.AuthURL)
		}
	}
}

// runTailnet runs the app-scoped tsnet node, forwards its TCP port to the fixed
// business listener, and publishes status until ctx is cancelled or the node
// fails. The stdout contract is: starting, then state changes only, ending in
// stopped on a clean exit or unavailable on failure.
func runTailnet(parent context.Context, opts Options, emitter *Emitter, logf func(format string, a ...any)) (err error) {
	clearUnsafeTailscaleEnv()

	ctx, cancel := context.WithCancel(parent)
	defer cancel()

	var (
		fatalMu  sync.Mutex
		fatalErr error
	)
	r := &runner{
		opts:    opts,
		emitter: emitter,
		logf:    logf,
		tr:      newTracker(),
		proxy:   NewProxy(opts.Target, logf),
	}
	r.fail = func(cause error) {
		fatalMu.Lock()
		if fatalErr == nil {
			fatalErr = cause
		}
		fatalMu.Unlock()
		cancel()
	}
	fatal := func() error {
		fatalMu.Lock()
		defer fatalMu.Unlock()
		return fatalErr
	}

	if emitErr := r.tr.publish(r.emitter); emitErr != nil {
		return emitErr
	}

	r.srv = newTailnetServer(opts, logf)
	defer func() {
		r.tr.halt()
		r.unbind()
		if cerr := r.srv.Close(); cerr != nil && !errors.Is(cerr, net.ErrClosed) {
			r.logf("cr-tailscale-helper: closing the tailnet node: %v", cerr)
		}
		if err == nil {
			if emitErr := r.emitter.Emit(Snapshot{State: StateStopped}); emitErr != nil {
				err = emitErr
			}
		}
	}()

	client, err := r.srv.LocalClient()
	if err != nil {
		_ = r.emitter.Emit(Snapshot{State: StateUnavailable})
		return fmt.Errorf("starting the embedded tailscale node: %w", err)
	}
	r.status = client
	watcher, err := client.WatchIPNBus(ctx, ipn.NotifyInitialState)
	if err != nil {
		_ = r.emitter.Emit(Snapshot{State: StateUnavailable})
		return fmt.Errorf("watching tailnet state: %w", err)
	}
	defer watcher.Close()

	for {
		notify, nextErr := watcher.Next()
		if nextErr != nil {
			if cause := fatal(); cause != nil {
				_ = r.emitter.Emit(Snapshot{State: StateUnavailable})
				return cause
			}
			if ctx.Err() != nil {
				return nil
			}
			_ = r.emitter.Emit(Snapshot{State: StateUnavailable})
			return fmt.Errorf("watching tailnet state: %w", nextErr)
		}
		if notify.ErrMessage != nil {
			r.logf("cr-tailscale-helper: tailnet backend: %s", *notify.ErrMessage)
		}
		// The backend sends bare BrowseToURL notifications with no state, so a
		// notify that carries only an auth URL still has to be acted on.
		if notify.State == nil && notify.BrowseToURL == nil {
			continue
		}

		r.applyNotify(ctx, notify)
		if r.tr.currentState() == ipn.InUseOtherUser {
			_ = r.emitter.Emit(Snapshot{State: StateUnavailable})
			return errors.New("the tailnet node state is in use by another process")
		}

		switch {
		case r.tr.running() && r.bind == nil:
			if bindErr := r.bindListener(ctx); bindErr != nil {
				_ = r.emitter.Emit(Snapshot{State: StateUnavailable})
				return bindErr
			}
		case !r.tr.running() && r.bind != nil:
			r.unbind()
		}

		if emitErr := r.tr.publish(r.emitter); emitErr != nil {
			return emitErr
		}
	}
}
