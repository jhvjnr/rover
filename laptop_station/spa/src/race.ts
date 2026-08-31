import type { Waypoint } from "./api";
import { fmtTime } from "./api";

export type RacePhase = "idle" | "armed" | "racing" | "finished";

export type RaceEvent = "started" | "checkpoint" | "finished";

export type RaceState = {
  phase: RacePhase;
  courseId: string | null;
  waypoints: Waypoint[];
  /** Index of the waypoint we must hit next (0 = start while armed). */
  nextIndex: number;
  startedAtMs: number | null;
  finishedAtMs: number | null;
  /** Elapsed seconds when each waypoint after start was hit (incl. finish). */
  splits: number[];
  /** True once we've been outside the start radius (avoids instant re-trigger / loop finish). */
  clearedStart: boolean;
  /** Rising-edge gate so a single visit doesn't multi-fire. */
  wasInsideNext: boolean;
};

function haversineM(a: [number, number], b: [number, number]): number {
  const R = 6371000;
  const dLat = ((b[0] - a[0]) * Math.PI) / 180;
  const dLon = ((b[1] - a[1]) * Math.PI) / 180;
  const lat1 = (a[0] * Math.PI) / 180;
  const lat2 = (b[0] * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function emptyRace(): RaceState {
  return {
    phase: "idle",
    courseId: null,
    waypoints: [],
    nextIndex: 0,
    startedAtMs: null,
    finishedAtMs: null,
    splits: [],
    clearedStart: false,
    wasInsideNext: false,
  };
}

export function armCourse(courseId: string, waypoints: Waypoint[]): RaceState {
  if (waypoints.length < 2) return emptyRace();
  return {
    phase: "armed",
    courseId,
    waypoints,
    nextIndex: 0,
    startedAtMs: null,
    finishedAtMs: null,
    splits: [],
    clearedStart: false,
    wasInsideNext: false,
  };
}

export function nextWaypoint(state: RaceState): Waypoint | null {
  if (state.phase === "idle" || state.phase === "finished") return null;
  return state.waypoints[state.nextIndex] ?? null;
}

export function elapsedSeconds(state: RaceState, nowMs = Date.now()): number {
  if (state.startedAtMs == null) return 0;
  const end = state.finishedAtMs ?? nowMs;
  return Math.max(0, (end - state.startedAtMs) / 1000);
}

export function formatRaceTime(state: RaceState, nowMs = Date.now()): string {
  return fmtTime(elapsedSeconds(state, nowMs));
}

export function distanceToNextM(state: RaceState, pt: [number, number]): number | null {
  const wp = nextWaypoint(state);
  if (!wp) return null;
  return haversineM(pt, [wp.lat, wp.lon]);
}

export function bearingToNextDeg(state: RaceState, pt: [number, number]): number | null {
  const wp = nextWaypoint(state);
  if (!wp) return null;
  const lat1 = (pt[0] * Math.PI) / 180;
  const lat2 = (wp.lat * Math.PI) / 180;
  const dLon = ((wp.lon - pt[1]) * Math.PI) / 180;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function insideWp(pt: [number, number], wp: Waypoint): boolean {
  return haversineM(pt, [wp.lat, wp.lon]) <= wp.radius_m;
}

/**
 * Advance race from a live GPS sample. Returns a copy + optional event.
 * Call only with a live fix.
 */
export function tickRace(
  state: RaceState,
  pt: [number, number],
  nowMs = Date.now()
): { state: RaceState; event?: RaceEvent } {
  if (state.phase === "idle" || state.phase === "finished" || !state.waypoints.length) {
    return { state };
  }

  const start = state.waypoints[0];
  const next = state.waypoints[state.nextIndex];
  if (!next) return { state };

  const inStart = insideWp(pt, start);
  const inNext = insideWp(pt, next);
  let nextState = { ...state };

  if (state.phase === "armed") {
    if (!inStart) nextState.clearedStart = true;
    // Rising edge into start after having been outside (or never in start).
    if (inNext && !state.wasInsideNext && nextState.clearedStart) {
      nextState = {
        ...nextState,
        phase: "racing",
        nextIndex: 1,
        startedAtMs: nowMs,
        finishedAtMs: null,
        splits: [],
        clearedStart: false,
        wasInsideNext: insideWp(pt, state.waypoints[1] ?? next),
      };
      return { state: nextState, event: "started" };
    }
    nextState.wasInsideNext = inNext;
    return { state: nextState };
  }

  // racing
  if (!inStart) nextState.clearedStart = true;

  if (inNext && !state.wasInsideNext) {
    const isFinish = state.nextIndex >= state.waypoints.length - 1;
    // Loop courses: finish coincides with start — require leaving start first.
    if (isFinish && !nextState.clearedStart) {
      nextState.wasInsideNext = inNext;
      return { state: nextState };
    }
    const elapsed = (nowMs - (state.startedAtMs ?? nowMs)) / 1000;
    const splits = [...state.splits, Math.round(elapsed * 1000) / 1000];
    if (isFinish) {
      nextState = {
        ...nextState,
        phase: "finished",
        finishedAtMs: nowMs,
        splits,
        wasInsideNext: true,
      };
      return { state: nextState, event: "finished" };
    }
    const advanced = state.nextIndex + 1;
    nextState = {
      ...nextState,
      nextIndex: advanced,
      splits,
      wasInsideNext: insideWp(pt, state.waypoints[advanced] ?? next),
    };
    return { state: nextState, event: "checkpoint" };
  }

  nextState.wasInsideNext = inNext;
  return { state: nextState };
}

export function raceStatusLabel(state: RaceState): string {
  if (state.phase === "idle") return "No course";
  if (state.phase === "armed") return "Armed — drive through Start";
  if (state.phase === "racing") {
    const wp = nextWaypoint(state);
    return wp ? `Next: ${wp.label}` : "Racing";
  }
  return "Finished";
}
