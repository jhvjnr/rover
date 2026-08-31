#!/usr/bin/env python3
"""Diagnose steering servo wiring / PWM on the Pi (GPIO 13 / HAT D13 by default).

Library + CLI. The control station calls collect_status() / run_pulse_test().

Typical wiring (MN82S 17g servo):
  brown/black  → Pi GND (share with servo supply GND)
  red          → 5 V for the servo (NOT ESC BEC into the Pi)
  yellow/white → GPIO 13 / Waveshare HAT silk "D13" (physical pin 33)

Pin is overridable via steer_calib.json "pin" or --pin.

Examples (on the Pi):
  python3 ~/rover/pi_vehicle/diag_steering.py
  python3 ~/rover/pi_vehicle/diag_steering.py --sweep
  python3 ~/rover/pi_vehicle/diag_steering.py --stop-rover --sweep
"""
from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

STEER_PIN = 13
ESC_PIN = 12
CENTER_US = 1500
LEFT_US = 1000
RIGHT_US = 2000
CALIB_PATH = Path(__file__).resolve().parent / "steer_calib.json"

BCM_TO_HEADER = {
    12: 32,
    13: 33,
    16: 36,
    18: 12,
    19: 35,
    23: 16,
    24: 18,
}


def wiring_lines(steer_pin: int = STEER_PIN) -> list[str]:
    hdr = BCM_TO_HEADER.get(steer_pin, "?")
    return [
        f"Servo yellow/white  →  GPIO {steer_pin} / HAT D{steer_pin}  (PWM, header pin {hdr})",
        "Servo brown/black   →  Pi GND",
        "Servo red           →  5V servo rail (share GND with Pi)",
        "ESC signal (if used)→  GPIO 12 / HAT D12 — keep BEC red isolated from Pi",
        "Do NOT feed ESC BEC 5V into Pi 5V/GPIO.",
    ]


WIRING = wiring_lines(STEER_PIN)


def default_steer_pin() -> int:
    try:
        data = json.loads(CALIB_PATH.read_text(encoding="utf-8"))
        if isinstance(data, dict) and "pin" in data:
            return int(data["pin"])
    except (OSError, json.JSONDecodeError, TypeError, ValueError):
        pass
    return STEER_PIN


def run(cmd: list[str], *, timeout: float = 5) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd, check=False, capture_output=True, text=True, timeout=timeout
    )


def _throttled_flags(raw: int) -> dict[str, bool]:
    return {
        "under_voltage_now": bool(raw & 0x1),
        "freq_capped_now": bool(raw & 0x2),
        "throttled_now": bool(raw & 0x4),
        "soft_temp_now": bool(raw & 0x8),
        "under_voltage_occurred": bool(raw & 0x10000),
        "freq_capped_occurred": bool(raw & 0x20000),
        "throttled_occurred": bool(raw & 0x40000),
        "soft_temp_occurred": bool(raw & 0x80000),
    }


def collect_status(*, pi: Any | None = None, steer_pin: int = STEER_PIN) -> dict[str, Any]:
    """Snapshot of power, pigpio, calib, and current servo pulse (if connected)."""
    pigpiod = (
        run(["systemctl", "is-active", "pigpiod"]).stdout.strip() == "active"
        or run(["pgrep", "-x", "pigpiod"]).returncode == 0
    )
    rover = run(["systemctl", "is-active", "rover"]).stdout.strip() == "active"

    power: dict[str, Any] = {"ok": False}
    if shutil.which("vcgencmd"):
        throttled_line = run(["vcgencmd", "get_throttled"]).stdout.strip()
        temp_line = run(["vcgencmd", "measure_temp"]).stdout.strip()
        try:
            raw = int((throttled_line.split("=")[-1] or "0").strip(), 16)
        except ValueError:
            raw = 0
        flags = _throttled_flags(raw)
        temp_c = None
        if "temp=" in temp_line:
            try:
                temp_c = float(temp_line.split("temp=")[1].split("'")[0])
            except ValueError:
                pass
        power = {
            "ok": not flags["under_voltage_now"],
            "temp_c": temp_c,
            "throttled": f"0x{raw:x}",
            "throttled_raw": raw,
            **flags,
        }
        dmesg = run(
            ["bash", "-c", "dmesg -T 2>/dev/null | grep -i Undervoltage | tail -5"]
        ).stdout.strip()
        if dmesg:
            power["undervolt_dmesg"] = dmesg.splitlines()

    calib: dict[str, Any] = {}
    calib_ok = False
    if CALIB_PATH.is_file():
        try:
            calib = json.loads(CALIB_PATH.read_text(encoding="utf-8"))
            calib_ok = isinstance(calib, dict)
        except (OSError, json.JSONDecodeError) as exc:
            calib = {"error": str(exc)}

    pulse_us = None
    pigpio_connected = False
    own_pi = False
    if pi is None:
        try:
            import pigpio

            pi = pigpio.pi()
            own_pi = True
        except Exception as exc:  # noqa: BLE001
            power.setdefault("pigpio_error", str(exc))
            pi = None
    if pi is not None:
        try:
            pigpio_connected = bool(getattr(pi, "connected", True))
            if pigpio_connected:
                pulse_us = int(pi.get_servo_pulsewidth(steer_pin))
        except Exception as exc:  # noqa: BLE001
            power.setdefault("pulse_error", str(exc))
        finally:
            if own_pi and pi is not None:
                try:
                    pi.stop()
                except Exception:
                    pass

    checks = {
        "pigpiod": pigpiod,
        "pigpio_connected": pigpio_connected,
        "rover_service": rover,
        "calib": calib_ok,
        "power_ok": bool(power.get("ok")),
        "under_voltage_now": bool(power.get("under_voltage_now")),
        "under_voltage_occurred": bool(power.get("under_voltage_occurred")),
    }
    return {
        "ok": pigpiod and not checks["under_voltage_now"],
        "steer_pin": steer_pin,
        "esc_pin": ESC_PIN,
        "wiring": wiring_lines(steer_pin),
        "checks": checks,
        "power": power,
        "calib": calib if calib_ok else calib,
        "pulse_us": pulse_us,
        "hints": _hints(checks, pulse_us, steer_pin),
    }


