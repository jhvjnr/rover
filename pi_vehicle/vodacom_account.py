#!/usr/bin/env python3
"""Vodacom prepaid airtime/data via USSD, plus boot Telegram / SMS / Please Recharge Me."""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import html
import json
import logging
import os
import re
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from rover_status import enable_gps, snapshot

LOG = logging.getLogger("vodacom_account")

PI_VEHICLE = Path(__file__).resolve().parent
ALERT_PATH = PI_VEHICLE / "alert.json"
CACHE_PATH = Path("/tmp/rover_vodacom.json")
LOCK_PATH = Path("/tmp/rover_ussd.lock")
SMS_SEEN_PATH = Path("/tmp/rover_sms_seen.json")

AIRTIME_USSD = "*136#"
MENU_USSD = "*111#"
PLEASE_RECHARGE_FMT = "*140*02*{msisdn}#"

DATA_EMPTY_MB = 1.0
TELEGRAM_API = "https://api.telegram.org"
TELEGRAM_MAX_LEN = 3900
SMS_POLL_SEC = 20.0


def load_alert() -> dict[str, Any]:
    try:
        data = json.loads(ALERT_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, TypeError):
        data = {}
    sms = str(data.get("sms_number") or "+27727965666")
    msisdn = str(data.get("recharge_msisdn") or "").strip()
    if not msisdn:
        digits = re.sub(r"\D", "", sms)
        if digits.startswith("27") and len(digits) == 11:
            msisdn = "0" + digits[2:]
        elif digits.startswith("0"):
            msisdn = digits
        else:
            msisdn = "0727965666"
    token = str(
        data.get("telegram_bot_token")
        or os.environ.get("ROVER_TELEGRAM_BOT_TOKEN")
        or ""
    ).strip()
    chat_id = str(
        data.get("telegram_chat_id")
        or os.environ.get("ROVER_TELEGRAM_CHAT_ID")
        or ""
    ).strip()
    sms_fallback = bool(data.get("sms_fallback", False))
    return {
        "sms_number": sms,
        "recharge_msisdn": msisdn,
        "telegram_bot_token": token,
        "telegram_chat_id": chat_id,
        "sms_fallback": sms_fallback,
    }


class UssdError(RuntimeError):
    pass


def _decode_ussd_payload(payload: str) -> str:
    text = payload
    hexish = payload and all(c in "0123456789ABCDEFabcdef" for c in payload) and len(payload) % 4 == 0
    if hexish:
        try:
            text = bytes.fromhex(payload).decode("utf-16-be")
        except ValueError:
            pass
    return html.unescape(text.replace("\r", "")).strip()


def _mmcli(args: list[str], *, timeout: float = 35) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["sudo", "-n", "mmcli", "-m", "0", *args],
        check=False,
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def _parse_mmcli_ussd_reply(blob: str) -> str:
    """Extract network text from mmcli initiate/respond stdout."""
    match = re.search(
        r"new reply from network:\s*'((?:\\'|[^'])*)'",
        blob,
        re.S,
    )
    if match:
        return _decode_ussd_payload(match.group(1).replace("\\'", "'"))
    # Fallback: multiline "network request:" block from --3gpp-ussd-status
    status = re.search(r"network request:\s*(.*?)(?:\n\s*\n|\Z)", blob, re.S)
    if status:
        lines = []
        for line in status.group(1).splitlines():
            line = re.sub(r"^\s*\|\s*", "", line).strip()
            if line:
                lines.append(line)
        text = _decode_ussd_payload("\n".join(lines))
        if text:
            return text
    return ""


def _ussd_status_text() -> str:
    proc = _mmcli(["--3gpp-ussd-status"], timeout=10)
    return _parse_mmcli_ussd_reply(proc.stdout or proc.stderr or "")


def ussd_cancel() -> None:
    try:
        proc = _mmcli(["--3gpp-ussd-cancel"], timeout=15)
        if proc.returncode != 0 and "no" not in (proc.stderr or "").lower():
            LOG.debug("ussd cancel: %s", (proc.stderr or proc.stdout or "").strip())
            time.sleep(1.5)
        else:
            time.sleep(0.8)
    except subprocess.TimeoutExpired:
        LOG.warning("ussd cancel timed out")
        time.sleep(1.5)


