#!/bin/sh
# /usr/local/sbin/enclave-tunnel-watchdog - on an edge: end reverse-tunnel sessions whose client has gone silent.
#
# The relay VM and the storage VM reach each edge by an ssh connection that forwards ports back to them. When such a
# client vanishes without closing (its uplink changed, its path died, a proxy in between kept the connection open),
# the edge's sshd session keeps the forwarded ports, and the client's new connection is refused them ("remote port
# forwarding failed"): the API is down on that edge until the old session ends. sshd's own ClientAliveInterval is set
# for these users and does not end it: OpenSSH 9.6 only probes when the session has been idle for the whole interval,
# and a session carrying ingress traffic never is (2026-12-05: 15 minutes of outage, until the kernel gave up).
#
# A live client is never silent: with no traffic it sends its own keep-alive every 15 seconds. So a session from
# which no data has arrived for LIMIT_MS (default 75 s) is dead, whatever the TCP layer says, and is ended by
# process id. Only sessions of the two tunnel users are looked at, and only ones older than the limit.
set -u
LIMIT=${LIMIT_MS:-75000}
PORTS=$(sshd -T 2>/dev/null | awk '$1 == "port" { print $2 }'); [ -n "$PORTS" ] || PORTS=22
for P in $(pgrep -f '^sshd: (enclave-control-tunnel|enclave-storage-tunnel)$'); do
  AGE=$(ps -o etimes= -p "$P" 2>/dev/null | tr -d ' '); [ -n "$AGE" ] && [ $((AGE * 1000)) -gt "$LIMIT" ] || continue
  SILENT=
  for PORT in $PORTS; do
    R=$(ss -tiHnp state established "( sport = :$PORT )" 2>/dev/null | paste - - | grep "pid=$P," | grep -oE 'lastrcv:[0-9]+' | cut -d: -f2 | sort -n | head -n 1)
    [ -n "$R" ] && SILENT=$R
  done
  [ -n "$SILENT" ] && [ "$SILENT" -gt "$LIMIT" ] || continue
  U=$(ps -o args= -p "$P" | sed 's/^sshd: //')
  logger -t enclave-tunnel-watchdog "ending session $P of $U: nothing from its client for $((SILENT / 1000)) s"
  kill "$P" 2>/dev/null
done
exit 0
