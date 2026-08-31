import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { api, fmtTime, type Waypoint } from "../api";
import type { Shell } from "../shell";
import { navigate } from "../router";

type Page = { destroy: () => void };

function defaultWaypoints(lat: number, lon: number): Waypoint[] {
  return [
    { lat, lon, radius_m: 8, label: "Start" },
    { lat: lat + 0.0003, lon: lon + 0.0003, radius_m: 8, label: "Finish" },
  ];
}

export function mountDakarPage(shell: Shell, courseId?: string): Page {
  const el = document.createElement("div");
  el.className = "mx-auto grid h-full max-w-6xl grid-rows-[auto_1fr] gap-3 p-3 pb-[max(1rem,env(safe-area-inset-bottom))]";
  el.innerHTML = `
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 class="text-xl font-semibold">Dakar courses</h1>
        <p class="text-sm text-mute">Pi-stored waypoints + leaderboard by player name.</p>
      </div>
      <div class="flex flex-wrap gap-2">
        <button type="button" class="btn" id="dakarRefresh">Refresh</button>
        <button type="button" class="btn btn-primary" id="dakarNew">New course</button>
      </div>
    </div>
    <div class="grid min-h-0 gap-3 lg:grid-cols-[16rem_1fr_16rem]">
      <section class="card min-h-0 overflow-auto">
        <h2 class="mb-2 text-sm font-semibold text-mute">Courses</h2>
        <ul id="courseList" class="space-y-1"></ul>
      </section>
      <section class="card flex min-h-0 flex-col gap-2">
        <div class="flex flex-wrap items-center gap-2">
          <input id="courseName" class="input max-w-xs" placeholder="Course name" />
          <button type="button" class="btn btn-primary" id="courseSave">Save</button>
          <button type="button" class="btn btn-danger" id="courseDelete">Delete</button>
          <button type="button" class="btn" id="courseUseDrive">Use in Drive</button>
          <button type="button" class="btn" id="mapLayerToggle" title="Toggle map / satellite">Map</button>
        </div>
        <p id="editorHint" class="text-xs text-mute">Tap map to add waypoint. Tap ✕ to remove. Need ≥2 points.</p>
        <div id="dakarMap" class="min-h-[16rem] flex-1 overflow-hidden rounded-lg border border-ink-700"></div>
        <ol id="wpList" class="max-h-28 space-y-1 overflow-auto text-xs text-mute"></ol>
      </section>
      <section class="card min-h-0 overflow-auto">
        <h2 class="mb-2 text-sm font-semibold text-mute">Leaderboard</h2>
        <ol id="boardList" class="space-y-2 text-sm"></ol>
        <div class="mt-4 space-y-2 border-t border-ink-700 pt-3">
          <h3 class="text-xs font-semibold uppercase tracking-wide text-mute">Submit test run</h3>
          <input id="playerName" class="input" placeholder="Player name" />
          <input id="runTime" class="input" type="number" step="0.1" min="0.1" placeholder="Time seconds" />
          <button type="button" class="btn w-full" id="submitRun">Save time</button>
        </div>
      </section>
    </div>
  `;
  shell.outlet.replaceChildren(el);

  let map: L.Map | null = null;
  let line: L.Polyline | null = null;
  const markers: L.CircleMarker[] = [];
  let waypoints: Waypoint[] = [];
  let activeId: string | undefined = courseId;
  let dirty = false;

  const courseList = el.querySelector("#courseList") as HTMLElement;
  const boardList = el.querySelector("#boardList") as HTMLElement;
  const wpList = el.querySelector("#wpList") as HTMLElement;
  const nameInput = el.querySelector("#courseName") as HTMLInputElement;
  const hint = el.querySelector("#editorHint") as HTMLElement;

  function syncWpList() {
    wpList.innerHTML = waypoints
      .map(
        (w, i) =>
          `<li class="flex items-center justify-between gap-2">
            <span>${i + 1}. ${w.label} · ${w.lat.toFixed(5)}, ${w.lon.toFixed(5)} · ${w.radius_m}m</span>
            <button type="button" data-i="${i}" class="btn px-2 py-0.5 text-[11px]">✕</button>
          </li>`
      )
      .join("");
    wpList.querySelectorAll("button[data-i]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const i = Number((btn as HTMLElement).dataset.i);
        if (waypoints.length <= 2) {
          hint.textContent = "Keep at least start + finish.";
          return;
        }
        waypoints.splice(i, 1);
        dirty = true;
        redrawMap();
      });
    });
  }

  function redrawMap() {
    if (!map) return;
    markers.forEach((m) => m.remove());
    markers.length = 0;
    line?.remove();
    const latlngs = waypoints.map((w) => [w.lat, w.lon] as [number, number]);
    line = L.polyline(latlngs, { color: "#5eb1ff", weight: 3 }).addTo(map);
    waypoints.forEach((w, i) => {
      const color = i === 0 ? "#3ecf8e" : i === waypoints.length - 1 ? "#e45858" : "#5eb1ff";
      const m = L.circleMarker([w.lat, w.lon], {
        radius: 8,
        color,
        fillColor: color,
        fillOpacity: 0.85,
        weight: 2,
      }).addTo(map!);
      m.bindTooltip(`${i + 1}. ${w.label}`, { permanent: false });
      // Drag via click-to-move is harder with circleMarker; keep add/remove for v1.
      markers.push(m);
    });
    syncWpList();
    if (latlngs.length) map.fitBounds(L.latLngBounds(latlngs).pad(0.35));
  }

  async function loadBoard(id: string) {
    boardList.innerHTML = `<li class="text-mute">Loading…</li>`;
    try {
      const board = await api.leaderboard(id);
      if (!board.entries.length) {
        boardList.innerHTML = `<li class="text-mute">No runs yet.</li>`;
        return;
      }
      boardList.innerHTML = board.entries
        .map(
          (e, i) =>
            `<li class="flex justify-between gap-2 border-b border-ink-800 pb-1">
              <span>${i + 1}. ${e.player}</span>
              <span class="font-mono text-accent">${fmtTime(e.time_s)}</span>
            </li>`
        )
        .join("");
    } catch (err) {
      boardList.innerHTML = `<li class="text-danger">${err}</li>`;
    }
  }

  async function loadList() {
    const { courses } = await api.courses();
    courseList.innerHTML = "";
    if (!courses.length) {
      courseList.innerHTML = `<li class="text-sm text-mute">No courses yet.</li>`;
    }
    courses.forEach((c) => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className =
        "btn w-full justify-start text-left" + (c.id === activeId ? " btn-primary" : "");
      btn.textContent = `${c.name} · ${c.waypoint_count} WP`;
      btn.addEventListener("click", () => {
        navigate(`/dakar/${c.id}`);
      });
      li.appendChild(btn);
      courseList.appendChild(li);
    });
  }

  async function loadCourse(id: string) {
    const course = await api.course(id);
    activeId = course.id;
    nameInput.value = course.name;
    waypoints = course.waypoints.map((w) => ({ ...w }));
    dirty = false;
    redrawMap();
    await loadBoard(id);
    await loadList();
    hint.textContent = `Editing ${course.name}`;
  }

  async function bootstrapEditor() {
    const mapEl = el.querySelector("#dakarMap") as HTMLElement;
    map = L.map(mapEl, { zoomControl: true });
    const osm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: "&copy; OpenStreetMap",
      maxZoom: 19,
    });
    const sat = L.tileLayer(
      "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      { attribution: "Tiles &copy; Esri", maxZoom: 19 }
    );
    let satellite = true;
    sat.addTo(map);
    const layerBtn = el.querySelector("#mapLayerToggle") as HTMLButtonElement;
    layerBtn.addEventListener("click", () => {
      if (!map) return;
      satellite = !satellite;
      if (satellite) {
        map.removeLayer(osm);
        sat.addTo(map);
        layerBtn.textContent = "Map";
      } else {
        map.removeLayer(sat);
        osm.addTo(map);
        layerBtn.textContent = "Sat";
      }
    });
    let lat = -26.2;
    let lon = 28.0;
    try {
      const g = await api.gps();
      if (g.lat != null && g.lon != null) {
        lat = Number(g.lat);
        lon = Number(g.lon);
      }
    } catch {
      /* default */
    }
    map.setView([lat, lon], 17);
    map.on("click", (ev: L.LeafletMouseEvent) => {
      const n = waypoints.length + 1;
      waypoints.push({
        lat: ev.latlng.lat,
        lon: ev.latlng.lng,
        radius_m: 8,
        label: n === 1 ? "Start" : `CP${n - 1}`,
      });
      if (waypoints.length >= 2) waypoints[waypoints.length - 1].label = "Finish";
      if (waypoints.length > 2) {
        for (let i = 1; i < waypoints.length - 1; i++) {
          if (waypoints[i].label === "Finish") waypoints[i].label = `CP${i}`;
        }
      }
      dirty = true;
      redrawMap();
    });
    setTimeout(() => map?.invalidateSize(), 50);

    if (courseId) {
      await loadCourse(courseId);
    } else {
      waypoints = defaultWaypoints(lat, lon);
      nameInput.value = "New course";
      redrawMap();
      boardList.innerHTML = `<li class="text-mute">Save a course to track times.</li>`;
    }
    await loadList();
  }

  el.querySelector("#dakarRefresh")!.addEventListener("click", () => {
    loadList().catch((e) => (hint.textContent = String(e)));
    if (activeId) loadBoard(activeId).catch(() => undefined);
  });
  el.querySelector("#dakarNew")!.addEventListener("click", () => navigate("/dakar"));
  el.querySelector("#courseSave")!.addEventListener("click", async () => {
    const body = { name: nameInput.value.trim(), waypoints };
    try {
      const saved = activeId
        ? await api.updateCourse(activeId, body)
        : await api.createCourse(body);
      activeId = saved.id;
      dirty = false;
      hint.textContent = `Saved ${saved.name}`;
      navigate(`/dakar/${saved.id}`);
      await loadList();
      await loadBoard(saved.id);
    } catch (err) {
      hint.textContent = String(err);
    }
  });
  el.querySelector("#courseDelete")!.addEventListener("click", async () => {
    if (!activeId) return;
    if (!confirm("Delete this course?")) return;
    await api.deleteCourse(activeId);
    activeId = undefined;
    navigate("/dakar");
  });
  el.querySelector("#courseUseDrive")!.addEventListener("click", () => {
    if (activeId) localStorage.setItem("jrover.dakar.courseId", activeId);
    if (dirty && !confirm("Unsaved edits — open Drive anyway?")) return;
    navigate("/drive");
  });
  el.querySelector("#submitRun")!.addEventListener("click", async () => {
    if (!activeId) {
      hint.textContent = "Save/select a course first.";
      return;
    }
    const player = (el.querySelector("#playerName") as HTMLInputElement).value.trim();
    const time_s = Number((el.querySelector("#runTime") as HTMLInputElement).value);
    try {
      const res = await api.submitRun(activeId, { player, time_s });
      hint.textContent = `Saved run for ${res.run.player}`;
      await loadBoard(activeId);
    } catch (err) {
      hint.textContent = String(err);
    }
  });

  bootstrapEditor().catch((err) => {
    hint.textContent = String(err);
  });

  return {
    destroy() {
      map?.remove();
      el.remove();
    },
  };
}
