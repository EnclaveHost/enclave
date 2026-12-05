# Edge settings for the control plane's reverse tunnels

The relay VM and the storage VM reach each of the four edges by an ssh connection that forwards ports back to them
(users `enclave-control-tunnel` and `enclave-storage-tunnel`, limited to their listen ports in
`/etc/ssh/sshd_config.d/7x-*.conf` on each edge). This directory holds what the edges need beyond that. Installed on
all four edges on 2026-12-05.

## The silent-session watchdog

`enclave-tunnel-watchdog.sh` with its service and timer (every 15 seconds) ends a tunnel session from whose client
no data has arrived for 75 seconds.

Why it exists. When a tunnel's client vanishes without closing its connection, the edge's sshd session keeps the
forwarded ports, the client's new connection is refused them (`remote port forwarding failed for listen port ...`,
restarting every minute), and the API is down on that edge until the old session ends. That happened on 2026-11-16
and again on 2026-12-05, when the NucBox's uplink changed under the running relay VM: all four edges, about 17
minutes.

Why sshd does not do it. `ClientAliveInterval 15` is set for both users (`69-enclave-tunnel-liveness.conf`, since
2026-10-23) and is in force (`sshd -T -C user=...`). OpenSSH 9.6 sends its probe only when the session has been
idle for the whole interval, and a session carrying ingress traffic never is, so the probe is never sent. On
2026-12-05 the sessions lived until the kernel gave up retransmitting (15 retries, about 15 minutes). Lowering
`net.ipv4.tcp_retries2` does not cover it either: with a proxy between client and edge (the relay VM now sits
behind two layers of user-mode networking) the edge's packets are acknowledged by the proxy while the client is
gone, and nothing ever times out. Tried on us-west and removed.

Why silence is a safe signal. A live client is never silent: with no traffic to answer it sends its own
keep-alive every 15 seconds (`ServerAliveInterval=15` in the tunnel units). The watchdog reads the kernel's own
"time since data last arrived" for the session's connection and looks only at the two tunnel users' sessions older
than the limit.

Measured (2026-12-05, one tunnel's connection silently dropped in the relay VM, as a lost path does): the watchdog
ended the stale session and a new connection held its ports 121 seconds after the cut. The other edges and the
storage tunnel's sessions were not touched.

Install on an edge:

    sudo install -m 755 enclave-tunnel-watchdog.sh /usr/local/sbin/enclave-tunnel-watchdog
    sudo install -m 644 enclave-tunnel-watchdog.service enclave-tunnel-watchdog.timer /etc/systemd/system/
    sudo systemctl daemon-reload && sudo systemctl enable --now enclave-tunnel-watchdog.timer

What it ended and when: `journalctl -t enclave-tunnel-watchdog`.