def ussd_initiate(code: str) -> str:
    last = "USSD failed"
    for attempt in range(3):
        try:
            proc = _mmcli([f"--3gpp-ussd-initiate={code}"], timeout=40)
            blob = (proc.stdout or "") + (proc.stderr or "")
            if proc.returncode != 0:
                raise UssdError(blob.strip() or "mmcli ussd initiate failed")
            text = _parse_mmcli_ussd_reply(blob)
            if not text:
                time.sleep(1.0)
                text = _ussd_status_text()
            if not text:
                raise UssdError("empty USSD reply")
            return text
        except (UssdError, subprocess.TimeoutExpired) as exc:
            last = str(exc)
            if "Internal" in last or "WrongState" in last or "empty" in last:
                ussd_cancel()
                time.sleep(2.0 + attempt)
                continue
            raise
    raise UssdError(last)


def ussd_respond(reply: str) -> str:
    last = "USSD respond failed"
    for attempt in range(3):
        try:
            proc = _mmcli([f"--3gpp-ussd-respond={reply}"], timeout=40)
            blob = (proc.stdout or "") + (proc.stderr or "")
            if proc.returncode != 0:
                raise UssdError(blob.strip() or "mmcli ussd respond failed")
            text = _parse_mmcli_ussd_reply(blob)
            if not text:
                time.sleep(1.5)
                text = _ussd_status_text()
            if not text:
                raise UssdError("empty USSD reply")
            return text
        except (UssdError, subprocess.TimeoutExpired) as exc:
            last = str(exc)
            if "Internal" in last or "WrongState" in last or "empty" in last:
                time.sleep(1.5 + attempt)
                text = _ussd_status_text()
                if text and ("Data" in text or "MB" in text or "GB" in text or "Airtime" in text):
                    return text
                continue
            raise
    raise UssdError(last)


def parse_airtime_rand(text: str) -> float | None:
    match = re.search(r"\bR\s*([0-9]+(?:\.[0-9]+)?)", text, re.I)
    if not match:
        return None
    return float(match.group(1))


def parse_data_mb(text: str) -> float | None:
    total = 0.0
    found = False
    for match in re.finditer(r"([0-9]+(?:\.[0-9]+)?)\s*(KB|MB|GB)\b", text, re.I):
        found = True
        qty = float(match.group(1))
        unit = match.group(2).upper()
        if unit == "GB":
            qty *= 1024.0
        elif unit == "KB":
            qty /= 1024.0
        total += qty
    return total if found else None


def _with_lock() -> Any:
    lock_f = open(LOCK_PATH, "a+", encoding="utf-8")
    fcntl.flock(lock_f.fileno(), fcntl.LOCK_EX)
    return lock_f


def query_balances() -> dict[str, Any]:
    lock_f = _with_lock()
    prev = read_cache()
    try:
        ussd_cancel()
        airtime_text = ussd_initiate(AIRTIME_USSD)
        time.sleep(2.5)
        data_text = ""
        try:
            menu = ussd_initiate(MENU_USSD)
            data_text = menu
            if "Balances" in menu:
                data_text = ussd_respond("2")
        except UssdError as exc:
            LOG.warning("data USSD failed: %s", exc)
            data_text = str(exc)
        ussd_cancel()

        combined = "\n".join(p for p in (airtime_text, data_text) if p)
        airtime_rand = parse_airtime_rand(airtime_text) or parse_airtime_rand(combined)
        data_mb = parse_data_mb(data_text) or parse_data_mb(combined)
        needs = data_mb is not None and data_mb < DATA_EMPTY_MB
        result = {
            "ok": airtime_rand is not None or data_mb is not None,
            "airtime_rand": airtime_rand,
            "data_mb": data_mb,
            "airtime_text": airtime_text,
            "data_text": data_text,
            "needs_recharge": needs,
            "queried_at": time.time(),
        }
        if result["ok"]:
            if result["data_mb"] is None and prev and prev.get("data_mb") is not None:
                result["data_mb"] = prev.get("data_mb")
                result["data_stale"] = True
            CACHE_PATH.write_text(json.dumps(result, indent=2), encoding="utf-8")
        elif prev:
            result["stale"] = True
            result["airtime_rand"] = prev.get("airtime_rand")
            result["data_mb"] = prev.get("data_mb")
        return result
    except UssdError as exc:
        LOG.warning("USSD query failed: %s", exc)
        result = {
            "ok": False,
            "error": str(exc),
            "airtime_rand": (prev or {}).get("airtime_rand"),
            "data_mb": (prev or {}).get("data_mb"),
            "airtime_text": (prev or {}).get("airtime_text"),
            "data_text": (prev or {}).get("data_text"),
            "needs_recharge": False,
            "stale": bool(prev),
            "queried_at": time.time(),
        }
        return result
    finally:
        ussd_cancel()
        lock_f.close()


