const GPS_POLL_MS = 1000;
const LAYER_KEY = "roverMapLayer";
const TRACK_KEY = "roverGpsTrack.v1";
const DEFAULT_CENTER = [-34.057, 18.783];
const DEFAULT_ZOOM_MINI = 16;
const DEFAULT_ZOOM_FULL = 17;
const TRACK_MAX = 1800;
const TRACK_MIN_M = 1.2;
const HEADING_MIN_M = 1.5;
const HEADING_MIN_KMH = 0.6;
const PX_PER_DEG = 7;

const OSM_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';
const ESRI_ATTR = "Tiles &copy; Esri";

const CARDINALS = [
  [0, "N"],
  [22.5, "NNE"],
  [45, "NE"],
  [67.5, "ENE"],
  [90, "E"],
  [112.5, "ESE"],
  [135, "SE"],
  [157.5, "SSE"],
  [180, "S"],
  [202.5, "SSW"],
  [225, "SW"],
  [247.5, "WSW"],
  [270, "W"],
  [292.5, "WNW"],
  [315, "NW"],
  [337.5, "NNW"],
];

function haversineM(a, b) {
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

function bearingDeg(a, b) {
  const lat1 = (a[0] * Math.PI) / 180;
  const lat2 = (b[0] * Math.PI) / 180;
  const dLon = ((b[1] - a[1]) * Math.PI) / 180;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (Math.atan2(y, x) * 180) / Math.PI;
}

function normDeg(deg) {
  return ((deg % 360) + 360) % 360;
}

function loadTrack() {
  try {
    const raw = sessionStorage.getItem(TRACK_KEY);
    const data = raw ? JSON.parse(raw) : [];
    return Array.isArray(data) ? data.filter((p) => Array.isArray(p) && p.length >= 2) : [];
  } catch {
    return [];
  }
}

function saveTrack(points) {
  try {
    sessionStorage.setItem(TRACK_KEY, JSON.stringify(points.slice(-TRACK_MAX)));
  } catch {
    /* ignore quota */
  }
}

function roverIconHtml(heading, live) {
  const rot = heading == null ? 0 : heading;
  const fill = live ? "#3ecf8e" : "#f0b429";
  return `<div class="rover-icon" style="transform:rotate(${rot}deg)">
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 2.2 L20.5 21.2 L12 16.4 L3.5 21.2 Z" fill="${fill}" stroke="#0c0f12" stroke-width="1.4" stroke-linejoin="round"/>
    </svg>
  </div>`;
}

function buildHeadingTrack(trackEl) {
  const cycles = 3;
  trackEl.replaceChildren();
  trackEl.style.width = `${360 * PX_PER_DEG * cycles}px`;
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    for (let deg = 0; deg < 360; deg += 5) {
      const tick = document.createElement("span");
      tick.className = `heading-tick ${deg % 45 === 0 ? "major" : "minor"}`;
      tick.style.left = `${(cycle * 360 + deg) * PX_PER_DEG}px`;
      trackEl.append(tick);
    }
    for (const [deg, name] of CARDINALS) {
      const x = (cycle * 360 + deg) * PX_PER_DEG;
      if (deg % 45 !== 0) {
        const tick = document.createElement("span");
        tick.className = "heading-tick major";
        tick.style.left = `${x}px`;
        trackEl.append(tick);
      }
      const lab = document.createElement("span");
      lab.className = "heading-label";
      lab.textContent = name;
      lab.style.left = `${x}px`;
      trackEl.append(lab);
    }
  }
}

