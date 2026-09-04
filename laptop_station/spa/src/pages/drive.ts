import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { api, fmtTime, type CamConfig, type CourseSummary, type Waypoint } from "../api";
import type { Shell } from "../shell";
import { navigate } from "../router";
import {
  armCourse,
  bearingToNextDeg,
  distanceToNextM,
  emptyRace,
  formatRaceTime,
  nextWaypoint,
  raceStatusLabel,
  tickRace,
  type RaceState,
} from "../race";

const DEADZONE = 0.04;
const TRIGGER_DEADZONE = 0.0;
const GPS_POLL_MS = 1000;
const PX_PER_DEG = 7;
const HEADING_MIN_M = 1.5;
const HEADING_MIN_KMH = 0.6;
const SCALE_112 = 12;
const TRACK_KEY = "jrover.spa.gpsTrack.v1";
const TRACK_MAX = 1800;
const TRACK_MIN_M = 1.2;
const DEFAULT_CENTER: [number, number] = [-34.057, 18.783];
const COURSE_PANEL_KEY = "jrover.spa.coursePanelOpen";
const PLAYER_KEY = "jrover.dakar.player";
const TRIM_KEY = "jrover.spa.steerTrim";
const TRIM_STEP = 0.02;
const TRIM_MAX = 0.4;
const MAP_LAYER_KEY = "jrover.spa.mapLayer";
const DEFAULT_WHEP_URL = "/go2rtc/api/webrtc?src=cam";
const VIDEO_STATS_MS = 1000;
const VIDEO_RETRY_MAX_MS = 8000;
const ICE_GATHER_TIMEOUT_MS = 1500;

type Page = { destroy: () => void };

type GpsFix = {
  fix?: boolean;
  lat?: number;
  lon?: number;
  course_deg?: number;
  speed_kmh?: number;
};

function clamp(v: number): number {
  return Math.max(-1, Math.min(1, v));
}

function applyDz(v: number): number {
  return Math.abs(v) < DEADZONE ? 0 : v;
}

function normDeg(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

/** Resolve the WHEP endpoint from /api/config (falls back to deriving it from the legacy player URL). */
function whepFromCfg(cfg: CamConfig): string {
  if (cfg.whep_url) return String(cfg.whep_url);
  const legacy = String(cfg.webrtc_url || "");
  const m = /[?&]src=([^&]+)/.exec(legacy);
  const src = m ? decodeURIComponent(m[1]) : "cam";
  return `/go2rtc/api/webrtc?src=${encodeURIComponent(src)}`;
}

/** Ask Chrome/Firefox to keep the receive-side jitter buffer as small as they allow. */
function tuneReceiverForLatency(receiver: RTCRtpReceiver): void {
  const r = receiver as RTCRtpReceiver & { jitterBufferTarget?: number | null; playoutDelayHint?: number | null };
  try {
    if ("jitterBufferTarget" in r) r.jitterBufferTarget = 0;
  } catch {
    /* unsupported */
  }
  try {
    if ("playoutDelayHint" in r) r.playoutDelayHint = 0;
  } catch {
    /* unsupported */
  }
}

function waitIceGathering(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener("icegatheringstatechange", onChange);
      window.clearTimeout(timer);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === "complete") done();
    };
    const timer = window.setTimeout(done, timeoutMs);
    pc.addEventListener("icegatheringstatechange", onChange);
  });
}

function bearingDeg(a: [number, number], b: [number, number]): number {
  const lat1 = (a[0] * Math.PI) / 180;
  const lat2 = (b[0] * Math.PI) / 180;
  const dLon = ((b[1] - a[1]) * Math.PI) / 180;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (Math.atan2(y, x) * 180) / Math.PI;
}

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

function loadTrack(): [number, number][] {
  try {
    const raw = sessionStorage.getItem(TRACK_KEY);
    const data = raw ? JSON.parse(raw) : [];
    return Array.isArray(data)
      ? data.filter((p): p is [number, number] => Array.isArray(p) && p.length >= 2)
      : [];
  } catch {
    return [];
  }
}

function saveTrack(points: [number, number][]): void {
  try {
    sessionStorage.setItem(TRACK_KEY, JSON.stringify(points.slice(-TRACK_MAX)));
  } catch {
    /* ignore quota */
  }
}

function readBool(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw == null) return fallback;
    return raw === "1" || raw === "true";
  } catch {
    return fallback;
  }
}

function loadTrim(): number {
  try {
    const v = parseFloat(localStorage.getItem(TRIM_KEY) || "0");
    if (!Number.isFinite(v)) return 0;
    return Math.max(-TRIM_MAX, Math.min(TRIM_MAX, v));
  } catch {
    return 0;
  }
}

function loadMapSatellite(): boolean {
  try {
    const raw = localStorage.getItem(MAP_LAYER_KEY);
    if (raw == null) return true;
    return raw !== "osm";
  } catch {
    return true;
  }
}

function writeBool(key: string, value: boolean) {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    /* ignore */
  }
}

function roverIconHtml(heading: number | null, live: boolean): string {
  const rot = heading == null ? 0 : heading;
  const fill = live ? "#3ecf8e" : "#f0b429";
  return `<div class="rover-icon" style="transform:rotate(${rot}deg)">
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 2.2 L20.5 21.2 L12 16.4 L3.5 21.2 Z" fill="${fill}" stroke="#0c0f12" stroke-width="1.4" stroke-linejoin="round"/>
    </svg>
  </div>`;
}

function buildHeadingTrack(track: HTMLElement): void {
  track.innerHTML = "";
  track.style.width = `${720 * PX_PER_DEG}px`;
  const labels: Record<number, string> = {
    0: "N",
    45: "NE",
    90: "E",
    135: "SE",
    180: "S",
    225: "SW",
    270: "W",
    315: "NW",
  };
  for (let deg = 0; deg < 720; deg += 5) {
    const base = deg % 360;
    let tier = "minor";
    if (base % 45 === 0) tier = "major";
    else if (base % 15 === 0) tier = "medium";
    const tick = document.createElement("div");
    tick.className = `drive-h-tick ${tier}`;
    tick.style.left = `${deg * PX_PER_DEG}px`;
    track.appendChild(tick);
    if (labels[base] != null && deg < 720) {
      const lab = document.createElement("div");
      lab.className = "drive-h-label";
      lab.style.left = `${deg * PX_PER_DEG}px`;
      lab.textContent = labels[base];
      track.appendChild(lab);
    }
  }
}

function fmtKmh(kmh: number): string {
  return kmh < 10 ? kmh.toFixed(1) : kmh.toFixed(0);
}

function fmtDist(m: number): string {
  if (m >= 1000) return `${(m / 1000).toFixed(2)} km`;
  if (m >= 100) return `${Math.round(m)} m`;
  return `${m.toFixed(0)} m`;
}

function wpColor(index: number, total: number): string {
  if (index <= 0) return "#3ecf8e";
  if (index >= total - 1) return "#e45858";
  return "#5eb1ff";
}

