#!/usr/bin/env python3
"""LTE link watchdog: record outages and report them to Telegram once back online.

Polls cheaply (no ModemManager D-Bus): is the SIM7600 still on the USB bus, and
does wwan0 hold an IPv4 address? NetworkManager drops the address the moment
the bearer dies, and a flaky micro-USB cable makes the whole modem vanish from
sysfs, so those two facts classify an outage as "USB disconnect" (cable) vs
"bearer/registration" (coverage). Telegram cannot be reached while the link is
down, so the report is sent after restore, with lost/restored times and duration.
"""
from __future__ import annotations

import json
import logging
import re
import subprocess
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

LOG = logging.getLogger("lte_monitor")

MODEM_VID = "1e0e"
MODEM_PID = "9001"
WWAN_IFACE = "wwan0"
USB_DEVICES = Path("/sys/bus/usb/devices")
HISTORY_PATH = Path("/tmp/rover_lte_drops.json")
HISTORY_MAX = 50
# Ignore blips shorter than this (a single missed poll is noise, not an outage).
MIN_OUTAGE_S = 2.0


def modem_usb_devnum() -> int | None:
    """USB device number of the SIM7600, or None if it is not enumerated.

    The kernel assigns a fresh number on every re-enumeration, so a change
    between two polls proves the cable flickered even if the modem was back
    before we looked (a 1 Hz sample would otherwise miss sub-second drops).
    """
    try:
        for dev in USB_DEVICES.iterdir():
            vid = dev / "idVendor"
            pid = dev / "idProduct"
            if not vid.is_file():
                continue
            if vid.read_text().strip() == MODEM_VID and pid.read_text().strip() == MODEM_PID:
                try:
                    return int((dev / "devnum").read_text().strip())
                except (OSError, ValueError):
                    return -1
    except OSError:
        pass
    return None


def modem_on_usb() -> bool:
    return modem_usb_devnum() is not None


