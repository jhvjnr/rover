#!/usr/bin/env bash
# Start / restart the browser control station.
# Prefers systemd rover.service when installed; otherwise runs in the foreground
# helper used by that unit.
set -euo pipefail

PI_VEHICLE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if command -v systemctl >/dev/null 2>&1 && systemctl cat rover.service >/dev/null 2>&1; then
  echo "Restarting rover.service"
  sudo -n systemctl restart rover.service
  sleep 2
  systemctl --no-pager --full status rover.service || true
  echo
  echo "Logs: journalctl -u rover -f"
  IP="$(ip -4 -br addr show wlan0 2>/dev/null | awk '{print $3}' | cut -d/ -f1 || true)"
  TS="$(tailscale ip -4 2>/dev/null || true)"
  [[ -n "${IP}" ]] && echo "LAN:       http://${IP}:8090/"
  [[ -n "${TS}" ]] && echo "Tailscale: http://${TS}:8090/  (http://jrover:8090/)"
  exit 0
fi

exec "${PI_VEHICLE}/start_rover.sh"
