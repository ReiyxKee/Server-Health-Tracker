#!/bin/sh
# sht ovpn plugin: OpenVPN client-connect / client-disconnect hook.
# Tells sht about a connect or disconnect by appending one line to its events file.
# It ALWAYS exits 0, so it can never stop a VPN client from connecting, and it does
# nothing when sht is not running (no events file).
f=/run/sht/ovpn-events
[ -f "$f" ] || exit 0
clean() { printf '%s' "$1" | tr -d '\t\r\n'; }
printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
  "${time_unix:-$(date +%s)}" "$(clean "$script_type")" "$(clean "$common_name")" \
  "$(clean "${trusted_ip:-$trusted_ip6}")" "$(clean "$trusted_port")" "$(clean "$ifconfig_pool_remote_ip")" \
  "$(clean "$bytes_received")" "$(clean "$bytes_sent")" "$(clean "$time_duration")" >> "$f" 2>/dev/null
exit 0
