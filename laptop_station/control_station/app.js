const DEADZONE = 0.08;
const TRIGGER_DEADZONE = 0.05;
const CONTROL_HZ = 30;
const PING_MS = 2000;

const BUTTON_NAMES = [
  "A", "B", "X", "Y",
  "LB", "RB", "LT", "RT",
  "Back", "Start", "LS", "RS",
  "Up", "Down", "Left", "Right",
  "Guide",
];

const els = {
  padStatus: document.getElementById("padStatus"),
  wsStatus: document.getElementById("wsStatus"),
  failsafeStatus: document.getElementById("failsafeStatus"),
  video: document.getElementById("video"),
  videoHint: document.getElementById("videoHint"),
  localSteer: document.getElementById("localSteer"),
  localThrottle: document.getElementById("localThrottle"),
  barSteer: document.getElementById("barSteer"),
  barThrottle: document.getElementById("barThrottle"),
  ltVal: document.getElementById("ltVal"),
  rtVal: document.getElementById("rtVal"),
  ltBar: document.getElementById("ltBar"),
  rtBar: document.getElementById("rtBar"),
  buttonGrid: document.getElementById("buttonGrid"),
  axisList: document.getElementById("axisList"),
  padName: document.getElementById("padName"),
  seqSent: document.getElementById("seqSent"),
  sendRate: document.getElementById("sendRate"),
  ackSteer: document.getElementById("ackSteer"),
  ackThrottle: document.getElementById("ackThrottle"),
  ackBarSteer: document.getElementById("ackBarSteer"),
  ackBarThrottle: document.getElementById("ackBarThrottle"),
  ackSeq: document.getElementById("ackSeq"),
  rtt: document.getElementById("rtt"),
  cmdAge: document.getElementById("cmdAge"),
  ackPayload: document.getElementById("ackPayload"),
  log: document.getElementById("log"),
};

let ws = null;
let seq = 0;
let padIndex = null;
let sends = 0;
let lastSendCountAt = performance.now();
let pendingPing = null;
const sentAt = new Map();
let buttonChips = [];
let axisRows = [];

function log(line) {
  const ts = new Date().toLocaleTimeString();
  els.log.textContent = `[${ts}] ${line}\n` + els.log.textContent.slice(0, 2500);
}

function setPill(el, text, kind) {
  el.textContent = text;
  el.classList.remove("ok", "warn", "bad");
  if (kind) el.classList.add(kind);
}

function applyDeadzone(v, dz = DEADZONE) {
  return Math.abs(v) < dz ? 0 : v;
}

function clamp(v) {
  return Math.max(-1, Math.min(1, v));
}

/** Bipolar meter: negative fills left half (from center), positive fills right half. */
function setBipolarBar(root, value) {
  const neg = root.querySelector(".neg");
  const pos = root.querySelector(".pos");
  const v = clamp(value);
  neg.style.transform = `scaleX(${v < 0 ? -v : 0})`;
  pos.style.transform = `scaleX(${v > 0 ? v : 0})`;
}

function setUniBar(el, value01) {
  const v = Math.max(0, Math.min(1, value01));
  el.style.transform = `scaleX(${v})`;
}

function triggerValue(pad, index) {
  const btn = pad.buttons[index];
  if (!btn) return 0;
  // Prefer analog .value (Xbox LT/RT); fall back to pressed
  if (typeof btn.value === "number") return clamp(btn.value);
  return btn.pressed ? 1 : 0;
}

function ensureButtonGrid(count) {
  if (buttonChips.length === count) return;
  els.buttonGrid.innerHTML = "";
  buttonChips = [];
  for (let i = 0; i < count; i += 1) {
    const chip = document.createElement("div");
    chip.className = "btn-chip";
    chip.innerHTML = `<span>${BUTTON_NAMES[i] || `B${i}`}</span><span class="val">0.00</span>`;
    els.buttonGrid.appendChild(chip);
    buttonChips.push(chip);
  }
}

function ensureAxisList(count) {
  if (axisRows.length === count) return;
  els.axisList.innerHTML = "";
  axisRows = [];
  for (let i = 0; i < count; i += 1) {
    const row = document.createElement("div");
    row.className = "axis-row";
    row.innerHTML = `<span>a${i}</span><div class="track"><i></i></div><span class="num">0.00</span>`;
    els.axisList.appendChild(row);
    axisRows.push(row);
  }
}

function renderButtonsAndAxes(pad) {
  if (!pad.raw) {
    ensureButtonGrid(0);
    ensureAxisList(0);
    return;
  }
  const buttons = pad.raw.buttons;
  const axes = pad.raw.axes;
  ensureButtonGrid(buttons.length);
  ensureAxisList(axes.length);

  buttons.forEach((btn, i) => {
    const chip = buttonChips[i];
    const value = typeof btn.value === "number" ? btn.value : btn.pressed ? 1 : 0;
    chip.classList.toggle("on", value > 0.08 || btn.pressed);
    chip.querySelector(".val").textContent = value.toFixed(2);
  });

  axes.forEach((axis, i) => {
    const row = axisRows[i];
    const v = Number(axis) || 0;
    row.querySelector(".num").textContent = v.toFixed(2);
    row.querySelector("i").style.left = `${((v + 1) / 2) * 100}%`;
  });
}

