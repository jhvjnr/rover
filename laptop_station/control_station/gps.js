const els = {
  fixPill: document.getElementById("fixPill"),
  freshness: document.getElementById("freshness"),
  fixValue: document.getElementById("fixValue"),
  skyValue: document.getElementById("skyValue"),
  posKv: document.getElementById("posKv"),
  engKv: document.getElementById("engKv"),
  constLine: document.getElementById("constLine"),
  satBody: document.getElementById("satBody"),
  nmea: document.getElementById("nmea"),
  msg: document.getElementById("msg"),
  mapLinkWrap: document.getElementById("mapLinkWrap"),
  enableGps: document.getElementById("enableGps"),
};

function dash(v, fmt) {
  if (v == null || v === "") return "—";
  return fmt ? fmt(v) : String(v);
}

function kv(dl, rows) {
  dl.replaceChildren();
  for (const [dt, dd] of rows) {
    const wrap = document.createElement("div");
    const k = document.createElement("dt");
    const v = document.createElement("dd");
    k.textContent = dt;
    v.textContent = dd;
    wrap.append(k, v);
    dl.append(wrap);
  }
}

function setPill(el, text, kind) {
  el.textContent = text;
  el.classList.remove("ok", "warn", "bad");
  if (kind) el.classList.add(kind);
}

function render(data) {
  const live = !!(data.fix && data.lat != null);
  const vis = data.sats_in_view;
  const snr = data.max_snr;
  const fixLabel = live
    ? data.nmea_fix_label || "lock"
    : data.nmea_fix_label || "searching";
  els.fixValue.textContent = live ? (data.nmea_fix_label || "3D").toUpperCase() : "NO FIX";
  els.skyValue.textContent = vis != null ? `${vis} vis` : "—";
  if (snr != null) els.skyValue.textContent += ` · snr ${snr}`;
  setPill(els.fixPill, live ? `GPS: lock` : vis != null ? `GPS: ${vis} vis` : "GPS: searching", live ? "ok" : "warn");
  els.freshness.textContent = "live";
  els.freshness.className = "pill ok";

  kv(els.posKv, [
    ["Latitude", live || data.lat != null ? Number(data.lat).toFixed(7) : "—"],
    ["Longitude", data.lon != null ? Number(data.lon).toFixed(7) : "—"],
    ["Altitude", dash(data.alt_m, (n) => `${Number(n).toFixed(1)} m`)],
    ["Course", dash(data.course_deg, (n) => `${Number(n).toFixed(1)}°`)],
    ["Speed", dash(data.speed_kmh, (n) => `${Number(n).toFixed(2)} km/h`)],
    ["Used", dash(data.sats_used, (n) => `${n} sats`)],
    ["HDOP", dash(data.hdop)],
    ["PDOP", dash(data.pdop)],
    ["VDOP", dash(data.vdop)],
    ["GGA quality", data.gga_quality_label || dash(data.gga_quality)],
    ["Fix type", fixLabel],
    ["Source", dash(data.source)],
  ]);

  if (data.osm_url && data.lat != null) {
    els.mapLinkWrap.innerHTML = `<a href="${data.osm_url}" target="_blank" rel="noreferrer">Open in OpenStreetMap</a>`;
  } else {
    els.mapLinkWrap.textContent = data.stale ? "Last fix is stale — still searching." : "";
  }

  const cell = data.cell || {};
  kv(els.engKv, [
    ["Engine", data.engine_on == null ? dash(data.engine_raw) : data.engine_on ? "on" : "off"],
    ["Mode", data.engine_mode_label || dash(data.engine_mode)],
    ["AT", dash(data.engine_raw)],
    ["MM enabled", dash(data.location_enabled)],
    ["Refresh", dash(data.refresh_rate_s, (n) => `${n} s`)],
    ["MCC/MNC", [cell.mcc, cell.mnc].filter(Boolean).join(" ") || "—"],
    ["TAC", dash(cell.tac)],
    ["Cell", dash(cell.cid)],
  ]);

  const consts = data.constellations || {};
  const bits = Object.entries(consts).map(([name, n]) => `${name} ${n}`);
  els.constLine.textContent = bits.length ? bits.join(" · ") : "No GSV sentences yet.";

  els.satBody.replaceChildren();
  for (const sat of data.satellites || []) {
    const tr = document.createElement("tr");
    if (sat.snr) tr.classList.add("has-snr");
    tr.innerHTML = `<td>${sat.prn}</td><td>${sat.constellation}</td><td>${sat.elev ?? "—"}</td><td>${sat.az ?? "—"}</td><td>${sat.snr ?? "—"}</td>`;
    els.satBody.append(tr);
  }
  if (!(data.satellites || []).length) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td colspan="5">No satellites in this NMEA snapshot.</td>`;
    els.satBody.append(tr);
  }

  els.nmea.textContent = (data.nmea || []).join("\n") || "—";
}

async function load() {
  const data = await fetch("/api/gps/status").then((r) => r.json());
  render(data);
}

els.enableGps.addEventListener("click", async () => {
  els.enableGps.disabled = true;
  els.msg.textContent = "Starting GNSS…";
  try {
    const data = await fetch("/api/gps/enable", { method: "POST" }).then((r) => r.json());
    render(data);
    els.msg.textContent = data.engine_on ? "GNSS engine on." : (data.engine_raw || "Enable requested.");
  } catch (err) {
    els.msg.textContent = String(err);
  } finally {
    els.enableGps.disabled = false;
  }
});

load().catch((err) => {
  els.msg.textContent = String(err);
});
setInterval(() => {
  if (document.visibilityState === "hidden") return;
  load().catch(() => {});
}, 500);
