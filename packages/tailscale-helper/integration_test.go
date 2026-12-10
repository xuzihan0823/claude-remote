package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"tailscale.com/derp/derpserver"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
)

const testHelperPort = 47871

// statusSink is the helper's stdout: newline-delimited JSON snapshots.
type statusSink struct {
	mu   sync.Mutex
	buf  bytes.Buffer
	out  chan Snapshot
	errf func(format string, a ...any)
}

func newStatusSink(errf func(format string, a ...any)) *statusSink {
	return &statusSink{out: make(chan Snapshot, 64), errf: errf}
}

func (s *statusSink) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.buf.Write(p)
	for {
		line, err := s.buf.ReadString('\n')
		if err != nil {
			s.buf.Reset()
			s.buf.WriteString(line)
			break
		}
		var snapshot Snapshot
		if err := json.Unmarshal([]byte(strings.TrimSuffix(line, "\n")), &snapshot); err != nil {
			s.errf("invalid helper status line %q: %v", line, err)
			continue
		}
		select {
		case s.out <- snapshot:
		default:
			s.errf("helper status sink full, dropping %+v", snapshot)
		}
	}
	return len(p), nil
}

func (s *statusSink) next(timeout time.Duration) (Snapshot, bool) {
	select {
	case snapshot := <-s.out:
		return snapshot, true
	case <-time.After(timeout):
		return Snapshot{}, false
	}
}

type helperRun struct {
	sink    *statusSink
	cancel  context.CancelFunc
	stopped chan struct{}
	err     error
}

func startHelper(t *testing.T, opts Options) *helperRun {
	t.Helper()
	run := &helperRun{
		sink:    newStatusSink(t.Errorf),
		stopped: make(chan struct{}),
	}
	emitter := NewEmitter(run.sink)
	ctx, cancel := context.WithCancel(context.Background())
	run.cancel = cancel
	go func() {
		run.err = runTailnet(ctx, opts, emitter, func(format string, a ...any) {
			t.Logf(format, a...)
		})
		close(run.stopped)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-run.stopped:
		case <-time.After(90 * time.Second):
			t.Errorf("the helper did not stop after cancellation")
		}
	})
	return run
}

func (h *helperRun) waitForSnapshot(t *testing.T, want func(Snapshot) bool, what string) Snapshot {
	t.Helper()
	deadline := time.Now().Add(90 * time.Second)
	for time.Now().Before(deadline) {
		if snapshot, ok := h.sink.next(2 * time.Second); ok && want(snapshot) {
			return snapshot
		}
	}
	t.Fatalf("the helper never reported %s", what)
	return Snapshot{}
}

func (h *helperRun) waitRunning(t *testing.T) Snapshot {
	t.Helper()
	return h.waitForSnapshot(t, func(snapshot Snapshot) bool {
		return snapshot.State == StateRunning && snapshot.IPv4 != ""
	}, "running with an IPv4 address")
}

func (h *helperRun) stop(t *testing.T) {
	t.Helper()
	h.cancel()
	select {
	case <-h.stopped:
	case <-time.After(90 * time.Second):
		t.Fatal("runTailnet did not return after cancellation")
	}
	if h.err != nil {
		t.Fatalf("runTailnet: %v", h.err)
	}
	h.waitForSnapshot(t, func(snapshot Snapshot) bool {
		return snapshot.State == StateStopped
	}, "stopped")
}

func startTestControl(t *testing.T) string {
	t.Helper()

	derp := derpserver.New(key.NewNode(), logger.Discard)
	t.Cleanup(func() { derp.Close() })
	relay := httptest.NewTLSServer(derpserver.Handler(derp))
	t.Cleanup(relay.Close)

	control := &testcontrol.Server{
		Logf:             logger.Discard,
		AllNodesSameUser: true,
		DERPMap: &tailcfg.DERPMap{
			Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{
				1: {
					RegionID:   1,
					RegionCode: "test",
					Nodes: []*tailcfg.DERPNode{{
						Name:     "local",
						RegionID: 1,
						HostName: "127.0.0.1",
						IPv4:     "127.0.0.1",
						IPv6:     "none",
						DERPPort: relay.Listener.Addr().(*net.TCPAddr).Port,
						STUNPort: -1,
						// The relay uses httptest's self-signed certificate.
						InsecureForTests: true,
					}},
				},
			},
		},
	}
	control.HTTPTestServer = httptest.NewServer(control)
	t.Cleanup(control.HTTPTestServer.Close)
	return control.HTTPTestServer.URL
}

func startPeer(t *testing.T, controlURL string) *tsnet.Server {
	t.Helper()
	peer := &tsnet.Server{
		Dir:        filepath.Join(t.TempDir(), "peer-state"),
		Hostname:   "cr-helper-peer",
		ControlURL: controlURL,
		Logf:       logger.Discard,
		UserLogf:   logger.Discard,
	}
	t.Cleanup(func() { peer.Close() })

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	if _, err := peer.Up(ctx); err != nil {
		t.Fatalf("bringing up the peer tailnet node: %v", err)
	}
	return peer
}

