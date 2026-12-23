// vsockrelay: the Linux host image's switch between the machine owner's system and a guest the owner launched
// (docs/design/linux-shield-local-run.md). Guests cannot reach each other over vsock, so the host joins named ports:
//
//	-relay vsock:PORT@CID=vsock:CID:PORT   accept on the host's vsock PORT from that one CID only, dial the other side
//	-relay unix:PATH=vsock:CID:PORT        accept on a unix socket (a guest's QEMU opening a model volume over NBD)
//	-share vsock:PORT=FILE                 GPU SHARES: accept on the host's vsock PORT from any guest FILE lists, and dial
//	                                       the owner's system (CID 3) on the port FILE gives that guest
//
// A share switch exists because every leased guest dials the same fixed port (its measured image says which), so one
// listener serves them all. FILE is hostd's table, one "CID PORT" line per guest that booked a share of a card, PORT
// being its card's Shield worker in the owner's system; it is read again for every connection, so a guest that ended
// (or was never listed) is refused at once. A CID it does not list, or lists twice, gets nothing.
//
// Every connection is checked against the CID its relay names, so a guest reaches only the owner ports it was given,
// and only the owner's system reaches the guest's front. It holds no key and reads nothing: what it carries is TLS,
// the plain engine's wire protocol or verity-checked disk blocks, each judged at its own end. hostd starts one per
// launch, as that guest's own user id, and stops it with the guest.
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

type relays []string

func (r *relays) String() string     { return strings.Join(*r, ",") }
func (r *relays) Set(v string) error { *r = append(*r, v); return nil }

// a parsed relay: where it listens, whom it lets in, where it dials
type relay struct {
	unixPath   string // listen on this unix socket, or
	listenPort uint32 // on this vsock port of the host
	allowCID   uint32 // accepting only this peer (vsock listeners)
	dialCID    uint32
	dialPort   uint32
}

// vsockPort reads a port; the host listens only on 1024 and up, and a relay never touches 9501/9502 (the production
// Shield workers' ports) on either side. A destination may be lower: a guest's front is its port 443.
func vsockPort(s string, min uint64) (uint32, error) {
	p, err := strconv.ParseUint(s, 10, 32)
	if err != nil || p < min || p == 9501 || p == 9502 || p > 0x7fffffff {
		return 0, fmt.Errorf("vsock port %q: %d and up, never 9501/9502 (the production Shield workers)", s, min)
	}
	return uint32(p), nil
}

// loopback (-loopback): CID 1, this machine itself, may be a peer or a destination. Only hostd's rehearsal on a
// workstation uses it (test/linuxhost-owner-rehearsal.mjs), where the owner's side runs on the same machine.
var loopback bool

func cid(s string) (uint32, error) {
	c, err := strconv.ParseUint(s, 10, 32)
	if loopback && err == nil && c == 1 {
		return 1, nil
	}
	if err != nil || c < 3 || c > 0xfffffffe {
		return 0, fmt.Errorf("CID %q: a guest's (3 and up)", s)
	}
	return uint32(c), nil
}

func parse(spec string) (relay, error) {
	var r relay
	l, d, ok := strings.Cut(spec, "=")
	if !ok {
		return r, fmt.Errorf("%q: LISTEN=vsock:CID:PORT", spec)
	}
	dp := strings.Split(d, ":")
	if len(dp) != 3 || dp[0] != "vsock" {
		return r, fmt.Errorf("%q: the destination is vsock:CID:PORT", spec)
	}
	var err error
	if r.dialCID, err = cid(dp[1]); err != nil {
		return r, err
	}
	if r.dialPort, err = vsockPort(dp[2], 1); err != nil {
		return r, err
	}
	switch {
	case strings.HasPrefix(l, "unix:"):
		r.unixPath = strings.TrimPrefix(l, "unix:")
		if !strings.HasPrefix(r.unixPath, "/") {
			return r, fmt.Errorf("%q: an absolute unix socket path", spec)
		}
	case strings.HasPrefix(l, "vsock:"):
		port, peer, ok := strings.Cut(strings.TrimPrefix(l, "vsock:"), "@")
		if !ok {
			return r, fmt.Errorf("%q: a vsock listener names the one CID it accepts (vsock:PORT@CID)", spec)
		}
		if r.listenPort, err = vsockPort(port, 1024); err != nil {
			return r, err
		}
		if r.allowCID, err = cid(peer); err != nil {
			return r, err
		}
		if r.allowCID == r.dialCID {
			return r, fmt.Errorf("%q: a relay joins two different CIDs", spec)
		}
	default:
		return r, fmt.Errorf("%q: listen on unix:PATH or vsock:PORT@CID", spec)
	}
	return r, nil
}

// admit reports whether a connection on r's listener may be relayed: a vsock peer must be the CID r names
func (r relay) admit(c net.Conn) bool {
	if r.unixPath != "" {
		return true // the socket's mode and directory decide who opens it
	}
	a, ok := c.RemoteAddr().(vsock.Addr)
	return ok && a.CID == r.allowCID
}

func splice(a, b net.Conn) {
	done := make(chan struct{}, 2)
	go func() { io.Copy(b, a); closeWrite(b); done <- struct{}{} }()
	go func() { io.Copy(a, b); closeWrite(a); done <- struct{}{} }()
	<-done
	<-done
}

