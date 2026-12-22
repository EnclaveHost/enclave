#!/bin/sh
# linux/host/tpm-evidence.sh - the TPM side of a "linux-tpm-host/v1" attach (docs/design/linux-shield-host.md), with
# tpm2-tools. The same line protocol as the Windows node's tpmattest.exe: each command prints "name value" lines, hex
# values. LAB TOOL: the shipped host image will carry this in its measured root; nothing admits its output yet.
#   keys                          -> ek-cert, aik-pub (TPMT_PUBLIC), aik-name
#   activate BLOB_HEX SECRET_HEX  -> credential   (TPM2_ActivateCredential under the EK's policy)
#   quote CHALLENGE_HEX           -> attest, sig, aik-pub, pcr0
#   log                           -> log (the path of the firmware's boot log)
# State (key contexts, never private key material: both keys live in the TPM) is in $ENCLAVE_TPM_DIR.
set -eu
D=${ENCLAVE_TPM_DIR:-/run/enclave-tpm}
PCRS=sha256:0,2,4,7,8,9,12,13,14,15
LOG=/sys/kernel/security/tpm0/binary_bios_measurements
hex() { od -An -v -tx1 "$1" | tr -d ' \n'; }
# hex -> bytes with octal escapes only (a POSIX printf has no \x)
unhex() { h=$1; while [ -n "$h" ]; do r=${h#??}; printf "\\$(printf '%03o' "0x${h%"$r"}")"; h=$r; done; }
be16() { printf "\\$(printf '%03o' $(($1 >> 8)))\\$(printf '%03o' $(($1 & 255)))"; }
case "$1" in *[!a-z]*) echo "bad command" >&2; exit 2;; esac
for a in "${2-}" "${3-}"; do case "$a" in *[!0-9a-f]*) echo "arguments are lowercase hex" >&2; exit 2;; esac; done
mkdir -p "$D"; chmod 700 "$D"; cd "$D"
keys() {
  [ -s ek.ctx ] || tpm2_createek -c ek.ctx -G rsa -u ek.pub >/dev/null
  [ -s ak.ctx ] || tpm2_createak -C ek.ctx -c ak.ctx -G rsa -g sha256 -s rsassa -u ak.tpmt -f tpmt -n ak.name >/dev/null
  # the RSA endorsement certificate: from the TPM's own storage when it keeps one (index 0x01c00002), else from the
  # maker's service, which issues it for this EK (an AMD firmware TPM keeps none)
  [ -s ek.crt ] || tpm2_nvread -o ek.crt 0x1c00002 >/dev/null 2>&1 || rm -f ek.crt
  [ -s ek.crt ] || tpm2_getekcertificate -u ek.pub -o ek.crt >/dev/null 2>ek.err || { echo "no endorsement certificate: $(tail -c 200 ek.err)" >&2; rm -f ek.crt; exit 1; }
}
case "$1" in
  keys) keys; echo "ek-cert $(hex ek.crt)"; echo "aik-pub $(hex ak.tpmt)"; echo "aik-name $(hex ak.name)";;
  activate)
    keys
    { printf '\272\334\300\336\000\000\000\001'; be16 $((${#2} / 2)); unhex "$2"; be16 $((${#3} / 2)); unhex "$3"; } > cred.in
    # The policy session is a saved context the TPM keeps after this process ends, so it is flushed on every way out.
    # Under set -e it was left behind whenever policysecret or activatecredential failed (each try fails while the TPM
    # is in dictionary-attack lockout), and a host retrying every 30 s filled the TPM's session slots (0x905, out of
    # session handles) until no attach could start a session at all, lockout over or not. A session an earlier run
    # left in this directory is flushed before a new one starts.
    [ -s s.ctx ] && { tpm2_flushcontext s.ctx >/dev/null 2>&1 || true; }
    rm -f s.ctx
    trap '[ -s s.ctx ] && tpm2_flushcontext s.ctx >/dev/null 2>&1; rm -f s.ctx cred.in cred.out' EXIT
    tpm2_startauthsession --policy-session -S s.ctx >/dev/null
    tpm2_policysecret -S s.ctx -c e >/dev/null
    tpm2_activatecredential -c ak.ctx -C ek.ctx -i cred.in -o cred.out -P session:s.ctx >/dev/null
    tpm2_flushcontext s.ctx >/dev/null; rm -f s.ctx cred.in
    echo "credential $(hex cred.out)"; rm -f cred.out;;
  quote)
    keys
    tpm2_quote -c ak.ctx -l "$PCRS" -q "$2" -m attest.bin -s sig.bin -f plain >/dev/null
    echo "attest $(hex attest.bin)"; echo "sig $(hex sig.bin)"; echo "aik-pub $(hex ak.tpmt)"
    echo "pcr0 $(tpm2_pcrread sha256:0 | sed -n 's/.*0x\([0-9A-Fa-f]*\)$/\1/p' | tr A-F a-f)"
    echo "pcr2 $(tpm2_pcrread sha256:2 | sed -n 's/.*0x\([0-9A-Fa-f]*\)$/\1/p' | tr A-F a-f)";;
  log) echo "log $LOG";;
  # the host key's public half, as the image's host service left it for this boot (nothing on an ordinary system)
  hostkey) [ -s /run/enclave/host-key.pub ] && echo "host-key $(hex /run/enclave/host-key.pub)" || echo "host-key";;
  *) echo "unknown command" >&2; exit 2;;
esac
