const els = {
  airtime: document.getElementById("airtime"),
  data: document.getElementById("data"),
  raw: document.getElementById("raw"),
  msg: document.getElementById("msg"),
  freshness: document.getElementById("freshness"),
  refresh: document.getElementById("refresh"),
  recharge: document.getElementById("recharge"),
};

function fmtAirtime(rand) {
  if (rand == null) return "Unknown";
  return `R${Number(rand).toFixed(2)}`;
}

function fmtData(mb) {
  if (mb == null) return "Unknown";
  const n = Number(mb);
  if (n >= 1024) return `${(n / 1024).toFixed(2)} GB`;
  return `${n.toFixed(0)} MB`;
}

function ageLabel(ts) {
  if (!ts) return "never queried";
  const sec = Math.max(0, Date.now() / 1000 - ts);
  if (sec < 60) return "just now";
  if (sec < 3600) return `${Math.floor(sec / 60)} min ago`;
  return `${Math.floor(sec / 3600)} h ago`;
}

function render(payload) {
  const st = payload.status || {};
  els.airtime.textContent = fmtAirtime(st.airtime_rand);
  els.data.textContent = fmtData(st.data_mb);
  els.freshness.textContent = ageLabel(st.queried_at);
  els.freshness.className = "pill" + (st.needs_recharge ? " bad" : " ok");
  const chunks = [st.airtime_text, st.data_text, st.recharge_ussd, st.error].filter(Boolean);
  els.raw.textContent = chunks.join("\n\n") || "—";
  if (st.needs_recharge) {
    els.msg.textContent = "Data looks empty. Please Recharge Me can be sent to 072 796 5666.";
  } else {
    els.msg.textContent = `SMS alerts go to ${payload.sms_number || "—"}.`;
  }
}

async function load() {
  const payload = await fetch("/api/account").then((r) => r.json());
  render(payload);
}

els.refresh.addEventListener("click", async () => {
  els.refresh.disabled = true;
  els.msg.textContent = "Querying Vodacom USSD… (up to ~20s)";
  try {
    const payload = await fetch("/api/account/refresh", { method: "POST" }).then((r) => r.json());
    render(payload);
  } catch (err) {
    els.msg.textContent = String(err);
  } finally {
    els.refresh.disabled = false;
  }
});

els.recharge.addEventListener("click", async () => {
  if (!confirm("Send Please Recharge Me (*140*02*0727965666#) to Jurie's phone?")) return;
  els.recharge.disabled = true;
  els.msg.textContent = "Sending Please Recharge Me…";
  try {
    const payload = await fetch("/api/account/please-recharge", { method: "POST" }).then((r) => r.json());
    render(payload);
    els.msg.textContent = payload.text || payload.error || "USSD sent.";
  } catch (err) {
    els.msg.textContent = String(err);
  } finally {
    els.recharge.disabled = false;
  }
});

load().catch((err) => {
  els.msg.textContent = String(err);
});