def wwan_ipv4() -> str | None:
    try:
        proc = subprocess.run(
            ["ip", "-4", "-o", "addr", "show", "dev", WWAN_IFACE],
            capture_output=True,
            text=True,
            timeout=2.0,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    match = re.search(r"inet\s+(\d+\.\d+\.\d+\.\d+)", proc.stdout)
    return match.group(1) if match else None


def _clock(ts: float) -> str:
    return time.strftime("%H:%M:%S", time.localtime(ts))


def fmt_duration(seconds: float) -> str:
    seconds = max(0.0, seconds)
    if seconds < 90:
        return f"{seconds:.0f} s"
    minutes, sec = divmod(int(round(seconds)), 60)
    if minutes < 90:
        return f"{minutes} min {sec:02d} s"
    hours, minutes = divmod(minutes, 60)
    return f"{hours} h {minutes:02d} min"


@dataclass
class Outage:
    lost_wall: float
    lost_mono: float
    usb_missing: bool = False
    usb_reenumerations: int = 0
    restored_wall: float | None = None
    duration_s: float | None = None
    ip_after: str | None = None
    reported: bool = False

    def cause(self) -> str:
        if self.usb_missing:
            n = self.usb_reenumerations
            times = f", re-enumerated {n}×" if n > 1 else ""
            return f"modem USB disconnected (cable/connector{times})"
        return "LTE bearer dropped (USB stayed up)"

    def summary(self) -> dict[str, Any]:
        data = asdict(self)
        data["cause"] = self.cause()
        data["lost_at"] = _clock(self.lost_wall)
        if self.restored_wall is not None:
            data["restored_at"] = _clock(self.restored_wall)
        return data


@dataclass
class LinkState:
    armed: bool = False
    up: bool = False
    ip: str | None = None
    usb: bool = False
    usb_devnum: int | None = None
    down_since_mono: float | None = None
    current: Outage | None = None
    pending: list[Outage] = field(default_factory=list)
    history: list[dict[str, Any]] = field(default_factory=list)
    drops_this_boot: int = 0


class LteMonitor:
    def __init__(self) -> None:
        self.state = LinkState()

    # --- polling -----------------------------------------------------------

    def poll(self) -> LinkState:
        """One cheap sample; call at ~1 Hz from a worker thread."""
        st = self.state
        devnum = modem_usb_devnum()
        usb = devnum is not None
        ip = wwan_ipv4()
        up = ip is not None
        now_mono = time.monotonic()
        now_wall = time.time()
        # A new device number means the modem dropped off the bus and came back
        # between polls — count it as a USB event even though it is present now.
        reenumerated = (
            usb and st.usb_devnum is not None and devnum != st.usb_devnum
        )
        st.usb = usb
        st.ip = ip
        if usb:
            st.usb_devnum = devnum

        if not st.armed:
            # Do not count the boot sequence as an outage; arm on first good link.
            if up:
                st.armed = True
                st.up = True
                LOG.info("LTE monitor armed (%s %s, usb devnum %s)", WWAN_IFACE, ip, devnum)
            return st

        if st.up and not up:
            st.up = False
            st.down_since_mono = now_mono
            st.current = Outage(
                lost_wall=now_wall,
                lost_mono=now_mono,
                usb_missing=(not usb) or reenumerated,
                usb_reenumerations=1 if (not usb or reenumerated) else 0,
            )
            LOG.warning("LTE link lost (usb=%s reenumerated=%s)", usb, reenumerated)
        elif not st.up and not up:
            if st.current is not None and (not usb or reenumerated):
                st.current.usb_missing = True
                if reenumerated:
                    st.current.usb_reenumerations += 1
        elif not st.up and up:
            if st.current is not None and reenumerated:
                st.current.usb_missing = True
                st.current.usb_reenumerations += 1
            st.up = True
            outage = st.current
            st.current = None
            st.down_since_mono = None
            if outage is not None:
                outage.restored_wall = now_wall
                outage.duration_s = now_mono - outage.lost_mono
                outage.ip_after = ip
                if outage.duration_s >= MIN_OUTAGE_S:
                    st.drops_this_boot += 1
                    st.pending.append(outage)
                    st.history.append(outage.summary())
                    del st.history[:-HISTORY_MAX]
                    self._save_history()
                    LOG.warning(
                        "LTE link restored after %s (%s)",
                        fmt_duration(outage.duration_s),
                        outage.cause(),
                    )
                else:
                    LOG.info("LTE blip %.1fs ignored", outage.duration_s)
        return st

    # --- reporting ---------------------------------------------------------

    def take_pending(self) -> list[Outage]:
        """Outages that still need a Telegram report (caller re-queues on failure)."""
        items = self.state.pending
        self.state.pending = []
        return items

    def requeue(self, items: list[Outage]) -> None:
        self.state.pending = items + self.state.pending

    def format_report(self, outages: list[Outage], *, extra: dict[str, Any] | None = None) -> str:
        st = self.state
        lines: list[str] = []
        if len(outages) == 1:
            o = outages[0]
            lines.append("JRover LTE connection dropped")
            lines.append(f"Lost:     {_clock(o.lost_wall)}")
            lines.append(
                f"Restored: {_clock(o.restored_wall or time.time())}  ({fmt_duration(o.duration_s or 0)})"
            )
            lines.append(f"Cause: {o.cause()}")
        else:
            lines.append(f"JRover LTE dropped {len(outages)}× since last report")
            for o in outages:
                lines.append(
                    f"• {_clock(o.lost_wall)} → {_clock(o.restored_wall or time.time())}"
                    f"  ({fmt_duration(o.duration_s or 0)}, {'USB' if o.usb_missing else 'bearer'})"
                )
        lines.append(f"Drops this boot: {st.drops_this_boot}")
        extra = extra or {}
        bits: list[str] = []
        temp = extra.get("temp_c")
        if temp is not None:
            bits.append(f"{float(temp):.0f}°C")
        if extra.get("undervolt_occurred"):
            bits.append("under-voltage seen this boot")
        if bits:
            lines.append("Pi: " + ", ".join(bits))
        return "\n".join(lines)

    def snapshot(self) -> dict[str, Any]:
        st = self.state
        data: dict[str, Any] = {
            "armed": st.armed,
            "up": st.up,
            "ip": st.ip,
            "modem_usb": st.usb,
            "drops_this_boot": st.drops_this_boot,
            "pending_reports": len(st.pending),
            "history": list(st.history),
        }
        if st.current is not None:
            data["current_outage"] = st.current.summary()
            data["down_for_s"] = time.monotonic() - st.current.lost_mono
        return data

    def _save_history(self) -> None:
        try:
            HISTORY_PATH.write_text(
                json.dumps(
                    {"drops_this_boot": self.state.drops_this_boot, "history": self.state.history}
                ),
                encoding="utf-8",
            )
        except OSError as exc:
            LOG.debug("history save failed: %s", exc)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    mon = LteMonitor()
    while True:
        s = mon.poll()
        print(json.dumps({"up": s.up, "ip": s.ip, "usb": s.usb, "drops": s.drops_this_boot}))
        for o in mon.take_pending():
            print(mon.format_report([o]))
        time.sleep(1.0)