def _hints(checks: dict[str, Any], pulse_us: int | None, steer_pin: int = STEER_PIN) -> list[str]:
    hints: list[str] = []
    if not checks["pigpiod"]:
        hints.append("Start pigpiod: sudo systemctl start pigpiod")
    if checks["under_voltage_now"]:
        hints.append("5V rail is dipping now — fix supply before trusting servo tests")
    elif checks["under_voltage_occurred"]:
        hints.append("Under-voltage happened this boot — weak PSU or heavy USB load")
    if pulse_us == 0:
        hints.append(f"No servo pulses on GPIO {steer_pin} — PWM not armed or pin stopped")
    elif pulse_us is not None and abs(pulse_us - CENTER_US) <= 20:
        hints.append(
            f"GPIO {steer_pin} is at center (~1500 µs). Use Pulse test / Sweep to move it."
        )
    if checks["rover_service"]:
        hints.append("rover.service owns live control — pulse test pauses commands briefly")
    return hints


def run_pulse_test(
    *,
    pi: Any,
    steer_pin: int = STEER_PIN,
    hold_s: float = 0.35,
) -> dict[str, Any]:
    """Write left/center/right and verify pigpio readback. Leaves pin at center."""
    steps: list[dict[str, Any]] = []
    for label, us in (("left", LEFT_US), ("center", CENTER_US), ("right", RIGHT_US)):
        pi.set_servo_pulsewidth(steer_pin, us)
        time.sleep(hold_s)
        got = int(pi.get_servo_pulsewidth(steer_pin))
        steps.append(
            {
                "label": label,
                "set_us": us,
                "got_us": got,
                "ok": abs(got - us) <= 5,
            }
        )
    pi.set_servo_pulsewidth(steer_pin, CENTER_US)
    time.sleep(0.1)
    all_ok = all(s["ok"] for s in steps)
    interpretation = (
        "Pi is generating servo pulses on this pin. "
        "If wheels do not move, check signal wire / shared GND / servo 5V / connector."
        if all_ok
        else "Pulse readback failed — pigpio/GPIO path broken."
    )
    return {
        "ok": all_ok,
        "steer_pin": steer_pin,
        "steps": steps,
        "interpretation": interpretation,
    }


def run_sweep(
    *,
    pi: Any,
    steer_pin: int = STEER_PIN,
    hold_s: float = 1.0,
) -> dict[str, Any]:
    """Drive full left/right/center for visual confirmation."""
    sequence = (
        ("center", CENTER_US),
        ("left", LEFT_US),
        ("right", RIGHT_US),
        ("center", CENTER_US),
    )
    steps: list[dict[str, Any]] = []
    for label, us in sequence:
        pi.set_servo_pulsewidth(steer_pin, us)
        time.sleep(hold_s)
        got = int(pi.get_servo_pulsewidth(steer_pin))
        steps.append({"label": label, "set_us": us, "got_us": got})
    return {
        "ok": True,
        "steer_pin": steer_pin,
        "steps": steps,
        "interpretation": (
            "Sweep finished (left=1000 µs, right=2000 µs). "
            "No motion → wiring/power. Motion OK but Drive UI dead → gamepad/failsafe/WebSocket."
        ),
    }


# --- CLI helpers -----------------------------------------------------------------

def ok(msg: str) -> None:
    print(f"  OK   {msg}")


def bad(msg: str) -> None:
    print(f"  FAIL {msg}")


def warn(msg: str) -> None:
    print(f"  WARN {msg}")


def info(msg: str) -> None:
    print(f"       {msg}")


