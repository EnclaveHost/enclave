//go:build !localrun

package main

import "net/http"

// localRunConfig: only a front built for `enclave run` (-tags localrun) starts an app that names no deployment with a
// config. Every other front keeps the rule in releaseForInit: zero HOST_DATA means no config, no volumes.
func localRunConfig() (string, []byte, bool, error) { return "", nil, false, nil }

// localShieldPath is the local-run Shield off switch (localrun.go); a release front does not serve it.
const localShieldPath = "/.well-known/enclave-shield"

func serveLocalShield(http.ResponseWriter, *http.Request) bool { return false }

// stampShield: a release front has no Shield off switch, so no request of its app is ever stamped "off", and a client
// cannot claim it.
func stampShield(h http.Header) { h.Del("X-Enclave-Shield") }
