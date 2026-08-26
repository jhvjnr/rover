# Rover — Cellular FPV RC Vehicle

Long-range FPV control for a 1/12 RC crawler: Raspberry Pi 2B, CSI camera, Xbox pad in the browser, WebRTC video, and (soon) ESC/servo + 4G/Tailscale.

Hardware and architecture details live in [`plan.md`](./plan.md).

## What’s working today

- Pi Cam 1.3 (OV5647) capture
- Low-latency **WebRTC** via [go2rtc](https://github.com/AlexxIT/go2rtc)
- Browser **control station** with Xbox 360 Gamepad API
  - Left stick → steering  
  - RT → throttle · LT → brake/reverse  
  - Pi ACKs every command over WebSocket (+ 500 ms failsafe)
- USB WiFi (TP-Link Archer / RTL8811AU) on the Pi
- SIM7600E-H LTE + Tailscale (`jrover`)
- systemd `rover.service` on boot (pigpio, Tailscale, control station)
- TCP / UDP / MJPEG stream helpers for bench testing

## Repo layout

```
rover/
├── plan.md
├── requirements.txt
├── scripts/deploy_to_pi.sh
├── scripts/install_rover_service.sh
├── pi_vehicle/                 # runs on the Raspberry Pi
│   ├── bin/                    # go2rtc binary (downloaded on device)
│   ├── control_server.py
│   ├── start_rover.sh          # systemd ExecStart
│   ├── rover.service
│   ├── start_control_station.sh
│   ├── stop_services.sh
│   ├── stream_video.sh         # tcp | udp | http
│   ├── stream_webrtc.sh
│   ├── mjpeg_server.py
│   └── go2rtc.yaml
└── laptop_station/             # laptop / Windows helpers + browser UI
    ├── control_station/        # served by control_server.py
    ├── receive_video.sh
    ├── receive_udp.ps1
    └── start_udp_test.sh
```

On the Pi, the live copy is expected at **`~/rover`** (same tree).

## Prerequisites

### Laptop (dev machine)

- SSH access to the Pi (`ssh rover-pi` recommended)
- `rsync`, `git`
- Optional: `ffplay` (FFmpeg) for raw H.264 TCP/UDP tests
- Windows: [VLC](https://www.videolan.org/) or ffplay for UDP viewing

Example `~/.ssh/config`:

```
Host rover-pi
  HostName 192.168.0.8
  User jhvjnr
  IdentityFile ~/.ssh/id_rsa
```

### Raspberry Pi 2B (32-bit Bookworm)

- Raspberry Pi OS with camera enabled (`camera_auto_detect=1` is fine for OV5647)
- Packages:

```bash
sudo apt update
sudo apt install -y python3-aiohttp git rsync curl
```

- CSI camera connected and detected:

```bash
rpicam-hello --list-cameras
```

- USB WiFi dongle working (if not using Ethernet). RTL8811AU adapters need an out-of-tree driver (e.g. [morrownr/8821au-20210708](https://github.com/morrownr/8821au-20210708)); once installed via DKMS it survives reboots.

## Quick start

### 1. Clone

```bash
git clone https://github.com/jhvjnr/rover.git
cd rover
```

### 2. Deploy to the Pi

From your laptop (with `rover-pi` SSH working):

```bash
chmod +x scripts/deploy_to_pi.sh pi_vehicle/*.sh laptop_station/*.sh
./scripts/deploy_to_pi.sh
```

This rsyncs the repo to `~/rover` on the Pi and downloads **go2rtc** (`linux_arm`) into `pi_vehicle/bin/` if missing.

### 3. Enable boot service (on the Pi, once)

Brings up pigpio, Tailscale, LTE if the HAT is present, and the control station on every reboot:

```bash
ssh rover-pi
~/rover/scripts/install_rover_service.sh
```

After that, `./pi_vehicle/start_control_station.sh` restarts the unit. Stop with:

```bash
./pi_vehicle/stop_services.sh
# or: sudo systemctl stop rover
```

Logs: `journalctl -u rover -f`

### Boot Telegram alerts

On boot the Pi queries airtime/data and sends status over **Telegram** (SMS only if Telegram fails or `sms_fallback` is true).

1. Talk to [@BotFather](https://t.me/BotFather) → `/newbot` → copy the bot token.
2. Message your bot once, then open  
   `https://api.telegram.org/bot<TOKEN>/getUpdates` and copy your `chat.id`.
3. On the Pi (not committed; deploy skips this file):

```bash
cp ~/rover/pi_vehicle/alert.example.json ~/rover/pi_vehicle/alert.json
# edit token + chat_id
nano ~/rover/pi_vehicle/alert.json
```

Test: `python3 ~/rover/pi_vehicle/vodacom_account.py --boot`

### 4. Open the control station

On the laptop / Windows browser (Tailscale app connected):

**http://jrover:8090/** or **http://\<pi-ip\>:8090/**

Press any Xbox button once to unlock the Gamepad API, then drive the sticks/triggers. The right panel shows local input and Pi ACKs.

### 5. Optional stream modes (Pi)

```bash
# TCP H.264 (laptop: ./laptop_station/receive_video.sh)
./pi_vehicle/stream_video.sh tcp 8888

# UDP H.264 to a Windows/LAN IP
./pi_vehicle/stream_video.sh udp 192.168.0.5 5000

# Simple MJPEG in the browser
./pi_vehicle/stream_video.sh http 8080   # → http://<pi-ip>:8080/
```

## Control mapping

| Input | Command |
| --- | --- |
| Left stick X | `steering` −1…+1 |
| Right trigger | forward `throttle` |
| Left trigger | reverse / brake |
| Combined | `throttle = RT − LT` |

WebSocket payload (browser → Pi):

```json
{"type":"control","steering":0.2,"throttle":0.5,"timestamp":1710000000.0,"seq":12}
```

Pi replies with `ack` (echoes values + `seq`) and engages **failsafe** (zeros) if no command arrives for **0.5 s**.

## Python deps

Pi control server:

```bash
sudo apt install -y python3-aiohttp
# or: pip install -r requirements.txt
```

`requirements.txt` will grow as PWM / Tailscale / telemetry code lands.

## Coming next (see plan.md)

- ESC throttle PWM + calibration
- Heartbeat-backed vehicle node
- Field logging / GPS SMS

## License

Personal / project use unless otherwise noted.
