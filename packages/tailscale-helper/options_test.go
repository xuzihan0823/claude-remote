package main

import (
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseOptionsAcceptsLaunchContract(t *testing.T) {
	stateDir := t.TempDir()
	opts, err := ParseOptions([]string{
		"--state-dir", stateDir + string(filepath.Separator),
		"--hostname", "cr-helper",
		"--target", "127.0.0.1:27890",
		"--port", "41641",
	})
	if err != nil {
		t.Fatalf("ParseOptions: %v", err)
	}
	if opts.StateDir != stateDir {
		t.Fatalf("StateDir = %q, want %q", opts.StateDir, stateDir)
	}
	if opts.Hostname != "cr-helper" {
		t.Fatalf("Hostname = %q", opts.Hostname)
	}
	if opts.Target != "127.0.0.1:27890" {
		t.Fatalf("Target = %q", opts.Target)
	}
	if opts.Port != 41641 {
		t.Fatalf("Port = %d", opts.Port)
	}
}

func TestParseOptionsAcceptsIPv6LoopbackTarget(t *testing.T) {
	opts, err := ParseOptions([]string{
		"--state-dir", t.TempDir(),
		"--hostname", "cr-helper",
		"--target", "[::1]:27890",
		"--port", "1",
	})
	if err != nil {
		t.Fatalf("ParseOptions: %v", err)
	}
	if opts.Target != "[::1]:27890" {
		t.Fatalf("Target = %q", opts.Target)
	}
}

func TestParseOptionsRejectsInvalidInput(t *testing.T) {
	stateDir := t.TempDir()
	cases := []struct {
		name string
		args []string
	}{
		{"no arguments", nil},
		{"missing state dir", []string{"--hostname", "cr-helper", "--target", "127.0.0.1:27890", "--port", "41641"}},
		{"relative state dir", []string{"--state-dir", "relative/state", "--hostname", "cr-helper", "--target", "127.0.0.1:27890", "--port", "41641"}},
		{"root state dir", []string{"--state-dir", string(filepath.Separator), "--hostname", "cr-helper", "--target", "127.0.0.1:27890", "--port", "41641"}},
		{"missing hostname", []string{"--state-dir", stateDir, "--target", "127.0.0.1:27890", "--port", "41641"}},
		{"uppercase hostname", []string{"--state-dir", stateDir, "--hostname", "CR-Helper", "--target", "127.0.0.1:27890", "--port", "41641"}},
		{"hostname with dot", []string{"--state-dir", stateDir, "--hostname", "cr.helper", "--target", "127.0.0.1:27890", "--port", "41641"}},
		{"hostname with underscore", []string{"--state-dir", stateDir, "--hostname", "cr_helper", "--target", "127.0.0.1:27890", "--port", "41641"}},
		{"hostname too long", []string{"--state-dir", stateDir, "--hostname", strings.Repeat("a", 64), "--target", "127.0.0.1:27890", "--port", "41641"}},
		{"missing target", []string{"--state-dir", stateDir, "--hostname", "cr-helper", "--port", "41641"}},
		{"named target", []string{"--state-dir", stateDir, "--hostname", "cr-helper", "--target", "localhost:27890", "--port", "41641"}},
		{"wildcard target", []string{"--state-dir", stateDir, "--hostname", "cr-helper", "--target", "0.0.0.0:27890", "--port", "41641"}},
		{"target without port", []string{"--state-dir", stateDir, "--hostname", "cr-helper", "--target", "127.0.0.1", "--port", "41641"}},
		{"zero port", []string{"--state-dir", stateDir, "--hostname", "cr-helper", "--target", "127.0.0.1:27890", "--port", "0"}},
		{"port too large", []string{"--state-dir", stateDir, "--hostname", "cr-helper", "--target", "127.0.0.1:27890", "--port", "70000"}},
		{"unexpected argument", []string{"--state-dir", stateDir, "--hostname", "cr-helper", "--target", "127.0.0.1:27890", "--port", "41641", "extra"}},
		{"unknown flag", []string{"--state-dir", stateDir, "--hostname", "cr-helper", "--target", "127.0.0.1:27890", "--port", "41641", "--funnel"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := ParseOptions(tc.args); err == nil {
				t.Fatalf("ParseOptions(%v) succeeded, want an error", tc.args)
			}
		})
	}
}

func TestValidateTargetFollowsLocalInterfaces(t *testing.T) {
	original := localInterfaceAddrs
	t.Cleanup(func() { localInterfaceAddrs = original })

	localInterfaceAddrs = func() ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("203.0.113.7")}, nil
	}
	if err := validateTarget("203.0.113.7:27890"); err != nil {
		t.Fatalf("local interface target rejected: %v", err)
	}
	if err := validateTarget("8.8.8.8:53"); err == nil {
		t.Fatal("public target accepted, want rejection")
	}
	if err := validateTarget("203.0.113.9:27890"); err == nil {
		t.Fatal("foreign address accepted, want rejection")
	}

	localInterfaceAddrs = func() ([]netip.Addr, error) { return nil, nil }
	if err := validateTarget("127.0.0.1:27890"); err != nil {
		t.Fatalf("loopback target rejected: %v", err)
	}
	if err := validateTarget("[::1]:27890"); err != nil {
		t.Fatalf("IPv6 loopback target rejected: %v", err)
	}
}

func TestPrepareStateDirCreatesPrivateDirectory(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "nested", "state")
	if err := PrepareStateDir(dir); err != nil {
		t.Fatalf("PrepareStateDir: %v", err)
	}
	info, err := os.Stat(dir)
	if err != nil {
		t.Fatalf("stat state dir: %v", err)
	}
	if !info.IsDir() {
		t.Fatalf("state dir is not a directory")
	}
	if perm := info.Mode().Perm(); perm != 0o700 {
		t.Fatalf("state dir mode = %#o, want 0700", perm)
	}
}

func TestPrepareStateDirTightensExistingDirectory(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	if err := PrepareStateDir(dir); err != nil {
		t.Fatalf("PrepareStateDir: %v", err)
	}
	info, err := os.Stat(dir)
	if err != nil {
		t.Fatalf("stat state dir: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o700 {
		t.Fatalf("state dir mode = %#o, want 0700", perm)
	}
}

func TestPrepareStateDirRejectsUnsafePaths(t *testing.T) {
	base := t.TempDir()

	filePath := filepath.Join(base, "state-file")
	if err := os.WriteFile(filePath, []byte("not a directory"), 0o600); err != nil {
		t.Fatalf("write file: %v", err)
	}

	symlinkDir := filepath.Join(base, "real")
	if err := os.Mkdir(symlinkDir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	symlinkPath := filepath.Join(base, "state-link")
	if err := os.Symlink(symlinkDir, symlinkPath); err != nil {
		t.Fatalf("symlink: %v", err)
	}

	cases := map[string]string{
		"relative path":   "relative/state",
		"filesystem root": string(filepath.Separator),
		"regular file":    filePath,
		"symlink":         symlinkPath,
	}
	for name, path := range cases {
		t.Run(name, func(t *testing.T) {
			if err := PrepareStateDir(path); err == nil {
				t.Fatalf("PrepareStateDir(%q) succeeded, want an error", path)
			}
		})
	}
}
