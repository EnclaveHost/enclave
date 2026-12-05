package main

import (
	"bytes"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"

	"enclave.host/isolation/m3/vtpmclient"
)

// A source is where this guest's attestation reports come from. The front's endpoints, its key and its documents'
// shape are the same on every platform; the source supplies the report bytes, their format name and the deployment
// the host launched this guest for.
type source interface {
	// Platform names the isolation the report attests: "sev-snp", "shield" or "linux-host".
	Platform() string
	// Format is the name of the fresh document a verifier dispatches on.
	Format() string
	// Report returns a report the platform made now over these 64 bytes, or an error. A report that does not carry
	// exactly these bytes is an error here, never the caller's to notice.
	Report(reportData []byte) ([]byte, error)
	// Measurement is the launch identity inside a report, hex, or "" where only a verifier can read it.
	Measurement(report []byte) string
	// Deployment is the 32-byte deployment id this guest was launched for, hex, or "" for none (a smoke boot).
	Deployment(report []byte) string
	// Bind is the second half of every report's 64 bytes of data, after the key hash. A platform whose report has
	// its own launch field for the deployment leaves it zero; one without puts the deployment here, so the report
	// that binds the key also says, under the platform's signature, which deployment this guest was launched for.
	Bind() []byte
}

const snpReportMin = 0x2a0

// snpSource is AMD SEV-SNP through the kernel's configfs-tsm interface; the provider must be the SEV guest driver.
// The deployment is HOST_DATA, which the AMD-SP signs with the report.
type snpSource struct {
	root string
	mu   sync.Mutex
	seq  uint64
}

func (s *snpSource) Platform() string { return "sev-snp" }
func (s *snpSource) Format() string   { return "sev-snp-vm-v1" }
func (s *snpSource) Report(reportData []byte) ([]byte, error) {
	s.mu.Lock()
	s.seq++
	entry := filepath.Join(s.root, fmt.Sprintf("vmfront-%d-%d", os.Getpid(), s.seq))
	s.mu.Unlock()
	if err := os.Mkdir(entry, 0o700); err != nil {
		return nil, err
	}
	defer os.Remove(entry)
	if err := os.WriteFile(filepath.Join(entry, "inblob"), reportData, 0); err != nil {
		return nil, err
	}
	provider, err := os.ReadFile(filepath.Join(entry, "provider"))
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(string(provider)) != "sev_guest" {
		return nil, errors.New("SEV-SNP report provider required")
	}
	rep, err := os.ReadFile(filepath.Join(entry, "outblob"))
	if err != nil {
		return nil, err
	}
	return rep, checkSNP(rep, reportData)
}
func checkSNP(rep, reportData []byte) error {
	if len(rep) < snpReportMin || !bytes.Equal(rep[0x50:0x90], reportData) {
		return errors.New("the SNP report does not carry the requested report data")
	}
	return nil
}
func (s *snpSource) Measurement(rep []byte) string { return hex.EncodeToString(rep[0x90:0xc0]) }
func (s *snpSource) Bind() []byte                  { return make([]byte, 32) }
func (s *snpSource) Deployment(rep []byte) string {
	if hd := hex.EncodeToString(rep[0xc0:0xe0]); strings.Trim(hd, "0") != "" {
		return hd
	}
	return ""
}

var deploymentHex = regexp.MustCompile(`^[0-9a-f]{64}$`)

// shieldSource is an Enclave Shield host (a Hyper-V partition under the OpenHCL paravisor): the report is the
// paravisor's HCLA envelope around a VBS VM report, read through the guest TPM (isolation/m3/vtpmclient, which
// checks that the envelope carries the requested bytes). That report has no field the host sets per launch, so the
// deployment comes from a file the platform's boot wrapper writes once, before anything of the app runs: it names
// what the LAUNCHER launched this guest for, as HOST_DATA does on SEV-SNP. It is read once, here, and every report
// carries it in the second half of its data (Bind), so a verifier that expects a deployment refuses the report of
// a guest launched for another. A guest launched for none binds zeros.
type shieldSource struct {
	tpm        *vtpmclient.Client
	deployment string
}