def read_cache() -> dict[str, Any] | None:
    try:
        data = json.loads(CACHE_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, TypeError):
        return None
    return data if isinstance(data, dict) else None


def _status_bits(
    status: dict[str, Any], *, online: bool, extras: dict[str, Any] | None = None
) -> tuple[list[str], str]:
    extras = extras or {}
    bits = ["JRover online" if online else "JRover"]
    ts_ip = extras.get("tailscale_ip")
    if ts_ip:
        bits.append(f"TS {ts_ip}")
    access = extras.get("access")
    sig = extras.get("signal_pct")
    op = extras.get("operator")
    radio_bits: list[str] = []
    if access:
        radio_bits.append(str(access))
    if sig is not None:
        radio_bits.append(f"{int(sig)}%")
    if op:
        radio_bits.append(str(op).replace(",", " "))
    wlan = extras.get("wlan_ip")
    if wlan and access and "WiFi" in str(access):
        radio_bits.append(str(wlan))
    if radio_bits:
        bits.append(" ".join(radio_bits))
    gps = extras.get("gps") if isinstance(extras.get("gps"), dict) else {}
    osm_bit = ""
    if gps.get("fix") and gps.get("lat") is not None and gps.get("lon") is not None:
        lat = float(gps["lat"])
        lon = float(gps["lon"])
        bits.append(f"GPS {lat:.5f} {lon:.5f}")
        osm_bit = f"https://osm.org/#map=16/{lat:.5f}/{lon:.5f}"
        bits.append(osm_bit)
    else:
        bits.append("GPS no lock")
    air = status.get("airtime_rand")
    data = status.get("data_mb")
    if air is not None:
        bits.append(f"airtime R{air:.2f}")
    else:
        bits.append("airtime unknown")
    if data is not None:
        if data >= 1024:
            bits.append(f"data {data / 1024:.2f}GB")
        else:
            bits.append(f"data {data:.0f}MB")
    else:
        bits.append("data unknown")
    temp = extras.get("temp_c")
    if temp is not None:
        bits.append(f"{float(temp):.0f}°C")
    if extras.get("undervolt"):
        bits.append("undervolt")
    if status.get("needs_recharge"):
        bits.append("DATA EMPTY PLEASE RECHARGE ME")
    return bits, osm_bit


def format_sms(status: dict[str, Any], *, online: bool, extras: dict[str, Any] | None = None) -> str:
    bits, osm_bit = _status_bits(status, online=online, extras=extras)
    text = ". ".join(bits)
    # mmcli SMS create splits on commas — keep the body comma-free.
    text = text.replace(",", " ")
    # One concatenated extra part is fine; drop the maps URL first if needed.
    if len(text) > 300 and osm_bit:
        bits = [b for b in bits if b != osm_bit]
        text = ". ".join(bits).replace(",", " ")
    return text[:320]


def app_link_for_telegram(extras: dict[str, Any] | None) -> str:
    """Telegram only auto-links URLs with a real TLD — bare 'jrover' is not tappable."""
    extras = extras or {}
    dns = extras.get("tailscale_dns")
    if isinstance(dns, str) and dns.strip():
        return f"http://{dns.strip().rstrip('.')}:8090/app/"
    ts_ip = extras.get("tailscale_ip")
    if ts_ip:
        return f"http://{ts_ip}:8090/app/"
    return "http://jrover:8090/app/"


def format_telegram(
    status: dict[str, Any], *, online: bool, extras: dict[str, Any] | None = None
) -> str:
    bits, _ = _status_bits(status, online=online, extras=extras)
    ts_ip = (extras or {}).get("tailscale_ip")
    # Drop the bare "TS <ip>" line so Telegram doesn't auto-link a second IP URL.
    if ts_ip:
        bits = [b for b in bits if b != f"TS {ts_ip}"]
    lines = list(bits)
    lines.append(app_link_for_telegram(extras))
    return "\n".join(lines)


