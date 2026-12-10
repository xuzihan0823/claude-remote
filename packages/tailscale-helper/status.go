package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/netip"
	"net/url"
	"sync"

	"tailscale.com/ipn"
)

// States reported on stdout. The supervisor maps them one to one onto the
// desktop UI, so no other value may be published.
const (
	StateStarting      = "starting"
	StateNeedsLogin    = "needs-login"
	StateNeedsApproval = "needs-approval"
	StateRunning       = "running"
	StateStopped       = "stopped"
	StateUnavailable   = "unavailable"
)

const officialAuthHost = "login.tailscale.com"

// tailscaleCGNAT is the IPv4 range Tailscale assigns to tailnet nodes.
var tailscaleCGNAT = netip.MustParsePrefix("100.64.0.0/10")

var validStates = map[string]bool{
	StateStarting:      true,
	StateNeedsLogin:    true,
	StateNeedsApproval: true,
	StateRunning:       true,
	StateStopped:       true,
	StateUnavailable:   true,
}

// Snapshot is one line of helper status on stdout. Fields are only ever set
// where the contract allows them: authURL only for the official interactive
// login flow, ipv4 only once the node is running and its tailnet listener is
// accepting connections.
type Snapshot struct {
	State   string `json:"state"`
	AuthURL string `json:"authURL,omitempty"`
	IPv4    string `json:"ipv4,omitempty"`
}

// snapshotFor maps the embedded tailnet backend state onto the helper contract.
func snapshotFor(state ipn.State, authURL, ipv4 string, listenReady bool) Snapshot {
	out := Snapshot{}
	switch state {
	case ipn.NeedsLogin:
		out.State = StateNeedsLogin
		out.AuthURL = officialAuthURL(authURL)
	case ipn.NeedsMachineAuth:
		out.State = StateNeedsApproval
		out.AuthURL = officialAuthURL(authURL)
	case ipn.Running:
		out.State = StateRunning
		if listenReady {
			out.IPv4 = tailnetIPv4(ipv4)
		}
	case ipn.Stopped:
		out.State = StateStopped
	case ipn.NoState, ipn.Starting:
		out.State = StateStarting
	default:
		out.State = StateUnavailable
	}
	return out
}

// officialAuthURL keeps only interactive authorization URLs served by the
// official Tailscale login host. Anything else is dropped rather than shown to
// the user or the supervisor.
func officialAuthURL(raw string) string {
	if raw == "" {
		return ""
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	if parsed.Scheme != "https" || parsed.Host != officialAuthHost {
		return ""
	}
	if parsed.User != nil || parsed.Fragment != "" {
		return ""
	}
	if parsed.Path == "" || parsed.Path == "/" {
		return ""
	}
	return parsed.String()
}

func tailnetIPv4(raw string) string {
	if raw == "" {
		return ""
	}
	addr, err := netip.ParseAddr(raw)
	if err != nil {
		return ""
	}
	addr = addr.Unmap()
	if !addr.Is4() || !tailscaleCGNAT.Contains(addr) {
		return ""
	}
	return addr.String()
}

func firstTailnetIPv4(addrs []netip.Addr) string {
	for _, addr := range addrs {
		if ipv4 := tailnetIPv4(addr.String()); ipv4 != "" {
			return ipv4
		}
	}
	return ""
}

// Emitter writes newline-delimited status snapshots and suppresses repeats, so
// stdout only carries real state changes.
type Emitter struct {
	mu   sync.Mutex
	w    io.Writer
	last string
}

func NewEmitter(w io.Writer) *Emitter {
	return &Emitter{w: w}
}

func (e *Emitter) Emit(snapshot Snapshot) error {
	if !validStates[snapshot.State] {
		return fmt.Errorf("refusing to publish unknown helper state %q", snapshot.State)
	}
	line, err := json.Marshal(snapshot)
	if err != nil {
		return fmt.Errorf("encoding helper status: %w", err)
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if string(line) == e.last {
		return nil
	}
	if _, err := e.w.Write(append(line, '\n')); err != nil {
		return fmt.Errorf("writing helper status: %w", err)
	}
	e.last = string(line)
	return nil
}
