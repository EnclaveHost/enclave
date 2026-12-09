package main

// The deployment's secrets, for the app of a whole VM on a Linux Shield host (relay/linuxhost-secrets.mjs). The app asks
// this front on the guest's loopback; the front asks the relay itself, so the host carries nothing but encrypted bytes:
//
//	GET http://127.0.0.1:9447/secrets   -> 200 {"secrets": {NAME: value, ...}}   503 {"error": why} when none is had
//
// One release: a challenge from the relay, a fresh X25519 seal key, the host's report over
// sha256("enclave-secrets-release-linuxhost-v1\n" || id || challenge || sealKey) || sha256(that domain), then the relay's
// reply, accepted only when signed by a release key pinned in this image and opened with the seal key, which never
// leaves this process. TLS to the relay is to its pinned name and roots (isolation/m2/release), though the reply's
// integrity rests on the signature. A release is kept for a minute, so an app that asks often does not ask the relay
// often; the values may change, so it is not kept longer.

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"sync"
	"time"

	"enclave.host/isolation/m2/release"
)

const linuxHostReleaseDomain = "enclave-secrets-release-linuxhost-v1\n"

// linuxHostReleaseData is the 64 bytes the host signs for a release (relay/linuxhost-secrets.mjs linuxHostReleaseData).
func linuxHostReleaseData(id, challenge [32]byte, sealKey []byte) []byte {
	h := sha256.New()
	h.Write([]byte(linuxHostReleaseDomain))
	h.Write(id[:])
	h.Write(challenge[:])
	h.Write(sealKey)
	tag := sha256.Sum256([]byte(linuxHostReleaseDomain))
	return append(h.Sum(nil), tag[:]...)
}

type secretsService struct {
	report     func([]byte) ([]byte, error) // the platform's report over 64 bytes
	deployment string                       // 64 hex, no 0x
	base       string                       // https://<relay host>
	client     *http.Client
	keys       []ed25519.PublicKey
	now        func() time.Time

	mu     sync.Mutex
	cached map[string]string
	at     time.Time
}

func newSecretsService(report func([]byte) ([]byte, error), deployment, host string, roots *x509.CertPool, keys []ed25519.PublicKey) *secretsService {
	tr := &http.Transport{Proxy: nil, TLSClientConfig: &tls.Config{ServerName: host, RootCAs: roots, MinVersion: tls.VersionTLS12},
		DisableKeepAlives: true, DisableCompression: true, ForceAttemptHTTP2: false}
	return &secretsService{report: report, deployment: deployment, base: "https://" + host, keys: keys, now: time.Now,
		client: &http.Client{Transport: tr, Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}

func (s *secretsService) post(ctx context.Context, path string, body any, out any) error {
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.base+path, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, release.MaxSealed))
	if err != nil {
		return err
	}
	if resp.StatusCode != http.StatusOK {
		var e struct {
			Error   string `json:"error"`
			Message string `json:"message"`
		}
		_ = json.Unmarshal(raw, &e)
		return fmt.Errorf("the relay answered %d %s: %s", resp.StatusCode, e.Error, e.Message)
	}
	return json.Unmarshal(raw, out)
}

// fetch makes one release and returns the opened secrets.
func (s *secretsService) fetch(ctx context.Context) (map[string]string, error) {
	if len(s.keys) == 0 {
		return nil, errors.New("no relay release key is pinned in this image")
	}
	id, err := release.ID("0x" + s.deployment)
	if err != nil {
		return nil, err
	}
	idText := "0x" + hex.EncodeToString(id[:])
	var ch struct {
		Challenge string `json:"challenge"`
	}
	if err := s.post(ctx, "/v1/secrets/linuxhost-challenge", map[string]string{"id": idText}, &ch); err != nil {
		return nil, err
	}
	cb, err := base64.StdEncoding.DecodeString(ch.Challenge)
	if err != nil || len(cb) != 32 {
		return nil, errors.New("the relay's challenge is not 32 bytes")
	}
	var challenge [32]byte
	copy(challenge[:], cb)
	sk, err := release.NewSealKey()
	if err != nil {
		return nil, err
	}
	rep, err := s.report(linuxHostReleaseData(id, challenge, sk.Public()))
	if err != nil {
		return nil, fmt.Errorf("the host's report: %w", err)
	}
	var reply struct {
		ID     string `json:"id"`
		Sealed string `json:"sealed"`
		Sig    string `json:"sig"`
		KeyID  string `json:"keyId"`
	}
	if err := s.post(ctx, "/v1/secrets/linuxhost-release", map[string]string{"id": idText, "challenge": ch.Challenge,
		"sealKey": base64.StdEncoding.EncodeToString(sk.Public()), "report": base64.StdEncoding.EncodeToString(rep)}, &reply); err != nil {
		return nil, err
	}
	sealed, err1 := base64.StdEncoding.DecodeString(reply.Sealed)
	sig, err2 := base64.StdEncoding.DecodeString(reply.Sig)
	if err1 != nil || err2 != nil {
		return nil, errors.New("the relay's reply is not base64")
	}
	// the signature over this guest's own id, challenge and seal key, before a byte is decrypted
	verified, err := sk.Verify(s.keys, id, challenge, sealed, sig, reply.KeyID)
	if err != nil {
		return nil, err
	}
	rel, err := sk.Open(verified)
	if err != nil {
		return nil, err
	}
	if rel.Secrets == nil {
		return map[string]string{}, nil
	}
	return rel.Secrets, nil
}

const secretsKeep = time.Minute

func (s *secretsService) get(ctx context.Context) (map[string]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cached != nil && s.now().Sub(s.at) < secretsKeep {
		return s.cached, nil
	}
	got, err := s.fetch(ctx)
	if err != nil {
		return nil, err
	}
	s.cached, s.at = got, s.now()
	return got, nil
}

func (s *secretsService) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	if r.URL.Path != "/secrets" || r.Method != http.MethodGet {
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"error":"GET /secrets only"}`))
		return
	}
	// the loopback only: a request from anywhere else is not this guest's app
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err != nil || !net.ParseIP(host).IsLoopback() {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":"the loopback only"}`))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	got, err := s.get(ctx)
	if err != nil {
		log.Printf("vmfront: no secrets for the app: %v", err)
		w.WriteHeader(http.StatusServiceUnavailable)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"secrets": got})
}
