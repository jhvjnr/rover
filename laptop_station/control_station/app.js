import { initGpsMap } from "./gps_map.js";

const DEADZONE = 0.04;
const TRIGGER_DEADZONE = 0.0;
const CONTROL_HZ = 30;
const PING_MS = 2000;
const MANUAL_STEER = 1.0;
const MANUAL_THROTTLE = 1.0;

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
  pwmStatus: document.getElementById("pwmStatus"),
  gpsStatus: document.getElementById("gpsStatus"),
  failsafeStatus: document.getElementById("failsafeStatus"),
  powerHud: document.getElementById("powerHud"),
  powerTemp: document.getElementById("powerTemp"),
  powerUndervolt: document.getElementById("powerUndervolt"),
  powerShed: document.getElementById("powerShed"),
  thermalShedToggle: document.getElementById("thermalShedToggle"),
  fpsGroup: document.getElementById("fpsGroup"),
  videoMount: document.getElementById("videoMount"),
  videoHint: document.getElementById("videoHint"),
  steerLeft: document.getElementById("steerLeft"),
  steerRight: document.getElementById("steerRight"),
  throttleFwd: document.getElementById("throttleFwd"),
  throttleBack: document.getElementById("throttleBack"),
  steerSlider: document.getElementById("steerSlider"),
  throttleSlider: document.getElementById("throttleSlider"),
  orientRot: document.getElementById("orientRot"),
  orientFlipH: document.getElementById("orientFlipH"),
  orientFlipV: document.getElementById("orientFlipV"),
  orientReset: document.getElementById("orientReset"),
  orientLabel: document.getElementById("orientLabel"),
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
  resGroup: document.getElementById("resGroup"),
  exposureGroup: document.getElementById("exposureGroup"),
  evSlider: document.getElementById("evSlider"),
  evLabel: document.getElementById("evLabel"),
  evReset: document.getElementById("evReset"),
  panelToggle: document.getElementById("panelToggle"),
  topToggle: document.getElementById("topToggle"),
  topShow: document.getElementById("topShow"),
  telemetryPanel: document.getElementById("telemetryPanel"),
};

const CHROME_PANEL_KEY = "jrover.drive.panelOpen.v2";
const CHROME_TOP_KEY = "jrover.drive.topCollapsed.v2";

let ws = null;
let seq = 0;
let padIndex = null;
let sends = 0;
let lastSendCountAt = performance.now();
let pendingPing = null;
const sentAt = new Map();
let buttonChips = [];
let axisRows = [];
let activeProfile = "low";
let activeExposure = "auto";
let activeEv = 0;
let activeFps = 15;
let switchingProfile = false;
let switchingExposure = false;
let switchingFps = false;
let switchingThermalShed = false;
let thermalShedEnabled = false;
let evDebounce = null;
let evApplyToken = 0;
let webrtcUrl = "";
let go2rtcUrl = "/go2rtc";
let playerEl = null;
let jitterTimer = null;
let freezeTimer = null;
let playerGen = 0;
const keysHeld = { left: false, right: false, fwd: false, back: false };
const sliderValue = { steer: 0, throttle: 0 };
const sliderActive = { steer: false, throttle: false };

const ORIENT_KEY = "roverVideoOrient.v2";
const ORIENT_DEFAULT = { rotate: 0, flipH: true, flipV: true };
const orient = { ...ORIENT_DEFAULT };

function loadOrient() {
  try {
    const raw = localStorage.getItem(ORIENT_KEY);
    if (!raw) return;
    const data = JSON.parse(raw);
    if ([0, 90, 180, 270].includes(data.rotate)) orient.rotate = data.rotate;
    orient.flipH = !!data.flipH;
    orient.flipV = !!data.flipV;
  } catch {
    /* ignore */
  }
}

function saveOrient() {
  localStorage.setItem(
    ORIENT_KEY,
    JSON.stringify({ rotate: orient.rotate, flipH: orient.flipH, flipV: orient.flipV })
  );
}

function orientTarget() {
  return els.videoMount?.firstElementChild || null;
}

function applyVideoCrop() {
  const mount = els.videoMount;
  const host = orientTarget();
  if (!mount || !host) return;

  const video = host.video || host.querySelector?.("video");
  const mw = mount.clientWidth || 1;
  const mh = mount.clientHeight || 1;
  const iw = Math.max(1, video?.videoWidth || 640);
  const ih = Math.max(1, video?.videoHeight || 480);
  const r = orient.rotate || 0;

  host.style.position = "absolute";
  host.style.right = "auto";
  host.style.bottom = "auto";
  host.style.margin = "0";

  if (r === 90 || r === 270) {
    // Rotated AABB is ih×iw; scale to cover and center.
    const s = Math.max(mw / ih, mh / iw);
    const dw = iw * s;
    const dh = ih * s;
    host.style.width = `${dw}px`;
    host.style.height = `${dh}px`;
    host.style.left = `${(mw - dw) / 2}px`;
    host.style.top = `${(mh - dh) / 2}px`;
  } else {
    // Cover the stage, pin the bottom edge. Mirror/flipV only flip pixels
    // inside this box, so the bonnet (visual bottom) stays and the top crops.
    const cover = Math.max(mw / iw, mh / ih);
    const dw = iw * cover;
    const dh = ih * cover;
    host.style.width = `${dw}px`;
    host.style.height = `${dh}px`;
    host.style.left = `${(mw - dw) / 2}px`;
    host.style.top = `${mh - dh}px`;
  }

  if (video) {
    video.style.setProperty("width", "100%", "important");
    video.style.setProperty("height", "100%", "important");
    video.style.setProperty("object-fit", "fill", "important");
    if (!video.dataset.cropBound) {
      video.dataset.cropBound = "1";
      video.addEventListener("loadedmetadata", () => applyVideoCrop());
    }
  }
}

