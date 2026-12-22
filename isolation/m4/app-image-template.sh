#!/bin/sh
# The M4a image TEMPLATE: everything in a per-app guest's measured initramfs EXCEPT the app - the init, the front,
# the runtime set (runtime-set.sh, the same composition the plane admits), the guest modules and the empty mount
# points. assemble-app-image.sh adds one app to it; build-app-guest.sh does both; domain-release.sh publishes the
# template so a verifier can reassemble the same image from pinned files instead of from this host's binaries.
#
#   usage: app-image-template.sh <dir>     (dir must not exist or be empty)
set -e
here=$(cd "$(dirname "$0")" && pwd)
m2=$here/../m2
t=${1:?usage: app-image-template.sh <dir>}
if [ -e "$t" ] && [ -n "$(ls -A "$t")" ]; then echo "app-image-template.sh: $t is not empty" >&2; exit 2; fi
mkdir -p "$t"
# init links musl (MIT), never glibc (Codex, 2026-09-25): musl built by m2/build-musl.sh from a pinned, signature-checked
# source into this user's cache, compiled with the host's /usr/bin/gcc named explicitly (the image's init bytes are a
# function of both; a change in either fails the install's reproduction gate, closed). Besides musl, the link takes only
# GCC's crtbeginS.o/crtendS.o (GCC Runtime Library Exception). The predictor never rebuilds init: it reads the
# release's own template (assemble-app-image.sh copies it as it is).
MUSL=${MUSL_PREFIX:-$HOME/.cache/enclave-isolation/musl-1.2.6}
[ -r "$MUSL/lib/musl-gcc.specs" ] && [ -r "$MUSL/lib/libc.a" ] || {
  echo "app-image-template.sh: no musl at $MUSL (build it with: sh isolation/m2/build-musl.sh)" >&2; exit 2; }
# gcc honours CPATH/C_INCLUDE_PATH/LIBRARY_PATH/GCC_EXEC_PREFIX/COMPILER_PATH from its environment, and CPATH acts as
# -I, searched BEFORE the specs' musl headers: none of them may reach the measured init (enclave-e3's L1)
env -u CPATH -u C_INCLUDE_PATH -u LIBRARY_PATH -u GCC_EXEC_PREFIX -u COMPILER_PATH \
  /usr/bin/gcc -specs "$MUSL/lib/musl-gcc.specs" -static -O2 -o "$t/init" "$m2/dominit.c"
# ...and it IS a static musl binary: no program interpreter, no shared library, nothing of glibc
if readelf -lW "$t/init" | grep -q INTERP || readelf -dW "$t/init" | grep -q "(NEEDED)" \
   || strings -a "$t/init" | grep -qiE "glibc|GLIBC_"; then
  echo "app-image-template.sh: $t/init is not a static musl binary; refusing" >&2; exit 2
fi
# static and byte-reproducible for a given Go toolchain, so the measurement is predictable. GOFLAGS is CLEARED: a caller's
# environment must never decide what the measured front is (a lab's -tags releaselab reaching a production guestd would
# build lab fronts; enclave-99). A LAB front is asked for by name, ISOLATION_LAB_FRONT=1, and only builds with the lab
# pins present (m2/release/labpins/, written by m2/lab-release/run-lab.sh).
tags=""
if [ "${ISOLATION_LAB_FRONT:-}" = 1 ]; then
  [ -f "$m2/release/labpins/ca.pem" ] && [ -f "$m2/release/labpins/release-key.hex" ] || {
    echo "app-image-template.sh: ISOLATION_LAB_FRONT=1 without lab pins in $m2/release/labpins" >&2; exit 2; }
  tags="-tags=releaselab"
  echo "app-image-template.sh: building a LAB front (lab relay, lab CA, lab release key): not a production image" >&2
