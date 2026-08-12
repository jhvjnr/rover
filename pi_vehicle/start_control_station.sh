#!/usr/bin/env bash
# Start go2rtc (WebRTC) + browser control station (UI + WebSocket ACK).
# Run on the Pi from the repo:  ./pi_vehicle/start_control_station.sh
set -euo pipefail

PI_VEHICLE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${PI_VEHICLE}/.." && pwd)"
BIN="${PI_VEHICLE}/bin/go2rtc"
CFG="${PI_VEHICLE}/go2rtc.yaml"
UI="${REPO_ROOT}/laptop_station/control_station"
SERVER="${PI_VEHICLE}/control_server.py"

IP="$(ip -4 -br addr show wlan0 2>/dev/null | awk '{print $3}' | cut -d/ -f1 || true)"
IP="${IP:-192.168.0.8}"

if [[ ! -x "${BIN}" ]]; then
  echo "Missing ${BIN}. On the Pi run: scripts/deploy_to_pi.sh (or download go2rtc_linux_arm)." >&2
  exit 1
fi
if [[ ! -d "${UI}" ]]; then
  echo "Missing UI at ${UI}" >&2
  exit 1
fi

"${PI_VEHICLE}/stop_services.sh" >/dev/null
sleep 0.3

TMP_CFG="$(mktemp)"
sed "s/192\\.168\\.0\\.8:8555/${IP}:8555/" "${CFG}" > "${TMP_CFG}"
nohup "${BIN}" -config "${TMP_CFG}" > /tmp/go2rtc.log 2>&1 &
sleep 1

export PYTHONUNBUFFERED=1
nohup python3 "${SERVER}" \
  --static "${UI}" \
  --pi-host "${IP}" \
  --port 8090 \
  > /tmp/control_server.log 2>&1 &

sleep 1
echo "Control station: http://${IP}:8090/"
echo "WebRTC direct:   http://${IP}:1984/stream.html?src=cam&mode=webrtc"
tail -n 12 /tmp/control_server.log || true