let videoCropObserver = null;
function watchVideoCrop() {
  if (!els.videoMount || videoCropObserver) return;
  videoCropObserver = new MutationObserver(() => applyVideoCrop());
  videoCropObserver.observe(els.videoMount, { childList: true, subtree: true });
}

function applyOrient() {
  const el = orientTarget();
  const sx = orient.flipH ? -1 : 1;
  const sy = orient.flipV ? -1 : 1;
  // Layout already swaps width/height for 90°/270° in applyVideoCrop; no extra scale.
  if (el) {
    el.style.transform = `rotate(${orient.rotate}deg) scale(${sx}, ${sy})`;
  }
  applyVideoCrop();
  if (els.orientLabel) {
    const bits = [`${orient.rotate}°`];
    if (orient.flipH) bits.push("mirror");
    if (orient.flipV) bits.push("flipV");
    els.orientLabel.textContent = bits.join(" · ");
  }
  els.orientFlipH?.classList.toggle("active", orient.flipH);
  els.orientFlipV?.classList.toggle("active", orient.flipV);
  els.orientRot?.classList.toggle("active", orient.rotate !== 0);
}

function bindOrientControls() {
  loadOrient();
  watchVideoCrop();
  els.orientRot?.addEventListener("click", () => {
    orient.rotate = (orient.rotate + 90) % 360;
    saveOrient();
    applyOrient();
  });
  els.orientFlipH?.addEventListener("click", () => {
    orient.flipH = !orient.flipH;
    saveOrient();
    applyOrient();
  });
  els.orientFlipV?.addEventListener("click", () => {
    orient.flipV = !orient.flipV;
    saveOrient();
    applyOrient();
  });
  els.orientReset?.addEventListener("click", () => {
    orient.rotate = ORIENT_DEFAULT.rotate;
    orient.flipH = ORIENT_DEFAULT.flipH;
    orient.flipV = ORIENT_DEFAULT.flipV;
    saveOrient();
    applyOrient();
  });
  window.addEventListener("resize", () => applyOrient());
  applyOrient();
}

function log(line) {
  const ts = new Date().toLocaleTimeString();
  els.log.textContent = `[${ts}] ${line}\n` + els.log.textContent.slice(0, 2500);
}

function setPill(el, text, kind) {
  el.textContent = text;
  el.classList.remove("ok", "warn", "bad");
  if (kind) el.classList.add(kind);
}

function setPwmStatus(enabled) {
  if (!els.pwmStatus) return;
  if (enabled) setPill(els.pwmStatus, "PWM: steer+ESC", "ok");
  else setPill(els.pwmStatus, "PWM: software only", "warn");
}

function applyDeadzone(v, dz = DEADZONE) {
  return Math.abs(v) < dz ? 0 : v;
}

function clamp(v) {
  return Math.max(-1, Math.min(1, v));
}

function isTypingTarget(el) {
  if (!el || el === document.body) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}

function manualSteerValue() {
  const left = keysHeld.left;
  const right = keysHeld.right;
  if (left && !right) return -MANUAL_STEER;
  if (right && !left) return MANUAL_STEER;
  if (sliderActive.steer || Math.abs(sliderValue.steer) > 0.001) return sliderValue.steer;
  return 0;
}

function manualThrottleValue() {
  const fwd = keysHeld.fwd;
  const back = keysHeld.back;
  if (fwd && !back) return MANUAL_THROTTLE;
  if (back && !fwd) return -MANUAL_THROTTLE;
  if (sliderActive.throttle || Math.abs(sliderValue.throttle) > 0.001) {
    return sliderValue.throttle;
  }
  return 0;
}

function currentSteerThrottle() {
  const pad = readPad();
  const manualSteer = manualSteerValue();
  const manualThrottle = manualThrottleValue();
  return {
    steering: manualSteer !== 0 || sliderActive.steer ? manualSteer : pad.steering,
    throttle:
      manualThrottle !== 0 || sliderActive.throttle ? manualThrottle : pad.throttle,
    pad,
  };
}

function syncSteerButtons(steering) {
  const keys = document.querySelectorAll(".steer-key");
  if (keys[0]) keys[0].classList.toggle("active", steering < -0.08);
  if (keys[3]) keys[3].classList.toggle("active", steering > 0.08);
  if (!sliderActive.steer) setSpringSliderVisual(els.steerSlider, steering, "x");
}

function syncThrottleButtons(throttle) {
  const keys = document.querySelectorAll(".steer-key");
  if (keys[1]) keys[1].classList.toggle("active", throttle > 0.08);
  if (keys[2]) keys[2].classList.toggle("active", throttle < -0.08);
  if (!sliderActive.throttle) setSpringSliderVisual(els.throttleSlider, throttle, "y");
}

function setSpringSliderVisual(root, value, axis) {
  if (!root) return;
  const v = clamp(value);
  const thumb = root.querySelector(".drive-slider-thumb");
  const fill = root.querySelector(".drive-slider-fill");
  root.classList.toggle("active", Math.abs(v) > 0.04);
  root.setAttribute("aria-valuenow", v.toFixed(2));
  if (axis === "x") {
    const pct = ((v + 1) / 2) * 100;
    if (thumb) thumb.style.left = `${pct}%`;
    if (fill) {
      if (v >= 0) {
        fill.style.left = "50%";
        fill.style.width = `${v * 50}%`;
        fill.style.top = "0";
        fill.style.height = "100%";
      } else {
        fill.style.left = `${pct}%`;
        fill.style.width = `${-v * 50}%`;
        fill.style.top = "0";
        fill.style.height = "100%";
      }
    }
  } else {
    const pct = ((1 - v) / 2) * 100;
    if (thumb) thumb.style.top = `${pct}%`;
    if (fill) {
      if (v >= 0) {
        fill.style.top = `${pct}%`;
        fill.style.height = `${v * 50}%`;
        fill.style.left = "0";
        fill.style.width = "100%";
      } else {
        fill.style.top = "50%";
        fill.style.height = `${-v * 50}%`;
        fill.style.left = "0";
        fill.style.width = "100%";
      }
    }
  }
}

