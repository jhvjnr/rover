#!/usr/bin/env bash
# Lowest-practical-latency viewer for the Pi stream.
#
#   ./receive_video.sh                  # TCP to 192.168.0.8:8888
#   ./receive_video.sh tcp 192.168.0.8 8888
#   ./receive_video.sh udp 5000         # listen UDP locally (use with Pi udp mode)
set -euo pipefail

MODE="${1:-tcp}"

FFPLAY_OPTS=(
  -fflags nobuffer+discardcorrupt+fastseek+flush_packets
  -flags low_delay
  -framedrop
  -probesize 32
  -analyzeduration 0
  -sync ext
  -an
  -vf setpts=0
  -window_title "rover-pi low-latency"
)

case "${MODE}" in
  tcp)
    HOST="${2:-192.168.0.8}"
    PORT="${3:-8888}"
    echo "Connecting TCP ${HOST}:${PORT}" >&2
    exec ffplay "${FFPLAY_OPTS[@]}" -f h264 "tcp://${HOST}:${PORT}"
    ;;
  udp)
    PORT="${2:-5000}"
    echo "Listening UDP :${PORT}" >&2
    exec ffplay "${FFPLAY_OPTS[@]}" -f mpegts "udp://0.0.0.0:${PORT}?fifo_size=100000&overrun_nonfatal=1"
    ;;
  *)
    echo "Usage: $0 [tcp [host] [port]|udp [port]]" >&2
    exit 1
    ;;
esac
