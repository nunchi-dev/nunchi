#!/bin/sh
# Masquerades the lab client networks towards the probe network. Arguments are extra MASQUERADE
# options: none keeps source ports where it can (endpoint-independent mapping), --random-fully
# picks a new port for every destination (address-and-port-dependent mapping).
set -eu
# The second address of nunchi-server is behind its first one.
ip route add 10.79.0.0/24 via 10.77.0.12
for net in 10.77.0.0/24 10.79.0.0/24; do
  iptables -t nat -A POSTROUTING -s 10.78.0.0/16 -d "$net" -j MASQUERADE "$@"
done
iptables -t nat -S POSTROUTING
trap 'exit 0' TERM INT
while :; do
  sleep 3600 &
  wait $!
done