function valueFromPointer(root, axis, clientX, clientY) {
  const track = root.querySelector(".drive-slider-track") || root;
  const rect = track.getBoundingClientRect();
  if (axis === "x") {
    if (rect.width <= 0) return 0;
    return clamp(((clientX - rect.left) / rect.width) * 2 - 1);
  }
  if (rect.height <= 0) return 0;
  return clamp(1 - ((clientY - rect.top) / rect.height) * 2);
}

function bindSpringSlider(root, axis, key) {
  if (!root) return;
  let ptrId = null;
  const apply = (v, active) => {
    sliderValue[key] = v;
    sliderActive[key] = active;
    setSpringSliderVisual(root, v, axis);
    const cur = currentSteerThrottle();
    sendControl(cur.steering, cur.throttle);
  };
  const onDown = (ev) => {
    if (ptrId != null) return;
    ev.preventDefault();
    ptrId = ev.pointerId;
    root.setPointerCapture?.(ev.pointerId);
    root.classList.add("dragging");
    apply(valueFromPointer(root, axis, ev.clientX, ev.clientY), true);
  };
  const onMove = (ev) => {
    if (ptrId !== ev.pointerId) return;
    ev.preventDefault();
    apply(valueFromPointer(root, axis, ev.clientX, ev.clientY), true);
  };
  const onUp = (ev) => {
    if (ptrId != null && ev && ev.pointerId !== ptrId) return;
    ptrId = null;
    root.classList.remove("dragging");
    apply(0, false);
  };
  root.addEventListener("pointerdown", onDown);
  root.addEventListener("pointermove", onMove);
  root.addEventListener("pointerup", onUp);
  root.addEventListener("pointercancel", onUp);
  root.addEventListener("lostpointercapture", () => onUp());
  setSpringSliderVisual(root, 0, axis);
}

function bindDriveControls() {
  bindSpringSlider(els.steerSlider, "x", "steer");
  bindSpringSlider(els.throttleSlider, "y", "throttle");

  const releaseSend = () => {
    const cur = currentSteerThrottle();
    sendControl(cur.steering, cur.throttle);
  };

  window.addEventListener("keydown", (ev) => {
    if (ev.repeat || isTypingTarget(ev.target)) return;
    if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      keysHeld.left = true;
    } else if (ev.key === "ArrowRight") {
      ev.preventDefault();
      keysHeld.right = true;
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      keysHeld.fwd = true;
    } else if (ev.key === "ArrowDown") {
      ev.preventDefault();
      keysHeld.back = true;
    }
  });
  window.addEventListener("keyup", (ev) => {
    if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      keysHeld.left = false;
      releaseSend();
    } else if (ev.key === "ArrowRight") {
      ev.preventDefault();
      keysHeld.right = false;
      releaseSend();
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      keysHeld.fwd = false;
      releaseSend();
    } else if (ev.key === "ArrowDown") {
      ev.preventDefault();
      keysHeld.back = false;
      releaseSend();
    }
  });
  window.addEventListener("blur", () => {
    keysHeld.left = false;
    keysHeld.right = false;
    keysHeld.fwd = false;
    keysHeld.back = false;
    sliderActive.steer = false;
    sliderActive.throttle = false;
    sliderValue.steer = 0;
    sliderValue.throttle = 0;
    setSpringSliderVisual(els.steerSlider, 0, "x");
    setSpringSliderVisual(els.throttleSlider, 0, "y");
    sendControl(0, 0);
  });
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

  // Xbox 360 XInput in Chrome: button 6 = LT, button 7 = RT (analog 0..1)
  let lt = applyDeadzone(triggerValue(pad, 6), TRIGGER_DEADZONE);
  let rt = applyDeadzone(triggerValue(pad, 7), TRIGGER_DEADZONE);

  // Some browsers also expose triggers as axes; prefer buttons when present
  if (lt === 0 && rt === 0 && pad.axes.length >= 3) {
    // Fallback: if axes look like triggers (often 2/3 or similar), ignore unless needed
  }

  const throttlePad = clamp(rt - lt);
  const dpadLeft = pad.buttons[14]?.pressed;
  const dpadRight = pad.buttons[15]?.pressed;
  const dpadUp = pad.buttons[12]?.pressed;
  const dpadDown = pad.buttons[13]?.pressed;
  let steering = clamp(applyDeadzone(pad.axes[0] || 0));
  if (dpadLeft && !dpadRight) steering = -MANUAL_STEER;
  else if (dpadRight && !dpadLeft) steering = MANUAL_STEER;
  let throttle = throttlePad;
  if (dpadUp && !dpadDown) throttle = MANUAL_THROTTLE;
  else if (dpadDown && !dpadUp) throttle = -MANUAL_THROTTLE;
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
  syncSteerButtons(pad.steering);
  syncThrottleButtons(pad.throttle);
  if (pad.connected) setPill(els.padStatus, "Pad: active", "ok");
  else if (
    manualSteerValue() !== 0 ||
    manualThrottleValue() !== 0 ||
    sliderActive.steer ||
    sliderActive.throttle
  ) {
    setPill(els.padStatus, "Drive: sliders / keys", "ok");
  } else setPill(els.padStatus, "Pad: waiting for input", "warn");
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
      if (msg.active_profile) setActiveProfile(msg.active_profile);
      if (msg.exposure_mode) setActiveExposure(msg.exposure_mode);
      if (msg.pwm_enabled != null) setPwmStatus(msg.pwm_enabled);
      if (msg.type === "failsafe") log("Pi failsafe engaged — command aged out");
    } else if (msg.type === "profile" || msg.type === "profile_ok") {
      if (msg.active_profile) setActiveProfile(msg.active_profile);
      if (msg.exposure_mode) setActiveExposure(msg.exposure_mode);
      if (msg.exposure_ev != null) setEvUi(Number(msg.exposure_ev));
      if (msg.fps != null) setActiveFps(Number(msg.fps), msg.fps_active);
      if (msg.thermal_shed_enabled != null || msg.thermal_shed != null) {
        setThermalShedUi(!!msg.thermal_shed_enabled, msg.thermal_shed);
      }
      if (msg.profiles) renderProfileButtons(msg);
      if (!switchingProfile && !switchingFps && msg.webrtc_url) reloadVideo(msg.webrtc_url);
      switchingProfile = false;
      switchingFps = false;
      setProfileButtonsDisabled(false);
      setFpsButtonsDisabled(false);
      log(
        `Camera profile: ${msg.active_profile || activeProfile}` +
          (msg.fps_active != null ? ` @ ${msg.fps_active} fps` : "")
      );
    } else if (msg.type === "fps") {
      if (msg.fps != null) setActiveFps(Number(msg.fps), msg.fps_active);
      if (!switchingFps && msg.webrtc_url) reloadVideo(msg.webrtc_url);
      switchingFps = false;
      setFpsButtonsDisabled(false);
      log(`Camera FPS: ${msg.fps_active ?? msg.fps ?? activeFps}`);
    } else if (msg.type === "exposure") {
      if (msg.exposure_mode) setActiveExposure(msg.exposure_mode);
      if (msg.exposure_ev != null) setEvUi(Number(msg.exposure_ev));
      if (!switchingExposure && msg.webrtc_url) reloadVideo(msg.webrtc_url);
      switchingExposure = false;
      setExposureButtonsDisabled(false);
      log(
        `Camera exposure: ${msg.exposure_mode || activeExposure} EV ${Number(msg.exposure_ev ?? activeEv).toFixed(2)}`
      );
    } else if (msg.type === "thermal_shed") {
      setThermalShedUi(!!msg.thermal_shed_enabled, msg.thermal_shed);
      switchingThermalShed = false;
      setThermalShedToggleDisabled(false);
      if (msg.webrtc_url) reloadVideo(msg.webrtc_url);
      log(
        `Auto cool ${msg.thermal_shed_enabled ? "on" : "off"}${
          msg.thermal_shed ? " (shedding now)" : ""
        }`
      );
    } else if (msg.type === "pong" && pendingPing) {
      els.rtt.textContent = `${(performance.now() - pendingPing.t0).toFixed(0)} ms`;
      pendingPing = null;
    } else if (msg.type === "error") {
      switchingProfile = false;
      switchingExposure = false;
      switchingFps = false;
      switchingThermalShed = false;
      setProfileButtonsDisabled(false);
      setExposureButtonsDisabled(false);
      setFpsButtonsDisabled(false);
      log(`Error: ${msg.error}`);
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
  const cur = currentSteerThrottle();
  const merged = {
    ...cur.pad,
    steering: cur.steering,
    throttle: cur.throttle,
  };
  renderLocal(merged);
  if (
    cur.pad.connected ||
    manualSteerValue() !== 0 ||
    manualThrottleValue() !== 0 ||
    sliderActive.steer ||
    sliderActive.throttle
  ) {
    sendControl(cur.steering, cur.throttle);
  }
  tickRate();
}

