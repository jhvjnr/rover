# Technical Requirements & Project Specification: 4G Cellular FPV RC Vehicle

## 1. Project Overview

This project converts an entry-level 1/12 scale RC crawler into a long-range, cellular-controlled FPV vehicle. Control commands (from a laptop running an Xbox controller interface) and low-latency video feeds travel over a 4G LTE mesh network using Tailscale. The system is designed to navigate waypoint routes (3–5 km capability) without relying on line-of-sight 2.4 GHz radio controls.

---

## 2. Hardware Bill of Materials (BOM)

| Component | Selected Hardware | Specs / Function |
| --- | --- | --- |
| **Vehicle Chassis** | **MN82S (Toyota LC79 Overland)** | 1/12 scale 4WD, 280 brushed motor, 17g 3-wire steering servo, flat rear bed for mounting. |
| **Main Computer** | **Raspberry Pi 2B** | Runs Linux, handles Tailscale networking, GStreamer encoding, and PWM motor output. |
| **Storage** | **SanDisk Ultra 32GB MicroSD** | Class 10 / A1 rated for OS and video logging. |
| **Motor Controller** | **40A Brushed ESC** (or Hobbywing 1060) | Accepts 3-pin PWM input; handles 2S/3S LiPo and brushed motors; supports instant reverse. |
| **Cellular / GPS** | **SIM7600E 4G LTE HAT** | Provides 4G connectivity and active GPS telemetry over USB/UART. |
| **Power Converter** | **DC-DC Buck Converter (5V/3A output)** | Steps down 7.4V battery voltage to a stable 5.0V for the Raspberry Pi. |
| **Main Battery** | **2S 7.4V LiPo (2000–3000 mAh)** | Provides 45–60+ minutes of runtime with XT30 or T-Plug connectors. |
| **Camera** | **Raspberry Pi Camera Module (CSI)** | Direct CSI connection for low-overhead hardware H.264 encoding. |
| **Primary Input** | **Laptop + Xbox Controller** | Transmits throttle/steering data via Python client over Tailscale. |

---

## 3. Electrical & Physical Architecture

### Physical Layout (MN82S Chassis)

* **Rear Bed Deck:** Remove the stock modular plastic bed dividers/rack by unscrewing the M2 bed fasteners. Secure an acrylic baseplate to mount the Raspberry Pi 2B, SIM7600E HAT, Buck Converter, and LiPo battery.
* **Cab Roof:** Mount the active GPS patch antenna and 4G LTE whip antenna on the elevated cab roof rack to minimize electromagnetic interference and maintain a 360° sky view.

### Wiring & Power Distribution Schematics

```
                                ┌──► 280 Brushed Motor (2-wire)
                                │
[ 2S 7.4V LiPo ] ──┬──► [ ESC ] ┴──► Signal Cable (White=GPIO 12, Black=GND)
                   │                  *CRITICAL: RED 6V WIRE CUT/ISOLATED*
                   │
                   └──► [ 5V/3A Buck ] ──► Raspberry Pi 5V / GND Pins
                                             │
                                             ├──► 3-Wire Servo (Signal=GPIO 18, 5V, GND)
                                             └──► SIM7600E HAT / Pi Camera

```

#### Crucial Wiring Safety Constraint

The ESC includes an onboard 6V/3A Battery Eliminator Circuit (BEC). **The red (6V) wire in the ESC signal plug MUST be disconnected and insulated.** Do not feed 6V into the Raspberry Pi GPIO header. The Pi must be powered strictly via the 5V/3A Buck Converter.

---

## 4. Software & Network Architecture

### 1. Network Layer (Tailscale WireGuard Mesh)

* **Topology:** Peer-to-Peer mesh network behind Carrier-Grade NAT (CGNAT). Zero open public ports.
* **Encryption:** WireGuard (ChaCha20 / Poly1305).
* **Target Latency:** 100–180 ms glass-to-glass latency over 4G LTE.

### 2. Low-Latency Video Pipeline (GStreamer)

