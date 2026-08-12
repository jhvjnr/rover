#!/usr/bin/env bash
# Minimal-latency camera stream from Pi for FPV-style tests.
#
# Modes:
#   tcp   (default)  Pi listens; WSL/Linux ffplay connects
#     ./stream_video.sh
#     ./stream_video.sh tcp 8888
#
#   udp              Pi pushes H.264 to a laptop IP (WiFi / Tailscale / 4G)
#     ./stream_video.sh udp 192.168.0.5 5000
#
#   http             MJPEG page for Windows/browser preview
#     ./stream_video.sh http 8080
#     then open http://<pi-ip>:8080/ in Chrome/Edge
set -euo pipefail

MODE="${1:-tcp}"

COMMON=(
  -t 0
  --nopreview
  --inline
  --flush
  --width 640
  --height 480
  --mode 640:480:10:P
  --framerate 30
  --denoise cdn_off
  --buffer-count 2
  --exposure sport
)

H264_OPTS=(
  --bitrate 2000000
  --profile baseline
  --level 4
  --intra 5
  --codec h264
)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

case "${MODE}" in
  tcp)
    PORT="${2:-8888}"
    echo "Listening TCP H.264 on 0.0.0.0:${PORT} (one client)" >&2
    exec rpicam-vid "${COMMON[@]}" "${H264_OPTS[@]}" --listen -o "tcp://0.0.0.0:${PORT}"
    ;;
  udp)
    HOST="${2:?udp mode needs laptop IP: ./stream_video.sh udp <ip> [port]}"
    PORT="${3:-5000}"
    echo "Pushing raw H.264 UDP to ${HOST}:${PORT}" >&2
    echo "On Windows: run laptop_station/receive_udp.ps1 (or VLC udp://@:5000)" >&2
    exec rpicam-vid "${COMMON[@]}" "${H264_OPTS[@]}" -o "udp://${HOST}:${PORT}"
    ;;
  http)
    PORT="${2:-8080}"
    SERVER="${SCRIPT_DIR}/mjpeg_server.py"
    echo "MJPEG browser preview on http://0.0.0.0:${PORT}/" >&2
    echo "Open http://<pi-ip>:${PORT}/ in your Windows browser" >&2
    rpicam-vid "${COMMON[@]}" --codec mjpeg --quality 70 -o - | python3 "${SERVER}" "${PORT}"
    ;;
  *)
    echo "Usage: $0 [tcp [port]|udp <laptop_ip> [port]|http [port]]" >&2
    exit 1
    ;;
esac