function tuneLivePlayback(el) {
  const pc = el?.pc;
  const video = videoEl(el);
  let ok = false;
  if (pc) {
    ok = true;
    for (const receiver of pc.getReceivers()) {
      if (receiver.track?.kind !== "video") continue;
      try {
        if ("jitterBufferTarget" in receiver) receiver.jitterBufferTarget = 0;
      } catch {
        /* older browsers */
      }
      try {
        receiver.playoutDelayHint = 0;
      } catch {
        /* not supported */
      }
    }
  }
  if (video) {
    video.playsInline = true;
    try {
      video.disableRemotePlayback = true;
    } catch {
      /* ignore */
    }
    // Only nudge playbackRate for element-buffered streams (not typical WebRTC
    // MediaStream — wrong lag reads there can feel like slow-mo / speed-up).
    try {
      if (video.srcObject) {
        if (video.playbackRate !== 1) video.playbackRate = 1;
      } else if (video.buffered?.length) {
        const end = video.buffered.end(video.buffered.length - 1);
        const lag = end - video.currentTime;
        if (lag > 0.28) {
          video.currentTime = Math.max(0, end - 0.04);
          video.playbackRate = 1;
        } else if (lag > 0.1) {
          video.playbackRate = 1.12;
        } else if (video.playbackRate !== 1) {
          video.playbackRate = 1;
        }
      }
    } catch {
      /* ignore */
    }
  }
  return ok;
}

function startLatencyTuner(el, gen) {
  if (jitterTimer) {
    clearInterval(jitterTimer);
    jitterTimer = null;
  }
  jitterTimer = setInterval(() => {
    if (gen !== playerGen || playerEl !== el) {
      clearInterval(jitterTimer);
      jitterTimer = null;
      return;
    }
    tuneLivePlayback(el);
  }, 400);
}

function mountIframeFallback() {
  const iframe = document.createElement("iframe");
  iframe.title = "Rover camera";
  iframe.allow = "autoplay; fullscreen";
  iframe.referrerPolicy = "no-referrer";
  iframe.src = `${webrtcUrl}${webrtcUrl.includes("?") ? "&" : "?"}t=${Date.now()}`;
  els.videoMount.replaceChildren(iframe);
  playerEl = iframe;
  applyOrient();
}

