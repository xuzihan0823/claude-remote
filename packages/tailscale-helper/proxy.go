package main

import (
	"context"
	"errors"
	"io"
	"net"
	"sync"
	"time"
)

const (
	defaultDialTimeout = 10 * time.Second
	defaultMaxPending  = 32
)

// Proxy forwards tailnet TCP connections to the one business listener the
// supervisor passed on the command line. Connection establishment is bounded
// by a timeout and by a cap on concurrent attempts, active connections get full
// duplex relay with half-closes, and shutdown closes every live connection.
type Proxy struct {
	Target      string
	DialTimeout time.Duration
	MaxPending  int
	DialContext func(ctx context.Context, network, address string) (net.Conn, error)
	Logf        func(format string, a ...any)

	initOnce sync.Once
	pending  chan struct{}
	dialer   *net.Dialer

	mu     sync.Mutex
	active map[net.Conn]struct{}
}

func NewProxy(target string, logf func(format string, a ...any)) *Proxy {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	return &Proxy{
		Target:      target,
		DialTimeout: defaultDialTimeout,
		MaxPending:  defaultMaxPending,
		Logf:        logf,
	}
}

func (p *Proxy) init() {
	p.initOnce.Do(func() {
		maxPending := p.MaxPending
		if maxPending <= 0 {
			maxPending = defaultMaxPending
		}
		p.pending = make(chan struct{}, maxPending)
		p.active = make(map[net.Conn]struct{})
		p.dialer = &net.Dialer{Timeout: p.timeout()}
		if p.DialContext == nil {
			p.DialContext = p.dialer.DialContext
		}
	})
}

func (p *Proxy) timeout() time.Duration {
	if p.DialTimeout > 0 {
		return p.DialTimeout
	}
	return defaultDialTimeout
}

// Serve accepts tailnet connections on ln until ctx is done or the listener
// fails. It does not return before every handler and active connection has been
// cleaned up.
func (p *Proxy) Serve(ctx context.Context, ln net.Listener) error {
	p.init()

	serveCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-serveCtx.Done():
			ln.Close()
			p.closeAll()
		case <-done:
		}
	}()

	var (
		wg        sync.WaitGroup
		acceptErr error
	)
	for {
		conn, err := ln.Accept()
		if err != nil {
			if serveCtx.Err() == nil && !errors.Is(err, net.ErrClosed) {
				acceptErr = err
			}
			break
		}
		wg.Add(1)
		go func(c net.Conn) {
			defer wg.Done()
			p.handle(serveCtx, c)
		}(conn)
	}

	cancel()
	ln.Close()
	p.closeAll()
	wg.Wait()
	return acceptErr
}

func (p *Proxy) handle(ctx context.Context, conn net.Conn) {
	select {
	case p.pending <- struct{}{}:
	default:
		p.Logf("tailnet proxy: refusing connection, %d establishment attempts already pending", cap(p.pending))
		conn.Close()
		return
	}
	slotHeld := true
	releaseSlot := func() {
		if slotHeld {
			slotHeld = false
			<-p.pending
		}
	}
	defer releaseSlot()

	untrack := p.track(conn)
	defer untrack()

	dialCtx, cancelDial := context.WithTimeout(ctx, p.timeout())
	target, err := p.DialContext(dialCtx, "tcp", p.Target)
	cancelDial()
	releaseSlot()
	if err != nil {
		p.Logf("tailnet proxy: connecting to the business listener failed: %v", err)
		conn.Close()
		return
	}
	untrackTarget := p.track(target)
	defer untrackTarget()

	if ctx.Err() != nil {
		conn.Close()
		target.Close()
		return
	}

	relay(ctx, conn, target)
}

func (p *Proxy) track(conn net.Conn) func() {
	p.mu.Lock()
	p.active[conn] = struct{}{}
	p.mu.Unlock()
	return func() {
		p.mu.Lock()
		delete(p.active, conn)
		p.mu.Unlock()
	}
}

func (p *Proxy) closeAll() {
	p.mu.Lock()
	conns := make([]net.Conn, 0, len(p.active))
	for conn := range p.active {
		conns = append(conns, conn)
	}
	p.mu.Unlock()
	for _, conn := range conns {
		conn.Close()
	}
}

type closeWriter interface {
	CloseWrite() error
}

type closeReader interface {
	CloseRead() error
}

// relay copies in both directions until both ends finish or ctx is cancelled.
// A direction that ends normally half-closes its peer, so protocols built on
// HTTP and WebSocket see an orderly EOF instead of a reset.
func relay(ctx context.Context, a, b net.Conn) {
	cctx, cancel := context.WithCancel(ctx)
	var closeOnce sync.Once
	closeBoth := func() {
		closeOnce.Do(func() {
			a.Close()
			b.Close()
		})
	}

	watchDone := make(chan struct{})
	go func() {
		select {
		case <-cctx.Done():
			closeBoth()
		case <-watchDone:
		}
	}()

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		copyDirection(b, a, cancel)
	}()
	go func() {
		defer wg.Done()
		copyDirection(a, b, cancel)
	}()
	wg.Wait()

	close(watchDone)
	cancel()
	closeBoth()
}

func copyDirection(dst, src net.Conn, abort context.CancelFunc) {
	if _, err := io.Copy(dst, src); err != nil {
		abort()
	}
	if cw, ok := dst.(closeWriter); ok {
		_ = cw.CloseWrite()
	}
	if cr, ok := src.(closeReader); ok {
		_ = cr.CloseRead()
	}
}
