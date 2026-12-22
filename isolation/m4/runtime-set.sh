#!/bin/sh
# The runtime directory a plane executes from, and the digest the SVSM must be built to admit it under.
#
#   runtime-set.sh compose <rtdir>   create rtdir and fill it: the wasmtime ELF, every shared library ldd resolves
#                                    for it, the ELF interpreter, and runtime.json (the RuntimeID's source)
#   runtime-set.sh digest <rtdir>    print "rtset <sha256> bytes=<n> members=<k> elf=<e>" - the sha256 is the
#                                    ENCLAVE_RUNTIME_SHA256 entry for the plane that carries this directory as /rt
#
# ONE composition, used by build-plane-guest.sh, build-admit-guest.sh and test-rtset.sh, so the test covers the
# directory the guests actually carry. The digest is computed by m4/rtset.c, which is guest/rtset.h built for the
# host - the same code the plane stages the set with - so the digest the SVSM is built with and the bytes the plane
# hands it come from one implementation. See guest/rtset.h for the format.
#
# ldd decides the library list here, and ldd is only the build host's opinion. What the plane actually maps is
# checked where it counts, inside the running plane (planeinit's maps check): every executable file the runtime
# maps must be a member, and every ELF member must be mapped - so a library this list missed, or one it carries
# that nothing loads, stops the plane from serving rather than going unnoticed.
set -e
here=$(cd "$(dirname "$0")" && pwd)
cmd=${1:-}; rt=${2:-}
[ -n "$rt" ] || { echo "usage: runtime-set.sh compose|digest <rtdir>" >&2; exit 2; }

case "$cmd" in
compose)
  # The set is the WHOLE directory, so it must start empty: a leftover file would be admitted with the rest.
  if [ -e "$rt" ] && [ -n "$(ls -A "$rt")" ]; then
    echo "runtime-set.sh: $rt is not empty; the set is every file in it, so it must start empty" >&2; exit 2
  fi
  mkdir -p "$rt"
  if [ -n "${NN_RUNTIME_DIR:-}" ]; then
    # A runtime built with wasi-nn and the ggml backends (the shared runtime's model-volume preloads): its OWN directory
    # holds wasmtime, the libraries it links, its loader and backends/. The set takes the ELF, what ldd resolves from
    # that directory, its loader and the CPU backend ONLY (never the Shield GPU backend), and every probe runs the
    # composed set through its own loader. nn-ggml.enabled only after a graph really preloads and loads by name.
    src=$NN_RUNTIME_DIR
    [ -x "$src/wasmtime" ] && [ -r "$src/ld-linux-x86-64.so.2" ] && [ -r "$src/backends/libggml-cpu.so" ] || {
      echo "runtime-set.sh: NN_RUNTIME_DIR=$src holds no wasmtime, loader and backends/libggml-cpu.so" >&2; exit 2; }
    cp -L "$src/wasmtime" "$rt/wasmtime"
    # resolved by the runtime's own loader, not the build machine's ldd: ldd is a shell script, and with a directory that
    # holds its own libc on LD_LIBRARY_PATH the shell itself loads that libc (a build on another distribution failed so)
    "$src/ld-linux-x86-64.so.2" --library-path "$src" --list "$src/wasmtime" | awk '/=>/ {print $3}' | while read -r lib; do cp -L "$lib" "$rt/"; done
    cp -L "$src/ld-linux-x86-64.so.2" "$rt/"
    mkdir "$rt/backends"
    cp -L "$src/backends/libggml-cpu.so" "$rt/backends/"
    pt=$(mktemp -d)
    trap 'rm -rf "$pt"' EXIT
    printf '#!/bin/sh\nexec "%s/ld-linux-x86-64.so.2" --library-path "%s" "%s/wasmtime" "$@"\n' "$rt" "$rt" "$rt" > "$pt/wasmtime"
    chmod 0755 "$pt/wasmtime"
    "$here/../contract/runtime-identity.sh" "$pt/wasmtime" > "$rt/runtime.json"
    for feature in set mem64; do
      if "$here/probe-$feature.sh" "$pt/wasmtime" > "$rt/$feature.enabled.tmp"; then
        mv "$rt/$feature.enabled.tmp" "$rt/$feature.enabled"
      else
        rm -f "$rt/$feature.enabled.tmp"
      fi
    done
    if "$here/probe-nn-ggml.sh" "$rt" > "$pt/nn-ggml.enabled"; then
      mv "$pt/nn-ggml.enabled" "$rt/nn-ggml.enabled"
    else
      echo "runtime-set.sh: NN_RUNTIME_DIR's runtime did not preload and serve a ggml graph; no nn-ggml.enabled" >&2
    fi
  else
  W=$(command -v wasmtime)
  cp -L "$W" "$rt/wasmtime"
  "$here/../contract/runtime-identity.sh" "$W" > "$rt/runtime.json"
  # Measured launch policy, generated only after a real SET worker executes.
  # Old runtimes keep their existing launch path; no optimistic capability bit.
  for feature in set mem64; do
    if "$here/probe-$feature.sh" "$W" > "$rt/$feature.enabled.tmp"; then
      mv "$rt/$feature.enabled.tmp" "$rt/$feature.enabled"
    else
      rm -f "$rt/$feature.enabled.tmp"
    fi
  done
  # "=> not found" makes $3 the word "not", and the cp of it fails the build, which is the right outcome.
  ldd "$W" | awk '/=>/ {print $3}' | while read -r lib; do cp -L "$lib" "$rt/"; done
  cp -L /lib64/ld-linux-x86-64.so.2 "$rt/" 2>/dev/null || cp -L /lib/ld-linux-x86-64.so.2 "$rt/"
  fi
  ;;
digest)
  [ -d "$rt" ] || { echo "runtime-set.sh: no directory $rt" >&2; exit 2; }
  t=$(mktemp -d)
  trap 'rm -rf "$t"' EXIT
  gcc -O2 -Wall -Wextra -Werror -o "$t/rtset" "$here/rtset.c"
  "$t/rtset" encode "$rt" > "$t/enc" || { echo "runtime-set.sh: the set in $rt was REFUSED (above)" >&2; exit 1; }
  "$t/rtset" list "$rt" > "$t/list"
  sha=$(sha256sum "$t/enc" | cut -c1-64)
  bytes=$(stat -c %s "$t/enc")
  set -- $(tail -1 "$t/list")      # total <n> members <k> elf <e>
  [ "$2" = "$bytes" ] || { echo "runtime-set.sh: encoded $bytes bytes, the scan said $2" >&2; exit 1; }
  echo "rtset $sha bytes=$bytes members=$4 elf=$6"
  ;;
*) echo "usage: runtime-set.sh compose|digest <rtdir>" >&2; exit 2 ;;
esac
