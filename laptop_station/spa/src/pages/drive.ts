import { api, type CourseSummary } from "../api";
import type { Shell } from "../shell";
import { navigate } from "../router";

const DEADZONE = 0.04;

type Page = { destroy: () => void };

function clamp(v: number): number {
  return Math.max(-1, Math.min(1, v));
}

function applyDz(v: number): number {
  return Math.abs(v) < DEADZONE ? 0 : v;
}

export function mountDrivePage(shell: Shell): Page {
  const el = document.createElement("div");
  el.className = "relative h-full min-h-0 overflow-hidden bg-black";
  el.innerHTML = `
    <div id="driveVideo" class="absolute inset-0 bg-black"></div>
    <div class="pointer-events-none absolute inset-0 z-10">
      <div class="pointer-events-auto absolute left-3 top-3 max-w-[min(100%,18rem)] space-y-2 rounded-xl border border-ink-700/80 bg-ink-950/75 p-2 backdrop-blur">
        <label class="block text-[11px] font-semibold uppercase tracking-wide text-mute">Dakar course</label>
        <select id="driveCourse" class="input text-sm"></select>
        <div class="flex gap-2">
          <button type="button" class="btn flex-1" id="driveEditCourse">Edit / new</button>
          <button type="button" class="btn flex-1" id="driveClassic">Classic drive</button>
        </div>
        <p id="driveHint" class="text-xs text-mute">Connecting…</p>
      </div>
      <div class="pointer-events-auto absolute bottom-[max(0.75rem,env(safe-area-inset-bottom))] left-3 right-[4.5rem]">
        <div id="steerPad" class="h-10 touch-none rounded-full border border-ink-700 bg-ink-950/70 backdrop-blur">
          <div id="steerThumb" class="h-full w-3 translate-x-[calc(50%-0.375rem)] rounded-full bg-steer"></div>
        </div>
      </div>
      <div class="pointer-events-auto absolute bottom-[max(0.75rem,env(safe-area-inset-bottom))] right-3 top-1/2 w-5 -translate-y-1/2">
        <div id="throttlePad" class="relative h-[min(38vh,4.75in)] min-h-[1in] w-full touch-none rounded-full border border-ink-700 bg-ink-950/70 backdrop-blur">
          <div id="throttleThumb" class="absolute left-0 right-0 top-1/2 h-3 -translate-y-1/2 rounded-full bg-throttle"></div>
        </div>
      </div>
    </div>
  `;
  shell.outlet.replaceChildren(el);

  const video = el.querySelector("#driveVideo") as HTMLElement;
  const hint = el.querySelector("#driveHint") as HTMLElement;
  const courseSel = el.querySelector("#driveCourse") as HTMLSelectElement;
  const steerPad = el.querySelector("#steerPad") as HTMLElement;
  const steerThumb = el.querySelector("#steerThumb") as HTMLElement;
  const throttlePad = el.querySelector("#throttlePad") as HTMLElement;
  const throttleThumb = el.querySelector("#throttleThumb") as HTMLElement;

  let ws: WebSocket | null = null;
  let seq = 0;
  let steering = 0;
  let throttle = 0;
  let raf = 0;
  let alive = true;
  const timers: number[] = [];

  function mountVideo(url: string) {
    video.innerHTML = "";
    const iframe = document.createElement("iframe");
    iframe.src = url;
    iframe.allow = "autoplay; fullscreen";
    iframe.className = "h-full w-full border-0";
    video.appendChild(iframe);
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
    send();
    raf = window.setTimeout(loop, 1000 / 30);
  }

  function connectWs() {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    ws = new WebSocket(`${proto}://${location.host}/ws`);
    ws.addEventListener("open", () => {
      shell.setPill("ws", "Pi: live", "ok");
      hint.textContent = "LX / sliders · course optional for Dakar";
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
    thumb: HTMLElement,
    axis: "x" | "y",
    onChange: (v: number) => void
  ) {
    let dragging = false;
    const read = (ev: PointerEvent) => {
      const rect = pad.getBoundingClientRect();
      let v = 0;
      if (axis === "x") {
        v = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
        thumb.style.transform = `translateX(calc(${((clamp(v) + 1) / 2) * 100}% - 0.375rem))`;
      } else {
        v = -(((ev.clientY - rect.top) / rect.height) * 2 - 1);
        thumb.style.top = `${((1 - clamp(v)) / 2) * 100}%`;
      }
      onChange(applyDz(clamp(v)));
    };
    const up = () => {
      dragging = false;
      onChange(0);
      if (axis === "x") thumb.style.transform = "translateX(calc(50% - 0.375rem))";
      else thumb.style.top = "50%";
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

  bindAxis(steerPad, steerThumb, "x", (v) => {
    steering = v;
  });
  bindAxis(throttlePad, throttleThumb, "y", (v) => {
    throttle = v;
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
    } catch (err) {
      hint.textContent = `Courses: ${err}`;
    }
  }

  courseSel.addEventListener("change", () => {
    localStorage.setItem("jrover.dakar.courseId", courseSel.value);
  });
  el.querySelector("#driveEditCourse")!.addEventListener("click", () => {
    const id = courseSel.value;
    navigate(id ? `/dakar/${id}` : "/dakar");
  });
  el.querySelector("#driveClassic")!.addEventListener("click", () => {
    location.href = "/";
  });

  api
    .config()
    .then((cfg) => {
      const url = String(cfg.webrtc_url || "/go2rtc/stream.html?src=cam&mode=webrtc");
      mountVideo(url);
      hint.textContent = `Video ${cfg.active_profile || ""} @ ${cfg.fps_active ?? cfg.fps ?? "?"}fps`;
    })
    .catch((err) => {
      hint.textContent = String(err);
    });

  loadCourses();
  connectWs();
  loop();
  timers.push(
    window.setInterval(() => {
      api.power().then((p) => {
        const t = p.temp_c;
        shell.setPill(
          "power",
          t != null ? `${Number(t).toFixed(0)}°C` : "—°C",
          Number(t) >= 78 ? "warn" : undefined
        );
      }).catch(() => undefined);
      api.gps().then((g) => {
        const fix = !!(g.fix && g.lat != null);
        shell.setPill("gps", fix ? "GPS: fix" : "GPS: …", fix ? "ok" : "warn");
      }).catch(() => undefined);
    }, 5000)
  );

  return {
    destroy() {
      alive = false;
      window.clearTimeout(raf);
      timers.forEach((t) => window.clearInterval(t));
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
      el.remove();
    },
  };
}
