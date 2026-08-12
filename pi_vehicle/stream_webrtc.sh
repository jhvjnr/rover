#!/usr/bin/env bash
# Install (if needed) and run go2rtc WebRTC preview only.
set -euo pipefail

PI_VEHICLE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="${PI_VEHICLE}/bin/go2rtc"
CFG="${PI_VEHICLE}/go2rtc.yaml"

IP="$(ip -4 -br addr show wlan0 2>/dev/null | awk '{print $3}' | cut -d/ -f1 || true)"
IP="${IP:-192.168.0.8}"

if [[ ! -x "${BIN}" ]]; then
  echo "Downloading go2rtc (linux_arm) → ${BIN}" >&2
  mkdir -p "${PI_VEHICLE}/bin"
  curl -fsSL -o "${BIN}" \
    "https://github.com/AlexxIT/go2rtc/releases/latest/download/go2rtc_linux_arm"
  chmod +x "${BIN}"
fi

"${PI_VEHICLE}/stop_services.sh" >/dev/null
sleep 0.3

TMP_CFG="$(mktemp)"
sed "s/192\\.168\\.0\\.8:8555/${IP}:8555/" "${CFG}" > "${TMP_CFG}"

echo "WebRTC UI:      http://${IP}:1984/" >&2
echo "WebRTC stream:  http://${IP}:1984/stream.html?src=cam&mode=webrtc" >&2
exec "${BIN}" -config "${TMP_CFG}"