export function initGpsMap({ gpsStatus }) {
  const dock = document.getElementById("mapDock");
  const mapEl = document.getElementById("roverMap");
  const label = document.getElementById("gpsFixLabel");
  const layerBtn = document.getElementById("mapLayer");
  const expandBtn = document.getElementById("mapExpand");
  const coordsEl = document.getElementById("mapCoords");
  const tapeEl = document.getElementById("headingTape");
  const trackEl = document.getElementById("headingTrack");
  const speedHud = document.getElementById("speedHud");
  const speedValue = document.getElementById("speedValue");
  const speedScaleValue = document.getElementById("speedScaleValue");
  const SCALE = 12;
  if (!dock || !mapEl) return;

  function setPill(el, text, kind) {
    if (!el) return;
    el.textContent = text;
    el.classList.remove("ok", "warn", "bad");
    if (kind) el.classList.add(kind);
  }

  function applyFixText(data) {
    const hasFix = !!(data.fix && data.lat != null && data.lon != null);
    const vis = data.sats_in_view;
    const snr = data.max_snr;
    const sky = vis != null ? `${vis} vis${snr != null ? ` snr ${snr}` : ""}` : "";
    if (hasFix) {
      const sats = data.sats != null ? ` · ${data.sats} sat` : "";
      if (label) label.textContent = `${data.lat.toFixed(5)} ${data.lon.toFixed(5)}${sats}`;
      setPill(gpsStatus, `GPS: lock${data.sats != null ? ` ${data.sats}` : ""}`, "ok");
      return "live";
    }
    if (data.lat != null && data.lon != null) {
      const age = data.age_s != null ? ` · ${Math.round(data.age_s)}s ago` : "";
      if (label) label.textContent = `last fix${age}${sky ? ` · ${sky}` : ""}`;
      setPill(gpsStatus, "GPS: searching", "warn");
      return "stale";
    }
    if (label) label.textContent = sky ? `GPS searching · ${sky}` : "GPS searching";
    setPill(gpsStatus, vis != null ? `GPS: ${vis} vis` : "GPS: searching", "warn");
    return "none";
  }

  async function fetchGps() {
    if (document.visibilityState === "hidden") return null;
    try {
      const res = await fetch("/api/gps");
      return await res.json();
    } catch {
      if (label) label.textContent = "GPS offline";
      setPill(gpsStatus, "GPS: offline", "bad");
      return null;
    }
  }

  if (trackEl) buildHeadingTrack(trackEl);

  let lastSpeedPos = null;
  let lastSpeedT = 0;

  function fmtKmh(kmh) {
    return kmh < 10 ? kmh.toFixed(1) : kmh.toFixed(0);
  }

  function setSpeedHud(data, live) {
    if (!speedHud || !speedValue) return;
    let kmh = data.speed_kmh;
    const now = performance.now();
    if (live && data.lat != null && data.lon != null) {
      const pt = [data.lat, data.lon];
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
    if (speedScaleValue) speedScaleValue.textContent = fmtKmh(kmh * SCALE);
  }

  function setHeadingTape(heading) {
    if (!tapeEl || !trackEl) return;
    if (heading == null || Number.isNaN(heading)) {
      tapeEl.hidden = true;
      return;
    }
    tapeEl.hidden = false;
    const width = tapeEl.clientWidth || 0;
    const x = -(360 + normDeg(heading)) * PX_PER_DEG + width / 2;
    trackEl.style.transform = `translateX(${x}px)`;
  }

  function setExpandedCoords(data, live) {
    if (!coordsEl) return;
    if (!dock.classList.contains("expanded") || data.lat == null || data.lon == null) {
      coordsEl.hidden = true;
      return;
    }
    const bits = [
      `${data.lat.toFixed(7)}, ${data.lon.toFixed(7)}`,
    ];
    if (data.alt_m != null && Number.isFinite(data.alt_m)) bits.push(`alt ${data.alt_m.toFixed(1)} m`);
    if (data.sats != null) bits.push(`${data.sats} sat`);
    if (data.hdop != null && Number.isFinite(data.hdop)) bits.push(`hdop ${Number(data.hdop).toFixed(1)}`);
    if (!live && data.age_s != null) bits.push(`${Math.round(data.age_s)}s stale`);
    coordsEl.textContent = bits.join("  ·  ");
    coordsEl.hidden = false;
  }

  const L = window.L;
  if (!L) {
    if (label) label.textContent = "Map lib missing";
    const pollGpsOnly = async () => {
      const data = await fetchGps();
      if (!data) return;
      applyFixText(data);
      setSpeedHud(data, !!(data.fix && data.lat != null));
    };
    const loop = async () => {
      await pollGpsOnly();
      setTimeout(loop, GPS_POLL_MS);
    };
    loop();
    return;
  }

  let satellite = localStorage.getItem(LAYER_KEY) === "sat";
  let expanded = false;
  let marker = null;
  let lastFix = null;
  let lastLive = null;
  let heading = null;
  let userPanned = false;
  let lastData = null;
  const trailPts = loadTrack();

  const osm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: OSM_ATTR,
  });
  const esri = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    { maxZoom: 19, attribution: ESRI_ATTR }
  );

  const map = L.map(mapEl, {
    zoomControl: false,
    attributionControl: true,
    dragging: true,
    scrollWheelZoom: false,
  }).setView(trailPts[trailPts.length - 1] || DEFAULT_CENTER, DEFAULT_ZOOM_MINI);
  L.control.zoom({ position: "topleft" }).addTo(map);
  const NorthControl = L.Control.extend({
    options: { position: "topright" },
    onAdd() {
      const el = L.DomUtil.create("div", "map-north leaflet-control");
      el.title = "North";
      el.innerHTML = '<span class="map-north-arrow" aria-hidden="true"></span><span>N</span>';
      return el;
    },
  });
  new NorthControl().addTo(map);

  const trail = L.polyline(trailPts, {
    color: "#5eb1ff",
    weight: 3,
    opacity: 0.9,
    lineJoin: "round",
    lineCap: "round",
  }).addTo(map);

  map.on("dragstart", () => {
    if (expanded) userPanned = true;
  });

  function applyLayer() {
    if (satellite) {
      map.removeLayer(osm);
      if (!map.hasLayer(esri)) esri.addTo(map);
    } else {
      map.removeLayer(esri);
      if (!map.hasLayer(osm)) osm.addTo(map);
    }
    layerBtn?.classList.toggle("active", satellite);
    if (layerBtn) layerBtn.textContent = satellite ? "Map" : "Sat";
    localStorage.setItem(LAYER_KEY, satellite ? "sat" : "osm");
  }

  applyLayer();
  setTimeout(() => map.invalidateSize(), 250);

  function setExpanded(on) {
    expanded = on;
    userPanned = false;
    dock.classList.toggle("expanded", expanded);
    if (expandBtn) expandBtn.textContent = expanded ? "Close" : "Expand";
    map.scrollWheelZoom[expanded ? "enable" : "disable"]();
    requestAnimationFrame(() => {
      map.invalidateSize();
      const target = lastFix || DEFAULT_CENTER;
      if (expanded) map.setView(target, Math.max(map.getZoom(), DEFAULT_ZOOM_FULL));
      else map.setView(target, DEFAULT_ZOOM_MINI);
      if (lastData) setExpandedCoords(lastData, !!(lastData.fix && lastFix));
      if (trackEl && !tapeEl?.hidden) setHeadingTape(heading);
    });
  }

  layerBtn?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    satellite = !satellite;
    applyLayer();
  });
  expandBtn?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    setExpanded(!expanded);
  });
  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && expanded) setExpanded(false);
  });
  window.addEventListener("resize", () => {
    if (heading != null) setHeadingTape(heading);
  });

  function makeIcon(live) {
    return L.divIcon({
      className: "rover-marker-wrap",
      iconSize: [22, 22],
      iconAnchor: [11, 11],
      html: roverIconHtml(heading, live),
    });
  }

  function followIfNeeded(latlng) {
    if (expanded && userPanned) return;
    if (expanded) map.panTo(latlng, { animate: true });
    else map.setView(latlng, DEFAULT_ZOOM_MINI, { animate: true });
  }

  function appendTrail(lat, lon) {
    const pt = [lat, lon];
    const prev = trailPts[trailPts.length - 1];
    if (!prev || haversineM(prev, pt) >= TRACK_MIN_M) {
      trailPts.push(pt);
      if (trailPts.length > TRACK_MAX) trailPts.splice(0, trailPts.length - TRACK_MAX);
      trail.setLatLngs(trailPts);
      saveTrack(trailPts);
    }
  }

  function updateHeading(lat, lon, live, data) {
    const gpsCourse = data.course_deg;
    const speed = data.speed_kmh;
    const moving = speed != null && speed >= HEADING_MIN_KMH;
    if (live && gpsCourse != null && Number.isFinite(gpsCourse) && (speed == null || moving)) {
      heading = normDeg(gpsCourse);
    } else if (live && lastLive && haversineM(lastLive, [lat, lon]) >= HEADING_MIN_M) {
      heading = normDeg(bearingDeg(lastLive, [lat, lon]));
    }
  }

  function updateMarker(lat, lon, live, data) {
    lastFix = [lat, lon];
    updateHeading(lat, lon, live, data);
    if (live) {
      appendTrail(lat, lon);
      lastLive = lastFix;
    }

    if (!marker) {
      marker = L.marker(lastFix, {
        icon: makeIcon(live),
        zIndexOffset: 600,
        keyboard: false,
        title: "JRover",
      }).addTo(map);
    } else {
      marker.setLatLng(lastFix);
      marker.setIcon(makeIcon(live));
    }
    followIfNeeded(lastFix);
    setHeadingTape(heading);
  }

  async function poll() {
    const data = await fetchGps();
    if (!data) return;
    lastData = data;
    const kind = applyFixText(data);
    setSpeedHud(data, kind === "live");
    setExpandedCoords(data, kind === "live");
    if (kind === "live") updateMarker(data.lat, data.lon, true, data);
    else if (kind === "stale" && marker) updateMarker(data.lat, data.lon, false, data);
  }

  const loop = async () => {
    await poll();
    setTimeout(loop, GPS_POLL_MS);
  };
  loop();
}
