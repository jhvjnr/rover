#!/usr/bin/env python3
"""Hardware-timed PWM via pigpio: steering GPIO 13, ESC throttle GPIO 12.

Uses pigpio set_servo_pulsewidth (same path as `pigs s`) so ESC/servo pulses
stay stable under camera load. gpiozero Servo was unreliable for ESC arming.

Calibration (optional):
  pi_vehicle/steer_calib.json — pin / trim / invert / deadband / pulse widths
  pi_vehicle/esc_calib.json   — ESC invert / deadband / scale / pulse widths
"""
from __future__ import annotations

import json
import logging
import threading
from pathlib import Path
from typing import Any

LOG = logging.getLogger("pwm_driver")

# BCM numbers. 13 = HAT D13 / physical pin 33 (moved off GPIO 18).
STEER_PIN = 13
ESC_PIN = 12
MIN_PW_S = 0.0010
MAX_PW_S = 0.0020
DEFAULT_DEADBAND = 0.06
STEER_CALIB_PATH = Path(__file__).resolve().parent / "steer_calib.json"
ESC_CALIB_PATH = Path(__file__).resolve().parent / "esc_calib.json"

# BCM → 40-pin header (for wiring hints).
BCM_TO_HEADER = {
    12: 32,
    13: 33,
    16: 36,
    18: 12,
    19: 35,
    23: 16,
    24: 18,
}


