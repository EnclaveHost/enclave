#!/bin/sh
# linux/host/image/sign-release.sh - signs a host image under the Enclave Secure Boot Authority, in two steps, because
# the authority's key is only ever on the owner's computer (linux/host/authority/authority.sh) and never here.
#   sign-release.sh request NAME STATE_DIR          makes this release's signing key in memory and STATE_DIR/request.pem
#   (the owner runs: authority.sh issue ROOT.pem request.pem cert.pem)
#   sign-release.sh sign IMAGE.efi CERT.pem STATE_DIR   signs IMAGE with that key, then destroys the key
# The release key exists between the two steps, in memory only, and signs one file. Earlier signatures are removed. The
# digest firmware measures does not cover signatures, so signing leaves it unchanged.
set -eu
# Run as root: the key waits in /run, a tmpfs only root reads. (Not /dev/shm: when a user's last session ends, the
# login manager deletes that user's files there, and the two steps are usually two sessions.)
K=/run/enclave-release-key.pem
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
case "${1-}" in
  request)
    NAME=$2; ST=$3; mkdir -p "$ST"; [ ! -e "$K" ] || { echo "a release key is already waiting: sign with it or remove $K" >&2; exit 1; }
    ( umask 077; openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$K" 2>/dev/null )
    openssl req -new -key "$K" -subj "/O=Enclave/CN=Enclave host image $NAME" -out "$ST/request.pem"
    echo "request written: $ST/request.pem";;
  sign)
    IMG=$2; CERT=$3; ST=$4; [ -s "$K" ] || { echo "no release key is waiting (it does not survive a reboot)" >&2; exit 1; }
    T=$(mktemp -d /run/enclave-sign.XXXXXX); trap 'rm -rf "$T"' EXIT
    cp "$IMG" "$T/img.efi"; while sbattach --remove "$T/img.efi" >/dev/null 2>&1; do :; done
    sbsign --key "$K" --cert "$CERT" --output "$T/signed.efi" "$T/img.efi" 2>/dev/null
    sbverify --cert "$CERT" "$T/signed.efi" >/dev/null
    cp "$T/signed.efi" "$IMG"; shred -u "$K"; echo "signed; the release key is destroyed";;
  *) echo "usage: sign-release.sh request NAME STATE_DIR | sign IMAGE.efi CERT.pem STATE_DIR" >&2; exit 2;;
esac
