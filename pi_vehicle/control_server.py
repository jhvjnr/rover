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
from lte_monitor import LteMonitor
from rover_status import enable_gps, gps_detail, power_status, read_position_cached
from vodacom_account import (
    load_alert,
    please_recharge_me,
    poll_inbound_sms_once,
    query_balances,
    read_cache,
    send_telegram,
)
from diag_steering import (
    CENTER_US,
    STEER_PIN,
    collect_status,
    run_pulse_test,
    run_sweep,
)
from dakar_store import (
    add_run,
    delete_course,
    get_course,
    leaderboard,
    list_courses,
    list_runs,
    save_course,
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
# Let HTTP/PWM/modem settle before rpicam+encode hit the 5V rail.
CAMERA_START_DELAY_S = 8.0
# Pi 2B thermal shed: drop encode load before soft-temp / throttle.
THERMAL_SHED_C = 78.0
THERMAL_CLEAR_C = 70.0
THERMAL_SHED_FPS = 10
THERMAL_SHED_BITRATE = 1_200_000
THERMAL_PREF_PATH = Path("/tmp/rover_thermal_shed.json")
DEFAULT_THERMAL_SHED_ENABLED = False
FPS_OPTIONS = (15, 30, 60)
# 30 fps halves the per-frame capture/encode/decode latency vs 15 fps and the
# Pi 2B + OV5647 sustain it at 640×480 (H.264 is hardware encoded).
DEFAULT_FPS = 30
# IDR spacing in seconds. Short enough that a new viewer / loss recovers fast
# (go2rtc cannot ask rpicam for a keyframe), long enough that bitrate goes to
# P-frames instead of keyframe bursts that queue in the LTE modem.
GOP_SECONDS = 0.5
FPS_PATH = Path("/tmp/rover_fps.json")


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


def read_thermal_shed_enabled(default: bool = DEFAULT_THERMAL_SHED_ENABLED) -> bool:
    try:
        data = json.loads(THERMAL_PREF_PATH.read_text(encoding="utf-8"))
        return bool(data.get("enabled", default))
    except (OSError, json.JSONDecodeError, TypeError):
        return default


def write_thermal_shed_enabled(enabled: bool) -> None:
    THERMAL_PREF_PATH.write_text(
        json.dumps({"enabled": bool(enabled)}),
        encoding="utf-8",
    )


def clamp_fps(value: int | float) -> int:
    fps = int(round(float(value)))
    if fps in FPS_OPTIONS:
        return fps
    return min(FPS_OPTIONS, key=lambda opt: abs(opt - fps))


def read_fps(default: int = DEFAULT_FPS) -> int:
    try:
        data = json.loads(FPS_PATH.read_text(encoding="utf-8"))
        return clamp_fps(data.get("fps", default))
    except (OSError, json.JSONDecodeError, TypeError, ValueError):
        return clamp_fps(default)


def write_fps(fps: int) -> None:
    FPS_PATH.write_text(json.dumps({"fps": clamp_fps(fps)}), encoding="utf-8")


def profile_max_fps(profile: dict[str, Any]) -> int:
    try:
        return max(5, int(profile.get("max_fps") or profile.get("framerate") or 30))
    except (TypeError, ValueError):
        return 30


def profile_for_encode(app: web.Application, profile: dict[str, Any]) -> dict[str, Any]:
    """Copy profile, applying FPS preference and optional thermal shed caps."""
    out = dict(profile)
    requested = int(app.get("fps", DEFAULT_FPS))
    max_fps = profile_max_fps(out)
    out["framerate"] = max(5, min(requested, max_fps))
    # Keep IDR spacing roughly similar in time across FPS choices.
    out["intra"] = max(2, int(round(out["framerate"] * GOP_SECONDS)))
    if app.get("thermal_shed") and app.get(
        "thermal_shed_enabled", DEFAULT_THERMAL_SHED_ENABLED
    ):
        fps = int(out.get("framerate") or THERMAL_SHED_FPS)
        out["framerate"] = max(5, min(fps, THERMAL_SHED_FPS))
        br = int(out.get("bitrate") or THERMAL_SHED_BITRATE)
        out["bitrate"] = max(500_000, min(br, THERMAL_SHED_BITRATE))
        out["intra"] = max(int(out.get("intra") or 2), 3)
    return out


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
    # Host candidates only (LAN + Tailscale). No STUN: wwan0 sits behind CGNAT so
    # a reflexive candidate is never reachable, and waiting for STUN over LTE
    # delayed the WHEP answer by up to ~8 s when the request timed out.
    candidates = [f"    - {host}:{webrtc_port}" for host in hosts]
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
    rel = request.match_info.get("path", "") or "index.html"

    # SPA build lives under control_station/app/ — client routes fall back to index.html.
    if rel == "app" or rel.startswith("app/"):
        app_root = root / "app"
        rest = "" if rel == "app" else rel[len("app/") :]
        path = clamp_path(app_root, rest or "index.html")
        if path is None and (not rest or "." not in Path(rest).name):
            path = clamp_path(app_root, "index.html")
        if path is None:
            raise web.HTTPNotFound(text="SPA not built — run npm run build in laptop_station/spa")
        ctype, _ = mimetypes.guess_type(str(path))
        return web.FileResponse(
            path,
            headers={"Cache-Control": "no-store", "Content-Type": ctype or "application/octet-stream"},
        )

    path = clamp_path(root, rel)
    if path is None:
        raise web.HTTPNotFound()
    ctype, _ = mimetypes.guess_type(str(path))
    return web.FileResponse(
        path, headers={"Cache-Control": "no-store", "Content-Type": ctype or "application/octet-stream"}
    )


async def _dakar_json_body(request: web.Request) -> dict[str, Any]:
    try:
        body = await request.json()
    except json.JSONDecodeError as exc:
        raise web.HTTPBadRequest(text="invalid json") from exc
    if not isinstance(body, dict):
        raise web.HTTPBadRequest(text="expected object")
    return body


async def handle_dakar_courses(request: web.Request) -> web.Response:
    return web.json_response({"courses": list_courses()})


async def handle_dakar_course_get(request: web.Request) -> web.Response:
    course = get_course(request.match_info["course_id"])
    if course is None:
        raise web.HTTPNotFound(text="course not found")
    return web.json_response(course)


async def handle_dakar_course_create(request: web.Request) -> web.Response:
    body = await _dakar_json_body(request)
    try:
        course = save_course(body)
    except ValueError as exc:
        raise web.HTTPBadRequest(text=str(exc)) from exc
    return web.json_response(course, status=201)


async def handle_dakar_course_put(request: web.Request) -> web.Response:
    body = await _dakar_json_body(request)
    course_id = request.match_info["course_id"]
    try:
        course = save_course(body, course_id=course_id)
    except KeyError as exc:
        raise web.HTTPNotFound(text="course not found") from exc
    except ValueError as exc:
        raise web.HTTPBadRequest(text=str(exc)) from exc
    return web.json_response(course)


async def handle_dakar_course_delete(request: web.Request) -> web.Response:
    ok = delete_course(request.match_info["course_id"])
    if not ok:
        raise web.HTTPNotFound(text="course not found")
    return web.json_response({"ok": True})


async def handle_dakar_leaderboard(request: web.Request) -> web.Response:
    course_id = request.match_info["course_id"]
    if get_course(course_id) is None:
        raise web.HTTPNotFound(text="course not found")
    limit = 20
    try:
        limit = int(request.query.get("limit", "20"))
    except ValueError:
        pass
    return web.json_response(leaderboard(course_id, limit=limit))


async def handle_dakar_runs_list(request: web.Request) -> web.Response:
    course_id = request.match_info["course_id"]
    if get_course(course_id) is None:
        raise web.HTTPNotFound(text="course not found")
    return web.json_response({"course_id": course_id, "runs": list_runs(course_id)})


async def handle_dakar_run_create(request: web.Request) -> web.Response:
    course_id = request.match_info["course_id"]
    body = await _dakar_json_body(request)
    try:
        run = add_run(course_id, body)
    except KeyError as exc:
        raise web.HTTPNotFound(text="course not found") from exc
    except ValueError as exc:
        raise web.HTTPBadRequest(text=str(exc)) from exc
    board = leaderboard(course_id)
    return web.json_response({"run": run, "leaderboard": board}, status=201)


async def handle_go2rtc_http(request: web.Request) -> web.StreamResponse:
    """Same-origin proxy for go2rtc HTTP: player assets and the WHEP endpoint.

    The SPA POSTs an SDP offer to /go2rtc/api/webrtc?src=cam and gets the
    answer back, so it can own the RTCPeerConnection (and its jitter buffer).
    """
    path = request.match_info.get("path", "")
    url = f"http://127.0.0.1:1984/{path}"
    if request.query_string:
        url = f"{url}?{request.query_string}"
    session: aiohttp.ClientSession = request.app["http"]
    headers: dict[str, str] = {}
    ctype_in = request.headers.get("Content-Type")
    if ctype_in:
        headers["Content-Type"] = ctype_in
    body_in = await request.read() if request.can_read_body else None
    try:
        async with session.request(
            request.method, url, data=body_in or None, headers=headers
        ) as resp:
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
    active_profile = profiles["profiles"].get(active, {})
    requested_fps = int(app.get("fps", DEFAULT_FPS))
    encode_fps = min(requested_fps, profile_max_fps(active_profile))
    return {
        "webrtc_url": app["webrtc_url"],
        "whep_url": app["whep_url"],
        "go2rtc_url": app["go2rtc_url"],
        "failsafe_s": FAILSAFE_S,
        "control_hz": 30,
        "active_profile": active,
        "fps": requested_fps,
        "fps_active": encode_fps,
        "fps_options": list(FPS_OPTIONS),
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
        "camera_ready": bool(app.get("camera_ready")),
        "thermal_shed": bool(app.get("thermal_shed")),
        "thermal_shed_enabled": bool(
            app.get("thermal_shed_enabled", DEFAULT_THERMAL_SHED_ENABLED)
        ),
        "profiles": {
            key: {
                "label": val["label"],
                "width": val["width"],
                "height": val["height"],
                "max_fps": profile_max_fps(val),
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


async def handle_lte(request: web.Request) -> web.Response:
    """LTE link state plus the outages recorded this boot (see lte_monitor.py)."""
    mon: LteMonitor | None = request.app.get("lte_monitor")
    if mon is None:
        return web.json_response({"armed": False, "up": None, "history": []})
    return web.json_response(mon.snapshot())


async def handle_power(request: web.Request) -> web.Response:
    data = await asyncio.to_thread(power_status)
    data["thermal_shed"] = bool(request.app.get("thermal_shed"))
    data["thermal_shed_enabled"] = bool(
        request.app.get("thermal_shed_enabled", DEFAULT_THERMAL_SHED_ENABLED)
    )
    return web.json_response(data)


async def set_thermal_shed_enabled(app: web.Application, enabled: bool) -> dict[str, Any]:
    """Enable/disable auto thermal camera shed; apply or clear cap immediately."""
    enabled = bool(enabled)
    app["thermal_shed_enabled"] = enabled
    write_thermal_shed_enabled(enabled)
    LOG.info("Thermal shed preference: %s", "enabled" if enabled else "disabled")

    reapply = False
    if not enabled and app.get("thermal_shed"):
        app["thermal_shed"] = False
        reapply = True
    elif enabled and app.get("camera_ready") and not app.get("thermal_shed"):
        flags = await asyncio.to_thread(power_status)
        temp = flags.get("temp_c")
        if temp is not None and float(temp) >= THERMAL_SHED_C:
            app["thermal_shed"] = True
            reapply = True
            LOG.warning(
                "Thermal shed ON immediately (%.0f°C ≥ %.0f)",
                float(temp),
                THERMAL_SHED_C,
            )

    if reapply and app.get("camera_ready"):
        try:
            await apply_profile(app, app["active_profile"])
        except Exception as exc:  # noqa: BLE001
            LOG.warning("Thermal shed preference apply failed: %s", exc)

    payload = config_payload(app)
    await broadcast(
        app,
        {
            "type": "thermal_shed",
            "thermal_shed": bool(app.get("thermal_shed")),
            "thermal_shed_enabled": enabled,
        },
    )
    return payload


async def handle_set_thermal_shed(request: web.Request) -> web.Response:
    try:
        body = await request.json()
    except json.JSONDecodeError as exc:
        raise web.HTTPBadRequest(text="invalid json") from exc
    if "enabled" not in body:
        raise web.HTTPBadRequest(text="missing enabled")
    payload = await set_thermal_shed_enabled(request.app, bool(body.get("enabled")))
    return web.json_response(payload)


async def handle_gps_status(request: web.Request) -> web.Response:
    return web.json_response(await asyncio.to_thread(gps_detail))


async def handle_gps_enable(request: web.Request) -> web.Response:
    detail = await asyncio.to_thread(enable_gps, True)
    return web.json_response(detail)


def _pwm_pi(pwm: PwmDriver | None) -> Any:
    if pwm is None or not pwm.enabled:
        return None
    return getattr(pwm, "_pi", None)


def _steer_pin(pwm: PwmDriver | None) -> int:
    if pwm is not None:
        return int(pwm.steer_pin)
    return int(STEER_PIN)


async def handle_diag(request: web.Request) -> web.Response:
    state: VehicleState = request.app["state"]
    pwm: PwmDriver | None = request.app["pwm"]
    pi = _pwm_pi(pwm)
    pin = _steer_pin(pwm)
    report = await asyncio.to_thread(collect_status, pi=pi, steer_pin=pin)
    report["vehicle"] = state.snapshot()
    report["pwm_driver_enabled"] = bool(pwm and pwm.enabled)
    return web.json_response(report)


async def _with_diag_pwm(state: VehicleState, fn) -> dict[str, Any]:
    pwm = state.pwm
    pi = _pwm_pi(pwm)
    if pi is None:
        return {"ok": False, "error": "PWM/pigpio not available"}
    pin = _steer_pin(pwm)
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
                pi.set_servo_pulsewidth(pin, CENTER_US)
            except Exception:  # noqa: BLE001
                pass
            state.steering = 0.0
            state.throttle = 0.0
            state._apply_pwm()


async def handle_diag_pwm_reset(request: web.Request) -> web.Response:
    state: VehicleState = request.app["state"]
    pwm: PwmDriver | None = request.app["pwm"]
    if pwm is None:
        return web.json_response({"ok": False, "error": "PWM driver not available"}, status=503)
    async with state._lock:
        if state.diag_busy:
            return web.json_response({"ok": False, "error": "diagnostic already running"}, status=409)
        state.diag_busy = True
    try:
        result = await asyncio.to_thread(pwm.rearm)
        async with state._lock:
            state.steering = 0.0
            state.throttle = 0.0
            state._apply_pwm()
        return web.json_response(result)
    finally:
        async with state._lock:
            state.diag_busy = False


async def handle_diag_pulse(request: web.Request) -> web.Response:
    state: VehicleState = request.app["state"]
    pin = _steer_pin(state.pwm)
    result = await _with_diag_pwm(
        state, lambda pi: run_pulse_test(pi=pi, steer_pin=pin, hold_s=0.4)
    )
    return web.json_response(result)


async def handle_diag_sweep(request: web.Request) -> web.Response:
    state: VehicleState = request.app["state"]
    pin = _steer_pin(state.pwm)
    hold = 1.0
    try:
        body = await request.json()
        hold = float(body.get("hold_s", hold))
    except Exception:  # noqa: BLE001
        pass
    hold = max(0.4, min(2.5, hold))

    def _sweep(pi: Any) -> dict[str, Any]:
        return run_sweep(pi=pi, steer_pin=pin, hold_s=hold)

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
        encode = profile_for_encode(app, profile)
        cfg = write_go2rtc_config(
            app["webrtc_hosts"],
            app["webrtc_port"],
            encode,
            exposure_mode=exposure,
            exposure_ev=ev,
        )
        await asyncio.to_thread(stop_go2rtc)
        await asyncio.to_thread(start_go2rtc, app["go2rtc_bin"], cfg)
        write_active_profile(profile_id)
        app["active_profile"] = profile_id
        LOG.info(
            "switched camera profile to %s (%sx%s@%sfps) exposure=%s ev=%+.2f shed=%s",
            profile_id,
            encode["width"],
            encode["height"],
            encode.get("framerate"),
            exposure,
            ev,
            bool(app.get("thermal_shed")),
        )

    await broadcast(
        app,
        {
            "type": "profile",
            "active_profile": profile_id,
            "fps": int(app.get("fps", DEFAULT_FPS)),
            "fps_active": int(encode.get("framerate") or app.get("fps", DEFAULT_FPS)),
            "exposure_mode": app.get("exposure_mode", DEFAULT_EXPOSURE),
            "exposure_ev": float(app.get("exposure_ev", DEFAULT_EXPOSURE_EV)),
            "thermal_shed": bool(app.get("thermal_shed")),
            "thermal_shed_enabled": bool(
                app.get("thermal_shed_enabled", DEFAULT_THERMAL_SHED_ENABLED)
            ),
            "webrtc_url": app["webrtc_url"],
            "label": profile["label"],
        },
    )
    return config_payload(app)


async def apply_fps(app: web.Application, fps: int) -> dict[str, Any]:
    fps = clamp_fps(fps)
    app["fps"] = fps
    write_fps(fps)
    LOG.info("Camera FPS preference set to %d", fps)
    if not app.get("camera_ready"):
        payload = config_payload(app)
        await broadcast(
            app,
            {
                "type": "fps",
                "fps": fps,
                "fps_active": payload["fps_active"],
                "active_profile": app["active_profile"],
            },
        )
        return payload
    return await apply_profile(app, app["active_profile"])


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
        encode = profile_for_encode(app, profile)
        cfg = write_go2rtc_config(
            app["webrtc_hosts"],
            app["webrtc_port"],
            encode,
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


async def handle_set_fps(request: web.Request) -> web.Response:
    try:
        body = await request.json()
    except json.JSONDecodeError as exc:
        raise web.HTTPBadRequest(text="invalid json") from exc
    try:
        fps = clamp_fps(body.get("fps"))
    except (TypeError, ValueError) as exc:
        raise web.HTTPBadRequest(text="invalid fps") from exc
    payload = await apply_fps(request.app, fps)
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


LTE_POLL_S = 1.0
# Let NM routes/DNS settle after wwan0 gets its address before we hit Telegram.
LTE_REPORT_GRACE_S = 6.0
LTE_REPORT_RETRY_S = 15.0


async def lte_monitor_loop(app: web.Application) -> None:
    """Track LTE outages (USB cable vs bearer) and Telegram a report once back online."""
    mon: LteMonitor = app["lte_monitor"]
    restored_mono: float | None = None
    next_send_mono = 0.0
    while True:
        try:
            was_up = mon.state.up
            st = await asyncio.to_thread(mon.poll)
            if st.up and not was_up:
                restored_mono = time.monotonic()
            if st.pending and st.up:
                now = time.monotonic()
                ready = restored_mono is None or now - restored_mono >= LTE_REPORT_GRACE_S
                if ready and now >= next_send_mono:
                    alert = load_alert()
                    token = alert.get("telegram_bot_token") or ""
                    chat_id = alert.get("telegram_chat_id") or ""
                    if not token or not chat_id:
                        LOG.warning("LTE drop report skipped: Telegram not configured")
                        mon.take_pending()
                    else:
                        outages = mon.take_pending()
                        try:
                            extra = await asyncio.to_thread(power_status)
                        except Exception:  # noqa: BLE001
                            extra = {}
                        text = mon.format_report(outages, extra=extra)
                        try:
                            await asyncio.to_thread(send_telegram, token, chat_id, text)
                            LOG.info("LTE drop report sent (%d outage(s))", len(outages))
                        except Exception as exc:  # noqa: BLE001
                            LOG.warning("LTE drop report failed, will retry: %s", exc)
                            mon.requeue(outages)
                            next_send_mono = time.monotonic() + LTE_REPORT_RETRY_S
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            LOG.warning("lte monitor loop: %s", exc)
        await asyncio.sleep(LTE_POLL_S)


async def power_mgmt_loop(app: web.Application) -> None:
    """Undervolt PWM re-arm + thermal shed (lower camera FPS when SoC is hot)."""
    prev_uv_now = False
    await asyncio.sleep(12.0)
    while True:
        try:
            flags = await asyncio.to_thread(power_status)
            uv_now = bool(flags.get("undervolt_now"))
            temp = flags.get("temp_c")
            temp_c = float(temp) if temp is not None else None

            if prev_uv_now and not uv_now:
                pwm: PwmDriver | None = app.get("pwm")
                state: VehicleState = app["state"]
                if pwm is not None and not state.diag_busy:
                    LOG.warning("Under-voltage cleared — re-arming PWM outputs")
                    result = await asyncio.to_thread(pwm.rearm)
                    async with state._lock:
                        state._apply_pwm()
                    LOG.info("PWM auto-rearm: %s", result)
            prev_uv_now = uv_now

            shed_enabled = bool(
                app.get("thermal_shed_enabled", DEFAULT_THERMAL_SHED_ENABLED)
            )
            shedding = bool(app.get("thermal_shed"))
            if temp_c is not None and app.get("camera_ready"):
                if not shed_enabled:
                    if shedding:
                        app["thermal_shed"] = False
                        LOG.info("Thermal shed cleared (auto cool disabled)")
                        try:
                            await apply_profile(app, app["active_profile"])
                        except Exception as exc:  # noqa: BLE001
                            LOG.warning("Thermal shed clear failed: %s", exc)
                elif not shedding and temp_c >= THERMAL_SHED_C:
                    app["thermal_shed"] = True
                    LOG.warning(
                        "Thermal shed ON (%.0f°C ≥ %.0f) — capping camera to %d fps",
                        temp_c,
                        THERMAL_SHED_C,
                        THERMAL_SHED_FPS,
                    )
                    try:
                        await apply_profile(app, app["active_profile"])
                    except Exception as exc:  # noqa: BLE001
                        LOG.warning("Thermal shed apply failed: %s", exc)
                elif shedding and temp_c <= THERMAL_CLEAR_C:
                    app["thermal_shed"] = False
                    LOG.info(
                        "Thermal shed OFF (%.0f°C ≤ %.0f) — restoring camera profile",
                        temp_c,
                        THERMAL_CLEAR_C,
                    )
                    try:
                        await apply_profile(app, app["active_profile"])
                    except Exception as exc:  # noqa: BLE001
                        LOG.warning("Thermal shed clear failed: %s", exc)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            LOG.warning("power mgmt loop: %s", exc)
        await asyncio.sleep(5.0)


async def deferred_camera_start(app: web.Application) -> None:
    """Start go2rtc/rpicam only after the control server is up and the rail can settle."""
    app["camera_ready"] = False
    try:
        # on_startup runs before the socket accepts; yield so the site can bind first.
        await asyncio.sleep(0.5)
        LOG.info(
            "Deferring camera start %.0fs (PWM/HTTP up; waiting for boot current to settle)",
            CAMERA_START_DELAY_S,
        )
        await asyncio.sleep(max(0.0, CAMERA_START_DELAY_S - 0.5))
        await apply_profile(app, app["active_profile"])
        app["camera_ready"] = True
        LOG.info("Camera ready (profile %s)", app.get("active_profile"))
    except asyncio.CancelledError:
        raise
    except Exception as exc:  # noqa: BLE001
        app["camera_ready"] = False
        LOG.exception("Deferred camera start failed: %s", exc)


async def on_startup(app: web.Application) -> None:
    app["http"] = aiohttp.ClientSession()
    app["camera_ready"] = False
    pwm: PwmDriver = app["pwm"]
    if pwm.enabled:
        pwm.center()
        LOG.info("PWM steering armed (GPIO %d)", pwm.steer_pin)
    else:
        LOG.warning("PWM steering disabled")
    # Do not start the camera here — it fights LTE/GPS/boot notify for 5V.
    app["failsafe_task"] = asyncio.create_task(failsafe_loop(app))
    app["state_task"] = asyncio.create_task(state_loop(app))
    app["gps_task"] = asyncio.create_task(_enable_gps_bg())
    app["sms_task"] = asyncio.create_task(sms_forward_loop(app))
    app["camera_task"] = asyncio.create_task(deferred_camera_start(app))
    app["power_mgmt_task"] = asyncio.create_task(power_mgmt_loop(app))
    app["lte_monitor"] = LteMonitor()
    app["lte_task"] = asyncio.create_task(lte_monitor_loop(app))


async def on_cleanup(app: web.Application) -> None:
    for key in (
        "failsafe_task",
        "state_task",
        "gps_task",
        "sms_task",
        "camera_task",
        "power_mgmt_task",
        "lte_task",
    ):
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
    fps = read_fps(DEFAULT_FPS)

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
    app["fps"] = fps
    app["thermal_shed"] = False
    app["thermal_shed_enabled"] = read_thermal_shed_enabled()
    app["webrtc_hosts"] = hosts
    app["pi_host"] = hosts[0]
    app["webrtc_port"] = go2rtc_port
    app["go2rtc_bin"] = go2rtc_bin
    app["profile_lock"] = asyncio.Lock()
    app["go2rtc_url"] = "/go2rtc"
    # Same-origin so LAN and Tailscale URLs both work without a baked-in IP.
    app["webrtc_url"] = "/go2rtc/stream.html?src=cam&mode=webrtc"
    app["whep_url"] = "/go2rtc/api/webrtc?src=cam"
    app.router.add_get("/api/config", handle_config)
    app.router.add_post("/api/profile", handle_set_profile)
    app.router.add_post("/api/exposure", handle_set_exposure)
    app.router.add_post("/api/fps", handle_set_fps)
    app.router.add_get("/api/account", handle_account)
    app.router.add_post("/api/account/refresh", handle_account_refresh)
    app.router.add_post("/api/account/please-recharge", handle_please_recharge)
    app.router.add_get("/api/gps", handle_gps)
    app.router.add_get("/api/power", handle_power)
    app.router.add_get("/api/lte", handle_lte)
    app.router.add_post("/api/thermal-shed", handle_set_thermal_shed)
    app.router.add_get("/api/gps/status", handle_gps_status)
    app.router.add_post("/api/gps/enable", handle_gps_enable)
    app.router.add_get("/api/diag", handle_diag)
    app.router.add_post("/api/diag/pwm-reset", handle_diag_pwm_reset)
    app.router.add_post("/api/diag/steer-pulse", handle_diag_pulse)
    app.router.add_post("/api/diag/steer-sweep", handle_diag_sweep)
    app.router.add_get("/api/dakar/courses", handle_dakar_courses)
    app.router.add_post("/api/dakar/courses", handle_dakar_course_create)
    app.router.add_get("/api/dakar/courses/{course_id}", handle_dakar_course_get)
    app.router.add_put("/api/dakar/courses/{course_id}", handle_dakar_course_put)
    app.router.add_delete("/api/dakar/courses/{course_id}", handle_dakar_course_delete)
    app.router.add_get("/api/dakar/courses/{course_id}/leaderboard", handle_dakar_leaderboard)
    app.router.add_get("/api/dakar/courses/{course_id}/runs", handle_dakar_runs_list)
    app.router.add_post("/api/dakar/courses/{course_id}/runs", handle_dakar_run_create)
    app.router.add_get("/ws", handle_ws)
    app.router.add_get("/go2rtc/api/ws", handle_go2rtc_ws)
    app.router.add_route("*", "/go2rtc/{path:.*}", handle_go2rtc_http)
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
