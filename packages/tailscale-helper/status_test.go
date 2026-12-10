package main

import (
	"bytes"
	"net/netip"
	"strings"
	"testing"

	"tailscale.com/ipn"
)

func TestSnapshotForStates(t *testing.T) {
	cases := []struct {
		name        string
		state       ipn.State
		authURL     string
		ipv4        string
		listenReady bool
		want        Snapshot
	}{
		{
			name:  "no state is starting",
			state: ipn.NoState,
			want:  Snapshot{State: StateStarting},
		},
		{
			name:  "starting is starting",
			state: ipn.Starting,
			want:  Snapshot{State: StateStarting},
		},
		{
			name:    "needs login carries the official auth url",
			state:   ipn.NeedsLogin,
			authURL: "https://login.tailscale.com/a/0123456789abcdef",
			want: Snapshot{
				State:   StateNeedsLogin,
				AuthURL: "https://login.tailscale.com/a/0123456789abcdef",
			},
		},
		{
			name:    "needs login drops foreign auth urls",
			state:   ipn.NeedsLogin,
			authURL: "https://login.tailscale.com.example.com/a/0123456789abcdef",
			want:    Snapshot{State: StateNeedsLogin},
		},
		{
			name:    "needs approval maps to needs-approval",
			state:   ipn.NeedsMachineAuth,
			authURL: "https://login.tailscale.com/admin/machines",
			want: Snapshot{
				State:   StateNeedsApproval,
				AuthURL: "https://login.tailscale.com/admin/machines",
			},
		},
		{
			name:        "running publishes ipv4 once the listener is ready",
			state:       ipn.Running,
			ipv4:        "100.101.102.103",
			listenReady: true,
			want:        Snapshot{State: StateRunning, IPv4: "100.101.102.103"},
		},
		{
			name:  "running without a listener publishes no ipv4",
			state: ipn.Running,
			ipv4:  "100.101.102.103",
			want:  Snapshot{State: StateRunning},
		},
		{
			name:        "running rejects non tailnet ipv4",
			state:       ipn.Running,
			ipv4:        "127.0.0.1",
			listenReady: true,
			want:        Snapshot{State: StateRunning},
		},
		{
			name:  "stopped maps to stopped",
			state: ipn.Stopped,
			want:  Snapshot{State: StateStopped},
		},
		{
			name:  "state owned by someone else is unavailable",
			state: ipn.InUseOtherUser,
			want:  Snapshot{State: StateUnavailable},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := snapshotFor(tc.state, tc.authURL, tc.ipv4, tc.listenReady); got != tc.want {
				t.Fatalf("snapshotFor = %+v, want %+v", got, tc.want)
			}
		})
	}
}

func TestOfficialAuthURL(t *testing.T) {
	cases := map[string]string{
		"https://login.tailscale.com/a/abc":              "https://login.tailscale.com/a/abc",
		"https://login.tailscale.com/admin/machines":     "https://login.tailscale.com/admin/machines",
		"http://login.tailscale.com/a/abc":               "",
		"https://evil.example/a/abc":                     "",
		"https://login.tailscale.com.evil.example/a/abc": "",
		"https://user@login.tailscale.com/a/abc":         "",
		"https://login.tailscale.com:8443/a/abc":         "",
		"https://login.tailscale.com/":                   "",
		"https://login.tailscale.com":                    "",
		"https://LOGIN.tailscale.com/a/abc":              "",
		"":                                               "",
		"not a url":                                      "",
		"https://login.tailscale.com/a/abc#fragment":     "",
	}
	for raw, want := range cases {
		if got := officialAuthURL(raw); got != want {
			t.Errorf("officialAuthURL(%q) = %q, want %q", raw, got, want)
		}
	}
}

func TestTailnetIPv4RequiresCGNAT(t *testing.T) {
	cases := map[string]string{
		"100.64.0.1":        "100.64.0.1",
		"100.64.1.2":        "100.64.1.2",
		"100.127.255.254":   "100.127.255.254",
		"100.63.255.255":    "",
		"100.128.0.1":       "",
		"192.0.2.1":         "",
		"127.0.0.1":         "",
		"fd7a:115c:a1e0::1": "",
		"not-an-ip":         "",
		"":                  "",
	}
	for raw, want := range cases {
		if got := tailnetIPv4(raw); got != want {
			t.Errorf("tailnetIPv4(%q) = %q, want %q", raw, got, want)
		}
	}
}

func TestFirstTailnetIPv4(t *testing.T) {
	addrs := []netip.Addr{
		netip.MustParseAddr("fd7a:115c:a1e0::1"),
		netip.MustParseAddr("100.64.1.2"),
	}
	if got := firstTailnetIPv4(addrs); got != "100.64.1.2" {
		t.Fatalf("firstTailnetIPv4 = %q, want 100.64.1.2", got)
	}
	if got := firstTailnetIPv4(nil); got != "" {
		t.Fatalf("firstTailnetIPv4(nil) = %q, want empty", got)
	}
	if got := firstTailnetIPv4([]netip.Addr{netip.MustParseAddr("127.0.0.1")}); got != "" {
		t.Fatalf("firstTailnetIPv4(loopback) = %q, want empty", got)
	}
}

func TestEmitterWritesChangesOnly(t *testing.T) {
	var out bytes.Buffer
	emitter := NewEmitter(&out)

	emit := func(snapshot Snapshot) {
		t.Helper()
		if err := emitter.Emit(snapshot); err != nil {
			t.Fatalf("Emit: %v", err)
		}
	}
	emit(Snapshot{State: StateStarting})
	emit(Snapshot{State: StateStarting})
	emit(Snapshot{State: StateNeedsLogin, AuthURL: "https://login.tailscale.com/a/abc"})
	emit(Snapshot{State: StateRunning, IPv4: "100.64.1.2"})
	emit(Snapshot{State: StateRunning, IPv4: "100.64.1.2"})
	emit(Snapshot{State: StateStopped})

	want := []string{
		`{"state":"starting"}`,
		`{"state":"needs-login","authURL":"https://login.tailscale.com/a/abc"}`,
		`{"state":"running","ipv4":"100.64.1.2"}`,
		`{"state":"stopped"}`,
	}
	got := strings.Split(strings.TrimSuffix(out.String(), "\n"), "\n")
	if len(got) != len(want) {
		t.Fatalf("emitted %d lines, want %d: %q", len(got), len(want), out.String())
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("line %d = %q, want %q", i, got[i], want[i])
		}
	}
}

func TestEmitterRejectsUnknownState(t *testing.T) {
	var out bytes.Buffer
	if err := NewEmitter(&out).Emit(Snapshot{State: "connected"}); err == nil {
		t.Fatal("Emit accepted an unknown state")
	}
	if out.Len() != 0 {
		t.Fatalf("Emit wrote %q for an unknown state", out.String())
	}
}

func TestSanitizeHidesIdentityAndURLs(t *testing.T) {
	cases := map[string]string{
		"open https://login.tailscale.com/a/0123456789abcdef":          "open <redacted-url>",
		"auth key tskey-auth-k1234567890123456789-abcdef1234567890abc": "auth key <redacted-key>",
		"signed in as person@example.com":                              "signed in as <redacted-account>",
		"two lines\ninjected\rlog":                                     "two lines injected log",
		"plain diagnostic text":                                        "plain diagnostic text",
	}
	for raw, want := range cases {
		if got := Sanitize(raw); got != want {
			t.Errorf("Sanitize(%q) = %q, want %q", raw, got, want)
		}
	}
}
