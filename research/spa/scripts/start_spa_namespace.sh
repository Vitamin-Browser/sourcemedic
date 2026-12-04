#!/bin/sh
set -eu
# Trusted bootstrap only: this interface has no peer or host connection. Give
# Chromium a real link in its private network namespace, then enter a second
# user namespace that drops every capability and forbids further user namespaces.
/usr/sbin/ip link add fixture0 type dummy
/usr/sbin/ip address add 198.18.0.1/24 dev fixture0
/usr/sbin/ip link set fixture0 up
/usr/sbin/ip route add default dev fixture0
exec /usr/bin/bwrap --unshare-user --disable-userns --die-with-parent --cap-drop ALL \
  --ro-bind / / --proc /proc --dev /dev --tmpfs /tmp --chdir /tmp -- "$@"
