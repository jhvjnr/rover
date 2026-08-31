#!/usr/bin/env bash
# Foreground rover bring-up. systemd ExecStart's this; ends in exec python3.
# Manual: ./pi_vehicle/start_rover.sh  (or systemctl start rover)
set -euo pipefail

PI_VEHICLE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${PI_VEHICLE}/.." && pwd)"
BIN="${PI_VEHICLE}/bin/go2rtc"
UI="${REPO_ROOT}/laptop_station/control_station"
SERVER="${PI_VEHICLE}/control_server.py"
MODEM_VIDPID="1e0e:9001"
PWR_GPIO=6

wait_for() {
  local tries="$1"
  shift
  local i
  for ((i = 0; i < tries; i++)); do
    if "$@"; then
      return 0
    fi
    sleep 1
  done
  return 1
}

have_modem_usb() {
  lsusb -d "${MODEM_VIDPID}" >/dev/null 2>&1
}

ensure_pigpiod() {
  if pgrep -x pigpiod >/dev/null; then
    return 0
  fi
  if sudo -n systemctl start pigpiod 2>/dev/null; then
    sleep 0.3
  elif sudo -n pigpiod 2>/dev/null; then
    sleep 0.3
  fi
  if pgrep -x pigpiod >/dev/null; then
    echo "pigpiod ready"
  else
    echo "Warning: pigpiod not running — servo PWM may jitter" >&2
  fi
}

pulse_modem_pwr() {
  # PWR→D6 jumper: GPIO 6 is PWRKEY. Do not pulse if the modem is already up
  # (a second pulse can shut it down).
  if have_modem_usb; then
    echo "SIM7600 USB already present"
    return 0
  fi
  echo "SIM7600 USB missing — pulsing BCM GPIO ${PWR_GPIO} (PWRKEY)"
  if command -v pinctrl >/dev/null; then
    pinctrl set "${PWR_GPIO}" op dh || true
    sleep 1
    pinctrl set "${PWR_GPIO}" op dl || true
  elif command -v raspi-gpio >/dev/null; then
    raspi-gpio set "${PWR_GPIO}" op dh || true
    sleep 1
    raspi-gpio set "${PWR_GPIO}" op dl || true
  else
    echo "Warning: no pinctrl/raspi-gpio to pulse PWRKEY" >&2
    return 1
  fi
  if wait_for 20 have_modem_usb; then
    echo "SIM7600 USB enumerated"
  else
    echo "Warning: SIM7600 USB did not appear (HAT power jumper / antenna / USB cable?)" >&2
  fi
}

ensure_lte() {
  if ! command -v nmcli >/dev/null; then
    return 0
  fi
  if ! nmcli -t -f NAME connection show | grep -qx rover-lte; then
    return 0
  fi
  if nmcli -t -f DEVICE,STATE device | grep -q '^cdc-wdm0:connected$'; then
    echo "LTE already up"
    return 0
  fi
  if ! have_modem_usb; then
    echo "Warning: no modem USB — skipping LTE" >&2
    return 0
  fi
  echo "Bringing up rover-lte"
  sudo -n nmcli connection up rover-lte >/dev/null 2>&1 || true
  if wait_for 45 bash -c 'ip -4 -br addr show wwan0 2>/dev/null | grep -qE "[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+"'; then
    echo "LTE $(ip -4 -br addr show wwan0 | awk '{print $3}')"
  else
    echo "Warning: wwan0 has no IPv4 yet — Tailscale may catch up" >&2
  fi
}

ensure_tailscale() {
  if ! command -v tailscale >/dev/null; then
    echo "Warning: tailscale not installed" >&2
    return 0
  fi
  sudo -n tailscale up --hostname=JRover --accept-dns=true --timeout=45s || true
  if wait_for 30 bash -c 'tailscale status --json 2>/dev/null | grep -q "\"BackendState\": \"Running\""'; then
    echo "Tailscale $(tailscale ip -4 2>/dev/null || true)"
  else
    echo "Warning: Tailscale not online yet — daemon will retry" >&2
  fi
}

if [[ ! -x "${BIN}" ]]; then
  echo "Missing ${BIN}. Deploy with scripts/deploy_to_pi.sh" >&2
  exit 1
fi
if [[ ! -d "${UI}" ]]; then
  echo "Missing UI at ${UI}" >&2
  exit 1
fi
if [[ ! -f "${SERVER}" ]]; then
  echo "Missing ${SERVER}" >&2
  exit 1
fi

# Clear leftover camera/go2rtc from a crash. Under systemd INVOCATION_ID is set
# so this will not `systemctl stop rover` while we are starting.
"${PI_VEHICLE}/stop_services.sh" >/dev/null || true

ensure_pigpiod
pulse_modem_pwr || true
ensure_lte
ensure_tailscale

# Bring up pigpio / LTE / Tailscale first, then the control HTTP server.
# Camera (rpicam/go2rtc) starts ~8s after the server is up so boot current
# (modem + Telegram/USSD) does not stack with encode on the 5V rail.
python3 "${PI_VEHICLE}/vodacom_account.py" --boot \
  >> /tmp/rover_vodacom.log 2>&1 &

export PYTHONUNBUFFERED=1
exec python3 "${SERVER}" \
  --static "${UI}" \
  --go2rtc-bin "${BIN}" \
  --host 0.0.0.0 \
  --port 8090
