//go:build localrun

package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"

	"enclave.host/isolation/contract"
)

// localRunConfig is the config of a guest started by `enclave run` on a developer's own machine: no deployment, no
// relay, no owner bootstrap. The config is the PUBLIC one carried in the measured bundle (contract.Manifest
// ConfigBase64), so it is part of the AppID a verifier pins and the host cannot change it; the model volumes it
// names are resolved against the measured table exactly as on the release path (modelBlock), so an app is never
// started without a volume its config asks for.
//
// This build tag changes the launch measurement. A localrun front is never a production front: a deployment-bound
// guest takes its config from the release it proves, and this path is only reached when HOST_DATA names none.
func localRunConfig() (string, []byte, bool, error) {
	b, err := os.ReadFile("/app.bundle")
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil, false, nil
		}
		return "", nil, false, fmt.Errorf("local run: /app.bundle: %w", err)
	}
	m, _, err := contract.Parse(b)
	if err != nil {
		return "", nil, false, fmt.Errorf("local run: /app.bundle: %w", err)
	}
	cfg, err := m.AppConfig()
	if err != nil {
		return "", nil, false, fmt.Errorf("local run: the bundle's config: %w", err)
	}
	if len(cfg) == 0 {
		return "", nil, false, nil
	}
	models, err := modelBlock(string(cfg), modelTablePath, shieldImage())
	if err != nil {
		return "", nil, false, err
	}
	return string(cfg), models, true, nil
}

// The Shield off switch of a local run (`enclave run --shield`).
//
// The engine's Shield backend computes every product in the guest, on the guest's CPUs, for as long as
// shieldBypassFile exists (SHIELDED_BYPASS_FILE, set by init for a local Shield guest); nothing is sent to the card
// and no pad is spent. The front is the only process that can make or remove the file: the app is another user and
// the directory is root's. The route is served on the guest's own attested TLS, so only someone who verified this
// guest can flip it, and it never widens what the host sees: off means the host's card sees nothing at all.
//
//	GET  -> {"available":true,"on":<masked offload in use>}
//	POST {"on":true|false} -> the same, after the change
//
// A guest with no local Shield (no /rt/shield-local) answers 404 and the path stays the app's.
const localShieldPath = "/.well-known/enclave-shield"
const shieldBypassFile = "/run/enclave-shield/bypass"

func serveLocalShield(w http.ResponseWriter, r *http.Request) bool {
	if _, err := os.Stat("/rt/shield-local"); err != nil {
		return false
	}
	switch r.Method {
	case http.MethodGet:
	case http.MethodPost:
		var body struct {
			On *bool `json:"on"`
		}
		b, err := io.ReadAll(io.LimitReader(r.Body, 256))
		if err != nil || json.Unmarshal(b, &body) != nil || body.On == nil {
			http.Error(w, `expected {"on":true|false}`, http.StatusBadRequest)
			return true
		}
		if *body.On {
			if err := os.Remove(shieldBypassFile); err != nil && !os.IsNotExist(err) {
				http.Error(w, "could not turn Shield on", http.StatusInternalServerError)
				return true
			}
		} else {
			f, err := os.OpenFile(shieldBypassFile, os.O_CREATE|os.O_WRONLY, 0644)
			if err != nil {
				http.Error(w, "could not turn Shield off", http.StatusInternalServerError)
				return true
			}
			f.Close()
		}
	default:
		http.Error(w, "GET or POST", http.StatusMethodNotAllowed)
		return true
	}
	_, err := os.Stat(shieldBypassFile)
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	json.NewEncoder(w).Encode(map[string]bool{"available": true, "on": err != nil})
	return true
}
