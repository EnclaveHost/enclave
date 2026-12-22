package main

import (
	"net"
	"testing"
	"time"

	"enclave.host/isolation/m2/vsock"
)

func TestParse(t *testing.T) {
	r, err := parse("vsock:20443@3=vsock:17:443")
	if err != nil || r.listenPort != 20443 || r.allowCID != 3 || r.dialCID != 17 || r.dialPort != 443 || r.unixPath != "" {
		t.Fatalf("front relay: %+v %v", r, err)
	}
	r, err = parse("unix:/run/enclave/owner/a/vol0.sock=vsock:3:21000")
	if err != nil || r.unixPath != "/run/enclave/owner/a/vol0.sock" || r.dialCID != 3 || r.dialPort != 21000 {
		t.Fatalf("volume relay: %+v %v", r, err)
	}
	for _, bad := range []string{
		"vsock:20443=vsock:17:443",         // a vsock listener names its one peer
		"vsock:20443@17=vsock:17:443",      // joins two different CIDs
		"vsock:9501@3=vsock:17:443",        // never a production worker port
		"vsock:20443@3=vsock:17:9502",      // either side
		"vsock:80@3=vsock:17:443",          // below 1024
		"vsock:20443@2=vsock:17:443",       // the host is not a peer
		"vsock:20443@3=vsock:1:443",        // nor a destination
		"vsock:20443@3=tcp:127.0.0.1:443",  // vsock destinations only
		"unix:relative.sock=vsock:3:21000", // absolute paths
		"tcp:127.0.0.1:1=vsock:3:21000",
		"vsock:20443@3",
	} {
		if _, err := parse(bad); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}

type fakeConn struct {
	net.Conn
	remote net.Addr
}

func (f fakeConn) RemoteAddr() net.Addr { return f.remote }

func TestAdmitChecksThePeerCID(t *testing.T) {
	r, _ := parse("vsock:21000@17=vsock:3:21000")
	if !r.admit(fakeConn{remote: vsock.Addr{CID: 17, Port: 1}}) {
		t.Fatal("the named guest was refused")
	}
	for _, other := range []net.Addr{vsock.Addr{CID: 3, Port: 1}, vsock.Addr{CID: 18, Port: 1}, &net.TCPAddr{}} {
		if r.admit(fakeConn{remote: other}) {
			t.Fatalf("admitted %v", other)
		}
	}
}

func TestSpliceCarriesBothWays(t *testing.T) {
	a1, a2 := net.Pipe()
	b1, b2 := net.Pipe()
	go splice(a2, b1)
	go func() { a1.Write([]byte("ping")) }()
	buf := make([]byte, 4)
	b2.SetDeadline(time.Now().Add(2 * time.Second))
	if _, err := b2.Read(buf); err != nil || string(buf) != "ping" {
		t.Fatalf("one way: %q %v", buf, err)
	}
	go func() { b2.Write([]byte("pong")) }()
	a1.SetDeadline(time.Now().Add(2 * time.Second))
	if _, err := a1.Read(buf); err != nil || string(buf) != "pong" {
		t.Fatalf("other way: %q %v", buf, err)
	}
}
