package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"testing"
	"time"
)

func newTestListener(t *testing.T) net.Listener {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	t.Cleanup(func() { ln.Close() })
	return ln
}

func dialTest(t *testing.T, addr string) *net.TCPConn {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatalf("dial %s: %v", addr, err)
	}
	tcp, ok := conn.(*net.TCPConn)
	if !ok {
		conn.Close()
		t.Fatalf("dial %s: connection is %T, want *net.TCPConn", addr, conn)
	}
	t.Cleanup(func() { tcp.Close() })
	return tcp
}

type proxyRun struct {
	cancel  context.CancelFunc
	stopped chan struct{}
	err     error
}

func startProxy(t *testing.T, proxy *Proxy, ln net.Listener) *proxyRun {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	run := &proxyRun{cancel: cancel, stopped: make(chan struct{})}
	go func() {
		run.err = proxy.Serve(ctx, ln)
		close(run.stopped)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-run.stopped:
		case <-time.After(5 * time.Second):
			t.Errorf("proxy.Serve did not return after cancellation")
		}
	})
	return run
}

func (r *proxyRun) stop(t *testing.T) {
	t.Helper()
	r.cancel()
	select {
	case <-r.stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("proxy.Serve did not return after cancellation")
	}
	if r.err != nil {
		t.Fatalf("proxy.Serve: %v", r.err)
	}
}

