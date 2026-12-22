package main

// A per-app guest on a Linux Shield host (docs/design/linux-shield-local-run.md): the measured host image started this
// guest and vouches for it under the key of its boot (relay/linuxhost-report.mjs). The guest asks through the virtio
// serial port the host names "enclave.report" (init finds it and passes -linux-host-port): 64 bytes in, a 240-byte
// report out. The host states the launch digest (it hashed the kernel, initrd and command line it booted) and the
// deployment; the 64 bytes are this guest's, the same report_data an SNP guest asks the PSP to sign. There is no
// memory encryption on this tier: a report shows which image the host started, not that the host cannot read it.

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
)

const (
	formatLinuxHostDomain = "linux-host-guest-domain-v1"
	linuxHostReportBytes  = 240
)

var linuxHostReportMagic = []byte{'E', 'L', 'H', 'R', 1, 0, 0, 0}

// openLinuxHostPort is how a report request reaches the host; a test puts a pipe here
var openLinuxHostPort = func(path string) (io.ReadWriteCloser, error) { return os.OpenFile(path, os.O_RDWR, 0) }

func (f *front) linuxHostReport(rd []byte) ([]byte, error) {
	if len(rd) != 64 {
		return nil, errors.New("report data is 64 bytes")
	}
	f.linuxHostMu.Lock()
	defer f.linuxHostMu.Unlock()
	port, err := openLinuxHostPort(f.linuxHost)
	if err != nil {
		return nil, fmt.Errorf("the host's report port: %w", err)
	}
	defer port.Close()
	if _, err := port.Write(rd); err != nil {
		return nil, fmt.Errorf("the host's report port: %w", err)
	}
	rep := make([]byte, linuxHostReportBytes)
	if _, err := io.ReadFull(port, rep); err != nil {
		return nil, fmt.Errorf("the host's report: %w", err)
	}
	if !bytes.Equal(rep[:8], linuxHostReportMagic) || !bytes.Equal(rep[72:136], rd) {
		return nil, errors.New("the host's report does not carry the requested report data")
	}
	return rep, nil
}
