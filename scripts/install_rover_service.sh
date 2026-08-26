#!/usr/bin/env bash
# Install/enable the rover systemd unit on this Pi (run on the Pi, or via ssh).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_SRC="${ROOT}/pi_vehicle/rover.service"
UNIT_DST="/etc/systemd/system/rover.service"

if [[ "$(id -u)" -eq 0 ]]; then
  echo "Run as the rover user (jhvjnr), not root." >&2
  exit 1
fi
if [[ ! -f "${UNIT_SRC}" ]]; then
  echo "Missing ${UNIT_SRC}" >&2
  exit 1
fi

chmod +x "${ROOT}/pi_vehicle/"*.sh "${ROOT}/scripts/"*.sh 2>/dev/null || true

echo "Linking ${UNIT_SRC} → ${UNIT_DST}"
sudo ln -sfn "${UNIT_SRC}" "${UNIT_DST}"
sudo systemctl daemon-reload
sudo systemctl enable pigpiod.service
sudo systemctl enable rover.service
sudo systemctl restart pigpiod.service
sudo systemctl restart rover.service
sleep 2
systemctl --no-pager --full status pigpiod.service rover.service || true
echo
echo "Enabled on boot. Logs: journalctl -u rover -f"
echo "Control station: http://jrover:8090/  or  http://$(hostname -I | awk '{print $1}'):8090/"