def section(title: str) -> None:
    print(f"\n== {title} ==")


def print_report(report: dict[str, Any]) -> None:
    section("wiring cheat-sheet")
    for line in report.get("wiring") or []:
        info(line)

    section("pigpiod")
    (ok if report["checks"]["pigpiod"] else bad)(
        "pigpiod running" if report["checks"]["pigpiod"] else "pigpiod not running"
    )

    section("rover.service")
    if report["checks"]["rover_service"]:
        warn("rover.service is active (owns PWM during Drive)")
    else:
        ok("rover.service not active")

    section("power / thermal")
    power = report.get("power") or {}
    if power.get("temp_c") is not None:
        info(f"temp={power['temp_c']:.1f}'C")
    info(f"throttled={power.get('throttled', '?')}")
    if power.get("under_voltage_now"):
        bad("under-voltage RIGHT NOW")
    elif power.get("under_voltage_occurred"):
        warn("under-voltage occurred this boot")
    else:
        ok("no under-voltage flag this boot")
    for line in power.get("undervolt_dmesg") or []:
        info(line)

    section("steer_calib.json")
    cal = report.get("calib") or {}
    if report["checks"]["calib"]:
        ok(
            f"invert={cal.get('invert')} trim={cal.get('trim')} "
            f"deadband={cal.get('deadband')}"
        )
    else:
        warn(str(cal.get("error") or "missing / unreadable"))

    section(f"PWM GPIO {report.get('steer_pin', STEER_PIN)}")
    if report.get("pulse_us") is None:
        warn("could not read pulse width")
    else:
        info(f"current pulse {report['pulse_us']} µs")

    if report.get("hints"):
        section("hints")
        for h in report["hints"]:
            info(h)


def open_pigpio():
    try:
        import pigpio
    except ImportError:
        bad("python3-pigpio not installed")
        return None
    pi = pigpio.pi()
    if not pi.connected:
        bad("cannot connect to pigpiod")
        return None
    return pi


def stop_rover() -> None:
    section("stopping rover.service")
    proc = run(["sudo", "-n", "systemctl", "stop", "rover"], timeout=20)
    if proc.returncode != 0:
        bad((proc.stderr or proc.stdout or "stop failed").strip())
        sys.exit(1)
    time.sleep(0.5)
    ok("rover stopped")


def start_rover() -> None:
    section("starting rover.service")
    proc = run(["sudo", "-n", "systemctl", "start", "rover"], timeout=30)
    if proc.returncode != 0:
        bad((proc.stderr or proc.stdout or "start failed").strip())
        return
    ok("rover started")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pin", type=int, default=None, help="BCM GPIO (default: steer_calib.json or 13)")
    parser.add_argument("--sweep", action="store_true")
    parser.add_argument("--hold", type=float, default=1.2)
    parser.add_argument("--yes", action="store_true", help="Non-interactive")
    parser.add_argument("--stop-rover", action="store_true")
    parser.add_argument("--restart-rover", action="store_true")
    parser.add_argument("--json", action="store_true", help="Print collect_status JSON only")
    args = parser.parse_args()
    if args.restart_rover:
        args.stop_rover = True
    pin = args.pin if args.pin is not None else default_steer_pin()

    if args.json:
        print(json.dumps(collect_status(steer_pin=pin), indent=2))
        return 0

    print("JRover steering diagnostic")
    report = collect_status(steer_pin=pin)
    print_report(report)

    if not report["checks"]["pigpiod"]:
        return 1

    if args.stop_rover and report["checks"]["rover_service"]:
        stop_rover()

    pi = open_pigpio()
    if pi is None:
        return 1

    try:
        section("pulse test")
        result = run_pulse_test(pi=pi, steer_pin=pin)
        for step in result["steps"]:
            (ok if step["ok"] else bad)(
                f"{step['label']:6s} set {step['set_us']} µs → readback {step['got_us']} µs"
            )
        info(result["interpretation"])
        if args.sweep:
            section("motion sweep")
            info("Wheels free / car elevated. Watch the front wheels.")
            sweep = run_sweep(pi=pi, steer_pin=pin, hold_s=args.hold)
            for step in sweep["steps"]:
                print(f"  → {step['label']} ({step['set_us']} µs)")
            info(sweep["interpretation"])
            if not args.yes:
                try:
                    ans = input("Did wheels move left and right? [y/n] ").strip().lower()
                except (EOFError, KeyboardInterrupt):
                    print()
                    ans = ""
                if ans.startswith("y"):
                    ok("mechanical path looks good")
                elif ans.startswith("n"):
                    bad("no / incomplete motion — check wiring list above")
    finally:
        try:
            pi.set_servo_pulsewidth(pin, CENTER_US)
            time.sleep(0.15)
        except Exception:
            pass
        pi.stop()

    if args.restart_rover:
        start_rover()
    section("done")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