export function mountDrivePage(shell: Shell): Page {
  const el = document.createElement("div");
  el.className = "relative h-full min-h-0 overflow-hidden bg-black";
  el.innerHTML = `
    <div id="driveVideo" class="drive-video absolute inset-0 overflow-hidden bg-black">
      <div id="driveVideoInner" class="drive-video-inner"></div>
    </div>
    <div class="pointer-events-none absolute inset-0 z-10">
      <div id="headingTape" class="drive-heading-tape waiting" title="Waiting for GPS heading">
        <div class="drive-heading-bg" aria-hidden="true"></div>
        <div class="drive-heading-caret" aria-hidden="true"></div>
        <div class="drive-heading-window">
          <div id="headingTrack" class="drive-heading-track"></div>
        </div>
        <div id="wpPipSlot" class="drive-wp-pip-slot" hidden>
          <div class="drive-wp-pip-arrow" aria-hidden="true"></div>
          <div class="drive-wp-pip-meta">
            <span class="drive-wp-pip-name"></span>
            <span class="drive-wp-pip-dist"></span>
          </div>
        </div>
      </div>

      <div id="speedHud" class="drive-speed-hud" hidden title="Real GPS speed · 1:12 scale-equivalent">
        <div class="drive-speed-block">
          <span id="speedValue">—</span>
          <span class="drive-speed-unit">km/h</span>
        </div>
        <div class="drive-speed-block drive-speed-scale">
          <span id="speedScaleValue">—</span>
          <span class="drive-speed-unit">km/h <span class="drive-speed-tag">1:12</span></span>
        </div>
      </div>

      <div id="raceHud" class="pointer-events-none absolute right-3 top-3 z-20 max-w-[calc(100%-5.5rem)] rounded-xl border border-ink-700/80 bg-ink-950/80 px-3 py-2 text-right backdrop-blur" hidden>
        <div id="raceTimer" class="font-mono text-2xl font-semibold tabular-nums text-accent">0:00.0</div>
        <div id="raceStatus" class="text-xs text-mute">No course</div>
      </div>

      <div id="coursePanel" class="pointer-events-auto absolute left-3 top-3 z-20 max-w-[min(100%,16rem)]">
        <button type="button" class="btn text-xs" id="courseToggle" aria-expanded="false">Course</button>
        <div id="courseBody" class="mt-2 space-y-2 rounded-xl border border-ink-700/80 bg-ink-950/75 p-2 backdrop-blur" hidden>
          <label class="block text-[11px] font-semibold uppercase tracking-wide text-mute">Player</label>
          <input id="drivePlayer" class="input text-sm" maxlength="32" placeholder="Name for leaderboard" autocomplete="nickname" />
          <label class="block text-[11px] font-semibold uppercase tracking-wide text-mute">Dakar course</label>
          <select id="driveCourse" class="input text-sm"></select>
          <div class="flex gap-2">
            <button type="button" class="btn flex-1" id="driveEditCourse">Edit / new</button>
            <button type="button" class="btn flex-1" id="driveReArm" title="Reset race to armed">Re-arm</button>
          </div>
          <p id="driveHint" class="text-xs text-mute">Connecting…</p>
        </div>
      </div>

      <div
        class="pointer-events-none absolute bottom-[max(0.55rem,env(safe-area-inset-bottom))] left-[max(0.55rem,env(safe-area-inset-left))] z-20 flex w-[clamp(1in,calc(100%-5.5rem),16rem)] min-w-[1in] flex-col items-stretch gap-2"
        aria-label="Steering and map"
      >
        <div class="pointer-events-auto flex w-full min-w-[1in] items-center gap-1">
          <button type="button" class="drive-trim-btn" id="steerTrimL" aria-label="Trim left">−</button>
          <div
            id="steerPad"
            class="relative h-[1.15rem] min-w-0 flex-1 touch-none rounded-md border border-ink-700 bg-ink-950/78 shadow backdrop-blur"
            role="slider"
            aria-label="Steering"
            aria-valuemin="-1"
            aria-valuemax="1"
            aria-valuenow="0"
          >
            <div class="pointer-events-none absolute inset-y-1 left-1/2 w-px -translate-x-1/2 bg-mist/30"></div>
            <div id="steerTrimMark" class="drive-steer-trim-mark" hidden aria-hidden="true"></div>
            <div id="steerThumb" class="absolute top-1/2 left-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-steer bg-mist shadow"></div>
          </div>
          <button type="button" class="drive-trim-btn" id="steerTrimR" aria-label="Trim right">+</button>
        </div>
        <div id="mapDockSlot" class="w-[6.8rem] self-start">
          <div id="mapDock" class="drive-map-dock pointer-events-auto w-full rounded-xl border border-ink-700 bg-ink-950/90 shadow-lg">
            <div id="driveMap" class="drive-map-canvas w-full"></div>
          <div class="drive-map-bar flex items-center justify-between gap-0.5 border-t border-ink-700 px-1 py-1 text-[10px] text-mute">
            <span id="mapFixLabel" class="min-w-0 flex-1 truncate">GPS …</span>
            <button type="button" class="btn shrink-0 px-1 py-0.5 text-[10px]" id="mapExpand">Expand</button>
          </div>
          <div id="mapPathTools" class="drive-map-path-tools">
            <button type="button" class="btn px-1.5 py-0.5 text-[10px]" id="mapLayerToggle" title="Toggle map / satellite">Map</button>
            <button type="button" class="btn px-1.5 py-0.5 text-[10px]" id="mapSavePath">Save path</button>
            <button type="button" class="btn px-1.5 py-0.5 text-[10px]" id="mapResetPath">Reset path</button>
          </div>
          </div>
        </div>
      </div>

      <div id="videoStats" class="drive-video-stats" hidden title="Video: receiver jitter buffer · WebRTC round-trip · decoded fps"></div>

      <div class="pointer-events-auto absolute bottom-[max(0.75rem,env(safe-area-inset-bottom))] right-3 top-1/2 z-20 w-4 -translate-y-1/2">
        <div id="throttlePad" class="relative h-[min(38vh,4.75in)] min-h-[1in] w-full touch-none rounded-full border border-ink-700 bg-ink-950/70 backdrop-blur">
          <div class="pointer-events-none absolute inset-x-1 top-1/2 h-px -translate-y-1/2 bg-mist/30"></div>
          <div id="throttleThumb" class="absolute left-1/2 top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-throttle bg-mist shadow"></div>
        </div>
      </div>
    </div>
    <div id="nameModal" class="drive-name-modal" hidden>
      <div class="drive-name-modal-card" role="dialog" aria-modal="true" aria-labelledby="nameModalTitle">
        <h2 id="nameModalTitle" class="text-lg font-semibold text-mist">Save run</h2>
        <p id="nameModalTime" class="font-mono text-accent">0:00.0</p>
        <label class="block text-xs font-semibold uppercase tracking-wide text-mute">Player name</label>
        <input id="nameModalInput" class="input" maxlength="32" placeholder="Your name" autocomplete="nickname" />
        <p id="nameModalErr" class="text-xs text-danger" hidden></p>
        <div class="flex gap-2 pt-1">
          <button type="button" class="btn btn-primary flex-1" id="nameModalSave">Save</button>
          <button type="button" class="btn flex-1" id="nameModalSkip">Discard</button>
        </div>
      </div>
    </div>
  `;
  shell.outlet.replaceChildren(el);

  const videoHost = el.querySelector("#driveVideo") as HTMLElement;
  const videoInner = el.querySelector("#driveVideoInner") as HTMLElement;
  const videoStats = el.querySelector("#videoStats") as HTMLElement;
  const hint = el.querySelector("#driveHint") as HTMLElement;
  const courseSel = el.querySelector("#driveCourse") as HTMLSelectElement;
  const courseBody = el.querySelector("#courseBody") as HTMLElement;
  const courseToggle = el.querySelector("#courseToggle") as HTMLButtonElement;
  const playerInput = el.querySelector("#drivePlayer") as HTMLInputElement;
  const raceHud = el.querySelector("#raceHud") as HTMLElement;
  const raceTimer = el.querySelector("#raceTimer") as HTMLElement;
  const raceStatus = el.querySelector("#raceStatus") as HTMLElement;
  const nameModal = el.querySelector("#nameModal") as HTMLElement;
  const nameModalInput = el.querySelector("#nameModalInput") as HTMLInputElement;
  const nameModalTime = el.querySelector("#nameModalTime") as HTMLElement;
  const nameModalErr = el.querySelector("#nameModalErr") as HTMLElement;
  const nameModalSave = el.querySelector("#nameModalSave") as HTMLButtonElement;
  const nameModalSkip = el.querySelector("#nameModalSkip") as HTMLButtonElement;
  const steerPad = el.querySelector("#steerPad") as HTMLElement;
  const steerThumb = el.querySelector("#steerThumb") as HTMLElement;
  const steerTrimMark = el.querySelector("#steerTrimMark") as HTMLElement;
  const steerTrimL = el.querySelector("#steerTrimL") as HTMLButtonElement;
  const steerTrimR = el.querySelector("#steerTrimR") as HTMLButtonElement;
  const throttlePad = el.querySelector("#throttlePad") as HTMLElement;
  const throttleThumb = el.querySelector("#throttleThumb") as HTMLElement;
  const tapeEl = el.querySelector("#headingTape") as HTMLElement;
  const trackEl = el.querySelector("#headingTrack") as HTMLElement;
  const wpPipSlot = el.querySelector("#wpPipSlot") as HTMLElement;
  const wpPipName = wpPipSlot.querySelector(".drive-wp-pip-name") as HTMLElement;
  const wpPipDist = wpPipSlot.querySelector(".drive-wp-pip-dist") as HTMLElement;
  const speedHud = el.querySelector("#speedHud") as HTMLElement;
  const speedValue = el.querySelector("#speedValue") as HTMLElement;
  const speedScaleValue = el.querySelector("#speedScaleValue") as HTMLElement;
  const mapEl = el.querySelector("#driveMap") as HTMLElement;
  const mapDock = el.querySelector("#mapDock") as HTMLElement;
  const mapDockSlot = el.querySelector("#mapDockSlot") as HTMLElement;
  const mapFixLabel = el.querySelector("#mapFixLabel") as HTMLElement;
  const mapExpandBtn = el.querySelector("#mapExpand") as HTMLButtonElement;
  const mapLayerBtn = el.querySelector("#mapLayerToggle") as HTMLButtonElement;
  const mapSavePathBtn = el.querySelector("#mapSavePath") as HTMLButtonElement;
  const mapResetPathBtn = el.querySelector("#mapResetPath") as HTMLButtonElement;

  buildHeadingTrack(trackEl);

  playerInput.value = localStorage.getItem(PLAYER_KEY) || "";
  playerInput.addEventListener("change", () => {
    localStorage.setItem(PLAYER_KEY, playerInput.value.trim());
  });
  playerInput.addEventListener("blur", () => {
    localStorage.setItem(PLAYER_KEY, playerInput.value.trim());
  });

  let ws: WebSocket | null = null;
  let seq = 0;
  let steering = 0;
  let throttle = 0;
  let sliderSteer = 0;
  let sliderThrottle = 0;
  let sliderSteerActive = false;
  let sliderThrottleActive = false;
  let steerTrim = loadTrim();
  let padIndex: number | null = null;
  let raf = 0;
  let alive = true;
  const timers: number[] = [];

  let map: L.Map | null = null;
  let mapOsm: L.TileLayer | null = null;
  let mapSat: L.TileLayer | null = null;
  let mapSatellite = loadMapSatellite();
  let marker: L.Marker | null = null;
  let trail: L.Polyline | null = null;
  let courseLine: L.Polyline | null = null;
  const wpMarkers: L.CircleMarker[] = [];
  const wpRadii: L.Circle[] = [];
  const trailPts: [number, number][] = loadTrack();
  let lastLive: [number, number] | null = null;
  let lastPos: [number, number] | null = null;
  let lastSpeedPos: [number, number] | null = null;
  let lastSpeedT = 0;
  let heading: number | null = null;
  let expanded = false;
  let videoAspect = 4 / 3;
  let videoEl: HTMLVideoElement | null = null;
  let pc: RTCPeerConnection | null = null;
  let whepUrl = DEFAULT_WHEP_URL;
  let videoGen = 0;
  let videoRetries = 0;
  let videoRetryTimer = 0;
  let statsTimer = 0;
  let prevStats: { jbDelay: number; jbCount: number; frames: number; t: number } | null = null;
  let race: RaceState = emptyRace();
  let savingRun = false;
  let wpPipMeta: { label: string; dist: string | null; color: string; bearing: number } | null =
    null;
  let mapFixLive = false;
  let mapFixHasPos = false;

  function refreshMapFixLabel() {
    if (expanded) {
      mapFixLabel.textContent = mapFixLive ? "GPS fix" : mapFixHasPos ? "GPS stale" : "GPS …";
    } else {
      mapFixLabel.textContent = mapFixLive ? "Fix" : mapFixHasPos ? "Stale" : "…";
    }
  }

  function setCourseOpen(open: boolean) {
    courseBody.hidden = !open;
    courseToggle.setAttribute("aria-expanded", open ? "true" : "false");
    courseToggle.textContent = open ? "Course ▾" : "Course";
    writeBool(COURSE_PANEL_KEY, open);
  }
  courseToggle.addEventListener("click", () => setCourseOpen(courseBody.hidden));
  setCourseOpen(readBool(COURSE_PANEL_KEY, false));

  function triggerValue(pad: Gamepad, buttonIndex: number): number {
    const btn = pad.buttons[buttonIndex];
    if (!btn) return 0;
    if (typeof btn.value === "number") return clamp(btn.value);
    return btn.pressed ? 1 : 0;
  }

  function applyDzAmt(v: number, dz: number): number {
    return Math.abs(v) < dz ? 0 : v;
  }

  function readPad(): { connected: boolean; steering: number; throttle: number; name: string } {
    const pads = navigator.getGamepads?.() || [];
    let pad = padIndex != null ? pads[padIndex] : null;
    if (!pad) {
      pad = [...pads].find((p) => p && p.connected) || null;
      if (pad) padIndex = pad.index;
    }
    if (!pad) {
      return { connected: false, steering: 0, throttle: 0, name: "—" };
    }
    let lt = applyDzAmt(triggerValue(pad, 6), TRIGGER_DEADZONE);
    let rt = applyDzAmt(triggerValue(pad, 7), TRIGGER_DEADZONE);
    let padSteer = applyDz(clamp(pad.axes[0] || 0));
    let padThrottle = clamp(rt - lt);
    const dpadLeft = pad.buttons[14]?.pressed;
    const dpadRight = pad.buttons[15]?.pressed;
    const dpadUp = pad.buttons[12]?.pressed;
    const dpadDown = pad.buttons[13]?.pressed;
    if (dpadLeft && !dpadRight) padSteer = -1;
    else if (dpadRight && !dpadLeft) padSteer = 1;
    if (dpadUp && !dpadDown) padThrottle = 1;
    else if (dpadDown && !dpadUp) padThrottle = -1;
    return {
      connected: true,
      steering: padSteer,
      throttle: padThrottle,
      name: pad.id || `Gamepad ${pad.index}`,
    };
  }

  function mergeControls() {
    const pad = readPad();
    const rawSteer = sliderSteerActive ? sliderSteer : pad.steering;
    steering = clamp(rawSteer + steerTrim);
    throttle = sliderThrottleActive ? sliderThrottle : pad.throttle;
    if (pad.connected) {
      const moving = Math.abs(steering) > 0.02 || Math.abs(throttle) > 0.02;
      shell.setPill("pad", moving ? "Pad: driving" : "Pad: active", "ok");
      if (moving) {
        const trimNote = Math.abs(steerTrim) > 0.005 ? ` · trim ${steerTrim >= 0 ? "+" : ""}${steerTrim.toFixed(2)}` : "";
        hint.textContent = `Pad S ${steering.toFixed(2)}  T ${throttle.toFixed(2)}${trimNote}`;
      }
    } else if (sliderSteerActive || sliderThrottleActive) {
      shell.setPill("pad", "Drive: touch", "ok");
    } else {
      shell.setPill("pad", "Pad: press any button", "warn");
    }
    if (!sliderSteerActive) setSteerVisual(rawSteer);
    if (!sliderThrottleActive) setThrottleVisual(throttle);
  }

  function setTrimVisual() {
    const pct = ((-steerTrim + 1) / 2) * 100;
    steerTrimMark.style.left = `${pct}%`;
    steerTrimMark.hidden = Math.abs(steerTrim) < 0.005;
    const label = steerTrim === 0 ? "0" : `${steerTrim >= 0 ? "+" : ""}${steerTrim.toFixed(2)}`;
    steerTrimL.title = `Trim left (${label})`;
    steerTrimR.title = `Trim right (${label})`;
    steerPad.title = Math.abs(steerTrim) < 0.005 ? "Steering" : `Steering · trim ${label}`;
  }

  function saveTrim() {
    localStorage.setItem(TRIM_KEY, String(steerTrim));
    setTrimVisual();
  }

  function adjustTrim(delta: number) {
    const next = clamp(steerTrim + delta);
    if (Math.abs(next - steerTrim) < 1e-6) return;
    steerTrim = next;
    saveTrim();
  }

  function bindTrimButton(btn: HTMLButtonElement, delta: number) {
    let timer = 0;
    const stop = () => {
      if (timer) {
        window.clearInterval(timer);
        timer = 0;
      }
    };
    const tick = () => adjustTrim(delta);
    btn.addEventListener("pointerdown", (ev) => {
      ev.preventDefault();
      tick();
      stop();
      timer = window.setInterval(tick, 120);
    });
    btn.addEventListener("pointerup", stop);
    btn.addEventListener("pointercancel", stop);
    btn.addEventListener("pointerleave", stop);
  }

  bindTrimButton(steerTrimL, -TRIM_STEP);
  bindTrimButton(steerTrimR, TRIM_STEP);
  steerPad.addEventListener("dblclick", () => {
    if (Math.abs(steerTrim) < 0.005) return;
    steerTrim = 0;
    saveTrim();
  });
  setTrimVisual();

  function setSteerVisual(v: number) {
    const pct = ((clamp(v) + 1) / 2) * 100;
    steerThumb.style.left = `${pct}%`;
    steerPad.setAttribute("aria-valuenow", clamp(v).toFixed(2));
  }

  function setThrottleVisual(v: number) {
    const pct = ((1 - clamp(v)) / 2) * 100;
    throttleThumb.style.top = `${pct}%`;
  }

  function setGpsFixKind(kind: "live" | "stale" | "none") {
    tapeEl.classList.toggle("gps-live", kind === "live");
    tapeEl.classList.toggle("gps-stale", kind === "stale");
  }

  function setHeadingTape(h: number | null) {
    const known = h != null && !Number.isNaN(h);
    tapeEl.hidden = false;
    tapeEl.classList.toggle("waiting", !known);
    tapeEl.title = known ? `Heading ${normDeg(h!).toFixed(0)}°` : "Waiting for GPS heading";
    if (!known) return;
    const width = tapeEl.clientWidth || 0;
    const x = -(360 + normDeg(h!)) * PX_PER_DEG + width / 2;
    trackEl.style.transform = `translateX(${x}px)`;
    placeWpPip();
  }

  function signedDeltaDeg(from: number, to: number): number {
    let d = normDeg(to) - normDeg(from);
    if (d > 180) d -= 360;
    if (d < -180) d += 360;
    return d;
  }

  function placeWpPip() {
    const meta = wpPipMeta;
    if (!meta || heading == null || Number.isNaN(heading)) {
      wpPipSlot.hidden = true;
      return;
    }
    const width = tapeEl.clientWidth || 0;
    if (width < 8) {
      wpPipSlot.hidden = true;
      return;
    }
    const halfDeg = width / (2 * PX_PER_DEG);
    const rel = signedDeltaDeg(heading, meta.bearing);
    const margin = 10;
    let x = width / 2 + rel * PX_PER_DEG;
    wpPipSlot.classList.remove("edge-left", "edge-right");
    if (rel < -halfDeg + 4) {
      x = margin;
      wpPipSlot.classList.add("edge-left");
    } else if (rel > halfDeg - 4) {
      x = width - margin;
      wpPipSlot.classList.add("edge-right");
    }
    wpPipSlot.hidden = false;
    wpPipSlot.style.left = `${x}px`;
    wpPipSlot.style.setProperty("--pip-color", meta.color);
    wpPipName.textContent = meta.label;
    wpPipName.style.color = meta.color;
    wpPipDist.textContent = meta.dist ?? "";
  }

  function setNextBearingPip(
    bearing: number | null,
    meta?: { label: string; dist: string | null; color: string } | null
  ) {
    if (bearing == null || Number.isNaN(bearing) || !meta) {
      wpPipMeta = null;
      wpPipSlot.hidden = true;
      return;
    }
    wpPipMeta = { ...meta, bearing };
    placeWpPip();
  }

  function setSpeedHud(data: GpsFix, live: boolean) {
    let kmh = data.speed_kmh != null ? Number(data.speed_kmh) : null;
    const now = performance.now();
    if (live && data.lat != null && data.lon != null) {
      const pt: [number, number] = [Number(data.lat), Number(data.lon)];
      if (lastSpeedPos && now - lastSpeedT > 200) {
        const dt = (now - lastSpeedT) / 1000;
        const derived = (haversineM(lastSpeedPos, pt) / dt) * 3.6;
        if (kmh == null || !Number.isFinite(kmh) || (kmh < 0.3 && derived > 0.5)) {
          kmh = derived;
        }
      }
      lastSpeedPos = pt;
      lastSpeedT = now;
    }
    if (!live || kmh == null || !Number.isFinite(kmh)) {
      speedHud.hidden = true;
      return;
    }
    speedHud.hidden = false;
    speedValue.textContent = fmtKmh(kmh);
    speedScaleValue.textContent = fmtKmh(kmh * SCALE_112);
  }

  function updateHeading(data: GpsFix, pt: [number, number], live: boolean) {
    const course = data.course_deg;
    const gpsSpeed = data.speed_kmh != null ? Number(data.speed_kmh) : null;
    const movingByGps = gpsSpeed != null && Number.isFinite(gpsSpeed) && gpsSpeed >= HEADING_MIN_KMH;
    const moved = live && lastLive != null && haversineM(lastLive, pt) >= HEADING_MIN_M;

    if (moved) {
      heading = normDeg(bearingDeg(lastLive!, pt));
    } else if (live && movingByGps && course != null && Number.isFinite(Number(course))) {
      heading = normDeg(Number(course));
    }
    // When stopped: keep the last movement-derived heading. Don't apply stale VTG course.
  }

  function closeNameModal() {
    nameModal.hidden = true;
    nameModalErr.hidden = true;
  }

  function refreshRaceHud() {
    const active = race.phase !== "idle";
    raceHud.hidden = !active;
    if (!active) {
      setNextBearingPip(null);
      return;
    }
    raceTimer.textContent = formatRaceTime(race);
    raceStatus.textContent = raceStatusLabel(race);
    raceHud.classList.toggle("racing", race.phase === "racing");
    raceHud.classList.toggle("finished", race.phase === "finished");

    const wp = nextWaypoint(race);
    if (wp && lastPos && (race.phase === "armed" || race.phase === "racing")) {
      const dist = distanceToNextM(race, lastPos);
      const brg = bearingToNextDeg(race, lastPos);
      setNextBearingPip(brg, {
        label: wp.label,
        dist: dist != null ? fmtDist(dist) : null,
        color: wpColor(race.nextIndex, race.waypoints.length),
      });
    } else {
      setNextBearingPip(null);
    }
  }

  function highlightNextWp() {
    wpMarkers.forEach((m, i) => {
      const isNext =
        (race.phase === "armed" || race.phase === "racing") && i === race.nextIndex;
      m.setStyle({
        radius: isNext ? 11 : 8,
        weight: isNext ? 3 : 2,
        fillOpacity: isNext ? 1 : 0.85,
      });
    });
  }

  async function submitRun(player: string) {
    if (!race.courseId || race.startedAtMs == null || race.finishedAtMs == null) {
      closeNameModal();
      return;
    }
    if (savingRun) return;
    savingRun = true;
    nameModalSave.disabled = true;
    nameModalSkip.disabled = true;
    nameModalErr.hidden = true;
    try {
      const time_s = (race.finishedAtMs - race.startedAtMs) / 1000;
      await api.submitRun(race.courseId, {
        player: player.trim(),
        time_s,
        splits: race.splits,
      });
      localStorage.setItem(PLAYER_KEY, player.trim());
      playerInput.value = player.trim();
      closeNameModal();
      hint.textContent = `Saved ${player.trim()} · ${fmtTime(time_s)}`;
      raceStatus.textContent = `Saved · ${fmtTime(time_s)}`;
    } catch (err) {
      nameModalErr.hidden = false;
      nameModalErr.textContent = String(err);
      hint.textContent = `Save failed: ${err}`;
    } finally {
      savingRun = false;
      nameModalSave.disabled = false;
      nameModalSkip.disabled = false;
    }
  }

  function promptOrSaveFinish() {
    if (race.finishedAtMs == null || race.startedAtMs == null) return;
    const time_s = (race.finishedAtMs - race.startedAtMs) / 1000;
    const name = playerInput.value.trim();
    if (name) {
      submitRun(name);
      return;
    }
    nameModalTime.textContent = fmtTime(time_s);
    nameModalInput.value = "";
    nameModalErr.hidden = true;
    nameModal.hidden = false;
    setTimeout(() => nameModalInput.focus(), 50);
  }

  function discardFinish() {
    closeNameModal();
    hint.textContent = "Finish discarded — tap Re-arm for another run";
  }

  nameModalSave.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const name = nameModalInput.value.trim();
    if (!name) {
      nameModalErr.hidden = false;
      nameModalErr.textContent = "Enter a name to save";
      return;
    }
    void submitRun(name);
  });
  nameModalSkip.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    discardFinish();
  });
  nameModal.addEventListener("click", (ev) => {
    if (ev.target === nameModal) discardFinish();
  });
  nameModal.querySelector(".drive-name-modal-card")!.addEventListener("click", (ev) => {
    ev.stopPropagation();
  });
  nameModalInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      nameModalSave.click();
    }
    if (ev.key === "Escape") discardFinish();
  });
  const onEscModal = (ev: KeyboardEvent) => {
    if (ev.key === "Escape" && !nameModal.hidden) discardFinish();
  };
  window.addEventListener("keydown", onEscModal);

  function onRaceEvent(event: string) {
    if (event === "started") {
      hint.textContent = "GO — timer running";
      setCourseOpen(false);
    } else if (event === "checkpoint") {
      const wp = nextWaypoint(race);
      hint.textContent = wp ? `Checkpoint · next ${wp.label}` : "Checkpoint";
    } else if (event === "finished") {
      hint.textContent = `Finished ${formatRaceTime(race)}`;
      promptOrSaveFinish();
    }
    highlightNextWp();
    refreshRaceHud();
  }

  function layoutVideo() {
    if (!videoEl) return;
    const W = videoHost.clientWidth;
    const H = videoHost.clientHeight;
    if (W < 2 || H < 2) return;
    let w = W;
    let h = W / videoAspect;
    if (h < H) {
      h = H;
      w = H * videoAspect;
    }
    // Align to bottom so overflow is cropped from the top of the screen
    videoEl.style.width = `${w}px`;
    videoEl.style.height = `${h}px`;
    videoEl.style.left = `${(W - w) / 2}px`;
    videoEl.style.top = `${H - h}px`;
  }

  function stopVideoStats() {
    if (statsTimer) {
      window.clearInterval(statsTimer);
      statsTimer = 0;
    }
    prevStats = null;
    videoStats.hidden = true;
  }

  function closePeer() {
    if (videoRetryTimer) {
      window.clearTimeout(videoRetryTimer);
      videoRetryTimer = 0;
    }
    stopVideoStats();
    if (pc) {
      try {
        pc.close();
      } catch {
        /* ignore */
      }
      pc = null;
    }
    if (videoEl) videoEl.srcObject = null;
  }

  function scheduleVideoRetry(gen: number) {
    if (!alive || gen !== videoGen || videoRetryTimer) return;
    const delay = Math.min(VIDEO_RETRY_MAX_MS, 500 * 2 ** Math.min(videoRetries, 4));
    videoRetries += 1;
    videoStats.hidden = false;
    videoStats.className = "drive-video-stats drive-video-stats-bad";
    videoStats.textContent = `video reconnecting… (${(delay / 1000).toFixed(1)}s)`;
    videoRetryTimer = window.setTimeout(() => {
      videoRetryTimer = 0;
      if (!alive || gen !== videoGen) return;
      void startWebrtc(gen);
    }, delay);
  }

  async function pollVideoStats() {
    if (!pc || pc.connectionState !== "connected") return;
    let report: RTCStatsReport;
    try {
      report = await pc.getStats();
    } catch {
      return;
    }
    const cur = { jbDelay: 0, jbCount: 0, frames: 0, lost: 0, rttMs: null as number | null };
    report.forEach((s: Record<string, unknown> & { type: string }) => {
      if (s.type === "inbound-rtp" && s.kind === "video") {
        cur.jbDelay = Number(s.jitterBufferDelay ?? 0);
        cur.jbCount = Number(s.jitterBufferEmittedCount ?? 0);
        cur.frames = Number(s.framesDecoded ?? 0);
        cur.lost = Number(s.packetsLost ?? 0);
      } else if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded") {
        const rtt = s.currentRoundTripTime;
        if (typeof rtt === "number") cur.rttMs = rtt * 1000;
      }
    });
    const { jbDelay, jbCount, frames, lost, rttMs } = cur;
    const now = performance.now();
    if (prevStats) {
      const dCount = jbCount - prevStats.jbCount;
      const bufMs = dCount > 0 ? ((jbDelay - prevStats.jbDelay) / dCount) * 1000 : null;
      const dt = Math.max(1, now - prevStats.t) / 1000;
      const fps = (frames - prevStats.frames) / dt;
      const parts = [
        `buf ${bufMs != null ? bufMs.toFixed(0) : "—"}ms`,
        `rtt ${rttMs != null ? rttMs.toFixed(0) : "—"}ms`,
        `${fps.toFixed(0)}fps`,
      ];
      if (lost > 0) parts.push(`lost ${lost}`);
      videoStats.textContent = parts.join(" · ");
      const bad = fps < 5 || (bufMs != null && bufMs > 250);
      const warn = !bad && ((bufMs != null && bufMs > 120) || (rttMs != null && rttMs > 250));
      videoStats.className =
        "drive-video-stats" + (bad ? " drive-video-stats-bad" : warn ? " drive-video-stats-warn" : "");
      videoStats.hidden = false;
    }
    prevStats = { jbDelay, jbCount, frames, t: now };
  }

  async function startWebrtc(gen: number) {
    if (!alive || gen !== videoGen || !videoEl) return;
    closePeer();
    const conn = new RTCPeerConnection({ iceServers: [], bundlePolicy: "max-bundle" });
    pc = conn;
    const transceiver = conn.addTransceiver("video", { direction: "recvonly" });
    tuneReceiverForLatency(transceiver.receiver);
    conn.ontrack = (ev) => {
      if (!videoEl || gen !== videoGen) return;
      tuneReceiverForLatency(ev.receiver);
      videoEl.srcObject = ev.streams[0] || new MediaStream([ev.track]);
      videoEl.play().catch(() => {
        /* autoplay muted should be allowed; retry on user gesture is not needed for driving */
      });
    };
    conn.onconnectionstatechange = () => {
      if (gen !== videoGen || pc !== conn) return;
      const st = conn.connectionState;
      if (st === "connected") {
        videoRetries = 0;
        prevStats = null;
        if (!statsTimer) statsTimer = window.setInterval(() => void pollVideoStats(), VIDEO_STATS_MS);
      } else if (st === "failed" || st === "disconnected" || st === "closed") {
        stopVideoStats();
        scheduleVideoRetry(gen);
      }
    };
    try {
      const offer = await conn.createOffer();
      await conn.setLocalDescription(offer);
      await waitIceGathering(conn, ICE_GATHER_TIMEOUT_MS);
      if (gen !== videoGen || pc !== conn) return;
      const res = await fetch(whepUrl, {
        method: "POST",
        headers: { "Content-Type": "application/sdp" },
        body: conn.localDescription?.sdp ?? offer.sdp ?? "",
      });
      if (!res.ok) throw new Error(`WHEP ${res.status}`);
      const answer = await res.text();
      if (gen !== videoGen || pc !== conn) return;
      await conn.setRemoteDescription({ type: "answer", sdp: answer });
    } catch (err) {
      if (gen !== videoGen || pc !== conn) return;
      hint.textContent = `Video: ${err instanceof Error ? err.message : String(err)}`;
      scheduleVideoRetry(gen);
    }
  }

  function mountVideo(url: string) {
    whepUrl = url;
    const gen = ++videoGen;
    videoRetries = 0;
    closePeer();
    videoInner.innerHTML = "";
    videoEl = document.createElement("video");
    videoEl.autoplay = true;
    videoEl.muted = true;
    videoEl.playsInline = true;
    videoEl.controls = false;
    videoEl.disablePictureInPicture = true;
    videoEl.className = "drive-video-frame";
    videoEl.addEventListener("resize", () => {
      if (videoEl && videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
        videoAspect = videoEl.videoWidth / videoEl.videoHeight;
        layoutVideo();
      }
    });
    videoInner.appendChild(videoEl);
    layoutVideo();
    void startWebrtc(gen);
  }

  function aspectFromCfg(cfg: CamConfig): number {
    const id = cfg.active_profile || "low";
    const p = cfg.profiles?.[id];
    if (p?.width && p?.height) return p.width / p.height;
    return 4 / 3;
  }

  function send() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    seq += 1;
    ws.send(
      JSON.stringify({
        type: "control",
        steering,
        throttle,
        timestamp: Date.now() / 1000,
        seq,
      })
    );
  }

  function loop() {
    if (!alive) return;
    mergeControls();
    send();
    if (race.phase === "racing") refreshRaceHud();
    raf = window.setTimeout(loop, 1000 / 30);
  }

  function connectWs() {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    ws = new WebSocket(`${proto}://${location.host}/ws`);
    ws.addEventListener("open", () => {
      shell.setPill("ws", "Pi: live", "ok");
      hint.textContent = "Mirrored+flipV · steer above map";
    });
    ws.addEventListener("close", () => {
      shell.setPill("ws", "Pi: down", "bad");
      if (!alive) return;
      timers.push(window.setTimeout(connectWs, 1000));
    });
    ws.addEventListener("error", () => shell.setPill("ws", "Pi: err", "bad"));
  }

  function bindAxis(
    pad: HTMLElement,
    axis: "x" | "y",
    onChange: (v: number, active: boolean) => void,
    setVisual: (v: number) => void
  ) {
    let dragging = false;
    const read = (ev: PointerEvent) => {
      const rect = pad.getBoundingClientRect();
      let v = 0;
      if (axis === "x") {
        v = ((ev.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
      } else {
        v = -(((ev.clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1);
      }
      v = clamp(v);
      setVisual(v);
      onChange(applyDz(v), true);
    };
    const up = () => {
      dragging = false;
      onChange(0, false);
      setVisual(0);
    };
    pad.addEventListener("pointerdown", (ev) => {
      dragging = true;
      pad.setPointerCapture(ev.pointerId);
      read(ev);
    });
    pad.addEventListener("pointermove", (ev) => {
      if (dragging) read(ev);
    });
    pad.addEventListener("pointerup", up);
    pad.addEventListener("pointercancel", up);
  }

  bindAxis(
    steerPad,
    "x",
    (v, active) => {
      sliderSteer = v;
      sliderSteerActive = active;
    },
    setSteerVisual
  );
  bindAxis(
    throttlePad,
    "y",
    (v, active) => {
      sliderThrottle = v;
      sliderThrottleActive = active;
    },
    setThrottleVisual
  );
  setSteerVisual(0);
  setThrottleVisual(0);

  const onPadConnect = (e: GamepadEvent) => {
    padIndex = e.gamepad.index;
    shell.setPill("pad", "Pad: active", "ok");
    hint.textContent = `Pad: ${e.gamepad.id}`;
  };
  const onPadDisconnect = () => {
    padIndex = null;
    shell.setPill("pad", "Pad: press any button", "warn");
  };
  window.addEventListener("gamepadconnected", onPadConnect);
  window.addEventListener("gamepaddisconnected", onPadDisconnect);
  shell.setPill("pad", "Pad: press any button", "warn");

  function appendTrailPoint(pt: [number, number]) {
    const prev = trailPts[trailPts.length - 1];
    if (prev && haversineM(prev, pt) < TRACK_MIN_M) return;
    trailPts.push(pt);
    if (trailPts.length > TRACK_MAX) trailPts.splice(0, trailPts.length - TRACK_MAX);
    if (!map) return;
    if (!trail) {
      trail = L.polyline(trailPts, {
        color: "#5eb1ff",
        weight: 3,
        opacity: 0.9,
        lineJoin: "round",
        lineCap: "round",
      }).addTo(map);
    } else {
      trail.setLatLngs(trailPts);
    }
    saveTrack(trailPts);
  }

  function resetTrail() {
    trailPts.length = 0;
    trail?.setLatLngs([]);
    saveTrack([]);
  }

  function downloadTrail() {
    if (!trailPts.length) {
      mapFixLabel.textContent = "No path";
      return;
    }
    const payload = {
      saved_at: new Date().toISOString(),
      points: trailPts.map(([lat, lon]) => ({ lat, lon })),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    a.href = url;
    a.download = `jrover-path-${ts}.json`;
    a.click();
    URL.revokeObjectURL(url);
    mapFixLabel.textContent = `Saved ${trailPts.length} pts`;
  }

  function applyMapLayer() {
    if (!map || !mapOsm || !mapSat) return;
    if (mapSatellite) {
      if (map.hasLayer(mapOsm)) map.removeLayer(mapOsm);
      if (!map.hasLayer(mapSat)) mapSat.addTo(map);
      mapLayerBtn.textContent = "Map";
    } else {
      if (map.hasLayer(mapSat)) map.removeLayer(mapSat);
      if (!map.hasLayer(mapOsm)) mapOsm.addTo(map);
      mapLayerBtn.textContent = "Sat";
    }
    localStorage.setItem(MAP_LAYER_KEY, mapSatellite ? "sat" : "osm");
  }

  function setMapExpanded(on: boolean) {
    expanded = on;
    if (on) {
      el.appendChild(mapDock);
    } else {
      mapDockSlot.appendChild(mapDock);
    }
    mapDock.classList.toggle("drive-map-expanded", expanded);
    mapExpandBtn.textContent = expanded ? "Min" : "Expand";
    mapExpandBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
    refreshMapFixLabel();
    if (map) {
      map.scrollWheelZoom[expanded ? "enable" : "disable"]();
      const target = lastPos || trailPts[trailPts.length - 1] || DEFAULT_CENTER;
      if (expanded) map.setView(target, Math.max(map.getZoom(), 17));
      requestAnimationFrame(() => {
        map?.invalidateSize();
        requestAnimationFrame(() => map?.invalidateSize());
      });
    }
  }

  function makeRoverIcon(live: boolean) {
    return L.divIcon({
      className: "rover-marker-wrap",
      iconSize: [22, 22],
      iconAnchor: [11, 11],
      html: roverIconHtml(heading, live),
    });
  }

  function clearCourseOverlay() {
    courseLine?.remove();
    courseLine = null;
    wpMarkers.forEach((m) => m.remove());
    wpMarkers.length = 0;
    wpRadii.forEach((c) => c.remove());
    wpRadii.length = 0;
  }

  function drawCourse(waypoints: Waypoint[]) {
    if (!map) return;
    clearCourseOverlay();
    if (!waypoints.length) return;
    const latlngs = waypoints.map((w) => [w.lat, w.lon] as [number, number]);
    courseLine = L.polyline(latlngs, { color: "#5eb1ff", weight: 3, opacity: 0.85 }).addTo(map);
    waypoints.forEach((w, i) => {
      const color =
        i === 0 ? "#3ecf8e" : i === waypoints.length - 1 ? "#e45858" : "#5eb1ff";
      const m = L.circleMarker([w.lat, w.lon], {
        radius: 8,
        color,
        fillColor: color,
        fillOpacity: 0.85,
        weight: 2,
      }).addTo(map!);
      m.bindTooltip(`${i + 1}. ${w.label}`, { permanent: false });
      const ring = L.circle([w.lat, w.lon], {
        radius: w.radius_m,
        color,
        weight: 1,
        opacity: 0.35,
        fillOpacity: 0.06,
        interactive: false,
      }).addTo(map!);
      wpMarkers.push(m);
      wpRadii.push(ring);
    });
    highlightNextWp();
  }

  async function loadSelectedCourse() {
    const id = courseSel.value;
    if (!id) {
      clearCourseOverlay();
      race = emptyRace();
      refreshRaceHud();
      return;
    }
    try {
      const course = await api.course(id);
      drawCourse(course.waypoints);
      race = armCourse(course.id, course.waypoints);
      refreshRaceHud();
      highlightNextWp();
      hint.textContent = `Armed: ${course.name} — drive through Start`;
    } catch (err) {
      hint.textContent = `Course: ${err}`;
      race = emptyRace();
      refreshRaceHud();
    }
  }

  function updateMap(data: GpsFix) {
    const live = !!(data.fix && data.lat != null && data.lon != null);
    const hasPos = data.lat != null && data.lon != null;
    setGpsFixKind(live ? "live" : hasPos ? "stale" : "none");
    mapFixLive = live;
    mapFixHasPos = hasPos;
    refreshMapFixLabel();
    shell.setPill(
      "gps",
      live ? "GPS: fix" : hasPos ? "GPS: stale" : "GPS: …",
      live ? "ok" : "warn"
    );
    if (!map || !hasPos) {
      setSpeedHud(data, live);
      setHeadingTape(heading);
      refreshRaceHud();
      return;
    }
    const pt: [number, number] = [Number(data.lat), Number(data.lon)];
    lastPos = pt;
    if (live) updateHeading(data, pt, true);
    setSpeedHud(data, live);

    if (!marker) {
      marker = L.marker(pt, { icon: makeRoverIcon(live), interactive: false }).addTo(map);
      map.setView(pt, 16);
    } else {
      marker.setLatLng(pt);
      marker.setIcon(makeRoverIcon(live));
    }
    if (live) {
      appendTrailPoint(pt);
      lastLive = pt;

      const prevPhase = race.phase;
      const { state: next, event } = tickRace(race, pt);
      race = next;
      if (event) onRaceEvent(event);
      else refreshRaceHud();
      if (prevPhase !== race.phase && !event) highlightNextWp();
    } else {
      refreshRaceHud();
    }
    if (!expanded) map.setView(pt, map.getZoom(), { animate: false });
    setHeadingTape(heading);
  }

  function initMap() {
    const start = trailPts[trailPts.length - 1] || DEFAULT_CENTER;
    map = L.map(mapEl, {
      zoomControl: false,
      attributionControl: false,
      dragging: true,
      scrollWheelZoom: false,
    }).setView(start, 16);
    mapOsm = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
    });
    mapSat = L.tileLayer(
      "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      { maxZoom: 19 }
    );
    applyMapLayer();
    if (trailPts.length) {
      trail = L.polyline(trailPts, {
        color: "#5eb1ff",
        weight: 3,
        opacity: 0.9,
        lineJoin: "round",
        lineCap: "round",
      }).addTo(map);
    }
    setTimeout(() => map?.invalidateSize(), 80);
  }

  mapLayerBtn.addEventListener("click", () => {
    mapSatellite = !mapSatellite;
    applyMapLayer();
  });
  mapExpandBtn.addEventListener("click", () => setMapExpanded(!expanded));
  mapSavePathBtn.addEventListener("click", () => downloadTrail());
  mapResetPathBtn.addEventListener("click", () => {
    resetTrail();
    mapFixLabel.textContent = "Path cleared";
  });
  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && expanded) setMapExpanded(false);
  });

  async function loadCourses() {
    try {
      const { courses } = await api.courses();
      courseSel.innerHTML = `<option value="">— none —</option>`;
      courses.forEach((c: CourseSummary) => {
        const opt = document.createElement("option");
        opt.value = c.id;
        opt.textContent = `${c.name} (${c.waypoint_count} WP)`;
        courseSel.appendChild(opt);
      });
      const saved = localStorage.getItem("jrover.dakar.courseId");
      if (saved && courses.some((c) => c.id === saved)) courseSel.value = saved;
      await loadSelectedCourse();
    } catch (err) {
      hint.textContent = `Courses: ${err}`;
    }
  }

  courseSel.addEventListener("change", () => {
    localStorage.setItem("jrover.dakar.courseId", courseSel.value);
    loadSelectedCourse();
  });
  el.querySelector("#driveEditCourse")!.addEventListener("click", () => {
    const id = courseSel.value;
    navigate(id ? `/dakar/${id}` : "/dakar");
  });
  el.querySelector("#driveReArm")!.addEventListener("click", () => {
    if (race.courseId && race.waypoints.length >= 2) {
      race = armCourse(race.courseId, race.waypoints);
      closeNameModal();
      highlightNextWp();
      refreshRaceHud();
      hint.textContent = "Re-armed — drive through Start";
    } else {
      loadSelectedCourse();
    }
  });

  const onResize = () => {
    layoutVideo();
    setHeadingTape(heading);
    refreshRaceHud();
  };
  window.addEventListener("resize", onResize);

  shell.setVideoReloader(() => {
    // Profile / fps / exposure changed: go2rtc restarts rpicam, so renegotiate.
    api
      .config()
      .then((cfg) => {
        videoAspect = aspectFromCfg(cfg);
        mountVideo(whepFromCfg(cfg));
      })
      .catch(() => mountVideo(whepUrl));
  });

  api
    .config()
    .then((cfg) => {
      videoAspect = aspectFromCfg(cfg);
      mountVideo(whepFromCfg(cfg));
      hint.textContent = `Video ${cfg.active_profile || ""} @ ${cfg.fps_active ?? cfg.fps ?? "?"}fps`;
    })
    .catch((err) => {
      hint.textContent = String(err);
    });

  initMap();
  loadCourses();
  connectWs();
  loop();
  setHeadingTape(heading);

  // GNSS is also enabled on rover boot; nudge again when Drive opens.
  api.gpsEnable().catch(() => {
    /* ignore — pill/status still reflect /api/gps */
  });

  const poll = async () => {
    try {
      const [g, p] = await Promise.all([api.gps(), api.power()]);
      updateMap(g as GpsFix);
      const t = p.temp_c;
      shell.setPill(
        "power",
        t != null ? `${Number(t).toFixed(0)}°C` : "—°C",
        Number(t) >= 78 ? "warn" : undefined
      );
    } catch {
      /* ignore */
    }
  };
  poll();
  timers.push(window.setInterval(poll, GPS_POLL_MS));

  return {
    destroy() {
      alive = false;
      window.clearTimeout(raf);
      timers.forEach((t) => window.clearInterval(t));
      window.removeEventListener("gamepadconnected", onPadConnect);
      window.removeEventListener("gamepaddisconnected", onPadDisconnect);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("keydown", onEscModal);
      shell.setVideoReloader(null);
      videoGen += 1;
      closePeer();
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
      map?.remove();
      el.remove();
    },
  };
}
