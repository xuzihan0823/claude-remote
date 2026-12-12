package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
)

type fakeStatusClient struct {
	status *ipnstate.Status
	err    error
	calls  chan context.Context
}

func (f *fakeStatusClient) StatusWithoutPeers(ctx context.Context) (*ipnstate.Status, error) {
	if f.calls != nil {
		select {
		case f.calls <- ctx:
		default:
		}
	}
	if f.err != nil {
		return nil, f.err
	}
	if f.status == nil {
		return &ipnstate.Status{}, nil
	}
	return f.status, nil
}

func TestApplyNotifyHandlesAuthURLOnlyNotification(t *testing.T) {
	var out bytes.Buffer
	emitter := NewEmitter(&out)
	tr := newTracker()
	r := &runner{
		emitter: emitter,
		tr:      tr,
		logf:    func(string, ...any) {},
		status:  &fakeStatusClient{},
	}
	ctx := context.Background()

	r.applyNotify(ctx, ipn.Notify{State: statePtr(ipn.NeedsLogin)})
	if err := tr.publish(emitter); err != nil {
		t.Fatalf("publish: %v", err)
	}
	// ipnlocal sends this as a bare notification with no State field.
	r.applyNotify(ctx, ipn.Notify{BrowseToURL: urlPtr("https://login.tailscale.com/a/0123456789abcdef")})
	if err := tr.publish(emitter); err != nil {
		t.Fatalf("publish: %v", err)
	}

	got := strings.Split(strings.TrimSuffix(out.String(), "\n"), "\n")
	want := []string{
		`{"state":"needs-login"}`,
		`{"state":"needs-login","authURL":"https://login.tailscale.com/a/0123456789abcdef"}`,
	}
	if len(got) != len(want) {
		t.Fatalf("status lines = %q", out.String())
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("line %d = %q, want %q", i, got[i], want[i])
		}
	}
}

func TestTrackerDropsAuthURLAndIPv4OnTransitions(t *testing.T) {
	tr := newTracker()
	tr.setState(ipn.NeedsLogin)
	if !tr.setAuthURL("https://login.tailscale.com/a/abc") {
		t.Fatal("auth URL was not accepted while the node needs login")
	}

	tr.setState(ipn.Running)
	if tr.needsAuthURL() {
		t.Fatal("auth URL still requested after the node started running")
	}
	if tr.setAuthURL("https://login.tailscale.com/a/def") {
		t.Fatal("auth URL accepted while the node is running")
	}
	tr.setIPv4("100.64.0.7")
	tr.setListening(true)

	var out bytes.Buffer
	emitter := NewEmitter(&out)
	if err := tr.publish(emitter); err != nil {
		t.Fatalf("publish: %v", err)
	}
	if got, want := out.String(), "{\"state\":\"running\",\"ipv4\":\"100.64.0.7\"}\n"; got != want {
		t.Fatalf("running snapshot = %q, want %q", got, want)
	}

	out.Reset()
	tr.setState(ipn.NeedsLogin)
	tr.setListening(false)
	if err := tr.publish(emitter); err != nil {
		t.Fatalf("publish: %v", err)
	}
	if got, want := out.String(), "{\"state\":\"needs-login\"}\n"; got != want {
		t.Fatalf("needs-login snapshot = %q, want %q", got, want)
	}
}

func statePtr(state ipn.State) *ipn.State { return &state }

func urlPtr(url string) *string { return &url }

func TestReadStatusAppliesTimeout(t *testing.T) {
	client := &fakeStatusClient{
		status: &ipnstate.Status{AuthURL: "https://login.tailscale.com/a/abc"},
		calls:  make(chan context.Context, 1),
	}
	status, err := readStatus(context.Background(), client)
	if err != nil {
		t.Fatalf("readStatus: %v", err)
	}
	if status.AuthURL != "https://login.tailscale.com/a/abc" {
		t.Fatalf("AuthURL = %q", status.AuthURL)
	}
	select {
	case ctx := <-client.calls:
		deadline, ok := ctx.Deadline()
		if !ok {
			t.Fatal("status query had no deadline")
		}
		if remaining := time.Until(deadline); remaining > statusQueryTimeout {
			t.Fatalf("status query deadline is %v away, want at most %v", remaining, statusQueryTimeout)
		}
	default:
		t.Fatal("status client was not called")
	}
}

func TestReadStatusPropagatesErrors(t *testing.T) {
	client := &fakeStatusClient{err: errors.New("local api unavailable")}
	if _, err := readStatus(context.Background(), client); err == nil {
		t.Fatal("readStatus swallowed the client error")
	}
}

func TestClearUnsafeTailscaleEnv(t *testing.T) {
	t.Setenv("TS_AUTHKEY", "tskey-auth-test")
	t.Setenv("TS_CONTROL_URL", "https://control.example")
	t.Setenv("TS_USERSPACE", "1")

	clearUnsafeTailscaleEnv()

	for _, key := range []string{"TS_AUTHKEY", "TS_CONTROL_URL"} {
		if value, ok := os.LookupEnv(key); ok {
			t.Fatalf("%s = %q after clearing, want it unset", key, value)
		}
	}
	if value := os.Getenv("TS_USERSPACE"); value != "1" {
		t.Fatalf("unrelated env var changed to %q", value)
	}
}

func TestRunReportsUnavailableForInvalidArguments(t *testing.T) {
	var stdout, stderr bytes.Buffer
	code := run([]string{"--hostname", "cr-helper"}, strings.NewReader(""), &stdout, &stderr)

	if code != 2 {
		t.Fatalf("exit code = %d, want 2", code)
	}
	if got, want := stdout.String(), "{\"state\":\"unavailable\"}\n"; got != want {
		t.Fatalf("stdout = %q, want %q", got, want)
	}
	if !strings.Contains(stderr.String(), "--state-dir is required") {
		t.Fatalf("stderr = %q, want the argument diagnostic", stderr.String())
	}
}

func TestRunReportsUnavailableForUnsafeStateDir(t *testing.T) {
	statePath := filepath.Join(t.TempDir(), "state-file")
	if err := os.WriteFile(statePath, []byte("not a directory"), 0o600); err != nil {
		t.Fatalf("write file: %v", err)
	}

	var stdout, stderr bytes.Buffer
	code := run([]string{
		"--state-dir", statePath,
		"--hostname", "cr-helper",
		"--target", "127.0.0.1:27890",
		"--port", "41641",
	}, strings.NewReader(""), &stdout, &stderr)

	if code != 2 {
		t.Fatalf("exit code = %d, want 2", code)
	}
	if got, want := stdout.String(), "{\"state\":\"unavailable\"}\n"; got != want {
		t.Fatalf("stdout = %q, want %q", got, want)
	}
	if !strings.Contains(stderr.String(), "not a directory") {
		t.Fatalf("stderr = %q, want the state dir diagnostic", stderr.String())
	}
}