def load_calib(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return data
    except (OSError, json.JSONDecodeError, TypeError):
        pass
    return {}


def _us(min_s: float, max_s: float, value: float) -> int:
    """Map −1…+1 to pulse width microseconds."""
    value = max(-1.0, min(1.0, value))
    mid = (min_s + max_s) / 2.0
    half = (max_s - min_s) / 2.0
    return int(round((mid + value * half) * 1_000_000))


class PwmDriver:
    def __init__(
        self,
        *,
        steer_pin: int = STEER_PIN,
        esc_pin: int = ESC_PIN,
        invert_steering: bool = False,
        enabled: bool = True,
        trim: float | None = None,
        deadband: float | None = None,
        esc_enabled: bool = True,
    ) -> None:
        steer_cal = load_calib(STEER_CALIB_PATH)
        esc_cal = load_calib(ESC_CALIB_PATH)

        self.invert_steering = bool(steer_cal.get("invert", invert_steering))
        self.trim = (
            float(steer_cal["trim"])
            if trim is None and "trim" in steer_cal
            else float(trim or 0.0)
        )
        self.deadband = (
            float(steer_cal["deadband"])
            if deadband is None and "deadband" in steer_cal
            else float(deadband if deadband is not None else DEFAULT_DEADBAND)
        )
        self.min_pw = float(steer_cal.get("min_pw", MIN_PW_S))
        self.max_pw = float(steer_cal.get("max_pw", MAX_PW_S))
        # expo > 1 → soft center (less twitchy at speed / with video latency).
        self.steer_expo = max(0.2, min(4.0, float(steer_cal.get("expo", 2.0))))

        self.esc_enabled = bool(esc_enabled and esc_cal.get("enabled", True))
        self.invert_esc = bool(esc_cal.get("invert", False))
        self.esc_deadband = float(esc_cal.get("deadband", DEFAULT_DEADBAND))
        self.esc_scale = max(0.05, min(1.0, float(esc_cal.get("scale", 1.0))))
        # expo > 1 → fine crawl near center, full speed only near max stick.
        self.esc_expo = max(0.2, min(4.0, float(esc_cal.get("expo", 2.2))))
        # Once throttle leaves 0, jump to this |command| (ESC breakaway / stall).
        self.esc_start = max(0.0, min(0.5, float(esc_cal.get("start", 0.045))))
        self.esc_min_pw = float(esc_cal.get("min_pw", MIN_PW_S))
        self.esc_max_pw = float(esc_cal.get("max_pw", MAX_PW_S))

        self.enabled = enabled
        self._lock = threading.Lock()
        self._pi: Any = None
        self.steer_pin = int(steer_cal.get("pin", steer_pin))
        self.esc_pin = int(esc_cal.get("pin", esc_pin))
        self.last_steering = 0.0
        self.last_throttle = 0.0
        self._last_steer_us: int | None = None
        self._last_esc_us: int | None = None
        if enabled:
            self._open()

    def _open(self) -> None:
        try:
            import pigpio
        except ImportError:
            LOG.warning("pigpio module not available — PWM disabled")
            self.enabled = False
            return

        pi = pigpio.pi()
        if not pi.connected:
            LOG.warning("pigpiod not running — PWM disabled")
            self.enabled = False
            return

        self._pi = pi
        try:
            steer_us = _us(self.min_pw, self.max_pw, self._map_steer(0.0))
            pi.set_servo_pulsewidth(self.steer_pin, steer_us)
            self._last_steer_us = steer_us
            LOG.info(
                "steering servo GPIO %d via pigpio (trim=%+.3f deadband=%.2f expo=%.2f neutral=%dus)",
                self.steer_pin,
                self.trim,
                self.deadband,
                self.steer_expo,
                steer_us,
            )
        except Exception:
            LOG.exception("failed to arm steering on GPIO %d — PWM disabled", self.steer_pin)
            self.enabled = False
            self._close_pi()
            return

        if self.esc_enabled:
            try:
                esc_us = _us(self.esc_min_pw, self.esc_max_pw, self._map_esc(0.0))
                pi.set_servo_pulsewidth(self.esc_pin, esc_us)
                self._last_esc_us = esc_us
                LOG.info(
                    "ESC throttle GPIO %d via pigpio (scale=%.2f expo=%.2f start=%.3f deadband=%.2f invert=%s neutral=%dus)",
                    self.esc_pin,
                    self.esc_scale,
                    self.esc_expo,
                    self.esc_start,
                    self.esc_deadband,
                    self.invert_esc,
                    esc_us,
                )
            except Exception:
                LOG.exception("failed to arm ESC on GPIO %d — throttle disabled", self.esc_pin)
                self.esc_enabled = False

    def _close_pi(self) -> None:
        if self._pi is not None:
            try:
                self._pi.stop()
            except Exception:
                pass
            self._pi = None

    def _map_steer(self, steering: float) -> float:
        steering = max(-1.0, min(1.0, float(steering)))
        db = self.deadband
        if abs(steering) <= db:
            shaped = 0.0
        else:
            # Rescale past deadband, then expo softens the center.
            sign = 1.0 if steering >= 0 else -1.0
            denom = max(1e-6, 1.0 - db)
            mag = max(0.0, min(1.0, (abs(steering) - db) / denom))
            shaped = sign * (mag ** self.steer_expo)
        shaped = shaped + self.trim
        if self.invert_steering:
            shaped = -shaped
        return max(-1.0, min(1.0, shaped))

    def _map_esc(self, throttle: float) -> float:
        throttle = max(-1.0, min(1.0, float(throttle)))
        db = self.esc_deadband
        if abs(throttle) <= db:
            return 0.0
        # Past deadband → [0,1], then into [start, 1]. Forward is linear (keeps
        # minimum bite); reverse still uses expo for finer crawl control.
        sign = 1.0 if throttle >= 0 else -1.0
        denom = max(1e-6, 1.0 - db)
        mag = max(0.0, min(1.0, (abs(throttle) - db) / denom))
        start = self.esc_start
        shaped = mag if sign >= 0 else mag ** self.esc_expo
        out = sign * (start + (1.0 - start) * shaped) * self.esc_scale
        if self.invert_esc:
            out = -out
        return max(-1.0, min(1.0, out))

    def _write(self, pin: int, us: int, last_attr: str) -> None:
        assert self._pi is not None
        prev = getattr(self, last_attr)
        if prev is not None and abs(us - prev) < 4:
            return
        self._pi.set_servo_pulsewidth(pin, us)
        setattr(self, last_attr, us)

    def set_controls(self, steering: float, throttle: float) -> None:
        """Apply proportional steering and ESC throttle (−1…+1)."""
        mapped_steer = self._map_steer(float(steering))
        mapped_esc = self._map_esc(float(throttle))
        with self._lock:
            self.last_steering = mapped_steer
            self.last_throttle = mapped_esc
            if not self.enabled or self._pi is None:
                return
            try:
                self._write(
                    self.steer_pin,
                    _us(self.min_pw, self.max_pw, mapped_steer),
                    "_last_steer_us",
                )
                if self.esc_enabled:
                    self._write(
                        self.esc_pin,
                        _us(self.esc_min_pw, self.esc_max_pw, mapped_esc),
                        "_last_esc_us",
                    )
            except Exception:
                LOG.exception("PWM write failed")

    def center(self) -> None:
        self.set_controls(0.0, 0.0)

    def rearm(self) -> dict[str, Any]:
        """Drop and re-assert servo/ESC pulses after a brownout or pigpio glitch.

        Reconnects to pigpiod, clears pulse caches, and writes neutral widths so
        GPIO modes are definitely back in servo output.
        """
        with self._lock:
            steer_us = None
            esc_us = None
            try:
                if self._pi is not None:
                    try:
                        self._pi.set_servo_pulsewidth(self.steer_pin, 0)
                        if self.esc_enabled:
                            self._pi.set_servo_pulsewidth(self.esc_pin, 0)
                    except Exception:
                        pass
                    self._close_pi()
            except Exception:
                self._close_pi()

            self._last_steer_us = None
            self._last_esc_us = None
            # Allow recovery even if a prior _open() marked us disabled.
            self.enabled = True
            self._open()

            if self.enabled and self._pi is not None:
                try:
                    steer_us = _us(self.min_pw, self.max_pw, self._map_steer(0.0))
                    self._pi.set_servo_pulsewidth(self.steer_pin, steer_us)
                    self._last_steer_us = steer_us
                    if self.esc_enabled:
                        esc_us = _us(self.esc_min_pw, self.esc_max_pw, self._map_esc(0.0))
                        self._pi.set_servo_pulsewidth(self.esc_pin, esc_us)
                        self._last_esc_us = esc_us
                except Exception as exc:
                    LOG.exception("PWM rearm write failed")
                    return {
                        "ok": False,
                        "error": str(exc),
                        "enabled": False,
                        "steer_pin": self.steer_pin,
                        "esc_pin": self.esc_pin,
                    }

            ok = bool(self.enabled and self._pi is not None)
            LOG.info(
                "PWM rearm ok=%s steer=%sµs esc=%sµs",
                ok,
                steer_us,
                esc_us if self.esc_enabled else "off",
            )
            return {
                "ok": ok,
                "enabled": ok,
                "esc_enabled": bool(self.esc_enabled),
                "steer_pin": self.steer_pin,
                "esc_pin": self.esc_pin,
                "steer_us": steer_us,
                "esc_us": esc_us,
            }

    def close(self) -> None:
        with self._lock:
            if self._pi is not None:
                try:
                    # Park at neutral, then stop pulses.
                    if self.esc_enabled:
                        self._pi.set_servo_pulsewidth(
                            self.esc_pin, _us(self.esc_min_pw, self.esc_max_pw, 0.0)
                        )
                    self._pi.set_servo_pulsewidth(
                        self.steer_pin, _us(self.min_pw, self.max_pw, 0.0)
                    )
                except Exception:
                    LOG.exception("PWM park failed")
                try:
                    self._pi.set_servo_pulsewidth(self.steer_pin, 0)
                    if self.esc_enabled:
                        self._pi.set_servo_pulsewidth(self.esc_pin, 0)
                except Exception:
                    pass
            self._close_pi()
            self._last_steer_us = None
            self._last_esc_us = None