func newShieldSource(tpmPath, deploymentFile string) (*shieldSource, error) {
	tpm, err := vtpmclient.Open(tpmPath)
	if err != nil {
		return nil, fmt.Errorf("guest TPM: %w", err)
	}
	s := &shieldSource{tpm: tpm}
	if b, err := os.ReadFile(deploymentFile); err == nil {
		if id := strings.TrimSpace(string(b)); deploymentHex.MatchString(id) && strings.Trim(id, "0") != "" {
			s.deployment = id
		} else {
			return nil, errors.New("the deployment file does not hold a deployment id")
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	return s, nil
}
func (s *shieldSource) Platform() string                 { return "shield" }
func (s *shieldSource) Format() string                   { return "shield-vm-v1" }
func (s *shieldSource) Report(rd []byte) ([]byte, error) { return s.tpm.Report(rd) }
func (s *shieldSource) Measurement([]byte) string        { return "" }
func (s *shieldSource) Deployment([]byte) string         { return s.deployment }
func (s *shieldSource) Bind() []byte {
	b, _ := hex.DecodeString(s.deployment)
	return append(b, make([]byte, 32-len(b))...)
}

// linuxHostSource is a Linux host without a confidential processor (docs/design/linux-shield-host.md, stage 3): the
// measured host image started this guest and vouches for it under the key of its boot. The guest asks through a
// virtio serial port the host names "enclave.report": 64 bytes in, a 240-byte report out
// (relay/linuxhost-report.mjs). The host sets the launch digest and the deployment itself, so Bind is zero, as on
// SEV-SNP. One request at a time: the port is a single stream.
type linuxHostSource struct {
	open func() (io.ReadWriteCloser, error)
	mu   sync.Mutex
}

const linuxHostReportLen = 240
const linuxHostPortName = "enclave.report"

var linuxHostMagic = []byte{'E', 'L', 'H', 'R', 1, 0, 0, 0}

// linuxHostPort finds the device of the virtio port with that name: /sys/class/virtio-ports/vportNpM/name holds it.
func linuxHostPort(sys string) (string, bool) {
	names, _ := filepath.Glob(filepath.Join(sys, "*", "name"))
	for _, n := range names {
		if b, err := os.ReadFile(n); err == nil && strings.TrimSpace(string(b)) == linuxHostPortName {
			return "/dev/" + filepath.Base(filepath.Dir(n)), true
		}
	}
	return "", false
}

func (s *linuxHostSource) Platform() string { return "linux-host" }
func (s *linuxHostSource) Format() string   { return "linux-host-vm-v1" }
func (s *linuxHostSource) Report(reportData []byte) ([]byte, error) {
	if len(reportData) != 64 {
		return nil, errors.New("report data is 64 bytes")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	port, err := s.open()
	if err != nil {
		return nil, fmt.Errorf("the host's report port: %w", err)
	}
	defer port.Close()
	if _, err := port.Write(reportData); err != nil {
		return nil, err
	}
	rep := make([]byte, linuxHostReportLen)
	if _, err := io.ReadFull(port, rep); err != nil {
		return nil, fmt.Errorf("the host's report: %w", err)
	}
	if !bytes.Equal(rep[:8], linuxHostMagic) || !bytes.Equal(rep[72:136], reportData) {
		return nil, errors.New("the host's report does not carry the requested report data")
	}
	return rep, nil
}
func (s *linuxHostSource) Measurement(rep []byte) string { return hex.EncodeToString(rep[8:40]) }
func (s *linuxHostSource) Bind() []byte                  { return make([]byte, 32) }
func (s *linuxHostSource) Deployment(rep []byte) string {
	if d := hex.EncodeToString(rep[40:72]); strings.Trim(d, "0") != "" {
		return d
	}
	return ""
}

// pickSource chooses by name, or for "auto" by what this boot offers: the SEV guest's report interface if the
// platform's boot wrapper loaded it, else a Linux host's report port, else the paravisor's TPM. None is a refusal,
// never a front without reports.
func pickSource(name, tsm, tpm, deploymentFile, ports string) (source, error) {
	linuxHost := func() (source, error) {
		dev, ok := linuxHostPort(ports)
		if !ok {
			return nil, errors.New("this boot has no report port from a Linux host")
		}
		return &linuxHostSource{open: func() (io.ReadWriteCloser, error) { return os.OpenFile(dev, os.O_RDWR, 0) }}, nil
	}
	switch name {
	case "sev-snp":
		return &snpSource{root: tsm}, nil
	case "shield":
		return newShieldSource(tpm, deploymentFile)
	case "linux-host":
		return linuxHost()
	case "auto":
		if st, err := os.Stat(tsm); err == nil && st.IsDir() {
			return &snpSource{root: tsm}, nil
		}
		if _, ok := linuxHostPort(ports); ok {
			return linuxHost()
		}
		if _, err := os.Stat(tpm); err == nil {
			return newShieldSource(tpm, deploymentFile)
		}
		return nil, errors.New("this boot offers no SEV-SNP report interface, no Linux host report port and no paravisor TPM")
	}
	return nil, errors.New("-report must be auto, sev-snp, shield or linux-host")
}