function readPad() {
  const pads = navigator.getGamepads?.() || [];
  let pad = padIndex != null ? pads[padIndex] : null;
  if (!pad) {
    pad = [...pads].find((p) => p && p.connected) || null;
    if (pad) padIndex = pad.index;
  }
  if (!pad) {
    return {
      connected: false,
      steering: 0,
      throttle: 0,
      lt: 0,
      rt: 0,
      name: "—",
      raw: null,
    };
  }

  const steering = clamp(applyDeadzone(pad.axes[0] || 0));
  // Xbox 360 XInput in Chrome: button 6 = LT, button 7 = RT (analog 0..1)
  let lt = applyDeadzone(triggerValue(pad, 6), TRIGGER_DEADZONE);
  let rt = applyDeadzone(triggerValue(pad, 7), TRIGGER_DEADZONE);

  // Some browsers also expose triggers as axes; prefer buttons when present
  if (lt === 0 && rt === 0 && pad.axes.length >= 3) {
    // Fallback: if axes look like triggers (often 2/3 or similar), ignore unless needed
  }

  const throttle = clamp(rt - lt);
  return {
    connected: true,
    steering,
    throttle,
    lt,
    rt,
    name: pad.id || `Gamepad ${pad.index}`,
    raw: pad,
  };
}

function renderLocal(pad) {
  els.localSteer.textContent = pad.steering.toFixed(2);
  els.localThrottle.textContent = pad.throttle.toFixed(2);
  setBipolarBar(els.barSteer, pad.steering);
  setBipolarBar(els.barThrottle, pad.throttle);
  els.ltVal.textContent = pad.lt.toFixed(2);
  els.rtVal.textContent = pad.rt.toFixed(2);
  setUniBar(els.ltBar, pad.lt);
  setUniBar(els.rtBar, pad.rt);
  els.padName.textContent = pad.name;
  renderButtonsAndAxes(pad);
  if (pad.connected) setPill(els.padStatus, "Pad: active", "ok");
  else setPill(els.padStatus, "Pad: waiting for input", "warn");
}

function renderAck(msg) {
  const steering = Number(msg.steering) || 0;
  const throttle = Number(msg.throttle) || 0;
  els.ackSteer.textContent = steering.toFixed(2);
  els.ackThrottle.textContent = throttle.toFixed(2);
  setBipolarBar(els.ackBarSteer, steering);
  setBipolarBar(els.ackBarThrottle, throttle);
  if (msg.seq != null) els.ackSeq.textContent = String(msg.seq);
  if (msg.command_age_s != null) els.cmdAge.textContent = `${msg.command_age_s}s`;
  els.ackPayload.textContent = JSON.stringify({
    steering,
    throttle,
    seq: msg.seq,
    failsafe: msg.failsafe,
  });
  if (msg.failsafe) setPill(els.failsafeStatus, "Failsafe: ON (motors would stop)", "bad");
  else setPill(els.failsafeStatus, "Failsafe: armed / live", "ok");
}

function connectWs() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const url = `${proto}://${location.host}/ws`;
  ws = new WebSocket(url);
  setPill(els.wsStatus, "Pi: connecting…", "warn");

  ws.addEventListener("open", () => {
    setPill(els.wsStatus, "Pi: connected", "ok");
    log("WebSocket connected");
  });
  ws.addEventListener("close", () => {
    setPill(els.wsStatus, "Pi: disconnected", "bad");
    log("WebSocket closed — retrying…");
    setTimeout(connectWs, 1000);
  });
  ws.addEventListener("error", () => log("WebSocket error"));
  ws.addEventListener("message", (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === "ack") {
      renderAck(msg);
      if (msg.seq != null && sentAt.has(msg.seq)) {
        els.rtt.textContent = `${(performance.now() - sentAt.get(msg.seq)).toFixed(0)} ms`;
        sentAt.delete(msg.seq);
      }
    } else if (msg.type === "state" || msg.type === "hello" || msg.type === "failsafe") {
      renderAck(msg);
      if (msg.type === "failsafe") log("Pi failsafe engaged — command aged out");
    } else if (msg.type === "pong" && pendingPing) {
      els.rtt.textContent = `${(performance.now() - pendingPing.t0).toFixed(0)} ms`;
      pendingPing = null;
    }
  });
}

function sendControl(steering, throttle) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  seq += 1;
  sends += 1;
  const payload = {
    type: "control",
    steering,
    throttle,
    timestamp: Date.now() / 1000,
    seq,
  };
  ws.send(JSON.stringify(payload));
  sentAt.set(seq, performance.now());
  if (sentAt.size > 120) {
    const oldest = sentAt.keys().next().value;
    sentAt.delete(oldest);
  }
  els.seqSent.textContent = String(seq);
}

function tickRate() {
  const now = performance.now();
  const dt = (now - lastSendCountAt) / 1000;
  if (dt >= 1) {
    els.sendRate.textContent = `${(sends / dt).toFixed(0)} Hz`;
    sends = 0;
    lastSendCountAt = now;
  }
}

function loop() {
  const pad = readPad();
  renderLocal(pad);
  if (pad.connected) sendControl(pad.steering, pad.throttle);
  tickRate();
}

async function boot() {
  window.addEventListener("gamepadconnected", (e) => {
    padIndex = e.gamepad.index;
    log(`Gamepad connected: ${e.gamepad.id}`);
    setPill(els.padStatus, "Pad: active", "ok");
  });
  window.addEventListener("gamepaddisconnected", () => {
    padIndex = null;
    setPill(els.padStatus, "Pad: disconnected", "bad");
    log("Gamepad disconnected");
  });

  try {
    const cfg = await fetch("/api/config").then((r) => r.json());
    els.video.src = cfg.webrtc_url;
    els.videoHint.textContent = "LX steer · RT throttle · LT reverse";
    log(`Video: ${cfg.webrtc_url}`);
  } catch (err) {
    els.videoHint.textContent = "Could not load /api/config";
    log(String(err));
  }

  connectWs();
  setInterval(loop, 1000 / CONTROL_HZ);
  setInterval(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    pendingPing = { t0: performance.now() };
    ws.send(JSON.stringify({ type: "ping", client_time: Date.now() / 1000 }));
  }, PING_MS);
}

boot();
