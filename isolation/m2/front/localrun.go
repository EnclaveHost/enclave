//go:build localrun

package main

import (
	"fmt"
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
