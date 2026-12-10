#!/bin/sh
# Masquerades the lab client networks towards the probe network. Arguments are extra MASQUERADE
# options: none keeps source ports where it can (endpoint-independent mapping), --random-fully
# picks a new port for every destination (address-and-port-dependent mapping).
set -eu
iptables -t nat -A POSTROUTING -s 10.78.0.0/16 -d 10.77.0.0/24 -j MASQUERADE "$@"
iptables -t nat -S POSTROUTING
trap 'exit 0' TERM INT
while :; do
  sleep 3600 &
  wait $!
done