def send_telegram(token: str, chat_id: str, text: str, *, parse_mode: str | None = None) -> None:
    url = f"{TELEGRAM_API}/bot{token}/sendMessage"
    body: dict[str, Any] = {
        "chat_id": chat_id,
        "text": text,
        "disable_web_page_preview": True,
    }
    if parse_mode:
        body["parse_mode"] = parse_mode
    payload = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            body = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")
        raise RuntimeError(f"Telegram HTTP {exc.code}: {detail}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Telegram unreachable: {exc.reason}") from exc
    if not body.get("ok"):
        raise RuntimeError(f"Telegram API error: {body}")
    LOG.info("Telegram sent to chat %s", chat_id)


def send_telegram_location(token: str, chat_id: str, lat: float, lon: float) -> None:
    url = f"{TELEGRAM_API}/bot{token}/sendLocation"
    payload = json.dumps(
        {"chat_id": chat_id, "latitude": lat, "longitude": lon}
    ).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            body = json.loads(resp.read().decode("utf-8"))
    except (urllib.error.HTTPError, urllib.error.URLError) as exc:
        raise RuntimeError(f"Telegram location failed: {exc}") from exc
    if not body.get("ok"):
        raise RuntimeError(f"Telegram location API error: {body}")


def _modem_id() -> str:
    try:
        from rover_status import _modem_id as mid

        return mid() or "0"
    except Exception:  # noqa: BLE001
        return "0"


def _sms_fingerprint(number: str, text: str, timestamp: str) -> str:
    raw = f"{number}\0{timestamp}\0{text}".encode("utf-8", "replace")
    return hashlib.sha1(raw).hexdigest()


def _load_sms_seen() -> dict[str, Any]:
    try:
        data = json.loads(SMS_SEEN_PATH.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            keys = data.get("keys")
            if isinstance(keys, list):
                return {"seeded": bool(data.get("seeded")), "keys": [str(k) for k in keys]}
    except (OSError, json.JSONDecodeError, TypeError):
        pass
    return {"seeded": False, "keys": []}


def _save_sms_seen(state: dict[str, Any]) -> None:
    keys = list(dict.fromkeys(str(k) for k in state.get("keys") or []))
    # Cap growth so /tmp does not grow forever.
    if len(keys) > 400:
        keys = keys[-400:]
    SMS_SEEN_PATH.write_text(
        json.dumps({"seeded": bool(state.get("seeded")), "keys": keys}, indent=2),
        encoding="utf-8",
    )


def list_sms_paths(modem: str | None = None) -> list[str]:
    mid = modem or _modem_id()
    proc = subprocess.run(
        ["mmcli", "-m", mid, "--messaging-list-sms", "-J"],
        check=False,
        capture_output=True,
        text=True,
        timeout=15,
    )
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout or "mmcli list-sms failed").strip())
    try:
        data = json.loads(proc.stdout or "{}")
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"bad mmcli SMS list JSON: {exc}") from exc
    paths = data.get("modem.messaging.sms") or []
    return [str(p) for p in paths]


def read_sms(path: str) -> dict[str, Any] | None:
    # Prefer path index / full path — mmcli accepts both.
    proc = subprocess.run(
        ["mmcli", "-s", path, "-J"],
        check=False,
        capture_output=True,
        text=True,
        timeout=15,
    )
    if proc.returncode != 0:
        LOG.warning("mmcli read SMS failed (%s): %s", path, (proc.stderr or proc.stdout).strip())
        return None
    try:
        data = json.loads(proc.stdout or "{}")
    except json.JSONDecodeError:
        return None
    sms = data.get("sms") or {}
    content = sms.get("content") or {}
    props = sms.get("properties") or {}
    number = str(content.get("number") or "").strip() or "?"
    text = str(content.get("text") or "").strip()
    if not text:
        text = str(content.get("data") or "").strip()
    state = str(props.get("state") or "").strip().lower()
    timestamp = str(props.get("timestamp") or "").strip()
    if state and state not in ("received", "receiving"):
        return None
    if not text:
        return None
    return {
        "path": str(sms.get("dbus-path") or path),
        "number": number,
        "text": text,
        "timestamp": timestamp,
        "state": state or "received",
        "fingerprint": _sms_fingerprint(number, text, timestamp),
    }


