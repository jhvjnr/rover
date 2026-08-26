#!/usr/bin/env python3
"""Rover control station server: static UI + WebSocket ACK + native camera profiles."""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import mimetypes
import os
import shlex
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import aiohttp
from aiohttp import WSMsgType, web

from pwm_driver import PwmDriver
from rover_status import enable_gps, gps_detail, power_status, read_position_cached
from vodacom_account import (
    load_alert,
    please_recharge_me,
    poll_inbound_sms_once,
    query_balances,
    read_cache,
)
from diag_steering import (
    CENTER_US,
    STEER_PIN,
    collect_status,
    run_pulse_test,
    run_sweep,
)

LOG = logging.getLogger("control_server")

FAILSAFE_S = 0.5
SEND_STATE_HZ = 10.0
PI_VEHICLE = Path(__file__).resolve().parent
PROFILES_PATH = PI_VEHICLE / "stream_profiles.json"
STATE_PATH = Path("/tmp/rover_stream_profile.json")
EXPOSURE_PATH = Path("/tmp/rover_exposure.json")
LAUNCHER_PATH = Path("/tmp/rover_cam.sh")
GO2RTC_RUNTIME_CFG = Path("/tmp/rover_go2rtc.yaml")
DROP_PY = PI_VEHICLE / "h264_live_drop.py"

# auto = libcamera AE (correct for sun/shade). capped = max shutter for dark indoor FPS.
EXPOSURE_MODES = ("auto", "capped")
DEFAULT_EXPOSURE = "auto"
DEFAULT_EXPOSURE_EV = 0.0
EXPOSURE_EV_MIN = -2.0
EXPOSURE_EV_MAX = 2.0


def load_profiles() -> dict[str, Any]:
    with PROFILES_PATH.open(encoding="utf-8") as f:
        return json.load(f)


def read_active_profile(default: str) -> str:
    try:
        data = json.loads(STATE_PATH.read_text(encoding="utf-8"))
        return str(data.get("profile") or default)
    except (OSError, json.JSONDecodeError, TypeError):
        return default


def write_active_profile(profile: str) -> None:
    STATE_PATH.write_text(json.dumps({"profile": profile}), encoding="utf-8")


def read_exposure_mode(default: str = DEFAULT_EXPOSURE) -> str:
    try:
        data = json.loads(EXPOSURE_PATH.read_text(encoding="utf-8"))
        mode = str(data.get("exposure") or default).strip().lower()
        if mode in EXPOSURE_MODES:
            return mode
    except (OSError, json.JSONDecodeError, TypeError):
        pass
    return default


def read_exposure_ev(default: float = DEFAULT_EXPOSURE_EV) -> float:
    try:
        data = json.loads(EXPOSURE_PATH.read_text(encoding="utf-8"))
        return clamp_exposure_ev(float(data.get("ev", default)))
    except (OSError, json.JSONDecodeError, TypeError, ValueError):
        return default


def clamp_exposure_ev(value: float) -> float:
    return max(EXPOSURE_EV_MIN, min(EXPOSURE_EV_MAX, round(float(value) * 4) / 4))


def write_exposure_settings(mode: str, ev: float) -> None:
    EXPOSURE_PATH.write_text(
        json.dumps({"exposure": mode, "ev": clamp_exposure_ev(ev)}),
        encoding="utf-8",
    )


