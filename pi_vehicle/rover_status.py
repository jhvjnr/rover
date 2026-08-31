#!/usr/bin/env python3
"""Pi / modem / GPS snapshot for boot SMS and the control station."""
from __future__ import annotations

import argparse
import fcntl
import json
import logging
import os
import re
import select
import subprocess
import termios
import time
from pathlib import Path
from typing import Any

LOG = logging.getLogger("rover_status")

PI_VEHICLE = Path(__file__).resolve().parent
LOCK_PATH = Path("/tmp/rover_ussd.lock")
GPS_CACHE_PATH = Path("/tmp/rover_gps.json")
AT_PORT = os.environ.get("ROVER_AT_PORT", "/dev/ttyAMA0")

_mem: dict[str, Any] = {"t": 0.0, "data": None}
_pos_mem: dict[str, Any] = {"t": 0.0, "data": None}

def _run(cmd: list[str], timeout: float = 4.0) -> str:
    try:
        proc = subprocess.run(
            cmd,
            check=False,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        LOG.debug("cmd failed %s: %s", cmd[:3], exc)
        return ""
    return (proc.stdout or "") + (proc.stderr or "")


def _modem_id() -> str:
    match = re.search(r"/Modem/(\d+)", _run(["mmcli", "-L"], timeout=3.0))
    return match.group(1) if match else "0"


def _nmea_deg(raw: str, hemi: str) -> float | None:
    hemi = (hemi or "").strip().upper()
    raw = (raw or "").strip()
    if not raw or hemi not in "NSEW":
        return None
    if "." not in raw:
        return None
    whole, frac = raw.split(".", 1)
    if len(whole) < 3:
        return None
    try:
        degrees = int(whole[:-2] or "0")
        minutes = float(f"{whole[-2:]}.{frac}")
    except ValueError:
        return None
    dec = degrees + minutes / 60.0
    if hemi in "SW":
        dec = -dec
    return dec


def parse_gga(sentence: str) -> dict[str, Any] | None:
    if "$GPGGA" not in sentence and "$GNGGA" not in sentence:
        return None
    start = sentence.find("$")
    line = sentence[start:].split("*", 1)[0]
    parts = line.split(",")
    if len(parts) < 10:
        return None
    try:
        quality = int(parts[6] or "0")
    except ValueError:
        quality = 0
    lat = _nmea_deg(parts[2], parts[3])
    lon = _nmea_deg(parts[4], parts[5])
    if lat is None or lon is None:
        return None
    sats = None
    hdop = None
    alt = None
    try:
        sats = int(parts[7]) if parts[7] else None
    except ValueError:
        pass
    try:
        hdop = float(parts[8]) if parts[8] else None
    except ValueError:
        pass
    try:
        alt = float(parts[9]) if parts[9] else None
    except ValueError:
        pass
    return {
        "fix": quality > 0,
        "lat": lat,
        "lon": lon,
        "sats": sats,
        "hdop": hdop,
        "alt_m": alt,
        "course_deg": None,
        "speed_kmh": None,
        "source": "nmea",
    }


def parse_rmc(sentence: str) -> dict[str, Any] | None:
    if "$GPRMC" not in sentence and "$GNRMC" not in sentence:
        return None
    start = sentence.find("$")
    line = sentence[start:].split("*", 1)[0]
    parts = line.split(",")
    if len(parts) < 9:
        return None
    if (parts[2] or "").upper() != "A":
        return None
    lat = _nmea_deg(parts[3], parts[4])
    lon = _nmea_deg(parts[5], parts[6])
    if lat is None or lon is None:
        return None
    speed_kmh = None
    course_deg = None
    try:
        if parts[7]:
            speed_kmh = float(parts[7]) * 1.852
    except ValueError:
        pass
    try:
        if parts[8]:
            course_deg = float(parts[8]) % 360.0
    except ValueError:
        pass
    return {
        "fix": True,
        "lat": lat,
        "lon": lon,
        "sats": None,
        "hdop": None,
        "alt_m": None,
        "course_deg": course_deg,
        "speed_kmh": speed_kmh,
        "source": "nmea",
    }


def parse_vtg(sentence: str) -> dict[str, Any] | None:
    """Course/speed from VTG. Prefer true course; fall back to magnetic when true is blank."""
    if "$GPVTG" not in sentence and "$GNVTG" not in sentence:
        return None
    start = sentence.find("$")
    line = sentence[start:].split("*", 1)[0]
    parts = line.split(",")
    if len(parts) < 8:
        return None
    course_deg = None
    try:
        if parts[1]:
            course_deg = float(parts[1]) % 360.0
        elif len(parts) > 3 and parts[3]:
            course_deg = float(parts[3]) % 360.0
    except ValueError:
        pass
    speed_kmh = None
    try:
        if len(parts) > 7 and parts[7]:
            speed_kmh = float(parts[7])
        elif len(parts) > 5 and parts[5]:
            speed_kmh = float(parts[5]) * 1.852
    except ValueError:
        pass
    if course_deg is None and speed_kmh is None:
        return None
    return {
        "course_deg": course_deg,
        "speed_kmh": speed_kmh,
        "source": "vtg",
    }


def parse_cgpsinfo(blob: str) -> dict[str, Any] | None:
    match = re.search(r"\+CGPSINFO:\s*(.+)", blob)
    if not match:
        return None
    payload = match.group(1).strip()
    parts = [p.strip() for p in payload.split(",")]
    if len(parts) < 4 or not parts[0]:
        return None
    lat = _nmea_deg(parts[0], parts[1] if len(parts) > 1 else "")
    lon = _nmea_deg(parts[2], parts[3] if len(parts) > 3 else "")
    if lat is None or lon is None:
        return None
    alt = None
    speed_kmh = None
    course_deg = None
    if len(parts) > 6:
        try:
            alt = float(parts[6]) if parts[6] else None
        except ValueError:
            pass
    if len(parts) > 7:
        try:
            speed_kmh = float(parts[7]) if parts[7] else None
        except ValueError:
            pass
    if len(parts) > 8:
        try:
            course_deg = float(parts[8]) % 360.0 if parts[8] else None
        except ValueError:
            pass
    return {
        "fix": True,
        "lat": lat,
        "lon": lon,
        "sats": None,
        "hdop": None,
        "alt_m": alt,
        "course_deg": course_deg,
        "speed_kmh": speed_kmh,
        "source": "cgpsinfo",
    }


def _with_lock(*, blocking: bool) -> Any | None:
    lock_f = open(LOCK_PATH, "a+", encoding="utf-8")
    flags = fcntl.LOCK_EX if blocking else fcntl.LOCK_EX | fcntl.LOCK_NB
    try:
        fcntl.flock(lock_f.fileno(), flags)
    except BlockingIOError:
        lock_f.close()
        return None
    return lock_f


def _at(cmd: bytes, wait: float) -> str:
    fd = os.open(AT_PORT, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
    try:
        attrs = termios.tcgetattr(fd)
        attrs[0] = 0
        attrs[1] = 0
        attrs[2] = termios.CS8 | termios.CREAD | termios.CLOCAL
        attrs[3] = 0
        attrs[4] = termios.B115200
        attrs[5] = termios.B115200
        attrs[6][termios.VMIN] = 0
        attrs[6][termios.VTIME] = 0
        termios.tcsetattr(fd, termios.TCSANOW, attrs)
        termios.tcflush(fd, termios.TCIOFLUSH)
        raw = cmd if cmd.endswith(b"\r") else cmd + b"\r"
        os.write(fd, raw)
        buf = b""
        end = time.time() + wait
        got = False
        while time.time() < end:
            ready, _, _ = select.select([fd], [], [], max(0.0, end - time.time()))
            if not ready:
                if got:
                    break
                continue
            try:
                chunk = os.read(fd, 8192)
            except BlockingIOError:
                continue
            if not chunk:
                continue
            buf += chunk
            text = buf.upper()
            if b"OK" in text or b"ERROR" in text or b"+CGPSINFO:" in text:
                got = True
                end = min(end, time.time() + 0.25)
        return buf.decode("latin1", "replace")
    finally:
        os.close(fd)


def enable_gps(*, at: bool = True, blocking: bool = False) -> dict[str, Any]:
    """Start GNSS. mmcli first; AT+CGPS if the UART is free."""
    modem = _modem_id()
    mmcli = [
        _run(["sudo", "-n", "mmcli", "-m", modem, "--location-enable-gps-raw"], timeout=6.0),
        _run(["sudo", "-n", "mmcli", "-m", modem, "--location-enable-gps-nmea"], timeout=6.0),
        # 0 = update as soon as the modem has a new fix (SIM7600 NMEA is still ~1 Hz).
        _run(["sudo", "-n", "mmcli", "-m", modem, "--location-set-gps-refresh-rate=0"], timeout=6.0),
        _run(["sudo", "-n", "mmcli", "-m", modem, "--location-set-enable-signal"], timeout=6.0),
    ]
    at_blob = ""
    if at:
        lock_f = _with_lock(blocking=blocking)
        if lock_f is not None:
            try:
                at_blob = _at(b"AT+CGPS=1,1", 1.4)
            except OSError as exc:
                LOG.warning("AT+CGPS failed: %s", exc)
                at_blob = str(exc)
            finally:
                lock_f.close()
        else:
            at_blob = "uart busy"
    return {"mmcli": "\n".join(x.strip() for x in mmcli if x.strip()), "at": at_blob.strip()}


def _load_last_fix() -> dict[str, Any] | None:
    try:
        data = json.loads(GPS_CACHE_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, TypeError):
        return None
    return data if isinstance(data, dict) and data.get("lat") is not None else None


def _store_last_fix(fix: dict[str, Any]) -> None:
    payload = {
        "lat": fix["lat"],
        "lon": fix["lon"],
        "alt_m": fix.get("alt_m"),
        "sats": fix.get("sats"),
        "hdop": fix.get("hdop"),
        "course_deg": fix.get("course_deg"),
        "speed_kmh": fix.get("speed_kmh"),
        "source": fix.get("source"),
        "saved_at": time.time(),
    }
    try:
        GPS_CACHE_PATH.write_text(json.dumps(payload), encoding="utf-8")
    except OSError:
        pass


TALKERS = {
    "GP": "GPS",
    "GL": "GLONASS",
    "BD": "BeiDou",
    "GB": "BeiDou",
    "GA": "Galileo",
    "GQ": "QZSS",
    "GN": "GNSS",
}

NMEA_FIX_LABEL = {1: "no fix", 2: "2D", 3: "3D"}
GGA_QUAL_LABEL = {0: "none", 1: "GPS", 2: "DGPS", 6: "estimated"}
CGPS_MODE_LABEL = {1: "standalone", 2: "UE-based", 3: "UE-assisted"}


def parse_skyview(blob: str) -> dict[str, Any]:
    in_view = 0
    snrs: list[int] = []
    nmea_fix = 0
    seen: set[str] = set()
    satellites: list[dict[str, Any]] = []
    pdop = hdop = vdop = None
    sats_used: list[int] = []
    gga_quality = None
    nmea_lines: list[str] = []
    for line in blob.splitlines():
        start = line.find("$")
        if start < 0:
            continue
        sentence = line[start:].strip()
        if sentence.startswith("$"):
            nmea_lines.append(sentence)
        parts = sentence.split("*", 1)[0].split(",")
        if not parts or not parts[0].startswith("$") or len(parts[0]) < 6:
            continue
        talker = parts[0][1:3]
        kind = parts[0][3:]
        if kind == "GSV" and len(parts) > 3:
            if talker not in seen:
                seen.add(talker)
                try:
                    in_view += int(parts[3] or 0)
                except ValueError:
                    pass
            for i in range(4, len(parts) - 3, 4):
                prn_s = parts[i]
                if not prn_s:
                    continue
                try:
                    prn = int(prn_s)
                except ValueError:
                    continue
                def _int(idx: int) -> int | None:
                    try:
                        return int(parts[idx]) if parts[idx] else None
                    except (ValueError, IndexError):
                        return None
                snr = _int(i + 3)
                if snr is not None:
                    snrs.append(snr)
                satellites.append(
                    {
                        "constellation": TALKERS.get(talker, talker),
                        "prn": prn,
                        "elev": _int(i + 1),
                        "az": _int(i + 2),
                        "snr": snr,
                    }
                )
        if kind == "GSA" and len(parts) > 2:
            try:
                nmea_fix = max(nmea_fix, int(parts[2] or 0))
            except ValueError:
                pass
            used = []
            for field in parts[3:15]:
                try:
                    if field:
                        used.append(int(field))
                except ValueError:
                    pass
            if len(used) > len(sats_used):
                sats_used = used
            if len(parts) >= 18:
                try:
                    pdop = float(parts[15]) if parts[15] else pdop
                except ValueError:
                    pass
                try:
                    hdop = float(parts[16]) if parts[16] else hdop
                except ValueError:
                    pass
                try:
                    vdop = float(parts[17]) if parts[17] else vdop
                except ValueError:
                    pass
        if kind == "GGA" and len(parts) > 6:
            try:
                gga_quality = int(parts[6] or 0)
            except ValueError:
                pass
    constellations: dict[str, int] = {}
    for sat in satellites:
        name = str(sat["constellation"])
        constellations[name] = constellations.get(name, 0) + 1
    satellites.sort(key=lambda s: (-(s["snr"] or -1), s["prn"]))
    return {
        "sats_in_view": in_view or None,
        "sats_used": len(sats_used) or None,
        "sats_used_ids": sats_used or None,
        "max_snr": max(snrs) if snrs else None,
        "nmea_fix": nmea_fix or None,
        "nmea_fix_label": NMEA_FIX_LABEL.get(nmea_fix),
        "gga_quality": gga_quality,
        "gga_quality_label": GGA_QUAL_LABEL.get(gga_quality) if gga_quality is not None else None,
        "pdop": pdop,
        "hdop": hdop if hdop is not None else None,
        "vdop": vdop,
        "satellites": satellites,
        "constellations": constellations or None,
        "nmea": nmea_lines,
    }


def parse_3gpp_location(blob: str) -> dict[str, Any] | None:
    def grab(name: str) -> str | None:
        match = re.search(rf"{name}:\s*(\S+)", blob, re.I)
        val = match.group(1).strip() if match else None
        return None if not val or val in {"--", "unknown"} else val

    cell = {
        "mcc": grab("operator mcc"),
        "mnc": grab("operator mnc"),
        "lac": grab("location area code"),
        "tac": grab("tracking area code"),
        "cid": grab("cell id"),
    }
    return cell if any(cell.values()) else None


def parse_location_status(blob: str) -> dict[str, Any]:
    enabled = None
    match = re.search(r"enabled:\s*(.+)", blob, re.I)
    if match:
        enabled = re.split(r"\s{2,}|\n", match.group(1).strip())[0].strip()
    rate = None
    match = re.search(r"refresh rate:\s*(\d+)", blob, re.I)
    if match:
        rate = int(match.group(1))
    caps = None
    match = re.search(r"capabilities:\s*(.+)", blob, re.I)
    if match:
        caps = re.sub(r"\s+", " ", match.group(1)).strip(" ,")
    return {
        "location_enabled": enabled,
        "refresh_rate_s": rate,
        "location_capabilities": caps,
    }


def parse_cgps_query(blob: str) -> dict[str, Any]:
    match = re.search(r"\+CGPS:\s*(\d+)\s*,\s*(\d+)", blob)
    if not match:
        raw = blob.strip() or None
        return {"engine_on": None, "engine_mode": None, "engine_raw": raw}
    on = int(match.group(1))
    mode = int(match.group(2))
    return {
        "engine_on": bool(on),
        "engine_mode": mode,
        "engine_mode_label": CGPS_MODE_LABEL.get(mode),
        "engine_raw": match.group(0),
    }


def _merge_fix(*parts: dict[str, Any] | None) -> dict[str, Any] | None:
    out: dict[str, Any] = {}
    for part in parts:
        if not part:
            continue
        for key, val in part.items():
            if val is not None:
                out[key] = val
    if out.get("lat") is None or out.get("lon") is None:
        return None
    out.setdefault("fix", True)
    return out


def _mmcli_gps(modem: str, blob: str | None = None) -> dict[str, Any] | None:
    if blob is None:
        blob = _run(["sudo", "-n", "mmcli", "-m", modem, "--location-get"], timeout=5.0)
    if not blob.strip() or "couldn't get location" in blob.lower():
        return None
    sky = parse_skyview(blob)
    gga: dict[str, Any] | None = None
    rmc: dict[str, Any] | None = None
    vtg: dict[str, Any] | None = None
    for line in blob.splitlines():
        parsed = parse_gga(line)
        if parsed:
            gga = parsed
        parsed = parse_rmc(line)
        if parsed:
            rmc = parsed
        parsed = parse_vtg(line)
        if parsed:
            vtg = parsed
    kv = None
    lat_m = re.search(r"latitude:\s*([+-]?\d+(?:\.\d+)?)", blob, re.I)
    lon_m = re.search(r"longitude:\s*([+-]?\d+(?:\.\d+)?)", blob, re.I)
    if lat_m and lon_m:
        try:
            lat = float(lat_m.group(1))
            lon = float(lon_m.group(1))
            if abs(lat) <= 90 and abs(lon) <= 180 and (lat != 0 or lon != 0):
                kv = {"fix": True, "lat": lat, "lon": lon, "source": "mmcli"}
        except ValueError:
            pass
    # kv/gga first for position; rmc then vtg so true-course RMC wins over mag VTG.
    merged = _merge_fix(kv, gga, rmc, vtg)
    if merged and merged.get("fix"):
        merged["source"] = "mmcli"
        merged.update({key: val for key, val in sky.items() if val is not None})
        # VTG often reports a stale magnetic course at standstill; keep it only when moving.
        rmc_course = rmc.get("course_deg") if rmc else None
        speed = merged.get("speed_kmh")
        try:
            slow = speed is None or float(speed) < 0.6
        except (TypeError, ValueError):
            slow = True
        if slow and rmc_course is None:
            merged.pop("course_deg", None)
        return merged
    if sky.get("sats_in_view") or sky.get("max_snr"):
        return {"fix": False, "source": "mmcli", **sky}
    return None


def _at_gps(*, blocking: bool) -> dict[str, Any] | None:
    lock_f = _with_lock(blocking=blocking)
    if lock_f is None:
        return None
    try:
        blob = _at(b"AT+CGPSINFO", 1.6)
        return parse_cgpsinfo(blob)
    except OSError as exc:
        LOG.debug("CGPSINFO failed: %s", exc)
        return None
    finally:
        lock_f.close()


def _iface_ipv4(name: str) -> str | None:
    blob = _run(["ip", "-4", "-o", "addr", "show", "dev", name], timeout=2.0)
    match = re.search(r"inet\s+(\d+\.\d+\.\d+\.\d+)", blob)
    return match.group(1) if match else None


def _radio() -> dict[str, Any]:
    modem = _modem_id()
    blob = _run(["mmcli", "-m", modem], timeout=5.0)
    signal_pct = None
    match = re.search(r"(?:signal quality|quality):\s*(\d+)\s*%", blob, re.I)
    if match:
        signal_pct = int(match.group(1))
    operator = None
    match = re.search(r"operator (?:name|code):\s*(.+)", blob, re.I)
    if match:
        operator = re.split(r"\s{2,}|\n", match.group(1).strip())[0].strip()
        if operator.lower() in {"--", "unknown", ""}:
            operator = None
        elif len(operator) > 16:
            operator = operator[:16].rstrip()
    state = None
    match = re.search(r"state:\s*(\S+)", blob, re.I)
    if match:
        state = match.group(1).strip()
    wwan = _iface_ipv4("wwan0")
    wlan = _iface_ipv4("wlan0")
    if wwan and wlan:
        access = "LTE+WiFi"
    elif wwan:
        access = "LTE"
    elif wlan:
        access = "WiFi"
    else:
        access = "offline"
    return {
        "signal_pct": signal_pct,
        "operator": operator,
        "modem_state": state,
        "wwan_ip": wwan,
        "wlan_ip": wlan,
        "access": access,
    }


def _tailscale_ip() -> str | None:
    blob = _run(["tailscale", "ip", "-4"], timeout=3.0).strip()
    line = blob.splitlines()[0].strip() if blob else ""
    return line if re.fullmatch(r"\d+\.\d+\.\d+\.\d+", line) else None


def _tailscale_dns_name() -> str | None:
    try:
        blob = _run(["tailscale", "status", "--json"], timeout=3.0)
        data = json.loads(blob)
        dns = str((data.get("Self") or {}).get("DNSName") or "").strip().rstrip(".")
        return dns or None
    except (OSError, json.JSONDecodeError, TypeError, ValueError):
        return None


def _temp_c() -> float | None:
    blob = _run(["vcgencmd", "measure_temp"], timeout=2.0)
    match = re.search(r"temp=([0-9.]+)", blob)
    if match:
        return float(match.group(1))
    try:
        milli = int(Path("/sys/class/thermal/thermal_zone0/temp").read_text(encoding="utf-8"))
        return milli / 1000.0
    except (OSError, ValueError):
        return None


def _throttled_raw() -> int | None:
    blob = _run(["vcgencmd", "get_throttled"], timeout=2.0)
    match = re.search(r"throttled=(0x[0-9a-fA-F]+|\d+)", blob)
    if not match:
        return None
    try:
        return int(match.group(1), 0)
    except ValueError:
        return None


def _undervolt_flags() -> dict[str, Any]:
    raw = _throttled_raw()
    if raw is None:
        return {
            "undervolt_now": False,
            "undervolt_occurred": False,
            "undervolt": False,
            "throttled": None,
        }
    now = bool(raw & (1 << 0))
    occurred = bool(raw & (1 << 16))
    return {
        "undervolt_now": now,
        "undervolt_occurred": occurred,
        # True if dipping now or dipped earlier this boot (Telegram / coarse checks).
        "undervolt": now or occurred,
        "throttled": f"0x{raw:x}",
    }


def _undervolt() -> bool:
    return bool(_undervolt_flags().get("undervolt"))


def _position_from_fix(fix: dict[str, Any] | None, last: dict[str, Any] | None) -> dict[str, Any]:
    sky = {
        "sats_in_view": (fix or {}).get("sats_in_view"),
        "max_snr": (fix or {}).get("max_snr"),
        "nmea_fix": (fix or {}).get("nmea_fix"),
        "nmea_fix_label": (fix or {}).get("nmea_fix_label"),
    }
    if fix and fix.get("fix"):
        _store_last_fix(fix)
        return {
            "ok": True,
            "fix": True,
            "lat": round(float(fix["lat"]), 7),
            "lon": round(float(fix["lon"]), 7),
            "alt_m": fix.get("alt_m"),
            "sats": fix.get("sats"),
            "hdop": fix.get("hdop"),
            "course_deg": fix.get("course_deg"),
            "speed_kmh": fix.get("speed_kmh"),
            "source": fix.get("source"),
            "age_s": 0.0,
            **sky,
        }
    age = None
    if last and last.get("saved_at"):
        age = max(0.0, time.time() - float(last["saved_at"]))
    return {
        "ok": True,
        "fix": False,
        "lat": last.get("lat") if last else None,
        "lon": last.get("lon") if last else None,
        "alt_m": last.get("alt_m") if last else None,
        "sats": None,
        "hdop": None,
        "course_deg": last.get("course_deg") if last else None,
        "speed_kmh": last.get("speed_kmh") if last else None,
        "source": (fix or {}).get("source") or (last.get("source") if last else None),
        "age_s": age,
        "stale": bool(last),
        **sky,
    }


def read_position(*, allow_at: bool = True) -> dict[str, Any]:
    modem = _modem_id()
    fix = _mmcli_gps(modem)
    if fix is None and allow_at:
        at_fix = _at_gps(blocking=False)
        if at_fix and at_fix.get("fix"):
            fix = at_fix
    return _position_from_fix(fix, _load_last_fix())


def gps_detail() -> dict[str, Any]:
    modem = _modem_id()
    loc = _run(["sudo", "-n", "mmcli", "-m", modem, "--location-get"], timeout=5.0)
    stat = _run(["sudo", "-n", "mmcli", "-m", modem, "--location-status"], timeout=4.0)
    pos = _position_from_fix(_mmcli_gps(modem, blob=loc), _load_last_fix())
    sky = parse_skyview(loc)
    engine: dict[str, Any] = {"engine_on": None, "engine_mode": None, "engine_raw": "uart busy"}
    lock_f = _with_lock(blocking=False)
    if lock_f is not None:
        try:
            engine = parse_cgps_query(_at(b"AT+CGPS?", 1.2))
        except OSError as exc:
            engine = {"engine_on": None, "engine_raw": str(exc)}
        finally:
            lock_f.close()
    osm = None
    if pos.get("lat") is not None and pos.get("lon") is not None:
        lat, lon = pos["lat"], pos["lon"]
        osm = f"https://www.openstreetmap.org/?mlat={lat}&mlon={lon}#map=16/{lat}/{lon}"
    return {
        **pos,
        "sats_used": sky.get("sats_used"),
        "sats_used_ids": sky.get("sats_used_ids"),
        "gga_quality": sky.get("gga_quality"),
        "gga_quality_label": sky.get("gga_quality_label"),
        "pdop": sky.get("pdop"),
        "vdop": sky.get("vdop"),
        "hdop": pos.get("hdop") if pos.get("hdop") is not None else sky.get("hdop"),
        "satellites": sky.get("satellites") or [],
        "constellations": sky.get("constellations"),
        "nmea": sky.get("nmea") or [],
        "cell": parse_3gpp_location(loc),
        **parse_location_status(stat),
        **engine,
        "osm_url": osm,
        "queried_at": time.time(),
    }


def power_status() -> dict[str, Any]:
    flags = _undervolt_flags()
    return {
        "temp_c": _temp_c(),
        **flags,
        "queried_at": time.time(),
    }


def snapshot(*, allow_at: bool = True) -> dict[str, Any]:
    gps = read_position(allow_at=allow_at)
    radio = _radio()
    flags = _undervolt_flags()
    return {
        "gps": gps,
        "tailscale_ip": _tailscale_ip(),
        "tailscale_dns": _tailscale_dns_name(),
        "access": radio["access"],
        "signal_pct": radio["signal_pct"],
        "operator": radio["operator"],
        "wwan_ip": radio["wwan_ip"],
        "wlan_ip": radio["wlan_ip"],
        "temp_c": _temp_c(),
        **flags,
        "queried_at": time.time(),
    }


def snapshot_cached(ttl: float = 1.0, *, allow_at: bool = True) -> dict[str, Any]:
    now = time.time()
    cached = _mem.get("data")
    if cached and now - float(_mem.get("t") or 0) < ttl:
        return cached
    data = snapshot(allow_at=allow_at)
    _mem["t"] = now
    _mem["data"] = data
    return data


def read_position_cached(ttl: float = 0.15, *, allow_at: bool = True) -> dict[str, Any]:
    now = time.time()
    cached = _pos_mem.get("data")
    if cached and now - float(_pos_mem.get("t") or 0) < ttl:
        return cached
    data = read_position(allow_at=allow_at)
    _pos_mem["t"] = now
    _pos_mem["data"] = data
    return data


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--enable-gps", action="store_true")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    if args.enable_gps:
        print(json.dumps(enable_gps(blocking=True), indent=2))
        return
    print(json.dumps(snapshot(), indent=2, default=str))


if __name__ == "__main__":
    main()