fi
if [ "${ISOLATION_DIRECT_BOOTSTRAP:-}" = 1 ]; then
  [ "${ISOLATION_LAB_FRONT:-}" != 1 ] || { echo "direct bootstrap and legacy lab pins cannot be combined" >&2; exit 2; }
  tags="-tags=bootstrapdirect"
  echo "app-image-template.sh: building owner-committed direct bootstrap front" >&2
fi
if [ "${ISOLATION_BOOTSTRAP_PORT_LAB:-}" = 1 ]; then
  [ "${ISOLATION_DIRECT_BOOTSTRAP:-}" = 1 ] || { echo "bootstrap port lab requires direct bootstrap" >&2; exit 2; }
  tags="-tags=bootstrapdirect,bootstrapportlab"
  echo "app-image-template.sh: isolated hardware test ports; production chain and trust roots retained" >&2
fi
if [ "${ISOLATION_LOCAL_RUN:-}" = 1 ]; then
  [ -z "$tags" ] || { echo "a local-run front cannot be combined with a lab or bootstrap front" >&2; exit 2; }
  tags="-tags=localrun"
  echo "app-image-template.sh: building a LOCAL-RUN front (config from the measured bundle, no deployment): not a production image" >&2
fi
(cd "$m2" && GOFLAGS= CGO_ENABLED=0 go build $tags -trimpath -buildvcs=false -ldflags='-s -w -buildid=' -o "$t/front" ./front)
mkdir -p "$t/proc" "$t/sys" "$t/dev" "$t/tmp"
"$here/runtime-set.sh" compose "$t/rt"
if [ "${LOCAL_DEBUG_CONSOLE:-}" = 1 ]; then
  [ "${ISOLATION_LOCAL_RUN:-}" = 1 ] || { echo "app-image-template.sh: the debug console is for local-run images only" >&2; exit 2; }
  printf '1\n' > "$t/rt/local-debug-console"
  echo "app-image-template.sh: DEBUG image: the app's output is visible on the guest console" >&2
fi
# `enclave run --forward` (local-run images only): the measured list of TCP destinations this guest may reach, and
# the root broker that carries them out over vsock (m2/localbridge). LOCAL_ROUTES_FILE: "name ip port vsockPort" lines.
if [ -n "${LOCAL_ROUTES_FILE:-}" ]; then
  [ "${ISOLATION_LOCAL_RUN:-}" = 1 ] || { echo "app-image-template.sh: routes are for local-run images only" >&2; exit 2; }
  [ -r "$LOCAL_ROUTES_FILE" ] && grep -qvE '^[a-z0-9][a-z0-9.-]{0,252} 127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3} [0-9]{1,5} [0-9]{4,5}$' "$LOCAL_ROUTES_FILE" && {
    echo "app-image-template.sh: LOCAL_ROUTES_FILE lines are 'name 127.x.y.z port vsockPort'" >&2; exit 2; }
  cp "$LOCAL_ROUTES_FILE" "$t/rt/local-routes"
  (cd "$m2" && GOFLAGS= CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags='-s -w -buildid=' -o "$t/localbridge" ./localbridge)
  echo "app-image-template.sh: $(wc -l < "$LOCAL_ROUTES_FILE") local route(s) and their broker added: not a production image" >&2
