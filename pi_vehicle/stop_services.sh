#!/usr/bin/env bash
# Stop camera / control / WebRTC services on this Pi.
# If rover.service is running and this is a manual invoke, stop the unit instead
# (otherwise systemd Restart= would bring it straight back).
set -euo pipefail

if [[ -z "${INVOCATION_ID:-}" ]] && command -v systemctl >/dev/null 2>&1; then
  if systemctl is-active --quiet rover.service 2>/dev/null; then
    echo "Stopping rover.service"
    sudo -n systemctl stop rover.service
    exit 0
  fi
fi

kill_matching() {
  local needle="$1"
  local sig="$2"
  local pid cmd
  for pid in $(pgrep -x python3 || true); do
    cmd="$(tr '\0' ' ' < "/proc/${pid}/cmdline" 2>/dev/null || true)"
    case "${cmd}" in
      *"${needle}"*) kill "-${sig}" "${pid}" 2>/dev/null || true ;;
    esac
  done
}

stop_all() {
  local sig="$1"
  pgrep -x go2rtc | xargs -r kill "-${sig}" || true
  pgrep -x rpicam-vid | xargs -r kill "-${sig}" || true
  kill_matching "h264_live_drop.py" "${sig}"
  kill_matching "control_server.py" "${sig}"
  kill_matching "mjpeg_server.py" "${sig}"
}

stop_all TERM
sleep 0.6
stop_all KILL
sleep 0.2
echo "Stopped go2rtc / rpicam / control_server / mjpeg_server (if they were running)."
