//go:build !localrun

package main

// localRunConfig: only a front built for `enclave run` (-tags localrun) starts an app that names no deployment with a
// config. Every other front keeps the rule in releaseForInit: zero HOST_DATA means no config, no volumes.
func localRunConfig() (string, []byte, bool, error) { return "", nil, false, nil }
