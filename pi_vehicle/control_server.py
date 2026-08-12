#!/usr/bin/env python3
"""Rover control station server: static UI + WebSocket command ACK loop."""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import mimetypes
import time
from pathlib import Path
from typing import Any

from aiohttp import WSMsgType, web

LOG = logging.getLogger("control_server")

FAILSAFE_S = 0.5
SEND_STATE_HZ = 10.0


class VehicleState:
    def __init__(self) -> None:
        self.steering = 0.0
        self.throttle = 0.0
        self.last_seq: int | None = None
        self.last_client_ts: float | None = None
        self.last_rx_mono = 0.0
        self.failsafe = True
        self.clients: set[web.WebSocketResponse] = set()
        self._lock = asyncio.Lock()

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

        return {
            "type": "ack",
            "ok": True,
            "steering": steering,
            "throttle": throttle,
            "seq": self.last_seq,
            "timestamp": self.last_client_ts,
            "server_time": time.time(),
            "failsafe": False,
        }

    async def tick_failsafe(self) -> dict[str, Any] | None:
        async with self._lock:
            if self.failsafe:
                return None
            if time.monotonic() - self.last_rx_mono <= FAILSAFE_S:
                return None
            self.steering = 0.0
            self.throttle = 0.0
            self.failsafe = True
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
    return web.FileResponse(path, headers={"Cache-Control": "no-store", "Content-Type": ctype or "application/octet-stream"})


async def handle_config(request: web.Request) -> web.Response:
    return web.json_response(
        {
            "webrtc_url": request.app["webrtc_url"],
            "go2rtc_url": request.app["go2rtc_url"],
            "failsafe_s": FAILSAFE_S,
            "control_hz": 30,
        }
    )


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
    await ws.send_str(json.dumps({"type": "hello", **state.snapshot()}))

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


async def on_startup(app: web.Application) -> None:
    app["failsafe_task"] = asyncio.create_task(failsafe_loop(app))
    app["state_task"] = asyncio.create_task(state_loop(app))


async def on_cleanup(app: web.Application) -> None:
    for key in ("failsafe_task", "state_task"):
        task = app.get(key)
        if task:
            task.cancel()


def build_app(static_root: Path, pi_host: str, go2rtc_port: int) -> web.Application:
    app = web.Application()
    app["static_root"] = static_root
    app["state"] = VehicleState()
    app["go2rtc_url"] = f"http://{pi_host}:{go2rtc_port}"
    app["webrtc_url"] = f"http://{pi_host}:{go2rtc_port}/stream.html?src=cam&mode=webrtc"
    app.router.add_get("/api/config", handle_config)
    app.router.add_get("/ws", handle_ws)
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
    parser.add_argument("--pi-host", default="192.168.0.8", help="Host browsers use to reach go2rtc")
    parser.add_argument("--go2rtc-port", type=int, default=1984)
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    static_root = args.static.resolve()
    if not static_root.is_dir():
        raise SystemExit(f"static UI not found: {static_root}")

    LOG.info("UI root: %s", static_root)
    LOG.info("Open http://%s:%d/", args.pi_host, args.port)
    app = build_app(static_root, args.pi_host, args.go2rtc_port)
    web.run_app(app, host=args.host, port=args.port, print=LOG.info)


if __name__ == "__main__":
    main()
