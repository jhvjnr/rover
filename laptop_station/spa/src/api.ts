export type CourseSummary = {
  id: string;
  name: string;
  waypoint_count: number;
  updated_at?: number;
  created_at?: number;
};

export type Waypoint = {
  lat: number;
  lon: number;
  radius_m: number;
  label: string;
};

export type Course = {
  id: string;
  name: string;
  waypoints: Waypoint[];
  created_at?: number;
  updated_at?: number;
};

export type LeaderboardEntry = {
  id: string;
  player: string;
  time_s: number;
  splits?: number[];
  finished_at?: number;
};

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || `${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  config: () => fetch("/api/config").then((r) => json<Record<string, unknown>>(r)),
  power: () => fetch("/api/power").then((r) => json<Record<string, unknown>>(r)),
  gps: () => fetch("/api/gps").then((r) => json<Record<string, unknown>>(r)),
  gpsStatus: () => fetch("/api/gps/status").then((r) => json<Record<string, unknown>>(r)),
  account: () => fetch("/api/account").then((r) => json<Record<string, unknown>>(r)),
  accountRefresh: () =>
    fetch("/api/account/refresh", { method: "POST" }).then((r) => json<Record<string, unknown>>(r)),
  diag: () => fetch("/api/diag").then((r) => json<Record<string, unknown>>(r)),
  courses: () => fetch("/api/dakar/courses").then((r) => json<{ courses: CourseSummary[] }>(r)),
  course: (id: string) => fetch(`/api/dakar/courses/${encodeURIComponent(id)}`).then((r) => json<Course>(r)),
  createCourse: (body: { name: string; waypoints: Waypoint[] }) =>
    fetch("/api/dakar/courses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then((r) => json<Course>(r)),
  updateCourse: (id: string, body: { name: string; waypoints: Waypoint[] }) =>
    fetch(`/api/dakar/courses/${encodeURIComponent(id)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then((r) => json<Course>(r)),
  deleteCourse: (id: string) =>
    fetch(`/api/dakar/courses/${encodeURIComponent(id)}`, { method: "DELETE" }).then((r) =>
      json<{ ok: boolean }>(r)
    ),
  leaderboard: (id: string) =>
    fetch(`/api/dakar/courses/${encodeURIComponent(id)}/leaderboard`).then((r) =>
      json<{ course_id: string; course_name?: string; entries: LeaderboardEntry[] }>(r)
    ),
  submitRun: (id: string, body: { player: string; time_s: number; splits?: number[] }) =>
    fetch(`/api/dakar/courses/${encodeURIComponent(id)}/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then((r) => json<{ run: LeaderboardEntry; leaderboard: { entries: LeaderboardEntry[] } }>(r)),
};

export function fmtTime(seconds: number): string {
  const s = Math.max(0, seconds);
  const m = Math.floor(s / 60);
  const rem = s - m * 60;
  return `${m}:${rem.toFixed(1).padStart(4, "0")}`;
}