function signalingWsUrl() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const wsBase = go2rtcUrl.startsWith("http")
    ? go2rtcUrl.replace(/^http/, "ws")
    : `${proto}//${location.host}${go2rtcUrl}`;
  return `${wsBase}/api/ws?src=cam`;
}

function destroyPlayer() {
  if (jitterTimer) {
    clearInterval(jitterTimer);
    jitterTimer = null;
  }
  if (freezeTimer) {
    clearInterval(freezeTimer);
    freezeTimer = null;
  }
  const el = playerEl;
  playerEl = null;
  if (!el) {
    els.videoMount.replaceChildren();
    return;
  }
  try {
    el.background = false;
  } catch {
    /* ignore */
  }
  try {
    el.ondisconnect?.();
  } catch {
    /* ignore */
  }
  el.remove();
  els.videoMount.replaceChildren();
}

function watchForFreeze(player, gen) {
  if (freezeTimer) {
    clearInterval(freezeTimer);
    freezeTimer = null;
  }
  const video = videoEl(player);
  if (!video) return;
  let lastTime = video.currentTime;
  let stalledTicks = 0;
  freezeTimer = setInterval(() => {
    if (gen !== playerGen) {
      clearInterval(freezeTimer);
      freezeTimer = null;
      return;
    }
    const v = videoEl(player);
    if (!v || v.paused) return;
    if (v.readyState >= 2 && Math.abs(v.currentTime - lastTime) < 0.01) {
      stalledTicks += 1;
    } else {
      stalledTicks = 0;
      lastTime = v.currentTime;
    }
    // ~2.5s frozen while supposedly playing → reconnect (does not touch steering WS).
    if (stalledTicks >= 5) {
      log("Video freeze detected — reconnecting stream");
      clearInterval(freezeTimer);
      freezeTimer = null;
      reloadVideo();
    }
  }, 500);
}

function videoEl(player) {
  return player?.video || player?.querySelector?.("video") || null;
}

function waitForPlayback(player, gen, timeoutMs) {
  return new Promise((resolve) => {
    const video = videoEl(player);
    if (!video) {
      resolve(false);
      return;
    }
    if (video.readyState >= 2 && video.videoWidth > 0) {
      resolve(true);
      return;
    }
    let settled = false;
    const done = (ok) => {
      if (settled || gen !== playerGen) return;
      settled = true;
      video.removeEventListener("playing", onOk);
      video.removeEventListener("loadeddata", onOk);
      clearTimeout(timer);
      resolve(ok);
    };
    const onOk = () => done(true);
    video.addEventListener("playing", onOk);
    video.addEventListener("loadeddata", onOk);
    const timer = setTimeout(() => done(false), timeoutMs);
  });
}

async function mountPlayer(gen) {
  if (!customElements.get("video-stream")) {
    await import(`${go2rtcUrl}/video-stream.js`);
  }
  if (gen !== playerGen) return null;
  const el = document.createElement("video-stream");
  el.mode = "webrtc";
  el.background = false;
  els.videoMount.replaceChildren(el);
  playerEl = el;
  el.src = signalingWsUrl();
  applyOrient();
  // Inner <video> appears shortly after connect; CSS var covers it, inline style for older paths.
  setTimeout(() => {
    if (gen === playerGen) applyVideoCrop();
  }, 250);
  startLatencyTuner(el, gen);
  // Until PC is up, also poke a few times quickly.
  const bootTune = setInterval(() => {
    if (gen !== playerGen || playerEl !== el) {
      clearInterval(bootTune);
      return;
    }
    if (tuneLivePlayback(el) && el.pcState === WebSocket.OPEN) {
      clearInterval(bootTune);
      applyVideoCrop();
    }
  }, 200);
  setTimeout(() => clearInterval(bootTune), 8000);
  return el;
}

async function reloadVideo(url) {
  if (url) webrtcUrl = url;
  if (!webrtcUrl && !go2rtcUrl) return;
  const gen = ++playerGen;
  destroyPlayer();
  try {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (gen !== playerGen) return;
      const el = await mountPlayer(gen);
      if (!el || gen !== playerGen) return;
      const ok = await waitForPlayback(el, gen, attempt === 0 ? 2500 : 1500);
      if (ok) {
        watchForFreeze(el, gen);
        return;
      }
      if (gen !== playerGen) return;
      log(`Video did not start (try ${attempt + 1}) — reconnecting`);
      destroyPlayer();
      await new Promise((r) => setTimeout(r, 250));
    }
    if (gen === playerGen) {
      log("WebRTC reconnect failed; using iframe");
      mountIframeFallback();
    }
  } catch (err) {
    if (gen !== playerGen) return;
    log(`WebRTC embed failed (${err}); using iframe`);
    mountIframeFallback();
  }
}

function setActiveProfile(id) {
  activeProfile = id;
  [...els.resGroup.querySelectorAll(".res-btn")].forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.profile === id);
  });
}

function setActiveFps(fps, active) {
  activeFps = Number(fps) || activeFps;
  if (!els.fpsGroup) return;
  [...els.fpsGroup.querySelectorAll(".res-btn")].forEach((btn) => {
    const pref = Number(btn.dataset.fps);
    btn.classList.toggle("active", pref === activeFps);
    if (active != null && pref === activeFps && Number(active) !== pref) {
      btn.title = `Prefer ${pref} fps (active ${active} for this mode)`;
    }
  });
}

function setFpsButtonsDisabled(disabled) {
  if (!els.fpsGroup) return;
  [...els.fpsGroup.querySelectorAll(".res-btn")].forEach((btn) => {
    btn.disabled = disabled;
  });
}

