package main

import (
	"bytes"
	"io"
	"os"
	"strings"
	"testing"
)

// fakeHostPort answers one report request the way hostd does: a 240-byte report carrying the 64 bytes asked for,
// with the deployment and launch the host chose (mutate lets a test break it)
type fakeHostPort struct {
	deployment [32]byte
	mutate     func([]byte)
	in         bytes.Buffer
	out        *bytes.Reader
}

func (p *fakeHostPort) Write(b []byte) (int, error) {
	p.in.Write(b)
	if p.in.Len() >= 64 {
		rep := make([]byte, 240)
		copy(rep, linuxHostReportMagic)
		copy(rep[8:40], bytes.Repeat([]byte{0xaa}, 32))
		copy(rep[40:72], p.deployment[:])
		copy(rep[72:136], p.in.Bytes()[:64])
		if p.mutate != nil {
			p.mutate(rep)
		}
		p.out = bytes.NewReader(rep)
	}
	return len(b), nil
}
func (p *fakeHostPort) Read(b []byte) (int, error) {
	if p.out == nil {
		return 0, io.EOF
	}
	return p.out.Read(b)
}
func (p *fakeHostPort) Close() error { return nil }

func withHostPort(t *testing.T, p *fakeHostPort) {
	old := openLinuxHostPort
	openLinuxHostPort = func(string) (io.ReadWriteCloser, error) { return p, nil }
	t.Cleanup(func() { openLinuxHostPort = old })
}

func TestLinuxHostReportCarriesTheRequestedData(t *testing.T) {
	withHostPort(t, &fakeHostPort{})
	f := &front{linuxHost: "/dev/vport0p1"}
	rd := bytes.Repeat([]byte{7}, 64)
	rep, err := f.linuxHostReport(rd)
	if err != nil || len(rep) != 240 || !bytes.Equal(rep[72:136], rd) {
		t.Fatalf("report: %v", err)
	}
	if _, err := f.linuxHostReport(make([]byte, 63)); err == nil {
		t.Fatal("63 bytes of report data were sent")
	}
}

func TestLinuxHostReportRefusesAnotherAnswer(t *testing.T) {
	for name, mutate := range map[string]func([]byte){
		"other data":  func(r []byte) { r[100] ^= 1 },
		"not ELHR v1": func(r []byte) { r[4] = 2 },
	} {
		withHostPort(t, &fakeHostPort{mutate: mutate})
		f := &front{linuxHost: "/dev/vport0p1"}
		if _, err := f.linuxHostReport(make([]byte, 64)); err == nil {
			t.Fatalf("%s: accepted", name)
		}
	}
}

func TestLinuxHostDeploymentIsTheHostsField(t *testing.T) {
	p := &fakeHostPort{}
	p.deployment[0], p.deployment[31] = 0x85, 0xe6
	withHostPort(t, p)
	f := &front{linuxHost: "/dev/vport0p1"}
	hd, err := f.hostData()
	if err != nil || len(hd) != 32 || hd[0] != 0x85 || hd[31] != 0xe6 {
		t.Fatalf("hostData: %x %v", hd, err)
	}
}

// a lease's release to a per-app guest on a Linux host is not built: a named deployment ends the domain before the
// app starts, and nothing reaches init
func TestLinuxHostDeploymentFailsClosed(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	f := &front{linuxHost: "/dev/vport0p1"}
	hd := make([]byte, 32)
	hd[0] = 1
	err = f.releaseForInit(w, hd, nil, func() (string, error) { t.Fatal("provision ran"); return "", nil })
	if err == nil || !strings.Contains(err.Error(), "only the owner's local runs") {
		t.Fatalf("release: %v", err)
	}
	if b, _ := io.ReadAll(r); len(b) != 0 {
		t.Fatalf("init was handed %q", b)
	}
}
