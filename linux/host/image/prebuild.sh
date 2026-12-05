#!/bin/sh
# linux/host/image/prebuild.sh OUT_DIR - the host image's bundled parts, from this source tree: needs node (with this
# tree's node_modules) and Go. Prints each file's SHA-256, so a build that takes them from another machine can be
# compared with one that made them itself.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$1"; OUT=$(cd "$1" && pwd)
node "$HERE/bundle.mjs" "$OUT"
# the Enclave network's circuits: WireGuard in one static process, no kernel interface (network/wg)
(cd "$HERE/../../../network/wg" && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOFLAGS=-buildvcs=false go build -trimpath -o "$OUT/enclave-wg" ./cmd/enclave-wg)
chmod 755 "$OUT/enclave-wg"
(cd "$OUT" && sha256sum leased.bundle.mjs operator-sign.mjs privacy-agent.mjs windows-circuit-worker.mjs ingress-thread.mjs enclave-wg)
