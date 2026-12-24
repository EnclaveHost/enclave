package main

import (
	"net/http"
	"testing"
)

func TestAClientCannotSayThatShieldIsOff(t *testing.T) {
	h := http.Header{}
	h.Add("X-Enclave-Shield", "off")
	h.Add("x-enclave-shield", "off")
	stampShield(h) // no local Shield on the machine that runs the tests
	if v := h.Values("X-Enclave-Shield"); len(v) != 0 {
		t.Fatalf("the client's header reached the app: %q", v)
	}
}
