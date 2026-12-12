package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
)

// localInterfaceAddrs lists the unicast addresses bound to local interfaces.
// It is a variable so tests can simulate additional local bind addresses.
var localInterfaceAddrs = func() ([]netip.Addr, error) {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	var addrs []netip.Addr
	for _, iface := range ifaces {
		ifaceAddrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range ifaceAddrs {
			ipNet, ok := addr.(*net.IPNet)
			if !ok {
				continue
			}
			parsed, ok := netip.AddrFromSlice(ipNet.IP)
			if !ok {
				continue
			}
			addrs = append(addrs, parsed.Unmap())
		}
	}
	return addrs, nil
}

// Options is the fixed launch contract the supervising daemon hands to the
// helper: an app-scoped state directory, a node hostname, one business
// listener address, and the tailnet port to forward.
type Options struct {
	StateDir string
	Hostname string
	Target   string
	Port     uint16
}

func ParseOptions(args []string) (Options, error) {
	fs := flag.NewFlagSet("cr-tailscale-helper", flag.ContinueOnError)
	fs.SetOutput(io.Discard)

	stateDir := fs.String("state-dir", "", "absolute path of the private tailnet node state directory")
	hostname := fs.String("hostname", "", "hostname of the app-scoped tailnet node")
	target := fs.String("target", "", "business listener to forward to, as IP:port")
	port := fs.Int("port", 0, "tailnet TCP port to forward from")

	if err := fs.Parse(args); err != nil {
		return Options{}, fmt.Errorf("parsing flags: %w", err)
	}
	if fs.NArg() != 0 {
		return Options{}, fmt.Errorf("unexpected arguments: %s", strings.Join(fs.Args(), " "))
	}

	opts := Options{
		Hostname: *hostname,
		Target:   *target,
	}

	if *stateDir == "" {
		return Options{}, errors.New("--state-dir is required")
	}
	if !filepath.IsAbs(*stateDir) {
		return Options{}, fmt.Errorf("--state-dir must be an absolute path, got %q", *stateDir)
	}
	opts.StateDir = filepath.Clean(*stateDir)
	if opts.StateDir == string(filepath.Separator) {
		return Options{}, errors.New("--state-dir must not be the filesystem root")
	}

	if *port <= 0 || *port > 65535 {
		return Options{}, fmt.Errorf("--port must be between 1 and 65535, got %d", *port)
	}
	opts.Port = uint16(*port)

	if err := validateHostname(opts.Hostname); err != nil {
		return Options{}, err
	}
	if err := validateTarget(opts.Target); err != nil {
		return Options{}, err
	}
	return opts, nil
}

func validateHostname(hostname string) error {
	if hostname == "" {
		return errors.New("--hostname is required")
	}
	if len(hostname) > 63 {
		return fmt.Errorf("--hostname must be at most 63 characters, got %d", len(hostname))
	}
	if hostname != strings.ToLower(hostname) {
		return fmt.Errorf("--hostname must be lowercase, got %q", hostname)
	}
	if strings.HasPrefix(hostname, "-") || strings.HasSuffix(hostname, "-") {
		return fmt.Errorf("--hostname must not start or end with '-', got %q", hostname)
	}
	for _, r := range hostname {
		switch {
		case r >= 'a' && r <= 'z':
		case r >= '0' && r <= '9':
		case r == '-':
		default:
			return fmt.Errorf("--hostname must contain only lowercase letters, digits and '-', got %q", hostname)
		}
	}
	return nil
}

// validateTarget accepts only the fixed business listener the supervisor
// passed: a literal loopback address or a literal address bound to a local
// interface. Names, wildcards and public addresses are refused so the helper
// can never be used to forward tailnet traffic to an arbitrary destination.
func validateTarget(target string) error {
	if target == "" {
		return errors.New("--target is required")
	}
	addrPort, err := netip.ParseAddrPort(target)
	if err != nil {
		return fmt.Errorf("--target must be a literal IP address and port, got %q", target)
	}
	addr := addrPort.Addr().Unmap()
	if addr.IsUnspecified() || addr.IsMulticast() {
		return fmt.Errorf("--target must be a specific unicast address, got %q", target)
	}
	if addr.IsLoopback() {
		return nil
	}
	addrs, err := localInterfaceAddrs()
	if err != nil {
		return fmt.Errorf("--target: listing local interface addresses: %w", err)
	}
	want := addr.WithZone("")
	for _, candidate := range addrs {
		if candidate.Unmap().WithZone("") == want {
			return nil
		}
	}
	return fmt.Errorf("--target %q is neither loopback nor a local interface address", target)
}

// PrepareStateDir creates the state directory when needed and makes sure it is
// a private directory, so the node key and tailnet state stay readable only by
// the current user. Symlinks, files and the filesystem root are refused.
func PrepareStateDir(dir string) error {
	if !filepath.IsAbs(dir) {
		return fmt.Errorf("state dir must be an absolute path, got %q", dir)
	}
	if dir == string(filepath.Separator) {
		return errors.New("state dir must not be the filesystem root")
	}

	info, err := os.Lstat(dir)
	switch {
	case errors.Is(err, os.ErrNotExist):
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return fmt.Errorf("creating state dir: %w", err)
		}
	case err != nil:
		return fmt.Errorf("inspecting state dir: %w", err)
	default:
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("state dir %q must not be a symlink", dir)
		}
		if !info.IsDir() {
			return fmt.Errorf("state dir %q is not a directory", dir)
		}
	}

	if err := os.Chmod(dir, 0o700); err != nil {
		return fmt.Errorf("restricting state dir permissions: %w", err)
	}
	info, err = os.Stat(dir)
	if err != nil {
		return fmt.Errorf("inspecting state dir: %w", err)
	}
	if perm := info.Mode().Perm(); perm&0o077 != 0 {
		return fmt.Errorf("state dir %q must be private to the current user, mode is %#o", dir, perm)
	}
	return nil
}
