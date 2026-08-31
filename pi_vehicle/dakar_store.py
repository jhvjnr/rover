"""Dakar mode: courses (waypoints) and leaderboards stored on the Pi."""
from __future__ import annotations

import json
import re
import time
import uuid
from pathlib import Path
from typing import Any

DAKAR_DIR = Path(__file__).resolve().parent / "dakar_data"
COURSES_DIR = DAKAR_DIR / "courses"
RUNS_DIR = DAKAR_DIR / "runs"

_SLUG_RE = re.compile(r"[^a-z0-9]+")


def ensure_dirs() -> None:
    COURSES_DIR.mkdir(parents=True, exist_ok=True)
    RUNS_DIR.mkdir(parents=True, exist_ok=True)


def _slug(name: str) -> str:
    s = _SLUG_RE.sub("-", name.strip().lower()).strip("-")
    return s[:48] or "course"


def _read_json(path: Path) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, json.JSONDecodeError, TypeError):
        return None


def _write_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)


def _validate_waypoint(wp: Any, index: int) -> dict[str, Any]:
    if not isinstance(wp, dict):
        raise ValueError(f"waypoint {index} must be an object")
    try:
        lat = float(wp["lat"])
        lon = float(wp["lon"])
    except (KeyError, TypeError, ValueError) as exc:
        raise ValueError(f"waypoint {index} needs lat/lon") from exc
    if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
        raise ValueError(f"waypoint {index} lat/lon out of range")
    radius = float(wp.get("radius_m", 8.0))
    radius = max(2.0, min(50.0, radius))
    label = str(wp.get("label") or f"CP{index}").strip()[:32]
    return {"lat": lat, "lon": lon, "radius_m": radius, "label": label}


def normalize_course(body: dict[str, Any], *, course_id: str | None = None) -> dict[str, Any]:
    name = str(body.get("name") or "").strip()
    if not name:
        raise ValueError("course name required")
    if len(name) > 64:
        raise ValueError("course name too long")
    raw_wps = body.get("waypoints")
    if not isinstance(raw_wps, list) or len(raw_wps) < 2:
        raise ValueError("need at least 2 waypoints (start + finish)")
    if len(raw_wps) > 40:
        raise ValueError("too many waypoints")
    waypoints = [_validate_waypoint(wp, i) for i, wp in enumerate(raw_wps)]
    # First = start, last = finish labels if blank-ish
    if waypoints[0]["label"].startswith("CP"):
        waypoints[0]["label"] = "Start"
    if waypoints[-1]["label"].startswith("CP"):
        waypoints[-1]["label"] = "Finish"
    now = time.time()
    cid = course_id or f"{_slug(name)}-{uuid.uuid4().hex[:8]}"
    return {
        "id": cid,
        "name": name,
        "waypoints": waypoints,
        "updated_at": now,
        "created_at": float(body.get("created_at") or now),
    }


def list_courses() -> list[dict[str, Any]]:
    ensure_dirs()
    out: list[dict[str, Any]] = []
    for path in sorted(COURSES_DIR.glob("*.json")):
        data = _read_json(path)
        if not data:
            continue
        out.append(
            {
                "id": data.get("id") or path.stem,
                "name": data.get("name") or path.stem,
                "waypoint_count": len(data.get("waypoints") or []),
                "updated_at": data.get("updated_at"),
                "created_at": data.get("created_at"),
            }
        )
    out.sort(key=lambda c: (-float(c.get("updated_at") or 0), str(c.get("name") or "")))
    return out


def get_course(course_id: str) -> dict[str, Any] | None:
    ensure_dirs()
    safe = Path(course_id).name
    return _read_json(COURSES_DIR / f"{safe}.json")


def save_course(body: dict[str, Any], *, course_id: str | None = None) -> dict[str, Any]:
    ensure_dirs()
    existing = get_course(course_id) if course_id else None
    if course_id and existing is None:
        raise KeyError("course not found")
    if existing:
        body = {**body, "created_at": existing.get("created_at")}
    course = normalize_course(body, course_id=course_id or (existing or {}).get("id"))
    _write_json(COURSES_DIR / f"{course['id']}.json", course)
    return course


def delete_course(course_id: str) -> bool:
    ensure_dirs()
    safe = Path(course_id).name
    path = COURSES_DIR / f"{safe}.json"
    if not path.is_file():
        return False
    path.unlink()
    # Keep historical runs; leaderboard endpoint filters missing courses.
    return True


def _runs_path(course_id: str) -> Path:
    safe = Path(course_id).name
    return RUNS_DIR / f"{safe}.json"


def list_runs(course_id: str, *, limit: int = 50) -> list[dict[str, Any]]:
    ensure_dirs()
    data = _read_json(_runs_path(course_id)) or {"runs": []}
    runs = data.get("runs") if isinstance(data.get("runs"), list) else []
    cleaned = [r for r in runs if isinstance(r, dict)]
    cleaned.sort(key=lambda r: (float(r.get("time_s") or 1e18), float(r.get("finished_at") or 0)))
    return cleaned[: max(1, min(200, limit))]


def add_run(course_id: str, body: dict[str, Any]) -> dict[str, Any]:
    ensure_dirs()
    if get_course(course_id) is None:
        raise KeyError("course not found")
    player = str(body.get("player") or body.get("name") or "").strip()
    if not player:
        raise ValueError("player name required")
    if len(player) > 32:
        raise ValueError("player name too long")
    try:
        time_s = float(body.get("time_s"))
    except (TypeError, ValueError) as exc:
        raise ValueError("time_s required") from exc
    if not (0.1 <= time_s <= 86_400):
        raise ValueError("time_s out of range")
    splits = body.get("splits")
    if splits is not None and not isinstance(splits, list):
        raise ValueError("splits must be a list")
    run = {
        "id": uuid.uuid4().hex[:12],
        "player": player,
        "time_s": round(time_s, 3),
        "splits": splits if isinstance(splits, list) else [],
        "finished_at": time.time(),
    }
    path = _runs_path(course_id)
    data = _read_json(path) or {"course_id": course_id, "runs": []}
    runs = data.get("runs") if isinstance(data.get("runs"), list) else []
    runs.append(run)
    # Cap history
    runs = runs[-200:]
    _write_json(path, {"course_id": course_id, "runs": runs})
    return run


def leaderboard(course_id: str, *, limit: int = 20) -> dict[str, Any]:
    """Best time per player name, sorted ascending."""
    runs = list_runs(course_id, limit=200)
    best: dict[str, dict[str, Any]] = {}
    for run in runs:
        name = str(run.get("player") or "")
        if not name:
            continue
        prev = best.get(name)
        if prev is None or float(run["time_s"]) < float(prev["time_s"]):
            best[name] = run
    ranked = sorted(best.values(), key=lambda r: float(r["time_s"]))
    course = get_course(course_id)
    return {
        "course_id": course_id,
        "course_name": (course or {}).get("name"),
        "entries": ranked[: max(1, min(100, limit))],
    }