function renderFpsButtons(cfg) {
  if (!els.fpsGroup) return;
  const options = cfg.fps_options || [15, 30, 60];
  const max =
    cfg.profiles?.[cfg.active_profile || activeProfile]?.max_fps ?? 60;
  const selected = cfg.fps ?? activeFps;
  const active = cfg.fps_active ?? selected;
  els.fpsGroup.innerHTML = "";
  options.forEach((fps) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "res-btn" + (fps === selected ? " active" : "");
    btn.dataset.fps = String(fps);
    btn.textContent = `${fps}`;
    btn.title =
      fps > max
        ? `${fps} fps preferred — this mode maxes at ${max}`
        : `${fps} frames per second`;
    btn.addEventListener("click", () => requestFps(fps));
    els.fpsGroup.appendChild(btn);
  });
  setActiveFps(selected, active);
}

async function requestFps(fps) {
  if (switchingProfile || switchingExposure || switchingFps || switchingThermalShed) return;
  if (fps === activeFps) return;
  switchingFps = true;
  setFpsButtonsDisabled(true);
  setProfileButtonsDisabled(true);
  els.videoHint.textContent = `FPS → ${fps}…`;
  log(`Requesting ${fps} fps`);
  try {
    const res = await fetch("/api/fps", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fps }),
    });
    if (!res.ok) throw new Error(await res.text());
    const cfg = await res.json();
    setActiveFps(cfg.fps, cfg.fps_active);
    renderFpsButtons(cfg);
    go2rtcUrl = cfg.go2rtc_url || go2rtcUrl;
    if (cfg.webrtc_url) await reloadVideo(cfg.webrtc_url);
    const note =
      cfg.fps_active != null && cfg.fps_active !== cfg.fps
        ? `${cfg.fps} preferred → ${cfg.fps_active} active`
        : `${cfg.fps_active ?? cfg.fps} fps`;
    els.videoHint.textContent = note;
    log(`Camera FPS: ${note}`);
  } catch (err) {
    log(String(err));
    els.videoHint.textContent = "FPS switch failed";
  } finally {
    switchingFps = false;
    setFpsButtonsDisabled(false);
    setProfileButtonsDisabled(false);
  }
}

function renderProfileButtons(cfg) {
  const profiles = cfg.profiles || {};
  els.resGroup.innerHTML = "";
  Object.entries(profiles).forEach(([id, meta]) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "res-btn" + (id === (cfg.active_profile || activeProfile) ? " active" : "");
    btn.dataset.profile = id;
    btn.textContent = meta.label || id;
    btn.title = meta.note || meta.label || id;
    btn.addEventListener("click", () => requestProfile(id));
    els.resGroup.appendChild(btn);
  });
  if (cfg.active_profile) setActiveProfile(cfg.active_profile);
}

async function requestProfile(id) {
  if (
    switchingProfile ||
    switchingExposure ||
    switchingFps ||
    switchingThermalShed ||
    id === activeProfile
  )
    return;
  switchingProfile = true;
  setProfileButtonsDisabled(true);
  setExposureButtonsDisabled(true);
  setFpsButtonsDisabled(true);
  els.videoHint.textContent = `Switching to ${id}…`;
  log(`Requesting profile ${id}`);
  try {
    const res = await fetch("/api/profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: id }),
    });
    if (!res.ok) throw new Error(await res.text());
    const cfg = await res.json();
    renderProfileButtons(cfg);
    renderFpsButtons(cfg);
    renderExposureButtons(cfg);
    if (cfg.fps != null) setActiveFps(cfg.fps, cfg.fps_active);
    go2rtcUrl = cfg.go2rtc_url || go2rtcUrl;
    await reloadVideo(cfg.webrtc_url);
    const note = cfg.profiles?.[id]?.note || "";
    els.videoHint.textContent = note || `Profile: ${id}`;
  } catch (err) {
    log(`Profile switch failed: ${err}`);
    els.videoHint.textContent = "Profile switch failed";
  } finally {
    switchingProfile = false;
    setProfileButtonsDisabled(false);
    setExposureButtonsDisabled(false);
    setFpsButtonsDisabled(false);
  }
}

function setActiveExposure(id) {
  activeExposure = id;
  if (!els.exposureGroup) return;
  [...els.exposureGroup.querySelectorAll(".res-btn")].forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.exposure === id);
  });
}

function setExposureButtonsDisabled(disabled) {
  if (!els.exposureGroup) return;
  [...els.exposureGroup.querySelectorAll(".res-btn")].forEach((btn) => {
    btn.disabled = disabled;
  });
}

function renderExposureButtons(cfg) {
  if (!els.exposureGroup) return;
  const modes = cfg.exposure_modes || {
    auto: { label: "AE auto", note: "Auto exposure" },
    capped: { label: "AE capped", note: "Capped shutter" },
  };
  els.exposureGroup.innerHTML = "";
  Object.entries(modes).forEach(([id, meta]) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className =
      "res-btn" + (id === (cfg.exposure_mode || activeExposure) ? " active" : "");
    btn.dataset.exposure = id;
    btn.textContent = meta.label || id;
    btn.title = meta.note || meta.label || id;
    btn.addEventListener("click", () => requestExposure(id));
    els.exposureGroup.appendChild(btn);
  });
  if (cfg.exposure_mode) setActiveExposure(cfg.exposure_mode);
}

function setThermalShedUi(enabled, shedding) {
  thermalShedEnabled = !!enabled;
  const btn = els.thermalShedToggle;
  if (!btn) return;
  btn.classList.toggle("active", thermalShedEnabled);
  btn.setAttribute("aria-pressed", thermalShedEnabled ? "true" : "false");
  btn.textContent = thermalShedEnabled ? "Auto cool" : "Auto cool off";
  if (shedding != null && els.powerShed) {
    els.powerShed.hidden = !shedding;
    els.powerShed.title = shedding
      ? "Camera FPS/bitrate capped to cool the Pi"
      : "";
  }
}

