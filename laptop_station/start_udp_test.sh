#!/usr/bin/env bash
# Start a UDP H.264 push from the Pi to your Windows LAN IP, then print
# how to view it (VLC / PowerShell script).
#
# Usage:
#   ./start_udp_test.sh
#   ./start_udp_test.sh 192.168.0.5
#   ./start_udp_test.sh 192.168.0.5 5000
set -euo pipefail

PORT="${2:-5000}"
PI="${PI_HOST:-rover-pi}"
PI_STREAM="${PI_STREAM:-~/rover/pi_vehicle/stream_video.sh}"

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  echo "Usage: $0 [windows_ip] [port]" >&2
  exit 0
fi

if [[ -n "${1:-}" ]]; then
  WIN_IP="$1"
else
  WIN_IP="$(ssh -o BatchMode=yes -o ConnectTimeout=5 "$PI" \
    "ip neigh show | awk '/REACHABLE|DELAY|STALE/ && \$1 ~ /^192\\.168\\./ {print \$1; exit}'" \
    || true)"
  if [[ -z "${WIN_IP}" ]]; then
    WIN_IP="192.168.0.5"
    echo "Could not auto-detect peer; defaulting to ${WIN_IP}" >&2
  fi
fi

echo "Windows / laptop target: ${WIN_IP}:${PORT}"
echo "Stopping any existing rpicam-vid on Pi..."
ssh -o BatchMode=yes "$PI" 'pgrep -x rpicam-vid | xargs -r kill; sleep 0.5' || true

echo "Starting UDP stream on Pi → ${WIN_IP}:${PORT}"
ssh -o BatchMode=yes "$PI" "nohup ${PI_STREAM} udp '${WIN_IP}' '${PORT}' > /tmp/stream-udp.log 2>&1 & echo pid:\$!; sleep 1; head -20 /tmp/stream-udp.log"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WIN_SCRIPT="${SCRIPT_DIR}/receive_udp.ps1"

echo
echo "=== View on Windows ==="
echo "PowerShell:"
echo "  powershell -ExecutionPolicy Bypass -File \"${WIN_SCRIPT}\""
echo "Or VLC → Open Network Stream → udp://@:${PORT}"
echo
echo "Browser MJPEG fallback:"
echo "  ssh ${PI} '${PI_STREAM} http 8080'"
echo "  then open http://192.168.0.8:8080/"