* **Pipeline Configuration:** UDP/RTP stream encoded via hardware H.264.
* **Pi Transmitter Command:**
```bash
libcamera-vid -t 0 --width 854 --height 480 --framerate 30 --bitrate 1500000 --inline --nopreview -o - | \
gst-launch-1.0 fdsrc ! h264parse ! rtph264pay config-interval=1 pt=96 ! \
udpsink host=<LAPTOP_TAILSCALE_IP> port=5000

```


* **Laptop Receiver Command:**
```bash
gst-launch-1.0 -v udpsrc port=5000 caps="application/x-rtp, media=(string)video, clock-rate=(int)90000, encoding-name=(string)H264, payload=(int)96" ! \
rtph264depay ! avdec_h264 ! autovideosink sync=false

```



### 3. Telemetry & Control Pipeline

* **Protocol:** Lightweight UDP socket connection over Tailscale transmitting JSON payloads at 30 Hz.
* **Payload Structure:**
```json
{
  "steering": 0.15,
  "throttle": -0.40,
  "timestamp": 1770854400.123
}

```


* **Failsafe Requirement:** The Pi control script must implement a 500 ms heartbeat timer. If no control packet is received within 500 ms, throttle defaults to `0.0` (brake/stop).

---

## 5. Software Repository & Implementation Plan

### Codebase Structure

```
/rover
├── plan.md
├── requirements.txt
├── scripts/
│   └── deploy_to_pi.sh          # rsync repo → pi:~/rover
├── docs/
│   └── samples/                 # local captures (gitignored)
├── pi_vehicle/
│   ├── bin/                     # go2rtc binary on the Pi (gitignored)
│   ├── control_server.py        # WebSocket ACK + serves browser UI
│   ├── start_control_station.sh # go2rtc + control station
│   ├── stop_services.sh
│   ├── stream_video.sh          # tcp / udp / http (MJPEG) streams
│   ├── stream_webrtc.sh
│   ├── mjpeg_server.py
│   └── go2rtc.yaml
├── laptop_station/
│   ├── control_station/         # browser FPV + Xbox UI
│   ├── receive_video.sh         # low-latency TCP/UDP ffplay
│   ├── receive_udp.ps1          # Windows UDP viewer
│   ├── start_udp_test.sh
│   └── viewer.html              # simple MJPEG helper page
└── (upcoming) pwm_driver.py, heartbeat.py, xbox helpers, etc.
```

On the Pi the live tree is `~/rover` (same layout). WiFi driver sources live in `~/src/` if present.

---

## 6. Phased Implementation Milestones for Coding Agent

### Phase 1: Local Testbench (Ethernet)

1. Write `laptop_station/xbox_controller.py` to read Xbox 360 axis inputs and map steering $(-1.0 \text{ to } +1.0)$ and throttle $(-1.0 \text{ to } +1.0)$.
2. Write `pi_vehicle/pwm_driver.py` using `gpiozero` to convert mapped values to hardware PWM signals on GPIO 12 (ESC) and GPIO 18 (Servo).
3. Validate GStreamer video streaming over a direct local Ethernet link and measure glass-to-glass latency (target < 100 ms).

### Phase 2: Tailscale Integration & Telemetry

1. Configure Tailscale authentication on both Pi and Laptop.
2. Route video and UDP telemetry payloads over the Tailscale IP addresses.
3. Implement `heartbeat.py` on the Pi to cut power if network jitter causes dropped packets exceeding 500 ms.

### Phase 3: Hardware Assembly & Bench Testing

1. Strip stock MN82S circuit board. Wire 40A ESC, Servo, Buck Converter, Pi 2B, and SIM7600E HAT according to the wiring schematic.
2. Perform bench testing with wheels elevated to calibrate PWM center, end points, and reverse deadbands.

### Phase 4: Field Testing & Telemetry Logging

1. Execute low-speed range tests over 4G.
2. Log packet loss, video framerate drops, and GPS telemetry coordinates to disk for analysis.