function setThermalShedToggleDisabled(disabled) {
  if (els.thermalShedToggle) els.thermalShedToggle.disabled = disabled;
}

async function requestThermalShed(enabled) {
  if (switchingProfile || switchingExposure || switchingThermalShed) return;
  if (enabled === thermalShedEnabled) return;
  switchingThermalShed = true;
  setThermalShedToggleDisabled(true);
  log(`Auto cool → ${enabled ? "on" : "off"}`);
  try {
    const res = await fetch("/api/thermal-shed", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    if (!res.ok) throw new Error(`thermal-shed ${res.status}`);
    const cfg = await res.json();
    setThermalShedUi(!!cfg.thermal_shed_enabled, cfg.thermal_shed);
    if (cfg.webrtc_url) await reloadVideo(cfg.webrtc_url);
    els.videoHint.textContent = enabled
      ? "Auto cool on — camera will drop FPS when hot"
      : "Auto cool off — full profile FPS/bitrate";
  } catch (err) {
    log(String(err));
    setThermalShedUi(thermalShedEnabled);
  } finally {
    switchingThermalShed = false;
    setThermalShedToggleDisabled(false);
  }
}

function bindThermalShedToggle() {
  if (!els.thermalShedToggle) return;
  els.thermalShedToggle.addEventListener("click", () => {
    requestThermalShed(!thermalShedEnabled);
  });
}

async function requestExposure(id) {
  if (switchingProfile || switchingExposure || switchingThermalShed || id === activeExposure) return;
  switchingExposure = true;
  setProfileButtonsDisabled(true);
  setExposureButtonsDisabled(true);
  els.videoHint.textContent = `Exposure → ${id}…`;
  log(`Requesting exposure ${id}`);
  try {
    const res = await fetch("/api/exposure", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ exposure: id, ev: activeEv }),
    });
    if (!res.ok) throw new Error(await res.text());
    const cfg = await res.json();
    renderExposureButtons(cfg);
    if (cfg.exposure_ev != null) setEvUi(Number(cfg.exposure_ev));
    go2rtcUrl = cfg.go2rtc_url || go2rtcUrl;
    await reloadVideo(cfg.webrtc_url);
    const note = cfg.exposure_modes?.[id]?.note || "";
    els.videoHint.textContent = note || `Exposure: ${id}`;
  } catch (err) {
    log(`Exposure switch failed: ${err}`);
    els.videoHint.textContent = "Exposure switch failed";
  } finally {
    switchingExposure = false;
    setProfileButtonsDisabled(false);
    setExposureButtonsDisabled(false);
  }
}

function setEvUi(ev) {
  activeEv = Number(ev) || 0;
  if (els.evSlider) els.evSlider.value = String(activeEv);
  if (els.evLabel) {
    const sign = activeEv > 0 ? "+" : "";
    els.evLabel.textContent = `${sign}${activeEv.toFixed(2)}`;
  }
}

async function applyEv(ev) {
  const value = Number(ev);
  if (Number.isNaN(value)) return;
  if (switchingProfile || switchingExposure) return;
  const token = ++evApplyToken;
  switchingExposure = true;
  setProfileButtonsDisabled(true);
  setExposureButtonsDisabled(true);
  if (els.evSlider) els.evSlider.disabled = true;
  els.videoHint.textContent = `EV → ${value >= 0 ? "+" : ""}${value.toFixed(2)}…`;
  log(`Requesting EV ${value.toFixed(2)}`);
  try {
    const res = await fetch("/api/exposure", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ev: value }),
    });
    if (!res.ok) throw new Error(await res.text());
    const cfg = await res.json();
    if (token !== evApplyToken) return;
    if (cfg.exposure_mode) setActiveExposure(cfg.exposure_mode);
    if (cfg.exposure_ev != null) setEvUi(Number(cfg.exposure_ev));
    go2rtcUrl = cfg.go2rtc_url || go2rtcUrl;
    await reloadVideo(cfg.webrtc_url);
    els.videoHint.textContent = `EV ${Number(cfg.exposure_ev ?? value).toFixed(2)} (${cfg.exposure_mode || activeExposure})`;
  } catch (err) {
    log(`EV apply failed: ${err}`);
    els.videoHint.textContent = "EV apply failed";
  } finally {
    if (token === evApplyToken) {
      switchingExposure = false;
      setProfileButtonsDisabled(false);
      setExposureButtonsDisabled(false);
      if (els.evSlider) els.evSlider.disabled = false;
    }
  }
}

function scheduleEvApply(ev) {
  setEvUi(ev);
  if (evDebounce) clearTimeout(evDebounce);
  evDebounce = setTimeout(() => {
    evDebounce = null;
    applyEv(ev);
  }, 550);
}

function syncPanelChrome(open) {
  document.body.classList.toggle("panel-open", open);
  const btn = els.panelToggle;
  if (!btn) return;
  btn.setAttribute("aria-expanded", open ? "true" : "false");
  btn.textContent = open ? "Hide panel" : "Panel";
  btn.title = open ? "Hide telemetry panel" : "Show telemetry panel";
}

function syncTopChrome(collapsed) {
  document.body.classList.toggle("top-collapsed", collapsed);
  const hideBtn = els.topToggle;
  const showBtn = els.topShow;
  if (hideBtn) {
    hideBtn.setAttribute("aria-expanded", collapsed ? "false" : "true");
    hideBtn.textContent = "Hide bar";
    hideBtn.title = "Hide top bar";
  }
  if (showBtn) {
    showBtn.hidden = !collapsed;
    showBtn.setAttribute("aria-expanded", collapsed ? "false" : "true");
  }
}

function readChromeBool(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    return raw === "1" || raw === "true";
  } catch {
    return fallback;
  }
}

function writeChromeBool(key, value) {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    /* ignore quota / private mode */
  }
}