def delete_sms(path: str, modem: str | None = None) -> None:
    mid = modem or _modem_id()
    proc = subprocess.run(
        ["sudo", "-n", "mmcli", "-m", mid, f"--messaging-delete-sms={path}"],
        check=False,
        capture_output=True,
        text=True,
        timeout=15,
    )
    if proc.returncode != 0:
        LOG.warning(
            "failed to delete SMS %s: %s",
            path,
            (proc.stderr or proc.stdout or "").strip(),
        )


def format_inbound_sms_telegram(sms: dict[str, Any]) -> str:
    number = html.escape(str(sms.get("number") or "?"), quote=False)
    stamp = html.escape(str(sms.get("timestamp") or ""), quote=False)
    body = html.escape(str(sms.get("text") or ""), quote=False)
    if len(body) > TELEGRAM_MAX_LEN:
        body = body[: TELEGRAM_MAX_LEN - 1] + "…"
    lines = [f"<b>SMS</b> from {number}"]
    if stamp:
        lines.append(f"<i>{stamp}</i>")
    lines.append(body)
    return "\n".join(lines)


def poll_inbound_sms_once() -> dict[str, Any]:
    """Forward newly received modem SMS to Telegram. Seeds existing inbox once."""
    alert = load_alert()
    token = alert.get("telegram_bot_token") or ""
    chat_id = alert.get("telegram_chat_id") or ""
    if not token or not chat_id:
        return {"ok": False, "error": "telegram not configured", "forwarded": 0}

    seen = _load_sms_seen()
    seen_keys = set(seen.get("keys") or [])
    modem = _modem_id()
    try:
        paths = list_sms_paths(modem)
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": str(exc), "forwarded": 0}

    messages: list[dict[str, Any]] = []
    for path in paths:
        sms = read_sms(path)
        if sms:
            messages.append(sms)

    if not seen.get("seeded"):
        for sms in messages:
            seen_keys.add(sms["fingerprint"])
        _save_sms_seen({"seeded": True, "keys": list(seen_keys)})
        LOG.info("SMS forwarder seeded with %d existing message(s)", len(messages))
        return {"ok": True, "seeded": True, "forwarded": 0, "existing": len(messages)}

    forwarded = 0
    errors: list[str] = []
    for sms in messages:
        fp = sms["fingerprint"]
        if fp in seen_keys:
            continue
        try:
            send_telegram(token, chat_id, format_inbound_sms_telegram(sms), parse_mode="HTML")
            forwarded += 1
            seen_keys.add(fp)
            delete_sms(sms["path"], modem=modem)
            LOG.info("Forwarded SMS from %s to Telegram", sms.get("number"))
        except Exception as exc:  # noqa: BLE001
            LOG.warning("SMS→Telegram failed (%s): %s", sms.get("path"), exc)
            errors.append(str(exc))

    _save_sms_seen({"seeded": True, "keys": list(seen_keys)})
    return {
        "ok": not errors,
        "forwarded": forwarded,
        "errors": errors,
        "inbox": len(messages),
    }


def watch_inbound_sms(*, interval: float = SMS_POLL_SEC) -> None:
    LOG.info("Watching inbound SMS every %.0fs → Telegram", interval)
    while True:
        try:
            poll_inbound_sms_once()
        except Exception as exc:  # noqa: BLE001
            LOG.warning("SMS poll error: %s", exc)
        time.sleep(max(5.0, float(interval)))


