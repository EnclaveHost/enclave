// The Shield broker of a LOCAL-RUN guest (`enclave run --shield`). Same job as ../shieldbroker: the app may not open
// AF_VSOCK (app-seccomp.h), so this root process is the only path from the engine's Unix socket to the untrusted
// worker on the host. Differences from the production broker, and why it is a separate binary:
//
//   - one route, not two, and its vsock port comes from the measured image (/rt/shield-local), never from the host:
//     a developer's machine may also run production workers on 9501/9502, and a local guest must not reach them;
//   - it exists only in an image built with ISOLATION_LOCAL_RUN=1, which has its own launch measurement.
//
// The worker is untrusted either way: it sees one-time-padded data and every reply is verified in the engine.
package main

import (
	"context"
	"fmt"
	"net"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"enclave.host/isolation/m2/shieldbridge"
	"enclave.host/isolation/m2/vsock"
)

func main() {
	raw, err := os.ReadFile("/rt/shield-local")
	if err != nil {
		fmt.Fprintln(os.Stderr, "Shield local broker: no /rt/shield-local in this image")
		os.Exit(1)
	}
	f := strings.Fields(string(raw))
	p, err := strconv.ParseUint(firstOr(f, ""), 10, 32)
	if err != nil || p < 1024 || p == 9501 || p == 9502 {
		fmt.Fprintln(os.Stderr, "Shield local broker: the image names no usable worker port")
		os.Exit(1)
	}
	port := uint32(p)
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()
	if err := os.MkdirAll("/run/enclave-shield", 0755); err != nil {
		os.Exit(1)
	}
	b := shieldbridge.Bridge{Path: "/run/enclave-shield/gpu0", UID: 1000, KeepIdleConnections: true,
		Dial: func(ctx context.Context) (net.Conn, error) {
			ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			defer cancel()
			return vsock.DialContext(ctx, vsock.CIDHost, port)
		}}
	ready, result := make(chan error, 1), make(chan error, 1)
	go func() { result <- b.Serve(ctx, ready) }()
	if err := <-ready; err != nil {
		fmt.Fprintln(os.Stderr, "Shield local broker startup refused")
		os.Exit(1)
	}
	fmt.Println("Shield private worker route ready (local run)")
	select {
	case <-ctx.Done():
	case <-result:
		cancel()
		os.Exit(1)
	}
}

func firstOr(f []string, d string) string {
	if len(f) > 0 {
		return f[0]
	}
	return d
}
