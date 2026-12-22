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
# the switch between the owner's system and the app guests the owner launches (docs/design/linux-shield-local-run.md)
(cd "$HERE/../../../isolation/m2" && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOFLAGS=-buildvcs=false go build -trimpath -ldflags='-s -w -buildid=' -o "$OUT/vsockrelay" ./cmd/vsockrelay)
chmod 755 "$OUT/vsockrelay"
# Node itself: the official build of the release line the platform's other hosts run, pinned by digest. (Ubuntu's own
# package is Node 18, and the network agent needs a newer one: found on the NucBox, 2026-12-06, where it stopped at
# "node:stream does not provide an export named duplexPair".)
NODE_V=v22.23.5; NODE_SHA=cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
curl -fsSL --max-time 300 -o "$T/node.tar.xz" "https://nodejs.org/dist/$NODE_V/node-$NODE_V-linux-x64.tar.xz"
echo "$NODE_SHA  $T/node.tar.xz" | sha256sum -c - >/dev/null
tar -xJf "$T/node.tar.xz" -C "$T" "node-$NODE_V-linux-x64/bin/node"
install -m 755 "$T/node-$NODE_V-linux-x64/bin/node" "$OUT/node"
# wasmtime, for the one thing this host runs under it: the compute measurement (leased.mjs measureHostCompute), with
# the fleet's probe beside the lease service. The official release build, pinned by digest.
WT_V=v51.0.0; WT_SHA=a18020674fac4107f329bc9ed720ea9c88e4b30a61e8a527787bcce051123d32
curl -fsSL --max-time 300 -o "$T/wasmtime.tar.xz" "https://github.com/bytecodealliance/wasmtime/releases/download/$WT_V/wasmtime-$WT_V-x86_64-linux.tar.xz"
echo "$WT_SHA  $T/wasmtime.tar.xz" | sha256sum -c - >/dev/null
tar -xJf "$T/wasmtime.tar.xz" -C "$T" "wasmtime-$WT_V-x86_64-linux/wasmtime"
install -m 755 "$T/wasmtime-$WT_V-x86_64-linux/wasmtime" "$OUT/wasmtime"
PROBE_SHA=20deffce2d6f5d747ded48899e58d81bb290775cc59c2e7ad5e7be8341c71c36
install -m 644 "$HERE/../../../metal/flops-probe.wasm" "$OUT/flops-probe.wasm"
echo "$PROBE_SHA  $OUT/flops-probe.wasm" | sha256sum -c - >/dev/null
(cd "$OUT" && sha256sum node wasmtime flops-probe.wasm leased.bundle.mjs operator-sign.mjs privacy-agent.mjs windows-circuit-worker.mjs ingress-thread.mjs enclave-wg vsockrelay)