fi
# `enclave run --plain-gpu` with no Shield (local-run images only, docs/design/linux-shield-local-run.md): the lines
# init reads from /rt/plain-local, naming the host's plain engine copies the model's sessions open on. Measured.
if [ -n "${PLAIN_LOCAL_ENV_FILE:-}" ]; then
  [ "${ISOLATION_LOCAL_RUN:-}" = 1 ] || { echo "app-image-template.sh: plain engine copies are for local-run images only" >&2; exit 2; }
  [ -z "${SHIELD_LOCAL_BACKEND:-}" ] || { echo "app-image-template.sh: --plain-gpu without Shield, or --shield-plain-gpu with it, not both" >&2; exit 2; }
  [ -f "$t/rt/nn-ggml.enabled" ] || { echo "app-image-template.sh: plain engine copies need the model runtime (NN_RUNTIME_DIR)" >&2; exit 2; }
  [ -r "$PLAIN_LOCAL_ENV_FILE" ] && [ "$(wc -c < "$PLAIN_LOCAL_ENV_FILE")" -le 2000 ] || { echo "app-image-template.sh: PLAIN_LOCAL_ENV_FILE unreadable or over 2000 bytes" >&2; exit 2; }
  grep -q '^ENCLAVE_NN_PLAIN_ADDR=' "$PLAIN_LOCAL_ENV_FILE" || { echo "app-image-template.sh: PLAIN_LOCAL_ENV_FILE names no ENCLAVE_NN_PLAIN_ADDR" >&2; exit 2; }
  cp "$PLAIN_LOCAL_ENV_FILE" "$t/rt/plain-local"
  echo "app-image-template.sh: plain engine copies for the model's sessions: not a production image" >&2
fi
# `enclave run --shield` (local-run images only): the Shield backend, the model's calibration and a one-route broker.
# SHIELD_LOCAL_BACKEND = libggml-shielded.so, SHIELD_LOCAL_CALIB = <volume>.calib, SHIELD_LOCAL_SPEC = the line init
# reads from /rt/shield-local ("port reserveBytes vramBytes calibName threads refillThreads"). All of it is measured.
# The production broker and the Shield release template are untouched; a CPU runtime set still carries no backend.
if [ -n "${SHIELD_LOCAL_BACKEND:-}" ]; then
  [ "${ISOLATION_LOCAL_RUN:-}" = 1 ] || { echo "app-image-template.sh: the local Shield backend is for local-run images only" >&2; exit 2; }
  [ -f "$t/rt/nn-ggml.enabled" ] || { echo "app-image-template.sh: the local Shield backend needs the model runtime (NN_RUNTIME_DIR)" >&2; exit 2; }
  [ -r "$SHIELD_LOCAL_BACKEND" ] && [ -r "${SHIELD_LOCAL_CALIB:-}" ] || { echo "app-image-template.sh: SHIELD_LOCAL_BACKEND / SHIELD_LOCAL_CALIB unreadable" >&2; exit 2; }
  printf '%s\n' "${SHIELD_LOCAL_SPEC:-}" | grep -qE '^[0-9]{4,5} [0-9]+ [0-9]+ [a-z0-9][a-z0-9._-]{0,63} [0-9]{1,2} [0-9]{1,2}$' || {
    echo "app-image-template.sh: SHIELD_LOCAL_SPEC is 'port reserveBytes vramBytes calibName threads refillThreads'" >&2; exit 2; }
  mkdir -p "$t/rt/backends" "$t/rt/calib"
  cp "$SHIELD_LOCAL_BACKEND" "$t/rt/backends/libggml-shielded.so"
  cp "$SHIELD_LOCAL_CALIB" "$t/rt/calib/$(printf '%s' "$SHIELD_LOCAL_SPEC" | cut -d' ' -f4).calib"
  printf '%s\n' "$SHIELD_LOCAL_SPEC" > "$t/rt/shield-local"
  # optional further engine settings (SHIELDED_NAME=value lines; init takes SHIELDED_* names only)
  if [ -n "${SHIELD_LOCAL_ENV_FILE:-}" ]; then
    [ -r "$SHIELD_LOCAL_ENV_FILE" ] && [ "$(wc -c < "$SHIELD_LOCAL_ENV_FILE")" -le 8000 ] || { echo "app-image-template.sh: SHIELD_LOCAL_ENV_FILE unreadable or over 8000 bytes" >&2; exit 2; }
    cp "$SHIELD_LOCAL_ENV_FILE" "$t/rt/shield-local-env"
  fi
  (cd "$m2" && GOFLAGS= CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags='-s -w -buildid=' -o "$t/shieldbroker" ./shieldbroker-local)
  echo "app-image-template.sh: local Shield backend and one-route broker added: not a production image" >&2