def build_rpicam_argv(
    profile: dict[str, Any],
    *,
    exposure_mode: str = DEFAULT_EXPOSURE,
    exposure_ev: float = DEFAULT_EXPOSURE_EV,
) -> list[str]:
    fps = profile.get("framerate")
    mode = (exposure_mode or DEFAULT_EXPOSURE).strip().lower()
    if mode not in EXPOSURE_MODES:
        mode = DEFAULT_EXPOSURE
    ev = clamp_exposure_ev(exposure_ev)

    parts = [
        "rpicam-vid",
        "-t",
        "0",
        "--nopreview",
        "--verbose",
        "0",
        "--inline",
        "--flush",
        "--width",
        str(profile["width"]),
        "--height",
        str(profile["height"]),
        "--mode",
        str(profile["mode"]),
    ]
    if fps:
        parts.extend(["--framerate", str(fps)])
    parts.extend(
        [
            "--bitrate",
            str(profile["bitrate"]),
            "--profile",
            "baseline",
            "--level",
            str(profile.get("level", "4.2")),
            "--intra",
            str(profile.get("intra", 5)),
            "--denoise",
            "cdn_off",
            "--buffer-count",
            str(profile.get("buffer_count", 2)),
            "--exposure",
            "sport",
        ]
    )
    if mode == "capped":
        # Cap shutter so dark AE cannot stretch frames (drops FPS → laggy steering).
        # This also blocks bright-sun AE — use outdoors only with exposure=auto.
        fps_for_shutter = float(fps or 30)
        shutter_us = profile.get("shutter_us")
        if shutter_us is None:
            shutter_us = min(18000, int(800_000 / max(fps_for_shutter, 1)))
        parts.extend(["--shutter", str(int(shutter_us))])
        gain = profile.get("gain")
        if gain is not None:
            parts.extend(["--gain", str(gain)])
    else:
        # Auto: omit --shutter/--gain so libcamera can adapt to sun and shade.
        gain = profile.get("gain")
        if gain is not None:
            parts.extend(["--gain", str(gain)])
    # EV bias works with AE (and still applies as a hint with capped shutter).
    if abs(ev) >= 0.01:
        parts.extend(["--ev", f"{ev:.2f}"])
    parts.extend(["--codec", "h264", "-o", "-"])
    return parts


def write_camera_launcher(
    profile: dict[str, Any],
    *,
    exposure_mode: str = DEFAULT_EXPOSURE,
    exposure_ev: float = DEFAULT_EXPOSURE_EV,
) -> Path:
    argv = build_rpicam_argv(
        profile, exposure_mode=exposure_mode, exposure_ev=exposure_ev
    )
    quoted = " ".join(shlex.quote(p) for p in argv)
    drop = shlex.quote(str(DROP_PY))
    script = f"""#!/bin/bash
# Generated — drop stale H.264 instead of queueing lag for WebRTC/WiFi.
exec python3 {drop} -- {quoted}
"""
    LAUNCHER_PATH.write_text(script, encoding="utf-8")
    LAUNCHER_PATH.chmod(0o755)
    return LAUNCHER_PATH


def discover_ipv4_hosts(explicit: str | None = None) -> list[str]:
    """LAN + Tailscale IPv4 for WebRTC ICE. Skip wwan0 (CGNAT, not inbound)."""
    skip_ifaces = {"lo", "wwan0", "docker0"}
    prefer = ("wlan0", "tailscale0", "eth0")
    found: dict[str, str] = {}
    try:
        out = subprocess.check_output(["ip", "-4", "-br", "addr"], text=True, timeout=2)
    except (OSError, subprocess.CalledProcessError, subprocess.TimeoutExpired):
        out = ""
    for line in out.splitlines():
        parts = line.split()
        if len(parts) < 3:
            continue
        iface = parts[0].split("@")[0]
        if iface in skip_ifaces:
            continue
        addr = parts[2].split("/")[0]
        if addr:
            found[iface] = addr

    hosts: list[str] = []

    def add(host: str | None) -> None:
        host = (host or "").strip()
        if host and host not in hosts:
            hosts.append(host)

    for item in os.environ.get("ROVER_WEBRTC_HOSTS", "").split(","):
        add(item)
    live = set(found.values())
    if explicit and explicit in live:
        add(explicit)
    for iface in prefer:
        add(found.get(iface))
    for iface, addr in found.items():
        if iface not in prefer:
            add(addr)
    if explicit and not hosts:
        add(explicit)
    return hosts


def write_go2rtc_config(
    hosts: list[str],
    webrtc_port: int,
    profile: dict[str, Any],
    *,
    exposure_mode: str = DEFAULT_EXPOSURE,
    exposure_ev: float = DEFAULT_EXPOSURE_EV,
) -> Path:
    write_camera_launcher(
        profile, exposure_mode=exposure_mode, exposure_ev=exposure_ev
    )
    candidates = [f"    - {host}:{webrtc_port}" for host in hosts]
    candidates.append("    - stun:stun.l.google.com:19302")
    cand_block = "\n".join(candidates)
    text = f"""# Generated by control_server — do not edit by hand
api:
  listen: ":1984"
  origin: "*"

rtsp:
  listen: ":8554"

webrtc:
  listen: ":{webrtc_port}"
  candidates:
{cand_block}

streams:
  cam: exec:{LAUNCHER_PATH}#video=h264
"""
    GO2RTC_RUNTIME_CFG.write_text(text, encoding="utf-8")
    return GO2RTC_RUNTIME_CFG


