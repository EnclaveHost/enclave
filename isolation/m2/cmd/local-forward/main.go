// local-forward: the HOST end of a local-run guest's routes (`enclave run --forward`). For each
// -route vsockPort=host:port it listens on that vsock port, accepts connections from ONE guest (-cid) and splices
// them to the TCP destination. It holds no key and reads nothing: a TLS route carries ciphertext end to end.
//
// Unlike guestd's egress server this one dials whatever it is told, loopback included: it exists so a developer's
// own guest can reach a tool on the developer's own machine and the few services its measured route list names. It
// is started per guest by `enclave run` and stopped with it; it is not for a host that serves other people's apps.
package main

import (
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"time"

	"enclave.host/isolation/m2/vsock"
)

type routes []string

func (r *routes) String() string     { return strings.Join(*r, ",") }
func (r *routes) Set(v string) error { *r = append(*r, v); return nil }

func main() {
	cid := flag.Uint("cid", 0, "the one peer (vsock CID) whose connections are accepted: the guest's, or the host's (2) on a "+
		"Linux Shield host, which relays its guests' routes (docs/design/linux-shield-local-run.md)")
	var rs routes
	flag.Var(&rs, "route", "vsockPort=host:port (repeatable)")
	flag.Parse()
	if *cid < 1 || *cid > 0xfffffffe || len(rs) == 0 {
		fmt.Fprintln(os.Stderr, "usage: local-forward -cid N -route vsockPort=host:port [-route ...]")
		os.Exit(2)
	}
	for _, r := range rs {
		at := strings.IndexByte(r, '=')
		if at < 1 {
			fmt.Fprintln(os.Stderr, "bad -route", r)
			os.Exit(2)
		}
		port, err := strconv.ParseUint(r[:at], 10, 32)
		if err != nil || port < 1024 || port == 9501 || port == 9502 {
			fmt.Fprintln(os.Stderr, "bad vsock port in", r)
			os.Exit(2)
		}
		target := r[at+1:]
		if _, _, err := net.SplitHostPort(target); err != nil {
			fmt.Fprintln(os.Stderr, "bad destination in", r)
			os.Exit(2)
		}
		ln, err := vsock.Listen(uint32(port))
		if err != nil {
			fmt.Fprintf(os.Stderr, "vsock port %d: %v\n", port, err)
			os.Exit(1)
		}
		fmt.Printf("local-forward: vsock %d -> %s (guest cid %d only)\n", port, target, *cid)
		go func() {
			for {
				c, err := ln.Accept()
				if err != nil {
					return
				}
				if a, ok := c.RemoteAddr().(vsock.Addr); !ok || a.CID != uint32(*cid) {
					c.Close()
					continue
				}
				go func() {
					defer c.Close()
					up, err := net.DialTimeout("tcp", target, 10*time.Second)
					if err != nil {
						return
					}
					defer up.Close()
					done := make(chan struct{}, 2)
					go func() { io.Copy(up, c); done <- struct{}{} }()
					go func() { io.Copy(c, up); done <- struct{}{} }()
					<-done
				}()
			}
		}()
	}
	select {}
}
