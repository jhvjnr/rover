import { api, type CamConfig } from "./api";
import { currentRoute, navigate, onRoute, routeHref, type Route } from "./router";

const NAV: { route: Route; label: string }[] = [
  { route: { name: "drive" }, label: "Drive" },
  { route: { name: "dakar" }, label: "Dakar" },
  { route: { name: "gps" }, label: "GPS" },
  { route: { name: "account" }, label: "Airtime" },
  { route: { name: "diag" }, label: "Diag" },
];

const TOP_KEY = "jrover.spa.topCollapsed";

export type Shell = {
  root: HTMLElement;
  outlet: HTMLElement;
  setPill: (id: string, text: string, kind?: "ok" | "warn" | "bad") => void;
  setTopCollapsed: (collapsed: boolean) => void;
  setVideoReloader: (fn: ((url: string) => void) | null) => void;
  destroy: () => void;
};

function readBool(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw == null) return fallback;
    return raw === "1" || raw === "true";
  } catch {
    return fallback;
  }
}

function writeBool(key: string, value: boolean) {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    /* ignore */
  }
}

export function mountShell(parent: HTMLElement): Shell {
  parent.innerHTML = `
    <div class="spa-shell flex h-full min-h-0 flex-col">
      <header id="spaTop" class="spa-top flex flex-wrap items-center justify-between gap-3 border-b border-ink-700 bg-gradient-to-b from-ink-900 to-ink-950 px-3 py-2.5 pt-[max(0.65rem,env(safe-area-inset-top))]">
        <div class="flex items-center gap-3">
          <div class="text-lg font-semibold tracking-wide text-mist">JRover</div>
          <nav class="flex flex-wrap gap-1" id="spaNav"></nav>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <div class="cam-tools" id="camTools">
            <button type="button" class="btn cam-tools-summary" id="camToolsToggle" aria-expanded="false">Cam</button>
            <div class="cam-tools-body">
              <div id="resGroup" class="cam-group" title="Native camera modes"></div>
              <div id="fpsGroup" class="cam-group" title="Preferred frame rate"></div>
              <div id="exposureGroup" class="cam-group" title="Exposure mode"></div>
              <div class="cam-ev" title="EV bias">
                <span class="text-[10px] font-semibold uppercase tracking-wide text-mute">EV</span>
                <input type="range" id="evSlider" min="-2" max="2" step="0.25" value="0" />
                <span id="evLabel" class="text-xs text-mute">0.00</span>
                <button type="button" class="btn px-2 py-0.5 text-xs" id="evReset" title="Reset EV">0</button>
              </div>
              <button type="button" class="btn text-xs" id="thermalShedToggle" aria-pressed="false">Auto cool off</button>
            </div>
          </div>
          <span id="pillWs" class="pill pill-warn">Pi: …</span>
          <span id="pillPad" class="pill pill-warn">Pad: …</span>
          <span id="pillGps" class="pill pill-warn">GPS: …</span>
          <span id="pillPower" class="pill">—°C</span>
          <button type="button" class="btn" id="topHide" title="Hide top bar">Hide bar</button>
          <a class="btn" href="/" title="Classic multi-page UI">Classic</a>
        </div>
      </header>
      <button type="button" class="chrome-fab" id="topShow" hidden title="Show top bar">Show bar</button>
      <main id="spaOutlet" class="min-h-0 flex-1 overflow-hidden"></main>
    </div>
  `;

  const shellRoot = parent.querySelector(".spa-shell") as HTMLElement;
  const topBar = parent.querySelector("#spaTop") as HTMLElement;
  const nav = parent.querySelector("#spaNav") as HTMLElement;
  const outlet = parent.querySelector("#spaOutlet") as HTMLElement;
  const topHide = parent.querySelector("#topHide") as HTMLButtonElement;
  const topShow = parent.querySelector("#topShow") as HTMLButtonElement;
  const camTools = parent.querySelector("#camTools") as HTMLElement;
  const camToggle = parent.querySelector("#camToolsToggle") as HTMLButtonElement;
  const resGroup = parent.querySelector("#resGroup") as HTMLElement;
  const fpsGroup = parent.querySelector("#fpsGroup") as HTMLElement;
  const exposureGroup = parent.querySelector("#exposureGroup") as HTMLElement;
  const evSlider = parent.querySelector("#evSlider") as HTMLInputElement;
  const evLabel = parent.querySelector("#evLabel") as HTMLElement;
  const thermalBtn = parent.querySelector("#thermalShedToggle") as HTMLButtonElement;

  const pills = {
    ws: parent.querySelector("#pillWs") as HTMLElement,
    pad: parent.querySelector("#pillPad") as HTMLElement,
    gps: parent.querySelector("#pillGps") as HTMLElement,
    power: parent.querySelector("#pillPower") as HTMLElement,
  };

  let videoReloader: ((url: string) => void) | null = null;
  let busy = false;
  let evTimer = 0;
  let activeProfile = "low";
  let activeFps = 15;
  let activeExposure = "auto";
  let thermalOn = false;

  function setPill(id: string, text: string, kind?: "ok" | "warn" | "bad") {
    const el = pills[id as keyof typeof pills];
    if (!el) return;
    el.textContent = text;
    el.className = "pill" + (kind ? ` pill-${kind}` : "");
  }

  function setTopCollapsed(collapsed: boolean) {
    shellRoot.classList.toggle("top-collapsed", collapsed);
    topBar.hidden = collapsed;
    topShow.hidden = !collapsed;
    writeBool(TOP_KEY, collapsed);
  }

  function renderNav(active: Route) {
    nav.innerHTML = "";
    for (const item of NAV) {
      const a = document.createElement("a");
      a.href = routeHref(item.route);
      a.className =
        "nav-link" + (item.route.name === active.name ? " nav-link-active" : "");
      a.textContent = item.label;
      a.addEventListener("click", (e) => {
        e.preventDefault();
        navigate(routeHref(item.route).slice(1));
      });
      nav.appendChild(a);
    }
  }

  function applyCamCfg(cfg: CamConfig) {
    if (cfg.active_profile) activeProfile = cfg.active_profile;
    if (cfg.fps != null) activeFps = Number(cfg.fps);
    if (cfg.exposure_mode) activeExposure = cfg.exposure_mode;
    if (cfg.thermal_shed_enabled != null) thermalOn = !!cfg.thermal_shed_enabled;
    if (cfg.webrtc_url && videoReloader) videoReloader(String(cfg.webrtc_url));
  }

  function renderCam(cfg: CamConfig) {
    const profiles = cfg.profiles || {};
    resGroup.innerHTML = "";
    Object.entries(profiles).forEach(([id, meta]) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn cam-btn text-xs" + (id === (cfg.active_profile || activeProfile) ? " cam-btn-active" : "");
      btn.textContent = meta.label || id;
      btn.title = meta.note || meta.label || id;
      btn.disabled = busy;
      btn.addEventListener("click", async () => {
        if (busy || id === activeProfile) return;
        busy = true;
        try {
          const next = await api.setProfile(id);
          renderCam(next);
          applyCamCfg(next);
        } catch (err) {
          console.warn(err);
        } finally {
          busy = false;
          renderCam(await api.config().catch(() => cfg));
        }
      });
      resGroup.appendChild(btn);
    });

    const options = cfg.fps_options || [15, 30, 60];
    const max =
      cfg.profiles?.[cfg.active_profile || activeProfile]?.max_fps ?? 60;
    const selected = cfg.fps ?? activeFps;
    const active = cfg.fps_active ?? selected;
    fpsGroup.innerHTML = "";
    options.forEach((fps) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn cam-btn text-xs" + (fps === selected ? " cam-btn-active" : "");
      btn.textContent = String(fps);
      btn.title =
        fps > max
          ? `${fps} fps preferred — this mode maxes at ${max} (active ${active})`
          : `${fps} fps`;
      btn.disabled = busy;
      btn.addEventListener("click", async () => {
        if (busy || fps === activeFps) return;
        busy = true;
        try {
          const next = await api.setFps(fps);
          renderCam(next);
          applyCamCfg(next);
        } catch (err) {
          console.warn(err);
        } finally {
          busy = false;
        }
      });
      fpsGroup.appendChild(btn);
    });

    const modes = cfg.exposure_modes || {
      auto: { label: "AE auto" },
      capped: { label: "AE capped" },
    };
    exposureGroup.innerHTML = "";
    Object.entries(modes).forEach(([id, meta]) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className =
        "btn cam-btn text-xs" +
        (id === (cfg.exposure_mode || activeExposure) ? " cam-btn-active" : "");
      btn.textContent = meta.label || id;
      btn.title = meta.note || meta.label || id;
      btn.disabled = busy;
      btn.addEventListener("click", async () => {
        if (busy || id === activeExposure) return;
        busy = true;
        try {
          const next = await api.setExposure({ mode: id });
          renderCam(next);
          applyCamCfg(next);
        } catch (err) {
          console.warn(err);
        } finally {
          busy = false;
        }
      });
      exposureGroup.appendChild(btn);
    });

    const ev = Number(cfg.exposure_ev ?? 0);
    evSlider.min = String(cfg.exposure_ev_min ?? -2);
    evSlider.max = String(cfg.exposure_ev_max ?? 2);
    evSlider.value = String(ev);
    evLabel.textContent = ev.toFixed(2);

    thermalOn = !!cfg.thermal_shed_enabled;
    thermalBtn.classList.toggle("cam-btn-active", thermalOn);
    thermalBtn.setAttribute("aria-pressed", thermalOn ? "true" : "false");
    thermalBtn.textContent = thermalOn ? "Auto cool" : "Auto cool off";
    thermalBtn.disabled = busy;

    if (cfg.active_profile) activeProfile = cfg.active_profile;
    if (cfg.fps != null) activeFps = Number(cfg.fps);
    if (cfg.exposure_mode) activeExposure = cfg.exposure_mode;
  }

  camToggle.addEventListener("click", () => {
    const open = !camTools.classList.contains("open");
    camTools.classList.toggle("open", open);
    camToggle.setAttribute("aria-expanded", open ? "true" : "false");
  });

  evSlider.addEventListener("input", () => {
    const ev = Number(evSlider.value);
    evLabel.textContent = ev.toFixed(2);
    window.clearTimeout(evTimer);
    evTimer = window.setTimeout(async () => {
      try {
        const next = await api.setExposure({ ev });
        renderCam(next);
        applyCamCfg(next);
      } catch (err) {
        console.warn(err);
      }
    }, 550);
  });

  parent.querySelector("#evReset")!.addEventListener("click", async () => {
    evSlider.value = "0";
    evLabel.textContent = "0.00";
    try {
      const next = await api.setExposure({ ev: 0 });
      renderCam(next);
      applyCamCfg(next);
    } catch (err) {
      console.warn(err);
    }
  });

  thermalBtn.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    try {
      const next = await api.setThermalShed(!thermalOn);
      renderCam(next);
      applyCamCfg(next);
    } catch (err) {
      console.warn(err);
    } finally {
      busy = false;
    }
  });

  topHide.addEventListener("click", () => setTopCollapsed(true));
  topShow.addEventListener("click", () => setTopCollapsed(false));
  setTopCollapsed(readBool(TOP_KEY, false));

  renderNav(currentRoute());
  const off = onRoute((route) => renderNav(route));

  if (!location.hash) navigate("/drive");

  api
    .config()
    .then((cfg) => renderCam(cfg))
    .catch(() => {
      /* drive page will surface errors */
    });

  return {
    root: parent,
    outlet,
    setPill,
    setTopCollapsed,
    setVideoReloader: (fn) => {
      videoReloader = fn;
    },
    destroy: () => {
      off();
      window.clearTimeout(evTimer);
      parent.innerHTML = "";
    },
  };
}