func closeWrite(c net.Conn) {
	if cw, ok := c.(interface{ CloseWrite() error }); ok {
		cw.CloseWrite()
		return
	}
	c.Close()
}

func serve(r relay, ln net.Listener, logf func(string, ...any)) {
	for {
		c, err := ln.Accept()
		if err != nil {
			logf("listener ended: %v", err)
			return
		}
		if !r.admit(c) {
			logf("refused %v: not CID %d", c.RemoteAddr(), r.allowCID)
			c.Close()
			continue
		}
		go func() {
			defer c.Close()
			up, err := vsock.Dial(r.dialCID, r.dialPort)
			if err != nil {
				logf("dial %d:%d: %v", r.dialCID, r.dialPort, err)
				return
			}
			defer up.Close()
			splice(c, up)
		}()
	}
}

// shareDest is where FILE sends a connection from cid: its one line's port, or false
func shareDest(table []byte, cid uint32) (uint32, bool) {
	var port uint32
	found := 0
	for _, line := range strings.Split(string(table), "\n") {
		f := strings.Fields(line)
		if len(f) != 2 {
			continue
		}
		c, err := strconv.ParseUint(f[0], 10, 32)
		if err != nil || uint32(c) != cid {
			continue
		}
		p, err := vsockPort(f[1], 1024)
		if err != nil {
			return 0, false
		}
		port, found = p, found+1
	}
	return port, found == 1
}

// parseShare reads -share vsock:PORT=FILE
func parseShare(spec string) (uint32, string, error) {
	l, file, ok := strings.Cut(spec, "=")
	if !ok || !strings.HasPrefix(l, "vsock:") || !strings.HasPrefix(file, "/") {
		return 0, "", fmt.Errorf("%q: vsock:PORT=/ABSOLUTE/FILE", spec)
	}
	port, err := vsockPort(strings.TrimPrefix(l, "vsock:"), 1024)
	return port, file, err
}

func serveShare(file string, ln net.Listener, logf func(string, ...any)) {
	for {
		c, err := ln.Accept()
		if err != nil {
			logf("listener ended: %v", err)
			return
		}
		a, ok := c.RemoteAddr().(vsock.Addr)
		table, rerr := os.ReadFile(file)
		var port uint32
		if ok && rerr == nil && a.CID >= 3 && a.CID != OwnerCID {
			port, ok = shareDest(table, a.CID)
		} else {
			ok = false
		}
		if !ok {
			logf("refused %v: no share of a card", c.RemoteAddr())
			c.Close()
			continue
		}
		go func(c net.Conn, cid, port uint32) {
			defer c.Close()
			up, err := vsock.Dial(OwnerCID, port)
			if err != nil {
				logf("dial %d:%d for CID %d: %v", OwnerCID, port, cid, err)
				return
			}
			defer up.Close()
			splice(c, up)
		}(c, a.CID, port)
	}
}

// OwnerCID is the owner's system (owner-guest.sh), where the cards and their Shield workers are
const OwnerCID = 3

func main() {
	var rs relays
	var share string
	flag.StringVar(&share, "share", "", "vsock:PORT=FILE: the GPU share switch (one per host)")
	flag.Var(&rs, "relay", "vsock:PORT@CID=vsock:CID:PORT or unix:PATH=vsock:CID:PORT (repeatable)")
	flag.BoolVar(&loopback, "loopback", false, "a rehearsal on one machine: CID 1 (this machine) may be a peer or a destination")
	flag.Parse()
	if len(rs) == 0 && share == "" {
		fmt.Fprintln(os.Stderr, "usage: vsockrelay -relay LISTEN=vsock:CID:PORT [-relay ...] | -share vsock:PORT=FILE")
		os.Exit(2)
	}
	if share != "" {
		port, file, err := parseShare(share)
		if err != nil {
			fmt.Fprintln(os.Stderr, "vsockrelay:", err)
			os.Exit(2)
		}
		ln, err := vsock.Listen(port)
		if err != nil {
			fmt.Fprintf(os.Stderr, "vsockrelay: share %s: %v\n", share, err)
			os.Exit(1)
		}
		fmt.Printf("vsockrelay: share %s\n", share)
		go serveShare(file, ln, func(f string, a ...any) {
			fmt.Printf("vsockrelay %s share: %s\n", time.Now().UTC().Format("15:04:05"), fmt.Sprintf(f, a...))
		})
	}
	for _, s := range rs {
		r, err := parse(s)
		if err != nil {
			fmt.Fprintln(os.Stderr, "vsockrelay:", err)
			os.Exit(2)
		}
		var ln net.Listener
		if r.unixPath != "" {
			os.Remove(r.unixPath)
			ln, err = net.Listen("unix", r.unixPath)
		} else {
			ln, err = vsock.Listen(r.listenPort)
		}
		if err != nil {
			fmt.Fprintf(os.Stderr, "vsockrelay: %s: %v\n", s, err)
			os.Exit(1)
		}
		fmt.Printf("vsockrelay: %s\n", s)
		go serve(r, ln, func(f string, a ...any) {
			fmt.Printf("vsockrelay %s %s: %s\n", time.Now().UTC().Format("15:04:05"), s, fmt.Sprintf(f, a...))
		})
	}
	select {}
}
