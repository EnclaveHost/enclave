#!/bin/sh
# in-live.sh CMD...: run CMD of live/bin as this user in the ROCm 6.3.4 root of ~/ruby-gfx900 (not written). The unit that starts it limits the cards.
E=$HOME/gfx900-engine; B=$HOME/ruby-gfx900; U=$(id -u); G=$(id -g); VG=$(getent group video | cut -d: -f3); RG=$(getent group render | cut -d: -f3)
M=$E/live/mnt; mkdir -p "$M" "$E/live/up" "$E/live/work"
exec sudo -n unshare -m --propagation private sh -c "
  set -e
  mount -t overlay overlay -o lowerdir=$E/shim:$B/build-layer/x:$B/rootfs,upperdir=$E/live/up,workdir=$E/live/work $M
  mkdir -p $M/live $M/models $M/drafts
  mount --rbind /dev $M/dev; mount --rbind /sys $M/sys; mount -t proc proc $M/proc; mount -t tmpfs -o mode=1777 tmp $M/tmp
  mount --bind $E/live/bin $M/live; mount -o remount,bind,ro $M/live
  mount --bind $HOME/eyesoff-llm $M/models; mount -o remount,bind,ro $M/models
  mount --bind $B/rootfs/drafts $M/drafts; mount -o remount,bind,ro $M/drafts
  exec chroot --userspec=$U:$G --groups=$VG,$RG $M /usr/bin/env -i PATH=/live:/usr/bin:/bin HOME=/tmp LD_LIBRARY_PATH=/live:/opt/rocm/lib $(cat "$E/live/engine.env") \"\$@\"" sh "$@"
