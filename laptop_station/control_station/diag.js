const els = {
  healthPill: document.getElementById("healthPill"),
  powerValue: document.getElementById("powerValue"),
  powerDetail: document.getElementById("powerDetail"),
  pwmHeading: document.getElementById("pwmHeading"),
  pwmValue: document.getElementById("pwmValue"),
  pwmDetail: document.getElementById("pwmDetail"),
  checkKv: document.getElementById("checkKv"),
  wiringList: document.getElementById("wiringList"),
  hintList: document.getElementById("hintList"),
  msg: document.getElementById("msg"),
  raw: document.getElementById("raw"),
  refresh: document.getElementById("refresh"),
  pwmReset: document.getElementById("pwmReset"),
  pulse: document.getElementById("pulse"),
  sweep: document.getElementById("sweep"),
};

function setPill(el, text, kind) {
  el.textContent = text;
  el.className = "pill" + (kind ? ` ${kind}` : "");
}

function kv(dl, rows) {
  dl.innerHTML = "";
  for (const [k, v] of rows) {
    const wrap = document.createElement("div");
    const dt = document.createElement("dt");
    const dd = document.createElement("dd");
    dt.textContent = k;
    dd.textContent = v;
    wrap.append(dt, dd);
    dl.append(wrap);
  }
}

function list(ul, items) {
  ul.innerHTML = "";
  for (const item of items) {
    const li = document.createElement("li");
    li.textContent = item;
    ul.append(li);
  }
}

function yn(v) {
  return v ? "yes" : "no";
}

function renderStatus(data) {
  const power = data.power || {};
  const checks = data.checks || {};
  const vehicle = data.vehicle || {};

  if (power.under_voltage_now) {
    els.powerValue.textContent = "Undervolt NOW";
    setPill(els.healthPill, "Diag: undervolt", "bad");
  } else if (power.under_voltage_occurred) {
    els.powerValue.textContent = "Undervolt (earlier)";
    setPill(els.healthPill, "Diag: warn", "warn");
  } else if (data.ok) {
    els.powerValue.textContent = "OK";
    setPill(els.healthPill, "Diag: OK", "ok");
  } else {
    els.powerValue.textContent = "Check";
    setPill(els.healthPill, "Diag: check", "warn");
  }

  const bits = [];
  if (power.temp_c != null) bits.push(`${Number(power.temp_c).toFixed(0)}°C`);
  if (power.throttled) bits.push(power.throttled);
  els.powerDetail.textContent = bits.join(" · ") || "—";

  const pin = data.steer_pin ?? 13;
  if (els.pwmHeading) els.pwmHeading.textContent = `PWM / GPIO ${pin}`;

  if (data.pulse_us == null) {
    els.pwmValue.textContent = "—";
  } else {
    els.pwmValue.textContent = `${data.pulse_us} µs`;
  }
  els.pwmDetail.textContent = data.pwm_driver_enabled
    ? `GPIO ${pin} · driver on · failsafe ${vehicle.failsafe ? "ON" : "live"}`
    : `GPIO ${pin} · PWM driver disabled`;

  kv(els.checkKv, [
    ["steer GPIO", String(pin)],
    ["pigpiod", yn(checks.pigpiod)],
    ["pigpio connected", yn(checks.pigpio_connected)],
    ["rover.service", yn(checks.rover_service)],
    ["steer calib", yn(checks.calib)],
    ["under-volt now", yn(checks.under_voltage_now)],
    ["under-volt occurred", yn(checks.under_voltage_occurred)],
    ["diag busy", yn(vehicle.diag_busy)],
  ]);

  list(els.wiringList, data.wiring || []);
  list(els.hintList, data.hints?.length ? data.hints : ["No extra hints."]);
}

async function load() {
  const data = await fetch("/api/diag").then((r) => r.json());
  renderStatus(data);
  return data;
}

function busy(on) {
  els.refresh.disabled = on;
  if (els.pwmReset) els.pwmReset.disabled = on;
  els.pulse.disabled = on;
  els.sweep.disabled = on;
}

els.refresh.addEventListener("click", async () => {
  busy(true);
  els.msg.textContent = "Refreshing…";
  try {
    await load();
    els.msg.textContent = "Status updated.";
  } catch (err) {
    els.msg.textContent = String(err);
  } finally {
    busy(false);
  }
});

els.pwmReset?.addEventListener("click", async () => {
  busy(true);
  els.msg.textContent = "Re-arming pigpio / neutral PWM…";
  try {
    const result = await fetch("/api/diag/pwm-reset", { method: "POST" }).then((r) =>
      r.json()
    );
    els.raw.textContent = JSON.stringify(result, null, 2);
    els.msg.textContent = result.ok
      ? `PWM reset OK — steer ${result.steer_us}µs` +
        (result.esc_us != null ? `, esc ${result.esc_us}µs` : "")
      : result.error || "PWM reset failed";
    setPill(
      els.healthPill,
      result.ok ? "Diag: PWM reset" : "Diag: PWM fail",
      result.ok ? "ok" : "bad"
    );
    await load();
  } catch (err) {
    els.msg.textContent = String(err);
  } finally {
    busy(false);
  }
});

els.pulse.addEventListener("click", async () => {
  busy(true);
  els.msg.textContent = "Pulse test: left → center → right (watch for motion)…";
  try {
    const result = await fetch("/api/diag/steer-pulse", { method: "POST" }).then((r) =>
      r.json()
    );
    els.raw.textContent = JSON.stringify(result, null, 2);
    els.msg.textContent = result.interpretation || result.error || "Done.";
    setPill(
      els.healthPill,
      result.ok ? "Diag: pulse OK" : "Diag: pulse FAIL",
      result.ok ? "ok" : "bad"
    );
    await load();
  } catch (err) {
    els.msg.textContent = String(err);
  } finally {
    busy(false);
  }
});

els.sweep.addEventListener("click", async () => {
  if (!confirm("Sweep steering full left/right? Elevate wheels / clear path.")) return;
  busy(true);
  els.msg.textContent = "Sweeping servo (~4s). Watch the front wheels…";
  try {
    const result = await fetch("/api/diag/steer-sweep", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hold_s: 1.0 }),
    }).then((r) => r.json());
    els.raw.textContent = JSON.stringify(result, null, 2);
    els.msg.textContent = result.interpretation || result.error || "Sweep done.";
    await load();
  } catch (err) {
    els.msg.textContent = String(err);
  } finally {
    busy(false);
  }
});

load().catch((err) => {
  els.msg.textContent = String(err);
  setPill(els.healthPill, "Diag: error", "bad");
});
