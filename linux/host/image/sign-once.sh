#!/bin/sh
# linux/host/image/sign-once.sh IMAGE.efi OUT_CERT.pem - signs IMAGE for Secure Boot with a key that exists only for
# this one signature: made in memory (a tmpfs), used once, destroyed. OUT_CERT is then a certificate nothing else can
# ever be signed under, so a firmware that trusts it trusts this one file and no key is left to guard. Any earlier
# signature is removed first. The digest firmware measures does not cover signatures, so it is unchanged.
set -eu
IMG=$1; OUT=$2
T=$(mktemp -d /dev/shm/enclave-sign.XXXXXX); chmod 700 "$T"
trap 'for f in "$T"/*; do [ -f "$f" ] && shred -u "$f"; done; rmdir "$T"' EXIT
openssl req -new -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 -subj "/CN=Enclave host image, single-use signer" \
  -keyout "$T/k.pem" -out "$T/c.pem" 2>/dev/null
cp "$IMG" "$T/img.efi"
while sbattach --remove "$T/img.efi" >/dev/null 2>&1; do :; done
sbsign --key "$T/k.pem" --cert "$T/c.pem" --output "$T/signed.efi" "$T/img.efi" 2>/dev/null
sbverify --cert "$T/c.pem" "$T/signed.efi" >/dev/null
cp "$T/signed.efi" "$IMG"; cp "$T/c.pem" "$OUT"
echo "signed once; certificate sha256 $(openssl x509 -in "$OUT" -outform DER | sha256sum | cut -c1-64)"
