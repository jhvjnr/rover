#!/usr/bin/env bash
# Run go2rtc alone using the active profile from control_server state,
# or default low native mode (no artificial FPS cap).
set -euo pipefail

PI_VEHICLE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="${PI_VEHICLE}/bin/go2rtc"
PROFILES="${PI_VEHICLE}/stream_profiles.json"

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

# Prefer control_server's generated config if present; else build low profile.
if [[ -f /tmp/rover_go2rtc.yaml ]]; then
  CFG=/tmp/rover_go2rtc.yaml
else
  CFG="$(mktemp)"
  cat > "${CFG}" <<EOF
api:
  listen: ":1984"
rtsp:
  listen: ":8554"
webrtc:
  listen: ":8555"
  candidates:
    - ${IP}:8555
streams:
  cam: exec:rpicam-vid -t 0 --nopreview --inline --flush --width 640 --height 480 --mode 640:480:10:P --bitrate 2500000 --profile baseline --level 4 --intra 5 --denoise cdn_off --buffer-count 2 --exposure sport --codec h264 -o -
EOF
fi

echo "WebRTC UI:      http://${IP}:1984/" >&2
echo "WebRTC stream:  http://${IP}:1984/stream.html?src=cam&mode=webrtc" >&2
echo "(Profiles file: ${PROFILES})" >&2
exec "${BIN}" -config "${CFG}"
