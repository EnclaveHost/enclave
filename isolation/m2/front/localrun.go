//go:build localrun

package main

import (
	"bytes"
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
// What off means is fixed by the measured image. Started with --shield-plain-gpu, the runtime opens every new
// inference session on a plain engine the host runs on its own card (wasm/wasmtime-nn-remote.patch,
// ENCLAVE_NN_PLAIN_*): fast, and UNMASKED, so the host sees the tokens of those sessions. Without it the engine's
// Shield backend computes every product in the guest, on the guest's CPUs (SHIELDED_BYPASS_FILE), and the card sees
// nothing. Either way the switch is the existence of shieldBypassFile, and no pad is spent while it is off. The front is the only process that can make or remove the file: the app is another user and
// the directory is root's. The route is served on the guest's own attested TLS, so only someone who verified this
// guest can flip it. The reply's "off" says which of the two this image does ("gpu" or "cpu"), so a client can say
// plainly what turning Shield off will expose.
//
//	GET  -> {"available":true,"on":<masked offload in use>}
//	POST {"on":true|false} -> the same, after the change
//
// A guest with no local Shield (no /rt/shield-local) answers 404 and the path stays the app's.
const localShieldPath = "/.well-known/enclave-shield"
const shieldBypassFile = "/run/enclave-shield/bypass"
const shieldEnvFile = "/rt/shield-local-env"

// offIsUnmasked: what off means in this image. True when it names a plain engine on the host (sessions open there,
// unmasked), false when it does not (the guest computes everything itself and the host still sees nothing).
func offIsUnmasked(envFile string) bool {
	env, err := os.ReadFile(envFile)
	return err == nil && bytes.Contains(env, []byte("\nENCLAVE_NN_PLAIN_ADDR="))
}

// shieldHeader tells the app whether Shield is off for this request AND off means that the host computes unmasked. Only the front knows, and only the front may say it:
// what a client sent under that name is dropped. The app uses it to choose an engine outside the guest for a model
// (eyesoff-ai, shield_off_engine), so a request that is not stamped "off" keeps the guest's own engine.
const shieldHeader = "X-Enclave-Shield"

func stampShield(h http.Header) {
	h.Del(shieldHeader)
	if _, err := os.Stat("/rt/shield-local"); err != nil {
		return
	}
	h.Set(shieldHeader, shieldState(shieldBypassFile, shieldEnvFile))
}

func shieldState(bypass, env string) string {
	if _, err := os.Stat(bypass); err == nil && offIsUnmasked(env) {
		return "off"
	}
	return "on"
}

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
	off := "cpu"
	if offIsUnmasked(shieldEnvFile) {
		off = "gpu"
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	json.NewEncoder(w).Encode(map[string]any{"available": true, "on": err != nil, "off": off})
	return true
}
