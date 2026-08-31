#!/usr/bin/env bash
# Rsync this repo to the Pi at ~/rover and ensure go2rtc binary is in place.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PI_HOST="${PI_HOST:-rover-pi}"
DEST="${PI_DEST:-~/rover}"

if [[ -f "${ROOT}/laptop_station/spa/package.json" ]]; then
  if command -v npm >/dev/null 2>&1; then
    echo "Building SPA…"
    (cd "${ROOT}/laptop_station/spa" && npm install --no-fund --no-audit && npm run build)
  else
    echo "npm not found — deploying existing SPA build if present"
  fi
fi

echo "Deploying ${ROOT} → ${PI_HOST}:${DEST}"
rsync -az --delete \
  --exclude '.git/' \
  --exclude 'pi_vehicle/bin/go2rtc' \
  --exclude 'pi_vehicle/bin/go2rtc_*' \
  --exclude 'pi_vehicle/alert.json' \
  --exclude 'pi_vehicle/dakar_data/' \
  --exclude 'laptop_station/spa/node_modules/' \
  --exclude '__pycache__/' \
  --exclude '.venv/' \
  --exclude 'docs/samples/' \
  "${ROOT}/" "${PI_HOST}:${DEST}/"

ssh "${PI_HOST}" "mkdir -p ${DEST}/pi_vehicle/bin
if [[ ! -x ${DEST}/pi_vehicle/bin/go2rtc ]]; then
  if [[ -x ~/go2rtc ]]; then
    mv ~/go2rtc ${DEST}/pi_vehicle/bin/go2rtc
  else
    echo 'Downloading go2rtc…'
    curl -fsSL -o ${DEST}/pi_vehicle/bin/go2rtc \
      https://github.com/AlexxIT/go2rtc/releases/latest/download/go2rtc_linux_arm
    chmod +x ${DEST}/pi_vehicle/bin/go2rtc
  fi
fi
chmod +x ${DEST}/pi_vehicle/*.sh ${DEST}/scripts/*.sh ${DEST}/pi_vehicle/bin/go2rtc 2>/dev/null || true
echo Done.
ls -la ${DEST}/pi_vehicle ${DEST}/laptop_station
"
