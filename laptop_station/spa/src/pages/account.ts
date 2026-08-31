import { api } from "../api";
import type { Shell } from "../shell";

type Page = { destroy: () => void };

function fmtAirtime(rand: unknown): string {
  if (rand == null) return "Unknown";
  return `R${Number(rand).toFixed(2)}`;
}

function fmtData(mb: unknown): string {
  if (mb == null) return "Unknown";
  const n = Number(mb);
  if (n >= 1024) return `${(n / 1024).toFixed(2)} GB`;
  return `${n.toFixed(0)} MB`;
}

export function mountAccountPage(shell: Shell): Page {
  const el = document.createElement("div");
  el.className = "mx-auto max-w-3xl space-y-4 p-4";
  el.innerHTML = `
    <h1 class="text-xl font-semibold">Airtime</h1>
    <div class="grid gap-3 sm:grid-cols-2">
      <div class="card">
        <div class="text-xs uppercase tracking-wide text-mute">Airtime</div>
        <div id="airtime" class="mt-1 text-2xl font-semibold">…</div>
      </div>
      <div class="card">
        <div class="text-xs uppercase tracking-wide text-mute">Data</div>
        <div id="data" class="mt-1 text-2xl font-semibold">…</div>
      </div>
    </div>
    <div class="card space-y-3">
      <pre id="raw" class="overflow-auto rounded-lg bg-ink-950 p-3 font-mono text-xs text-mute"></pre>
      <p id="msg" class="text-sm text-mute"></p>
      <div class="flex flex-wrap gap-2">
        <button type="button" class="btn btn-primary" id="refresh">Refresh USSD</button>
        <button type="button" class="btn" id="recharge">Please recharge me</button>
      </div>
    </div>
  `;
  shell.outlet.replaceChildren(el);

  const airtime = el.querySelector("#airtime") as HTMLElement;
  const data = el.querySelector("#data") as HTMLElement;
  const raw = el.querySelector("#raw") as HTMLElement;
  const msg = el.querySelector("#msg") as HTMLElement;

  function render(payload: Record<string, unknown>) {
    const st = (payload.status || {}) as Record<string, unknown>;
    airtime.textContent = fmtAirtime(st.airtime_rand);
    data.textContent = fmtData(st.data_mb);
    const chunks = [st.airtime_text, st.data_text, st.recharge_ussd, st.error].filter(Boolean);
    raw.textContent = chunks.join("\n\n") || "—";
    msg.textContent = st.needs_recharge
      ? "Data looks empty."
      : `SMS alerts → ${payload.sms_number || "—"}`;
  }

  async function load() {
    render(await api.account());
  }

  el.querySelector("#refresh")!.addEventListener("click", async () => {
    msg.textContent = "Querying Vodacom USSD…";
    try {
      render(await api.accountRefresh());
    } catch (err) {
      msg.textContent = String(err);
    }
  });
  el.querySelector("#recharge")!.addEventListener("click", async () => {
    if (!confirm("Send Please Recharge Me USSD?")) return;
    msg.textContent = "Sending…";
    try {
      const payload = await fetch("/api/account/please-recharge", { method: "POST" }).then((r) =>
        r.json()
      );
      render(payload);
      msg.textContent = payload.text || payload.error || "Sent.";
    } catch (err) {
      msg.textContent = String(err);
    }
  });

  load().catch((err) => {
    msg.textContent = String(err);
  });

  return {
    destroy() {
      el.remove();
    },
  };
}
