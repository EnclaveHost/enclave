#!/bin/sh
# Printed on the host's screen once the guest is running, so the last line there is not a driver message that looks
# like a stall: this screen is the host's, and the owner's system never appears on it.
sleep 20
[ -e /run/enclave-owner-guest/running ] || exit 0
echo "[enclave owner guest] Your system is running as a guest. This screen belongs to the host and stays as it is:"
echo "[enclave owner guest] reach your system over the network. One press of the power button shuts both down."
