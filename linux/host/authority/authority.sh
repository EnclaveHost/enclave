#!/bin/sh
# linux/host/authority/authority.sh - the Enclave Secure Boot Authority: the one certificate an Enclave host adds to its
# firmware, and the certificates issued under it for each host image release.
#   authority.sh root OUT_ROOT.pem                  the authority's certificate (the same bytes every time)
#   authority.sh issue ROOT.pem CSR.pem OUT.pem     a signing certificate for one release, from its request
# The authority's key is stored nowhere. Each run asks the owner's Trezor for a value only that device can compute
# (a confirmation on the device), recomputes the key from it in memory (derive-key.mjs), uses it and wipes it. The
# recovery seed that restores the wallet restores the authority; no computer holds it. What this does not give: the
# key is in this computer's memory for the seconds a run takes, so the computer must be one the owner trusts then.
# TREZORCTL names the tool. ENCLAVE_AUTHORITY_TEST_SECRET (64 hex) replaces the device for rehearsals and makes a
# certificate that says TEST in its name.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
PATH_ON_DEVICE="m/10016h/0"
KEY_NAME="Enclave Secure Boot Authority v1"
VALUE=$(printf 'enclave-secure-boot-authority-v1' | od -An -v -tx1 | tr -d ' \n')   # 32 bytes, the fixed input
CN="Enclave Secure Boot Authority"
T=$(mktemp -d /dev/shm/enclave-authority.XXXXXX); chmod 700 "$T"
trap 'for f in "$T"/*; do [ -f "$f" ] && shred -u "$f"; done; rmdir "$T"' EXIT
secret() {
  if [ -n "${ENCLAVE_AUTHORITY_TEST_SECRET-}" ]; then printf '%s' "$ENCLAVE_AUTHORITY_TEST_SECRET"; return; fi
  echo "Confirm on the Trezor: encrypt the value of \"$KEY_NAME\"" >&2
  c=$("${TREZORCTL:-trezorctl}" crypto encrypt-keyvalue -n "$PATH_ON_DEVICE" -p always "$KEY_NAME" "$VALUE" | tr -d ' \n')
  case "$c" in *[!0-9a-f]*|"") echo "the device gave no value" >&2; exit 1;; esac
  [ ${#c} -eq 64 ] || { echo "unexpected value length from the device" >&2; exit 1; }
  printf 'enclave-secure-boot-authority-v1\n%s' "$c" | sha256sum | cut -c1-64
}
key() { s=$(secret); [ -n "${ENCLAVE_AUTHORITY_TEST_SECRET-}" ] && CN="TEST $CN (not the authority)"; printf '%s' "$s" | node "$HERE/derive-key.mjs" > "$T/k.pem"; s=; }
mkroot() {   # fixed serial, dates and a deterministic signature: the same certificate every time
  openssl req -new -x509 -key "$T/k.pem" -sha256 -set_serial 1 -not_before 20261201000000Z -not_after 20561201000000Z \
    -subj "/O=Enclave/CN=$CN" -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign" -out "$1"
}
case "${1-}" in
  root) key; mkroot "$2"; echo "authority certificate sha256 $(openssl x509 -in "$2" -outform DER | sha256sum | cut -c1-64)";;
  issue)
    ROOT=$2; CSR=$3; OUT=$4
    openssl req -in "$CSR" -noout -verify >/dev/null 2>&1 || { echo "the request does not verify" >&2; exit 1; }
    key; mkroot "$T/root.pem"
    [ "$(openssl x509 -in "$T/root.pem" -outform DER | sha256sum)" = "$(openssl x509 -in "$ROOT" -outform DER | sha256sum)" ] \
      || { echo "this device does not hold the authority that $ROOT names" >&2; exit 1; }
    printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=codeSigning\n' > "$T/ext"
    openssl x509 -req -in "$CSR" -CA "$ROOT" -CAkey "$T/k.pem" -sha256 -days 3650 -set_serial "0x$(openssl req -in "$CSR" -noout -pubkey | openssl pkey -pubin -outform DER | sha256sum | cut -c1-32)" -extfile "$T/ext" -out "$OUT" 2>/dev/null
    openssl verify -CAfile "$ROOT" "$OUT" >/dev/null
    echo "issued: $(openssl x509 -in "$OUT" -noout -subject | sed 's/^subject=//')";;
  *) echo "usage: authority.sh root OUT.pem | issue ROOT.pem CSR.pem OUT.pem" >&2; exit 2;;
esac