fi
# Capability is part of the pinned release, checked by the predictor before
# admitting a V3 port bundle to this front. Older releases carry no marker.
printf '1\n' > "$t/rt/protected-ports.enabled"
# Encrypted volumes (isolation/m2/encvol): the engine is compiled into /front (rclone v1.67.0's crypt cipher, vendored,
# and a native S3 sync); this marker states that the init and front in this image carry the volume trailer and plane.
# guestd reports it as supports.encVolumes and the supervisor admits encVolumes configs only where it is set.
printf '1\n' > "$t/rt/encvol.enabled"
if [ "${ISOLATION_DIRECT_BOOTSTRAP:-}" = 1 ]; then printf '1\n' > "$t/rt/direct-bootstrap.enabled"; fi
if [ "${ISOLATION_BOOTSTRAP_PORT_LAB:-}" = 1 ]; then printf '19443 19445 19446\n' > "$t/rt/bootstrap-lab-ports"; fi
# The guest kernel's module tree is named after the GUEST kernel, not the host's: see ../m1/domain.env.
. "$here/../m1/domain.env"
M=${GUEST_MODULES:-/lib/modules/$GUEST_KREL}/kernel
cp "$M/net/vmw_vsock/vsock.ko.zst" "$M/net/vmw_vsock/vmw_vsock_virtio_transport_common.ko.zst" \
   "$M/net/vmw_vsock/vmw_vsock_virtio_transport.ko.zst" \
   "$M/drivers/virt/coco/guest/tsm_report.ko.zst" "$M/drivers/virt/coco/sev-guest/sev-guest.ko.zst" "$t/"
# Model volumes (m2/modelvol.h): the release's PINNED table (MODEL_VOLUME_TABLE, from `metal/volumes.mjs table`: name,
# dm-verity root, salt, geometry, image bytes, preload, graph, distribution pin) and the device-mapper modules init
# mounts them with. Measured with the rest of the template, so adding a model is a release decision; a deployment can
# only ever mount a name this table pins, against the root it pins. No table: no capability, nothing added.
if [ -n "${MODEL_VOLUME_TABLE:-}" ]; then
  awk 'BEGIN { ok = 1 }
       { if (NF != 11 || $0 ~ /  / || $1 !~ /^[a-z0-9][a-z0-9._-]*$/ || length($1) > 64 || length($2) != 64 || $2 !~ /^[0-9a-f]+$/ ||
             $3 !~ /^[0-9a-f]+$/ || length($3) % 2 || length($3) > 256 || $4 != 4096 || $5 != 4096 || $6 !~ /^[1-9][0-9]*$/ ||
             $7 !~ /^[1-9][0-9]*$/ || $7 + 0 <= $6 + 0 || $8 !~ /^[1-9][0-9]*$/ || $8 % 4096 != 0 || $8 + 0 <= ($7 + 0) * 4096 ||
             $9 !~ /^(ggml|sd|none)$/ || (($9 == "none") != ($10 == "-")) || length($11) != 64 || $11 !~ /^[0-9a-f]+$/ || seen[$1]++) ok = 0 }
       END { exit !ok }' "$MODEL_VOLUME_TABLE" || { echo "app-image-template.sh: MODEL_VOLUME_TABLE is not a model-volume table" >&2; exit 2; }
  [ "$(tail -c1 "$MODEL_VOLUME_TABLE" | od -An -c | tr -d ' ')" = '\n' ] || { echo "app-image-template.sh: the table must end in a newline" >&2; exit 2; }
  cp "$MODEL_VOLUME_TABLE" "$t/rt/model-volumes.table"
  chmod 0444 "$t/rt/model-volumes.table"
  cp "$M/drivers/md/dm-mod.ko.zst" "$M/drivers/md/dm-bufio.ko.zst" "$M/drivers/md/dm-verity.ko.zst" \
     "$M/lib/reed_solomon/reed_solomon.ko.zst" "$t/"
fi
