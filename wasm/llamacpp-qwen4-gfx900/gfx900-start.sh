#!/bin/sh
# gfx900-start.sh: (re)start Qwen4-35B-A3B on the llama.cpp engine for gfx900 cards, and the adapter eyesoff-ai talks to.
#   engine  127.0.0.1:18592  system unit gfx900-engine   (llama-server from live/, cards given as render nodes below)
#   adapter 127.0.0.1:18591  system unit gfx900-adapter  (/api/generate, /v1/models)
# Transient units: they do not come back after a reboot, run this again. Only the named cards are visible to the engine: with a dead card
# in the machine any ROCm process that sees it hangs for good.
set -e
E=$HOME/gfx900-engine; L=$E/live; B=$HOME/ruby-gfx900; NODES=${NODES:-"renderD131 renderD133"}
LOG=$HOME/.local/state/gfx900-engine; mkdir -p "$LOG"
sudo -n systemctl stop gfx900-adapter gfx900-engine 2>/dev/null || true
sudo -n systemctl reset-failed gfx900-adapter gfx900-engine 2>/dev/null || true
[ -f "$LOG/server.log" ] && mv "$LOG/server.log" "$LOG/server.log.prev"
DEV=""; for n in $NODES; do DEV="$DEV -p DeviceAllow=/dev/dri/$n"; done
# the table of the model into the page cache
cat "$HOME/eyesoff-llm/qwen4-35b-a3b-q4kxl/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf" > /dev/null
sudo -n systemd-run --unit=gfx900-engine --uid="$(id -un)" --gid="$(id -gn)" -p Restart=on-failure -p RestartSec=15s \
  -p StandardOutput=file:"$LOG/server.log" -p StandardError=file:"$LOG/server.log" -p DevicePolicy=closed -p DeviceAllow=/dev/kfd $DEV \
  --setenv=HOME="$HOME" "$L/in-live.sh" llama-server \
  -m /models/qwen4-35b-a3b-q4kxl/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf --alias qwen4-35b-a3b -ngl 99 -sm layer -ts 23,19 -t 4 \
  -c 32768 -np 1 -ub 1024 -bs --load-mode mmap --lazy-mode off --cache-ram 0 --no-webui \
  --shard /drafts/mtp-1207-q8.gguf --spec-type draft-mtp --spec-draft-n-max 6 --spec-draft-lookup 23 --host 127.0.0.1 --port 18592
sudo -n systemd-run --unit=gfx900-adapter --uid="$(id -un)" --gid="$(id -gn)" -p Restart=always -p RestartSec=5s \
  /usr/bin/python3 -I "$L/generate-adapter.py" 18591 18592
# the first long prompts after a start wait for card memory (4.5 to 5.4 s for 5,100 tokens, then 4.2): two of them now, before anybody asks
/usr/bin/python3 -I "$L/warm-start.py" 18592