def stop_go2rtc() -> None:
    for sig in ("-TERM", "-KILL"):
        subprocess.run(["pkill", sig, "-x", "go2rtc"], check=False)
        subprocess.run(["pkill", sig, "-x", "rpicam-vid"], check=False)
        subprocess.run(["pkill", sig, "-f", "h264_live_drop.py"], check=False)
        time.sleep(0.35)
        go = subprocess.run(["pgrep", "-x", "go2rtc"], stdout=subprocess.DEVNULL)
        cam = subprocess.run(["pgrep", "-x", "rpicam-vid"], stdout=subprocess.DEVNULL)
        if go.returncode != 0 and cam.returncode != 0:
            break
    time.sleep(0.25)


def start_go2rtc(go2rtc_bin: Path, cfg: Path) -> None:
    log = open("/tmp/go2rtc.log", "w", encoding="utf-8")
    subprocess.Popen(
        [str(go2rtc_bin), "-config", str(cfg)],
        stdout=log,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        try:
            urllib.request.urlopen("http://127.0.0.1:1984/api", timeout=0.4)
            return
        except (urllib.error.URLError, TimeoutError, OSError):
            time.sleep(0.15)


class VehicleState:
    def __init__(self, pwm: PwmDriver | None = None) -> None:
        self.steering = 0.0
        self.throttle = 0.0
        self.last_seq: int | None = None
        self.last_client_ts: float | None = None
        self.last_rx_mono = 0.0
        self.failsafe = True
        self.diag_busy = False
        self.clients: set[web.WebSocketResponse] = set()
        self._lock = asyncio.Lock()
        self.pwm = pwm

    def _apply_pwm(self) -> None:
        if self.pwm is None or self.diag_busy:
            return
        self.pwm.set_controls(self.steering, self.throttle)

    async def apply_command(self, msg: dict[str, Any]) -> dict[str, Any]:
        steering = float(msg.get("steering", 0.0))
        throttle = float(msg.get("throttle", 0.0))
        steering = max(-1.0, min(1.0, steering))
        throttle = max(-1.0, min(1.0, throttle))
        seq = msg.get("seq")
        client_ts = msg.get("timestamp")

        async with self._lock:
            self.steering = steering
            self.throttle = throttle
            self.last_seq = int(seq) if seq is not None else None
            self.last_client_ts = float(client_ts) if client_ts is not None else None
            self.last_rx_mono = time.monotonic()
            self.failsafe = False
            self._apply_pwm()

        return {
            "type": "ack",
            "ok": True,
            "steering": steering,
            "throttle": throttle,
            "seq": self.last_seq,
            "timestamp": self.last_client_ts,
            "server_time": time.time(),
            "failsafe": False,
            "diag_busy": self.diag_busy,
        }

    async def tick_failsafe(self) -> dict[str, Any] | None:
        async with self._lock:
            if self.diag_busy:
                return None
            if self.failsafe:
                return None
            if time.monotonic() - self.last_rx_mono <= FAILSAFE_S:
                return None
            self.steering = 0.0
            self.throttle = 0.0
            self.failsafe = True
            self._apply_pwm()
            return {
                "type": "failsafe",
                "ok": True,
                "steering": 0.0,
                "throttle": 0.0,
                "seq": self.last_seq,
                "server_time": time.time(),
                "failsafe": True,
                "reason": f"no_command_for_{FAILSAFE_S:.1f}s",
            }

    def snapshot(self) -> dict[str, Any]:
        age = None
        if self.last_rx_mono:
            age = round(time.monotonic() - self.last_rx_mono, 3)
        return {
            "type": "state",
            "steering": self.steering,
            "throttle": self.throttle,
            "seq": self.last_seq,
            "timestamp": self.last_client_ts,
            "server_time": time.time(),
            "failsafe": self.failsafe,
            "command_age_s": age,
            "pwm_enabled": bool(self.pwm and self.pwm.enabled),
            "diag_busy": self.diag_busy,
        }


def clamp_path(root: Path, url_path: str) -> Path | None:
    rel = url_path.lstrip("/") or "index.html"
    candidate = (root / rel).resolve()
    try:
        candidate.relative_to(root.resolve())
    except ValueError:
        return None
    if candidate.is_file():
        return candidate
    return None


async def handle_static(request: web.Request) -> web.StreamResponse:
    root: Path = request.app["static_root"]
    path = clamp_path(root, request.match_info.get("path", ""))
    if path is None:
        raise web.HTTPNotFound()
    ctype, _ = mimetypes.guess_type(str(path))
    return web.FileResponse(
        path, headers={"Cache-Control": "no-store", "Content-Type": ctype or "application/octet-stream"}
    )


async def handle_go2rtc_http(request: web.Request) -> web.StreamResponse:
    """Same-origin proxy for go2rtc player assets (video-rtc.js, etc.)."""
    path = request.match_info.get("path", "")
    url = f"http://127.0.0.1:1984/{path}"
    if request.query_string:
        url = f"{url}?{request.query_string}"
    session: aiohttp.ClientSession = request.app["http"]
    try:
        async with session.get(url) as resp:
            body = await resp.read()
            ctype = resp.headers.get("Content-Type", "application/octet-stream")
            return web.Response(
                body=body,
                status=resp.status,
                headers={"Cache-Control": "no-store", "Content-Type": ctype},
            )
    except aiohttp.ClientError as exc:
        raise web.HTTPBadGateway(text=str(exc)) from exc


async def handle_go2rtc_ws(request: web.Request) -> web.WebSocketResponse:
    """Same-origin WebSocket proxy for go2rtc WebRTC signaling."""
    qs = request.query_string
    ws = web.WebSocketResponse(heartbeat=30)
    await ws.prepare(request)
    session: aiohttp.ClientSession = request.app["http"]
    try:
        peer = await session.ws_connect(f"http://127.0.0.1:1984/api/ws?{qs}", heartbeat=30)
    except aiohttp.ClientError:
        await ws.close()
        return ws

    async def client_to_peer() -> None:
        async for msg in ws:
            if msg.type == WSMsgType.TEXT:
                await peer.send_str(msg.data)
            elif msg.type == WSMsgType.BINARY:
                await peer.send_bytes(msg.data)
            else:
                break

    async def peer_to_client() -> None:
        async for msg in peer:
            if msg.type == aiohttp.WSMsgType.TEXT:
                await ws.send_str(msg.data)
            elif msg.type == aiohttp.WSMsgType.BINARY:
                await ws.send_bytes(msg.data)
            else:
                break

    try:
        tasks = [
            asyncio.create_task(client_to_peer()),
            asyncio.create_task(peer_to_client()),
        ]
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
    except (ConnectionResetError, aiohttp.ClientError):
        pass
    finally:
        if not peer.closed:
            await peer.close()
        if not ws.closed:
            await ws.close()
    return ws


def config_payload(app: web.Application) -> dict[str, Any]:
    profiles = app["profiles"]
    active = app["active_profile"]
    exposure = app.get("exposure_mode", DEFAULT_EXPOSURE)
    return {
        "webrtc_url": app["webrtc_url"],
        "go2rtc_url": app["go2rtc_url"],
        "failsafe_s": FAILSAFE_S,
        "control_hz": 30,
        "active_profile": active,
        "exposure_mode": exposure,
        "exposure_ev": float(app.get("exposure_ev", DEFAULT_EXPOSURE_EV)),
        "exposure_ev_min": EXPOSURE_EV_MIN,
        "exposure_ev_max": EXPOSURE_EV_MAX,
        "exposure_modes": {
            "auto": {
                "label": "AE auto",
                "note": "Libcamera auto exposure — use outdoors / changing light.",
            },
            "capped": {
                "label": "AE capped",
                "note": "Max shutter ~18 ms for dark indoor FPS; washes out in sun.",
            },
        },
        "pwm_enabled": bool(app.get("pwm") and app["pwm"].enabled),
        "profiles": {
            key: {
                "label": val["label"],
                "width": val["width"],
                "height": val["height"],
                "note": val.get("note", ""),
            }
            for key, val in profiles["profiles"].items()
        },
    }


async def handle_config(request: web.Request) -> web.Response:
    return web.json_response(config_payload(request.app))


def _account_payload(status: dict[str, Any] | None) -> dict[str, Any]:
    alert = load_alert()
    body: dict[str, Any] = {
        "sms_number": alert["sms_number"],
        "recharge_msisdn": alert["recharge_msisdn"],
        "status": status,
    }
    return body


async def handle_account(request: web.Request) -> web.Response:
    cached = read_cache()
    if cached is None:
        cached = await asyncio.to_thread(query_balances)
    return web.json_response(_account_payload(cached))


async def handle_account_refresh(request: web.Request) -> web.Response:
    status = await asyncio.to_thread(query_balances)
    return web.json_response(_account_payload(status))


async def handle_please_recharge(request: web.Request) -> web.Response:
    alert = load_alert()
    session, text = await asyncio.to_thread(please_recharge_me, alert["recharge_msisdn"])
    return web.json_response(
        {"ok": session is not None, "session": session, "text": text, **_account_payload(read_cache())}
    )


async def handle_gps(request: web.Request) -> web.Response:
    gps = await asyncio.to_thread(read_position_cached, 0.15)
    return web.json_response(gps)


async def handle_power(request: web.Request) -> web.Response:
    return web.json_response(await asyncio.to_thread(power_status))


async def handle_gps_status(request: web.Request) -> web.Response:
    return web.json_response(await asyncio.to_thread(gps_detail))


async def handle_gps_enable(request: web.Request) -> web.Response:
    detail = await asyncio.to_thread(enable_gps, True)
    return web.json_response(detail)


def _pwm_pi(pwm: PwmDriver | None) -> Any:
    if pwm is None or not pwm.enabled:
        return None
    return getattr(pwm, "_pi", None)


async def handle_diag(request: web.Request) -> web.Response:
    state: VehicleState = request.app["state"]
    pwm: PwmDriver | None = request.app["pwm"]
    pi = _pwm_pi(pwm)
    report = await asyncio.to_thread(collect_status, pi=pi, steer_pin=STEER_PIN)
    report["vehicle"] = state.snapshot()
    report["pwm_driver_enabled"] = bool(pwm and pwm.enabled)
    return web.json_response(report)


async def _with_diag_pwm(state: VehicleState, fn) -> dict[str, Any]:
    pwm = state.pwm
    pi = _pwm_pi(pwm)
    if pi is None:
        return {"ok": False, "error": "PWM/pigpio not available"}
    async with state._lock:
        if state.diag_busy:
            return {"ok": False, "error": "diagnostic already running"}
        state.diag_busy = True
    try:
        return await asyncio.to_thread(fn, pi)
    finally:
        async with state._lock:
            state.diag_busy = False
            try:
                pi.set_servo_pulsewidth(STEER_PIN, CENTER_US)
            except Exception:  # noqa: BLE001
                pass
            state.steering = 0.0
            state.throttle = 0.0
            state._apply_pwm()


async def handle_diag_pulse(request: web.Request) -> web.Response:
    state: VehicleState = request.app["state"]
    result = await _with_diag_pwm(
        state, lambda pi: run_pulse_test(pi=pi, steer_pin=STEER_PIN, hold_s=0.4)
    )
    return web.json_response(result)


async def handle_diag_sweep(request: web.Request) -> web.Response:
    state: VehicleState = request.app["state"]
    hold = 1.0
    try:
        body = await request.json()
        hold = float(body.get("hold_s", hold))
    except Exception:  # noqa: BLE001
        pass
    hold = max(0.4, min(2.5, hold))

    def _sweep(pi: Any) -> dict[str, Any]:
        return run_sweep(pi=pi, steer_pin=STEER_PIN, hold_s=hold)

    result = await _with_diag_pwm(state, _sweep)
    return web.json_response(result)


async def apply_profile(app: web.Application, profile_id: str) -> dict[str, Any]:
    profiles = app["profiles"]
    if profile_id not in profiles["profiles"]:
        raise web.HTTPBadRequest(text=f"unknown profile: {profile_id}")

    async with app["profile_lock"]:
        profile = profiles["profiles"][profile_id]
        exposure = app.get("exposure_mode", DEFAULT_EXPOSURE)
        ev = float(app.get("exposure_ev", DEFAULT_EXPOSURE_EV))
        cfg = write_go2rtc_config(
            app["webrtc_hosts"],
            app["webrtc_port"],
            profile,
            exposure_mode=exposure,
            exposure_ev=ev,
        )
        await asyncio.to_thread(stop_go2rtc)
        await asyncio.to_thread(start_go2rtc, app["go2rtc_bin"], cfg)
        write_active_profile(profile_id)
        app["active_profile"] = profile_id
        LOG.info(
            "switched camera profile to %s (%sx%s) exposure=%s ev=%+.2f",
            profile_id,
            profile["width"],
            profile["height"],
            exposure,
            ev,
        )

    await broadcast(
        app,
        {
            "type": "profile",
            "active_profile": profile_id,
            "exposure_mode": app.get("exposure_mode", DEFAULT_EXPOSURE),
            "exposure_ev": float(app.get("exposure_ev", DEFAULT_EXPOSURE_EV)),
            "webrtc_url": app["webrtc_url"],
            "label": profile["label"],
        },
    )
    return config_payload(app)


async def apply_exposure(
    app: web.Application,
    *,
    exposure_mode: str | None = None,
    exposure_ev: float | None = None,
) -> dict[str, Any]:
    mode = app.get("exposure_mode", DEFAULT_EXPOSURE)
    if exposure_mode is not None and str(exposure_mode).strip():
        mode = str(exposure_mode).strip().lower()
        if mode not in EXPOSURE_MODES:
            raise web.HTTPBadRequest(text=f"unknown exposure mode: {exposure_mode}")

    ev = float(app.get("exposure_ev", DEFAULT_EXPOSURE_EV))
    if exposure_ev is not None:
        ev = clamp_exposure_ev(exposure_ev)

    async with app["profile_lock"]:
        profile_id = app["active_profile"]
        profile = app["profiles"]["profiles"][profile_id]
        cfg = write_go2rtc_config(
            app["webrtc_hosts"],
            app["webrtc_port"],
            profile,
            exposure_mode=mode,
            exposure_ev=ev,
        )
        await asyncio.to_thread(stop_go2rtc)
        await asyncio.to_thread(start_go2rtc, app["go2rtc_bin"], cfg)
        write_exposure_settings(mode, ev)
        app["exposure_mode"] = mode
        app["exposure_ev"] = ev
        LOG.info("switched camera exposure to %s ev=%+.2f (profile %s)", mode, ev, profile_id)

    await broadcast(
        app,
        {
            "type": "exposure",
            "exposure_mode": mode,
            "exposure_ev": ev,
            "active_profile": app["active_profile"],
            "webrtc_url": app["webrtc_url"],
        },
    )
    return config_payload(app)


async def handle_set_profile(request: web.Request) -> web.Response:
    try:
        body = await request.json()
    except json.JSONDecodeError as exc:
        raise web.HTTPBadRequest(text="invalid json") from exc
    profile_id = str(body.get("profile") or "").strip()
    payload = await apply_profile(request.app, profile_id)
    return web.json_response(payload)


async def handle_set_exposure(request: web.Request) -> web.Response:
    try:
        body = await request.json()
    except json.JSONDecodeError as exc:
        raise web.HTTPBadRequest(text="invalid json") from exc
    mode_raw = body.get("exposure", body.get("exposure_mode"))
    mode = str(mode_raw).strip() if mode_raw is not None and str(mode_raw).strip() else None
    ev = None
    if "ev" in body or "exposure_ev" in body:
        try:
            ev = float(body.get("ev", body.get("exposure_ev")))
        except (TypeError, ValueError) as exc:
            raise web.HTTPBadRequest(text="invalid ev") from exc
    if mode is None and ev is None:
        raise web.HTTPBadRequest(text="need exposure mode and/or ev")
    payload = await apply_exposure(request.app, exposure_mode=mode, exposure_ev=ev)
    return web.json_response(payload)


async def broadcast(app: web.Application, payload: dict[str, Any]) -> None:
    state: VehicleState = app["state"]
    raw = json.dumps(payload)
    dead: list[web.WebSocketResponse] = []
    for ws in list(state.clients):
        if ws.closed:
            dead.append(ws)
            continue
        try:
            await ws.send_str(raw)
        except ConnectionResetError:
            dead.append(ws)
    for ws in dead:
        state.clients.discard(ws)


async def handle_ws(request: web.Request) -> web.WebSocketResponse:
    state: VehicleState = request.app["state"]
    ws = web.WebSocketResponse(heartbeat=20)
    await ws.prepare(request)
    state.clients.add(ws)
    LOG.info("client connected (%d total)", len(state.clients))
    hello = {
        "type": "hello",
        **state.snapshot(),
        "active_profile": request.app["active_profile"],
        "exposure_mode": request.app.get("exposure_mode", DEFAULT_EXPOSURE),
        "exposure_ev": float(request.app.get("exposure_ev", DEFAULT_EXPOSURE_EV)),
    }
    await ws.send_str(json.dumps(hello))

    try:
        async for msg in ws:
            if msg.type == WSMsgType.TEXT:
                try:
                    data = json.loads(msg.data)
                except json.JSONDecodeError:
                    await ws.send_str(json.dumps({"type": "error", "error": "invalid_json"}))
                    continue
                mtype = data.get("type")
                if mtype == "control":
                    ack = await state.apply_command(data)
                    await ws.send_str(json.dumps(ack))
                elif mtype == "ping":
                    await ws.send_str(
                        json.dumps(
                            {
                                "type": "pong",
                                "client_time": data.get("client_time"),
                                "server_time": time.time(),
                            }
                        )
                    )
                elif mtype == "set_profile":
                    try:
                        payload = await apply_profile(request.app, str(data.get("profile") or ""))
                        await ws.send_str(json.dumps({"type": "profile_ok", **payload}))
                    except web.HTTPBadRequest as exc:
                        await ws.send_str(json.dumps({"type": "error", "error": exc.text}))
                else:
                    await ws.send_str(json.dumps({"type": "error", "error": "unknown_type"}))
            elif msg.type in (WSMsgType.CLOSE, WSMsgType.ERROR):
                break
    finally:
        state.clients.discard(ws)
        LOG.info("client disconnected (%d total)", len(state.clients))
    return ws


async def failsafe_loop(app: web.Application) -> None:
    state: VehicleState = app["state"]
    while True:
        event = await state.tick_failsafe()
        if event:
            LOG.warning("failsafe engaged")
            await broadcast(app, event)
        await asyncio.sleep(0.05)


async def state_loop(app: web.Application) -> None:
    state: VehicleState = app["state"]
    interval = 1.0 / SEND_STATE_HZ
    while True:
        if state.clients:
            await broadcast(app, state.snapshot())
        await asyncio.sleep(interval)


async def _enable_gps_bg() -> None:
    try:
        await asyncio.to_thread(enable_gps)
    except Exception as exc:
        LOG.warning("GPS enable failed: %s", exc)


async def sms_forward_loop(app: web.Application) -> None:
    """Poll ModemManager for inbound SMS and forward new ones to Telegram."""
    # Small delay so boot Telegram/USSD settle before we touch messaging.
    await asyncio.sleep(8.0)
    while True:
        try:
            result = await asyncio.to_thread(poll_inbound_sms_once)
            forwarded = int(result.get("forwarded") or 0)
            if forwarded:
                LOG.info("Forwarded %d inbound SMS to Telegram", forwarded)
            elif result.get("error"):
                LOG.debug("SMS poll: %s", result.get("error"))
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            LOG.warning("SMS forward loop error: %s", exc)
        await asyncio.sleep(20.0)


async def on_startup(app: web.Application) -> None:
    app["http"] = aiohttp.ClientSession()
    pwm: PwmDriver = app["pwm"]
    if pwm.enabled:
        pwm.center()
        LOG.info("PWM steering armed (GPIO %d)", pwm.steer_pin)
    else:
        LOG.warning("PWM steering disabled")
    await apply_profile(app, app["active_profile"])
    app["failsafe_task"] = asyncio.create_task(failsafe_loop(app))
    app["state_task"] = asyncio.create_task(state_loop(app))
    app["gps_task"] = asyncio.create_task(_enable_gps_bg())
    app["sms_task"] = asyncio.create_task(sms_forward_loop(app))


async def on_cleanup(app: web.Application) -> None:
    for key in ("failsafe_task", "state_task", "gps_task", "sms_task"):
        task = app.get(key)
        if task:
            task.cancel()
    session = app.get("http")
    if session:
        await session.close()
    pwm = app.get("pwm")
    if pwm:
        await asyncio.to_thread(pwm.close)


def build_app(
    static_root: Path,
    webrtc_hosts: list[str],
    go2rtc_port: int,
    go2rtc_bin: Path,
    *,
    pwm_enabled: bool = True,
    invert_steering: bool = False,
) -> web.Application:
    profiles = load_profiles()
    active = read_active_profile(profiles.get("default", "low"))
    if active not in profiles["profiles"]:
        active = profiles.get("default", "low")
    exposure = read_exposure_mode(DEFAULT_EXPOSURE)
    exposure_ev = read_exposure_ev(DEFAULT_EXPOSURE_EV)

    hosts = webrtc_hosts or ["127.0.0.1"]
    pwm = PwmDriver(enabled=pwm_enabled, invert_steering=invert_steering)
    app = web.Application()
    app["static_root"] = static_root
    app["pwm"] = pwm
    app["state"] = VehicleState(pwm)
    app["profiles"] = profiles
    app["active_profile"] = active
    app["exposure_mode"] = exposure
    app["exposure_ev"] = exposure_ev
    app["webrtc_hosts"] = hosts
    app["pi_host"] = hosts[0]
    app["webrtc_port"] = go2rtc_port
    app["go2rtc_bin"] = go2rtc_bin
    app["profile_lock"] = asyncio.Lock()
    app["go2rtc_url"] = "/go2rtc"
    # Same-origin so LAN and Tailscale URLs both work without a baked-in IP.
    app["webrtc_url"] = "/go2rtc/stream.html?src=cam&mode=webrtc"
    app.router.add_get("/api/config", handle_config)
    app.router.add_post("/api/profile", handle_set_profile)
    app.router.add_post("/api/exposure", handle_set_exposure)
    app.router.add_get("/api/account", handle_account)
    app.router.add_post("/api/account/refresh", handle_account_refresh)
    app.router.add_post("/api/account/please-recharge", handle_please_recharge)
    app.router.add_get("/api/gps", handle_gps)
    app.router.add_get("/api/power", handle_power)
    app.router.add_get("/api/gps/status", handle_gps_status)
    app.router.add_post("/api/gps/enable", handle_gps_enable)
    app.router.add_get("/api/diag", handle_diag)
    app.router.add_post("/api/diag/steer-pulse", handle_diag_pulse)
    app.router.add_post("/api/diag/steer-sweep", handle_diag_sweep)
    app.router.add_get("/ws", handle_ws)
    app.router.add_get("/go2rtc/api/ws", handle_go2rtc_ws)
    app.router.add_get("/go2rtc/{path:.*}", handle_go2rtc_http)
    app.router.add_get("/", handle_static)
    app.router.add_get("/{path:.*}", handle_static)
    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)
    return app


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8090)
    parser.add_argument(
        "--static",
        type=Path,
        default=Path(__file__).resolve().parent.parent / "laptop_station" / "control_station",
    )
    parser.add_argument(
        "--pi-host",
        default="",
        help="Optional extra WebRTC ICE host (wlan0 + tailscale0 are auto-detected)",
    )
    parser.add_argument("--go2rtc-port", type=int, default=8555)
    parser.add_argument(
        "--go2rtc-bin",
        type=Path,
        default=PI_VEHICLE / "bin" / "go2rtc",
    )
    parser.add_argument("--no-pwm", action="store_true", help="Disable GPIO servo/ESC outputs")
    parser.add_argument(
        "--invert-steering",
        action="store_true",
        help="Flip left/right if the servo direction is reversed",
    )
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    static_root = args.static.resolve()
    if not static_root.is_dir():
        raise SystemExit(f"static UI not found: {static_root}")
    if not args.go2rtc_bin.is_file():
        raise SystemExit(f"go2rtc binary not found: {args.go2rtc_bin}")

    hosts = discover_ipv4_hosts(args.pi_host or None)
    LOG.info("UI root: %s", static_root)
    for host in hosts:
        LOG.info("Open http://%s:%d/", host, args.port)
    if not hosts:
        LOG.warning("No IPv4 addresses found yet; WebRTC ICE candidates will be STUN-only")
    app = build_app(
        static_root,
        hosts,
        args.go2rtc_port,
        args.go2rtc_bin.resolve(),
        pwm_enabled=not args.no_pwm,
        invert_steering=args.invert_steering,
    )
    web.run_app(app, host=args.host, port=args.port, print=LOG.info)


if __name__ == "__main__":
    main()