func isTimeout(err error) bool {
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

func TestProxyRelaysFullDuplexWithHalfClose(t *testing.T) {
	targetLn := newTestListener(t)
	proxyLn := newTestListener(t)

	targetDone := make(chan error, 1)
	go func() {
		conn, err := targetLn.Accept()
		if err != nil {
			targetDone <- err
			return
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(10 * time.Second))

		if _, err := conn.Write([]byte("banner")); err != nil {
			targetDone <- err
			return
		}
		payload := make([]byte, 4)
		if _, err := io.ReadFull(conn, payload); err != nil {
			targetDone <- err
			return
		}
		if string(payload) != "ping" {
			targetDone <- fmt.Errorf("business listener read %q, want %q", payload, "ping")
			return
		}
		if _, err := conn.Write([]byte("pong")); err != nil {
			targetDone <- err
			return
		}
		rest, err := io.ReadAll(conn)
		if err != nil {
			targetDone <- err
			return
		}
		if len(rest) != 0 {
			targetDone <- fmt.Errorf("business listener read trailing bytes %q", rest)
			return
		}
		if _, err := conn.Write([]byte("bye")); err != nil {
			targetDone <- err
			return
		}
		targetDone <- nil
	}()

	proxy := NewProxy(targetLn.Addr().String(), nil)
	run := startProxy(t, proxy, proxyLn)

	client := dialTest(t, proxyLn.Addr().String())
	_ = client.SetDeadline(time.Now().Add(10 * time.Second))

	banner := make([]byte, 6)
	if _, err := io.ReadFull(client, banner); err != nil {
		t.Fatalf("reading banner: %v", err)
	}
	if string(banner) != "banner" {
		t.Fatalf("banner = %q", banner)
	}
	if _, err := client.Write([]byte("ping")); err != nil {
		t.Fatalf("writing request: %v", err)
	}
	pong := make([]byte, 4)
	if _, err := io.ReadFull(client, pong); err != nil {
		t.Fatalf("reading response: %v", err)
	}
	if string(pong) != "pong" {
		t.Fatalf("response = %q", pong)
	}

	if err := client.CloseWrite(); err != nil {
		t.Fatalf("half-closing client: %v", err)
	}
	tail, err := io.ReadAll(client)
	if err != nil {
		t.Fatalf("reading tail: %v", err)
	}
	if string(tail) != "bye" {
		t.Fatalf("tail = %q, want %q", tail, "bye")
	}

	if err := <-targetDone; err != nil {
		t.Fatalf("business listener: %v", err)
	}

	run.stop(t)
}

func TestProxyClosesConnectionWhenTargetRefused(t *testing.T) {
	closedLn := newTestListener(t)
	targetAddr := closedLn.Addr().String()
	closedLn.Close()

	proxyLn := newTestListener(t)
	proxy := NewProxy(targetAddr, nil)
	proxy.DialTimeout = 2 * time.Second
	run := startProxy(t, proxy, proxyLn)

	client := dialTest(t, proxyLn.Addr().String())
	_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := client.Read(make([]byte, 1)); err == nil {
		t.Fatal("read succeeded, want the connection to be closed")
	} else if isTimeout(err) {
		t.Fatalf("read timed out, want an immediate close: %v", err)
	}

	run.stop(t)
}

func TestProxyBoundsConcurrentEstablishments(t *testing.T) {
	proxyLn := newTestListener(t)
	proxy := NewProxy("203.0.113.10:27890", nil)
	proxy.MaxPending = 1
	proxy.DialTimeout = 5 * time.Second

	entered := make(chan string, 1)
	release := make(chan struct{})
	proxy.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		select {
		case entered <- address:
		default:
		}
		select {
		case <-release:
			return nil, errors.New("test: released")
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	run := startProxy(t, proxy, proxyLn)

	first := dialTest(t, proxyLn.Addr().String())
	select {
	case address := <-entered:
		if address != "203.0.113.10:27890" {
			t.Fatalf("dial address = %q, want the fixed target", address)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("first connection did not reach the dialer")
	}

	second := dialTest(t, proxyLn.Addr().String())
	_ = second.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := second.Read(make([]byte, 1)); err == nil {
		t.Fatal("second connection was accepted, want it refused while an establishment is pending")
	} else if isTimeout(err) {
		t.Fatalf("second connection read timed out: %v", err)
	}

	close(release)
	_ = first.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := first.Read(make([]byte, 1)); err == nil {
		t.Fatal("first connection still open after the dial failed")
	} else if isTimeout(err) {
		t.Fatalf("first connection read timed out: %v", err)
	}

	run.stop(t)
}

func TestProxyDialTimeoutClosesConnection(t *testing.T) {
	proxyLn := newTestListener(t)
	proxy := NewProxy("203.0.113.10:27890", nil)
	proxy.DialTimeout = 100 * time.Millisecond
	proxy.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	run := startProxy(t, proxy, proxyLn)

	client := dialTest(t, proxyLn.Addr().String())
	_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
	start := time.Now()
	if _, err := client.Read(make([]byte, 1)); err == nil {
		t.Fatal("read succeeded, want the connection closed after the dial timeout")
	} else if isTimeout(err) {
		t.Fatalf("read timed out, want the proxy to close the connection: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 4*time.Second {
		t.Fatalf("connection was closed after %v, want it bounded by the dial timeout", elapsed)
	}

	run.stop(t)
}

func TestProxyCancellationClosesActiveConnections(t *testing.T) {
	targetLn := newTestListener(t)
	accepted := make(chan net.Conn, 1)
	go func() {
		conn, err := targetLn.Accept()
		if err == nil {
			accepted <- conn
		}
	}()

	proxyLn := newTestListener(t)
	proxy := NewProxy(targetLn.Addr().String(), nil)
	run := startProxy(t, proxy, proxyLn)

	client := dialTest(t, proxyLn.Addr().String())
	var target net.Conn
	select {
	case target = <-accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("business listener did not receive a connection")
	}
	defer target.Close()
	_ = target.SetDeadline(time.Now().Add(10 * time.Second))
	_ = client.SetDeadline(time.Now().Add(10 * time.Second))

	if _, err := target.Write([]byte("x")); err != nil {
		t.Fatalf("writing from the business listener: %v", err)
	}
	if _, err := io.ReadFull(client, make([]byte, 1)); err != nil {
		t.Fatalf("client did not receive relayed bytes: %v", err)
	}

	run.stop(t)

	_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := client.Read(make([]byte, 1)); err == nil {
		t.Fatal("client connection still open after shutdown")
	} else if isTimeout(err) {
		t.Fatalf("client read timed out after shutdown: %v", err)
	}
}
