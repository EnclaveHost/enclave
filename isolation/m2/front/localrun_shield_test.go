//go:build localrun

package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestShieldStateFollowsTheSwitch(t *testing.T) {
	d := t.TempDir()
	bypass, gpu, cpu := filepath.Join(d, "bypass"), filepath.Join(d, "gpu"), filepath.Join(d, "cpu")
	write := func(f, s string) {
		if err := os.WriteFile(f, []byte(s), 0644); err != nil {
			t.Fatal(err)
		}
	}
	write(gpu, "A=1\nENCLAVE_NN_PLAIN_ADDR=127.64.0.10:7411\n")
	write(cpu, "A=1\n")
	if s := shieldState(bypass, gpu); s != "on" {
		t.Fatalf("no bypass file: %q", s)
	}
	write(bypass, "")
	if s := shieldState(bypass, gpu); s != "off" {
		t.Fatalf("bypass file: %q", s)
	}
	// off on the guest's own CPUs exposes nothing: the app must not take it as leave to send a chat outside
	if s := shieldState(bypass, cpu); s != "on" {
		t.Fatalf("bypass file, no plain engine: %q", s)
	}
}
