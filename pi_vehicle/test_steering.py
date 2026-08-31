#!/usr/bin/env python3
"""Bench-test the MN82S steering servo on GPIO 13 (BCM) by default.

Wiring (typical RC servo colours):
  brown  → Pi GND  (any GND pin)
  red    → 5 V     (prefer the 5 V/3 A buck that powers the Pi — share GND)
  yellow → GPIO 13 (physical pin 33 / HAT D13)

Do NOT connect the ESC BEC red wire to the Pi. Leave ESC unplugged for this test.

Examples (on the Pi):
  python3 ~/rover/pi_vehicle/test_steering.py              # center, then sweep
  python3 ~/rover/pi_vehicle/test_steering.py --value 0.5 # hold right
  python3 ~/rover/pi_vehicle/test_steering.py --interactive
"""
from __future__ import annotations

import argparse
import sys
import time

try:
    from gpiozero import Servo
    from gpiozero.pins.pigpio import PiGPIOFactory
except ImportError as exc:  # pragma: no cover
    raise SystemExit(
        "gpiozero + pigpio required. On the Pi:\n"
        "  sudo apt install -y python3-gpiozero python3-pigpio pigpio\n"
        "  sudo pigpiod\n"
    ) from exc

# BCM numbering. Hardware PWM capable — good for clean servo pulses.
STEER_PIN = 13

# Typical hobby-servo pulse widths (seconds). Widen slightly if travel is short.
MIN_PW = 0.0010
MAX_PW = 0.0020


def make_servo(pin: int = STEER_PIN) -> Servo:
    factory = PiGPIOFactory()
    return Servo(
        pin,
        initial_value=0.0,
        min_pulse_width=MIN_PW,
        max_pulse_width=MAX_PW,
        pin_factory=factory,
    )


def hold(servo: Servo, value: float, seconds: float, pin: int = STEER_PIN) -> None:
    value = max(-1.0, min(1.0, value))
    servo.value = value
    print(f"steering={value:+.2f}  (GPIO {pin})")
    time.sleep(seconds)


def sweep(servo: Servo, pin: int, hold_s: float = 0.6) -> None:
    print("Center → left → right → center")
    for v in (0.0, -1.0, 1.0, 0.0):
        hold(servo, v, hold_s, pin)


def interactive(servo: Servo, pin: int) -> None:
    print("Interactive mode. Enter -1.0 … +1.0, or q to quit.")
    print("  -1 = full left (typical), 0 = center, +1 = full right")
    while True:
        try:
            raw = input("steer> ").strip().lower()
        except (EOFError, KeyboardInterrupt):
            print()
            break
        if raw in {"q", "quit", "exit"}:
            break
        if not raw:
            continue
        try:
            value = float(raw)
        except ValueError:
            print("Need a number between -1 and 1")
            continue
        hold(servo, value, 0.05, pin)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--value",
        type=float,
        default=None,
        help="Hold a fixed steering value (-1…+1) for --seconds",
    )
    parser.add_argument("--seconds", type=float, default=2.0)
    parser.add_argument("--interactive", action="store_true")
    parser.add_argument("--pin", type=int, default=STEER_PIN)
    args = parser.parse_args()

    pin = args.pin
    print(f"Steering servo on BCM GPIO {pin}")
    print("Wheels free / car elevated. Ctrl+C stops and centers.")
    servo = make_servo(pin)
    try:
        if args.interactive:
            interactive(servo, pin)
        elif args.value is not None:
            hold(servo, args.value, args.seconds, pin)
        else:
            sweep(servo, pin)
    except KeyboardInterrupt:
        print("\nInterrupted")
    finally:
        servo.value = 0.0
        time.sleep(0.2)
        servo.close()
        print("Centered and released.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