def send_sms(number: str, text: str) -> None:
    path_file = Path("/tmp/rover-sms.txt")
    path_file.write_text(text, encoding="utf-8")
    # mmcli splits on commas; keep the text in a quoted value.
    quoted = text.replace("'", " ")
    create = subprocess.run(
        [
            "sudo",
            "-n",
            "mmcli",
            "-m",
            "0",
            f"--messaging-create-sms=number={number},text='{quoted}'",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    if create.returncode != 0:
        raise RuntimeError(create.stderr.strip() or create.stdout.strip() or "mmcli create failed")
    match = re.search(r"/org/freedesktop/ModemManager1/SMS/\d+", create.stdout)
    if not match:
        raise RuntimeError(f"no SMS path in: {create.stdout}")
    send = subprocess.run(
        ["sudo", "-n", "mmcli", "-s", match.group(0), "--send"],
        check=False,
        capture_output=True,
        text=True,
    )
    if send.returncode != 0:
        raise RuntimeError(send.stderr.strip() or send.stdout.strip() or "mmcli send failed")
    LOG.info("SMS sent to %s: %s", number, text)


def please_recharge_me(msisdn: str) -> tuple[int | None, str]:
    lock_f = _with_lock()
    try:
        ussd_cancel()
        time.sleep(2.0)
        code = PLEASE_RECHARGE_FMT.format(msisdn=msisdn)
        LOG.info("Please Recharge Me %s", code)
        text = ussd_initiate(code)
        return 0, text
    except UssdError as exc:
        LOG.warning("Please Recharge Me failed: %s", exc)
        return None, str(exc)
    finally:
        ussd_cancel()
        lock_f.close()


def notify_boot() -> dict[str, Any]:
    alert = load_alert()
    try:
        enable_gps(blocking=True)
    except Exception as exc:  # noqa: BLE001 — boot notify should still go out
        LOG.warning("GPS enable failed: %s", exc)
    try:
        status = query_balances()
    except OSError as exc:
        status = {
            "ok": False,
            "error": str(exc),
            "airtime_rand": None,
            "data_mb": None,
            "needs_recharge": False,
            "queried_at": time.time(),
        }
    if status.get("needs_recharge"):
        _n, recharge_text = please_recharge_me(alert["recharge_msisdn"])
        status["recharge_ussd"] = recharge_text
        CACHE_PATH.write_text(json.dumps(status, indent=2), encoding="utf-8")
    extras: dict[str, Any] = {}
    try:
        extras = snapshot(allow_at=True)
    except Exception as exc:  # noqa: BLE001
        LOG.warning("status snapshot failed: %s", exc)

    token = alert.get("telegram_bot_token") or ""
    chat_id = alert.get("telegram_chat_id") or ""
    telegram_ok = False
    if token and chat_id:
        try:
            send_telegram(token, chat_id, format_telegram(status, online=True, extras=extras))
            telegram_ok = True
            status["boot_telegram"] = True
            gps = extras.get("gps") if isinstance(extras.get("gps"), dict) else {}
            if gps.get("fix") and gps.get("lat") is not None and gps.get("lon") is not None:
                try:
                    send_telegram_location(
                        token, chat_id, float(gps["lat"]), float(gps["lon"])
                    )
                    status["boot_telegram_location"] = True
                except Exception as exc:  # noqa: BLE001
                    LOG.warning("Telegram location skipped: %s", exc)
                    status["telegram_location_error"] = str(exc)
        except Exception as exc:  # noqa: BLE001
            LOG.warning("Telegram notify failed: %s", exc)
            status["telegram_error"] = str(exc)
    else:
        LOG.warning("Telegram not configured (need telegram_bot_token + telegram_chat_id)")

    want_sms = (not telegram_ok) or bool(alert.get("sms_fallback"))
    if want_sms:
        try:
            send_sms(alert["sms_number"], format_sms(status, online=True, extras=extras))
            status["boot_sms"] = True
        except Exception as exc:  # noqa: BLE001
            LOG.warning("SMS notify failed: %s", exc)
            status["sms_error"] = str(exc)
            if not telegram_ok:
                raise

    status["extras"] = extras
    return status


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--query", action="store_true", help="USSD query and print JSON")
    parser.add_argument(
        "--boot",
        action="store_true",
        help="Boot notify via Telegram (SMS fallback) + Please Recharge Me if empty",
    )
    parser.add_argument("--please-recharge", action="store_true", help="Force Please Recharge Me USSD")
    parser.add_argument(
        "--watch-sms",
        action="store_true",
        help="Poll ModemManager for received SMS and forward them to Telegram",
    )
    parser.add_argument(
        "--sms-once",
        action="store_true",
        help="Single SMS→Telegram poll (seed or forward) and print JSON",
    )
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    if args.please_recharge:
        alert = load_alert()
        n, text = please_recharge_me(alert["recharge_msisdn"])
        print(json.dumps({"session": n, "text": text}))
        return
    if args.boot:
        print(json.dumps(notify_boot(), indent=2, default=str))
        return
    if args.watch_sms:
        watch_inbound_sms()
        return
    if args.sms_once:
        print(json.dumps(poll_inbound_sms_once(), indent=2, default=str))
        return
    print(json.dumps(query_balances(), indent=2, default=str))


if __name__ == "__main__":
    main()
