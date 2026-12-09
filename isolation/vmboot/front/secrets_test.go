package main

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"enclave.host/isolation/m2/release"
)

// The relay computes the same 64 bytes (relay/linuxhost-secrets.mjs linuxHostReleaseData, this vector from it).
func TestTheReleaseDataIsTheRelays(t *testing.T) {
	var id, ch [32]byte
	for i := range id {
		id[i], ch[i] = 0xf9, 1
	}
	got := hex.EncodeToString(linuxHostReleaseData(id, ch, bytes.Repeat([]byte{2}, 32)))
	want := "25eb387a603ed07322bf34b3f0112ce99f44bd4aa3b98d768164734d73410b969090f8546f679a9a33921811ec7c4ff46fccb5db4cc43f025905725c0505ec36"
	if got != want {
		t.Fatalf("release data %s, the relay's %s", got, want)
	}
}

// the relay's seal, written out again for the test (relay/secrets-release.mjs sealRelease)
func sealFor(t *testing.T, sealPub []byte, id, ticket [32]byte, pt []byte) []byte {
	t.Helper()
	eph, _ := ecdh.X25519().GenerateKey(rand.Reader)
	peer, err := ecdh.X25519().NewPublicKey(sealPub)
	if err != nil {
		t.Fatal(err)
	}
	shared, _ := eph.ECDH(peer)
	info := append(append(append([]byte("enclave-secrets-release-v1 seal\n"), id[:]...), eph.PublicKey().Bytes()...), sealPub...)
	key, _ := hkdf.Key(sha256.New, shared, ticket[:], string(info), 32)
	block, _ := aes.NewCipher(key)
	gcm, _ := cipher.NewGCM(block)
	iv := make([]byte, 12)
	rand.Read(iv)
	return append(append(append([]byte{}, eph.PublicKey().Bytes()...), iv...), gcm.Seal(nil, iv, pt, nil)...)
}

type stubRelay struct {
	t        *testing.T
	priv     ed25519.PrivateKey
	issued   [32]byte
	sawData  []byte // what the guest's report was over
	releases atomic.Int64
	tamper   bool // sign another seal key's reply
}

func (r *stubRelay) ServeHTTP(w http.ResponseWriter, q *http.Request) {
	var b map[string]string
	_ = json.NewDecoder(q.Body).Decode(&b)
	switch q.URL.Path {
	case "/v1/secrets/linuxhost-challenge":
		rand.Read(r.issued[:])
		_ = json.NewEncoder(w).Encode(map[string]string{"challenge": base64.StdEncoding.EncodeToString(r.issued[:])})
	case "/v1/secrets/linuxhost-release":
		r.releases.Add(1)
		id, _ := release.ID(b["id"])
		sealKey, _ := base64.StdEncoding.DecodeString(b["sealKey"])
		rep, _ := base64.StdEncoding.DecodeString(b["report"])
		if !bytes.Equal(rep, linuxHostReleaseData(id, r.issued, sealKey)) { // the stub's "report" is the data itself
			w.WriteHeader(403)
			_, _ = w.Write([]byte(`{"error":"Forbidden","message":"the report does not bind this release"}`))
			return
		}
		pt := `{"id":"` + b["id"] + `","config":null,"secrets":{"KVMBOX_OWNER_PASSWORD":"from secrets"},"issuedAt":"2026-12-09T00:00:00.000Z"}`
		sealed := sealFor(r.t, sealKey, id, r.issued, []byte(pt))
		signFor := sealKey
		if r.tamper {
			signFor = bytes.Repeat([]byte{7}, 32)
		}
		d, _ := release.ResponseDigest(id, r.issued, signFor, sealed)
		_ = json.NewEncoder(w).Encode(map[string]string{"id": b["id"], "sealed": base64.StdEncoding.EncodeToString(sealed),
			"sig": base64.StdEncoding.EncodeToString(ed25519.Sign(r.priv, d[:])), "keyId": release.KeyID(r.priv.Public().(ed25519.PublicKey))})
	default:
		w.WriteHeader(404)
	}
}

func newStub(t *testing.T) (*stubRelay, *secretsService, *httptest.Server) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	r := &stubRelay{t: t, priv: priv}
	srv := httptest.NewTLSServer(r)
	t.Cleanup(srv.Close)
	report := func(data []byte) ([]byte, error) { r.sawData = append([]byte{}, data...); return data, nil }
	s := newSecretsService(report, strings.Repeat("f9", 32), "unused", nil, []ed25519.PublicKey{pub})
	s.base, s.client = srv.URL, srv.Client()
	return r, s, srv
}

func TestTheGuestOpensItsOwnSecrets(t *testing.T) {
	r, s, _ := newStub(t)
	got, err := s.get(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if got["KVMBOX_OWNER_PASSWORD"] != "from secrets" {
		t.Fatalf("secrets %v", got)
	}
	// kept for a minute, then asked for again
	if _, err := s.get(context.Background()); err != nil || r.releases.Load() != 1 {
		t.Fatalf("a second ask within the minute went to the relay (%d) %v", r.releases.Load(), err)
	}
	t0 := time.Now()
	s.now = func() time.Time { return t0.Add(2 * time.Minute) }
	if _, err := s.get(context.Background()); err != nil || r.releases.Load() != 2 {
		t.Fatalf("an ask after the minute did not go to the relay (%d) %v", r.releases.Load(), err)
	}
}

func TestAReplyNotSignedForThisRequestIsRefused(t *testing.T) {
	r, s, _ := newStub(t)
	r.tamper = true
	if _, err := s.get(context.Background()); err == nil {
		t.Fatal("a reply signed over another seal key was opened")
	}
	// and one signed by an unpinned key
	r2, s2, _ := newStub(t)
	_, other, _ := ed25519.GenerateKey(rand.Reader)
	r2.priv = other
	if _, err := s2.get(context.Background()); err == nil {
		t.Fatal("a reply signed by an unpinned key was opened")
	}
}

func TestARelayRefusalIsTheAppsAnswer(t *testing.T) {
	_, s, _ := newStub(t)
	s.report = func([]byte) ([]byte, error) { return bytes.Repeat([]byte{1}, 64), nil } // a report over something else
	w := httptest.NewRecorder()
	q := httptest.NewRequest(http.MethodGet, "/secrets", nil)
	q.RemoteAddr = "127.0.0.1:5000"
	s.ServeHTTP(w, q)
	if w.Code != 503 || !strings.Contains(w.Body.String(), "does not bind this release") {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
}

func TestOnlyTheLoopbackIsServed(t *testing.T) {
	_, s, _ := newStub(t)
	for addr, want := range map[string]int{"10.0.2.2:5000": 403, "127.0.0.1:5000": 200, "[::1]:5000": 200} {
		w := httptest.NewRecorder()
		q := httptest.NewRequest(http.MethodGet, "/secrets", nil)
		q.RemoteAddr = addr
		s.ServeHTTP(w, q)
		if w.Code != want {
			t.Fatalf("%s: %d, want %d", addr, w.Code, want)
		}
	}
	w := httptest.NewRecorder()
	s.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/secrets", nil))
	if w.Code != 404 {
		t.Fatalf("POST: %d", w.Code)
	}
}
