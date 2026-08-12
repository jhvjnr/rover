#!/usr/bin/env bash
# Stop camera / control / WebRTC services on this Pi.
set -euo pipefail

# Avoid matching this script's own argv: kill by exact process patterns.
pgrep -x go2rtc | xargs -r kill || true
pgrep -x rpicam-vid | xargs -r kill || true
pgrep -f 'python3 .*/control_server\.py' | xargs -r kill || true
pgrep -f 'python3 .*/mjpeg_server\.py' | xargs -r kill || true
sleep 0.3
echo "Stopped go2rtc / rpicam / control_server / mjpeg_server (if they were running)."
