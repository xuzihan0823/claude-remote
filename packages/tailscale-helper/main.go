package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
)

func main() {
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}

func run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	logf := func(format string, a ...any) {
		fmt.Fprintln(stderr, Sanitize(fmt.Sprintf(format, a...)))
	}
	emitter := NewEmitter(stdout)

	opts, err := ParseOptions(args)
	if err != nil {
		logf("cr-tailscale-helper: %v", err)
		_ = emitter.Emit(Snapshot{State: StateUnavailable})
		return 2
	}
	if err := PrepareStateDir(opts.StateDir); err != nil {
		logf("cr-tailscale-helper: %v", err)
		_ = emitter.Emit(Snapshot{State: StateUnavailable})
		return 2
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	go func() {
		_, _ = io.Copy(io.Discard, stdin)
		cancel()
	}()

	if err := runTailnet(ctx, opts, emitter, logf); err != nil {
		logf("cr-tailscale-helper: %v", err)
		return 1
	}
	return 0
}