function bindChromeToggles() {
  // Default: chrome hidden for a clean Drive view (localStorage overrides).
  const panelOpen = readChromeBool(CHROME_PANEL_KEY, false);
  const topCollapsed = readChromeBool(CHROME_TOP_KEY, true);
  syncPanelChrome(panelOpen);
  syncTopChrome(topCollapsed);

  els.panelToggle?.addEventListener("click", () => {
    const open = !document.body.classList.contains("panel-open");
    syncPanelChrome(open);
    writeChromeBool(CHROME_PANEL_KEY, open);
  });

  els.topToggle?.addEventListener("click", () => {
    syncTopChrome(true);
    writeChromeBool(CHROME_TOP_KEY, true);
  });

  els.topShow?.addEventListener("click", () => {
    syncTopChrome(false);
    writeChromeBool(CHROME_TOP_KEY, false);
  });
}

function bindCamToolsToggle() {
  const root = document.getElementById("camTools");
  const btn = document.getElementById("camToolsToggle");
  if (!root || !btn) return;
  btn.addEventListener("click", () => {
    const open = root.classList.toggle("open");
    btn.setAttribute("aria-expanded", open ? "true" : "false");
  });
  document.addEventListener("click", (ev) => {
    if (!root.classList.contains("open")) return;
    if (root.contains(ev.target)) return;
    root.classList.remove("open");
    btn.setAttribute("aria-expanded", "false");
  });
}

function bindEvControls() {
  if (!els.evSlider) return;
  els.evSlider.addEventListener("input", () => {
    const v = Number(els.evSlider.value);
    if (els.evLabel) {
      const sign = v > 0 ? "+" : "";
      els.evLabel.textContent = `${sign}${v.toFixed(2)}`;
    }
    scheduleEvApply(v);
  });
  els.evReset?.addEventListener("click", () => {
    if (evDebounce) clearTimeout(evDebounce);
    setEvUi(0);
    applyEv(0);
  });
}

async function refreshPowerHud() {
  try {
    const data = await fetch("/api/power").then((r) => {
      if (!r.ok) throw new Error(`power ${r.status}`);
      return r.json();
    });
    const temp = data.temp_c != null ? Number(data.temp_c) : null;
    if (els.powerTemp) {
      els.powerTemp.textContent = temp != null && Number.isFinite(temp) ? `${temp.toFixed(0)}°C` : "—°C";
    }
    if (els.powerHud) {
      els.powerHud.classList.toggle("hot", temp != null && temp >= 75);
    }
    if (els.powerUndervolt) {
      const now = !!data.undervolt_now;
      const earlier = !!data.undervolt_occurred && !now;
      if (now) {
        els.powerUndervolt.hidden = false;
        els.powerUndervolt.textContent = "undervolt now";
        els.powerUndervolt.classList.remove("earlier");
        els.powerUndervolt.title = "5V rail is dipping right now";
      } else if (earlier) {
        els.powerUndervolt.hidden = false;
        els.powerUndervolt.textContent = "uv earlier";
        els.powerUndervolt.classList.add("earlier");
        els.powerUndervolt.title = "Under-voltage earlier this boot (sticky until reboot)";
      } else {
        els.powerUndervolt.hidden = true;
        els.powerUndervolt.textContent = "";
        els.powerUndervolt.classList.remove("earlier");
        els.powerUndervolt.title = "";
      }
    }
    if (els.powerShed) {
      const shed = !!data.thermal_shed;
      const coolOn = !!data.thermal_shed_enabled;
      els.powerShed.hidden = !shed;
      els.powerShed.title = shed
        ? "Camera FPS/bitrate capped to cool the Pi"
        : "";
      if (data.thermal_shed_enabled != null) {
        setThermalShedUi(coolOn, shed);
      }
    }
  } catch {
    if (els.powerTemp) els.powerTemp.textContent = "—°C";
  }
}

function startPowerHud() {
  refreshPowerHud();
  setInterval(refreshPowerHud, 5000);
}

async function boot() {
  bindOrientControls();
  bindEvControls();
  bindDriveControls();
  bindChromeToggles();
  bindCamToolsToggle();
  bindThermalShedToggle();
  startPowerHud();
  initGpsMap({ gpsStatus: els.gpsStatus });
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
    go2rtcUrl = cfg.go2rtc_url || "";
    webrtcUrl = cfg.webrtc_url || "";
    setPwmStatus(!!cfg.pwm_enabled);
    renderProfileButtons(cfg);
    renderFpsButtons(cfg);
    renderExposureButtons(cfg);
    setThermalShedUi(!!cfg.thermal_shed_enabled, cfg.thermal_shed);
    if (cfg.fps != null) setActiveFps(cfg.fps, cfg.fps_active);
    if (cfg.exposure_ev != null) setEvUi(Number(cfg.exposure_ev));
    if (els.evSlider) {
      if (cfg.exposure_ev_min != null) els.evSlider.min = String(cfg.exposure_ev_min);
      if (cfg.exposure_ev_max != null) els.evSlider.max = String(cfg.exposure_ev_max);
    }
    await reloadVideo(cfg.webrtc_url);
    const note = cfg.profiles?.[cfg.active_profile]?.note || "";
    if (cfg.camera_ready === false) {
      els.videoHint.textContent = "Camera starting after boot…";
      log("Camera deferred — waiting for profile/ready");
    } else {
      els.videoHint.textContent = note || "LX steer · RT throttle · LT reverse";
    }
    log(
      `Video: ${cfg.webrtc_url} (${cfg.active_profile} @ ${cfg.fps_active ?? cfg.fps ?? "?"}fps, AE ${cfg.exposure_mode || "auto"}, EV ${Number(cfg.exposure_ev || 0).toFixed(2)}, camera_ready=${cfg.camera_ready !== false})`
    );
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
