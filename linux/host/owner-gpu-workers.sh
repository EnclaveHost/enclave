#!/bin/sh
# linux/host/owner-gpu-workers.sh start|stop|status - run in the machine OWNER's system on a Linux Shield host (the
# guest that holds the cards, owner-guest.sh): one Shield worker per card, for the shares of those cards the host sells
# to leased apps (linux/host/leased.mjs gpu-cards). An app never receives a card. The host's share switch (vsockrelay
# -share) sends a leased guest that booked a share of card N to vsock port 9730+N of this system, where a forwarder
# (local-forward, the one `enclave run` uses) hands it to card N's worker on 127.0.0.1:19730+N. The worker sees only
# what the guest's engine sends it: masked products under Shield, or plain work where the app turned masking off.
#
# Settings (environment):
#   WORKER    the Shield worker binary (a Vulkan build has shaders/ beside it and takes SHIELDED_VK_DEVICE)
#   FORWARD   the local-forward binary (cli/run-local.mjs builds it: <cache>/bin/local-forward)
#   CARDS     the card indices, as the worker numbers its devices (default 0 1 ... N-1 for the N Vulkan cards found)
#   VRAM_GB   what each worker may hold on its card (default 15 of a 16 GB card)
# The card list must be the host's gpu-cards in the same order: share N is card N here.
set -eu
CMD=${1:-status}
PORT_BASE=9730 TCP_BASE=19730
LOGS=${XDG_STATE_HOME:-$HOME/.local/state}/enclave/gpu-shares
unit() { echo "enclave-gpu-share-$1"; }
cards() {
  if [ -n "${CARDS:-}" ]; then echo "$CARDS"; return; fi
  n=$(vulkaninfo --summary 2>/dev/null | grep -c 'deviceType *= PHYSICAL_DEVICE_TYPE_DISCRETE_GPU' || true)
  [ "$n" -gt 0 ] || { echo "no discrete Vulkan card found: set CARDS" >&2; exit 1; }
  seq 0 $((n - 1)) | tr '\n' ' '
}
case "$CMD" in
  start)
    : "${WORKER:?WORKER is the Shield worker binary}" "${FORWARD:?FORWARD is the local-forward binary}"
    [ -x "$WORKER" ] && [ -x "$FORWARD" ] || { echo "WORKER and FORWARD must be executable" >&2; exit 1; }
    mkdir -p "$LOGS"; routes=""
    for c in $(cards); do
      case "$c" in ''|*[!0-9]*) echo "card $c: an index" >&2; exit 1;; esac
      [ "$c" -lt 16 ] || { echo "card $c: at most 16 cards" >&2; exit 1; }
      systemctl --user stop "$(unit "$c")" 2>/dev/null || true
      systemd-run --user --unit="$(unit "$c")" --collect -q -p Restart=always -p RestartSec=5 \
        -p "StandardOutput=file:$LOGS/card-$c.log" -p "StandardError=file:$LOGS/card-$c.log" \
        -E "SHIELDED_VK_DEVICE=$c" -E CUDA_VISIBLE_DEVICES="$c" -E SHIELDED_GRAPH_CACHE_ENTRIES=4096 \
        "$WORKER" --host 127.0.0.1 --port $((TCP_BASE + c)) --vram-gb "${VRAM_GB:-15}"
      routes="$routes -route $((PORT_BASE + c))=127.0.0.1:$((TCP_BASE + c))"
    done
    systemctl --user stop "$(unit routes)" 2>/dev/null || true
    # -cid 2: only the host (its share switch) may connect; it checked which guest is asking and for which card
    # shellcheck disable=SC2086
    systemd-run --user --unit="$(unit routes)" --collect -q -p Restart=always -p RestartSec=5 \
      -p "StandardOutput=file:$LOGS/routes.log" -p "StandardError=file:$LOGS/routes.log" "$FORWARD" -cid 2 $routes
    echo "started: cards $(cards), vsock ports $PORT_BASE+N"
    ;;
  stop)
    # the card workers and the forwarder only: not a unit that runs this script (enclave-gpu-share-workers.service)
    for u in $(systemctl --user list-units --plain --no-legend 'enclave-gpu-share-*' | awk '{ print $1 }' | grep -E '^enclave-gpu-share-([0-9]+|routes)\.service$'); do systemctl --user stop "$u"; done
    echo stopped
    ;;
  status)
    systemctl --user list-units --plain --no-legend 'enclave-gpu-share-*' | grep -E '^enclave-gpu-share-([0-9]+|routes)\.service' || true
    ;;
  *) echo "usage: $0 start|stop|status" >&2; exit 2;;
esac
