#!/usr/bin/env bash
set -euo pipefail
umask 077

set_dns() {
  python3 -c 'import ipaddress,sys; ipaddress.IPv4Address(sys.argv[1])' "$1"
  printf 'nameserver %s\n' "$1" > /etc/resolv.conf
}

if [[ ${1:-} == route-up ]]; then
  dns=${AGENT_PC_VPN_DNS:-}
  for option in "${!foreign_option_@}"; do
    if [[ -z "$dns" && ${!option} =~ ^dhcp-option\ DNS\ ([0-9.]+)$ ]]; then
      dns=${BASH_REMATCH[1]}
    fi
  done
  ip route replace default dev tun0 table 51820
  set_dns "${dns:-1.1.1.1}"
  exit 0
fi

profile=${AGENT_PC_VPN_PROFILE:?}
[[ "$profile" =~ ^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(ovpn|conf)$ ]] || {
  echo "[agent-pc] Invalid VPN profile name" >&2
  exit 1
}
cd /data/secrets
dns=${AGENT_PC_VPN_DNS:-}
dev=tun0
if [[ "$profile" == *.conf ]]; then
  dev=wg0
fi

# Only the VPN transport and replies to inbound control connections may leave directly.
# Docker's 127.0.0.11 resolver must not be accessible to applications.
for filter in iptables ip6tables; do
  local_ip=127.0.0.1
  [[ "$filter" == iptables ]] || local_ip=::1
  "$filter" -P OUTPUT DROP
  "$filter" -A OUTPUT -o lo -d "$local_ip" -j ACCEPT
  "$filter" -A OUTPUT -o "$dev" -j ACCEPT
  "$filter" -A OUTPUT -m mark --mark 51820 -j ACCEPT
  "$filter" -A INPUT -i "$dev" -m conntrack --ctstate NEW -j DROP
  for port in "${AGENT_PC_MCP_PORT:-8080}" "${AGENT_PC_VNC_INTERNAL_PORT:-6080}"; do
    "$filter" -A OUTPUT -p tcp --sport "$port" -m conntrack --ctdir REPLY --ctstate ESTABLISHED -j ACCEPT
  done
done

if [[ ! -s "$profile" || -L "$profile" || ! -O "$profile" ]]; then
  echo "[agent-pc] Missing VPN profile, internet blocked" >&2
  exit 0
fi

# Only root can resolve the VPN endpoint before the tunnel is up.
if [[ ! -e /run/agent-pc-resolv.conf ]]; then
  cp /etc/resolv.conf /run/agent-pc-resolv.conf
fi
cat /run/agent-pc-resolv.conf > /etc/resolv.conf
iptables -A OUTPUT -o lo -d 127.0.0.11 -m owner --uid-owner 0 -j ACCEPT
for proto in udp tcp; do
  iptables -A OUTPUT -p "$proto" --dport 53 -m owner --uid-owner 0 -j ACCEPT
done
for port in "${AGENT_PC_MCP_PORT:-8080}" "${AGENT_PC_VNC_INTERNAL_PORT:-6080}"; do
  ip rule add ipproto tcp sport "$port" lookup main priority 100
done
ip rule add not fwmark 51820 lookup 51820 priority 110

if [[ "$dev" == wg0 ]]; then
  # Strip wg-quick hooks. Never run shell commands embedded in a profile.
  ip link add wg0 type wireguard
  tr -d '\r' < "$profile" > /run/wg0.conf
  trap 'rm -f /run/wg0.conf' EXIT
  wg-quick strip /run/wg0.conf | wg setconf wg0 /dev/stdin 2>/dev/null
  wg set wg0 fwmark 51820
  address=$(awk -F= 'tolower($1) ~ /^ *address *$/ {sub(/#.*/, "", $2); print $2}' /run/wg0.conf)
  for addr in ${address//,/ }; do
    ip address add "$addr" dev wg0
  done
  ip link set wg0 mtu 1420 up
  ip route add default dev wg0 table 51820
  if [[ -z "$dns" ]]; then
    dns=$(awk -F'[=,]' 'tolower($1) ~ /^ *dns *$/ {gsub(/[[:space:]]/, "", $2); print $2; exit}' /run/wg0.conf)
  fi
  set_dns "${dns:-1.1.1.1}"
else
  # Only administrator-installed, trusted OpenVPN profiles are supported.
  auth=()
  if [[ -s openvpn.auth ]]; then
    auth=(--auth-user-pass /data/secrets/openvpn.auth)
  fi
  openvpn --config "$profile" "${auth[@]}" --dev tun0 --mark 51820 --auth-nocache \
    --route-noexec --script-security 2 --persist-remote-ip --auth-retry nointeract \
    --setenv AGENT_PC_VPN_DNS "$dns" --route-up '/usr/local/bin/agent-pc-vpn route-up' \
    --log /run/agent-pc-openvpn.log --daemon agent-pc
fi

echo "[agent-pc] VPN mode enabled ($dev), direct internet blocked"