func dialPeer(t *testing.T, peer *tsnet.Server, addr string) net.Conn {
	t.Helper()
	deadline := time.Now().Add(60 * time.Second)
	var lastErr error
	for time.Now().Before(deadline) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		conn, err := peer.Dial(ctx, "tcp", addr)
		cancel()
		if err == nil {
			t.Cleanup(func() { conn.Close() })
			return conn
		}
		lastErr = err
		time.Sleep(500 * time.Millisecond)
	}
	t.Fatalf("dialing %s through the helper: %v", addr, lastErr)
	return nil
}

// TestHelperForwardsTailnetTraffic drives a real tsnet node against an
// in-process control server and DERP relay, then proves that a peer on the
// tailnet reaches the business listener through the helper: two request/
// response turns on one forwarded TCP connection, plus a normal HTTP client
// request. It also checks that a restarted helper with the same state directory
// reuses the node identity (same 100.64/10 address).
func TestHelperForwardsTailnetTraffic(t *testing.T) {
	controlURL := startTestControl(t)

	businessLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("business listener: %v", err)
	}
	business := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "reply-%s", r.URL.Query().Get("turn"))
	})}
	go func() { _ = business.Serve(businessLn) }()
	t.Cleanup(func() { business.Close() })

	stateDir := filepath.Join(t.TempDir(), "helper-state")
	if err := PrepareStateDir(stateDir); err != nil {
		t.Fatalf("preparing the state dir: %v", err)
	}
	opts := Options{
		StateDir: stateDir,
		Hostname: "cr-helper-node",
		Target:   businessLn.Addr().String(),
		Port:     testHelperPort,
	}

	original := newTailnetServer
	t.Cleanup(func() { newTailnetServer = original })
	newTailnetServer = func(o Options, logf func(format string, a ...any)) *tsnet.Server {
		srv := original(o, logf)
		srv.ControlURL = controlURL
		srv.Logf = logger.Discard
		srv.UserLogf = logger.Discard
		return srv
	}

	first := startHelper(t, opts)
	firstRunning := first.waitRunning(t)
	if _, err := netip.ParseAddr(firstRunning.IPv4); err != nil {
		t.Fatalf("published IPv4 %q does not parse: %v", firstRunning.IPv4, err)
	}
	if !tailscaleCGNAT.Contains(netip.MustParseAddr(firstRunning.IPv4)) {
		t.Fatalf("published IPv4 %q is outside 100.64.0.0/10", firstRunning.IPv4)
	}

	peer := startPeer(t, controlURL)
	addr := net.JoinHostPort(firstRunning.IPv4, strconv.Itoa(testHelperPort))

	conn := dialPeer(t, peer, addr)
	_ = conn.SetDeadline(time.Now().Add(60 * time.Second))
	reader := bufio.NewReader(conn)
	for turn := 1; turn <= 2; turn++ {
		req, err := http.NewRequest(http.MethodGet, "http://"+addr+"/turn?turn="+strconv.Itoa(turn), nil)
		if err != nil {
			t.Fatalf("building request %d: %v", turn, err)
		}
		if err := req.Write(conn); err != nil {
			t.Fatalf("writing request %d: %v", turn, err)
		}
		res, err := http.ReadResponse(reader, req)
		if err != nil {
			t.Fatalf("reading response %d: %v", turn, err)
		}
		body, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err != nil {
			t.Fatalf("reading response body %d: %v", turn, err)
		}
		if res.StatusCode != http.StatusOK {
			t.Fatalf("response %d status = %d", turn, res.StatusCode)
		}
		if got, want := string(body), fmt.Sprintf("reply-%d", turn); got != want {
			t.Fatalf("response %d body = %q, want %q", turn, got, want)
		}
	}

	res, err := peer.HTTPClient().Get("http://" + addr + "/turn?turn=3")
	if err != nil {
		t.Fatalf("HTTP client through the helper: %v", err)
	}
	body, err := io.ReadAll(res.Body)
	res.Body.Close()
	if err != nil {
		t.Fatalf("reading HTTP client body: %v", err)
	}
	if got, want := string(body), "reply-3"; got != want {
		t.Fatalf("HTTP client body = %q, want %q", got, want)
	}

	first.stop(t)

	second := startHelper(t, opts)
	secondRunning := second.waitRunning(t)
	if secondRunning.IPv4 != firstRunning.IPv4 {
		t.Fatalf("restarted helper published %q, want the reused identity %q", secondRunning.IPv4, firstRunning.IPv4)
	}
	second.stop(t)
}
