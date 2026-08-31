import { api } from "../api";
import type { Shell } from "../shell";

type Page = { destroy: () => void };

export function mountDiagPage(shell: Shell): Page {
  const el = document.createElement("div");
  el.className = "mx-auto max-w-3xl space-y-4 p-4";
  el.innerHTML = `
    <h1 class="text-xl font-semibold">Diagnostics</h1>
    <p class="text-sm text-mute">Power + steering PWM checks. Prefer classic Diag for pulse/sweep if needed.</p>
    <div class="card space-y-3">
      <pre id="diagRaw" class="max-h-[50vh] overflow-auto rounded-lg bg-ink-950 p-3 font-mono text-xs text-mute"></pre>
      <div class="flex flex-wrap gap-2">
        <button type="button" class="btn" id="diagRefresh">Refresh</button>
        <button type="button" class="btn" id="pwmReset">Reset PWM</button>
        <button type="button" class="btn" id="pulse">Steer pulse</button>
        <a class="btn" href="/diag.html">Classic diag</a>
      </div>
      <p id="diagMsg" class="text-sm text-mute"></p>
    </div>
  `;
  shell.outlet.replaceChildren(el);
  const raw = el.querySelector("#diagRaw") as HTMLElement;
  const msg = el.querySelector("#diagMsg") as HTMLElement;

  async function refresh() {
    const data = await api.diag();
    raw.textContent = JSON.stringify(data, null, 2);
    const power = (data.power || {}) as Record<string, unknown>;
    if (power.temp_c != null) {
      shell.setPill("power", `${Number(power.temp_c).toFixed(0)}°C`);
    }
  }

  el.querySelector("#diagRefresh")!.addEventListener("click", () => {
    refresh().catch((e) => (msg.textContent = String(e)));
  });
  el.querySelector("#pwmReset")!.addEventListener("click", async () => {
    msg.textContent = "Resetting PWM…";
    try {
      const res = await fetch("/api/diag/pwm-reset", { method: "POST" }).then((r) => r.json());
      msg.textContent = JSON.stringify(res);
      await refresh();
    } catch (err) {
      msg.textContent = String(err);
    }
  });
  el.querySelector("#pulse")!.addEventListener("click", async () => {
    msg.textContent = "Pulse test…";
    try {
      const res = await fetch("/api/diag/steer-pulse", { method: "POST" }).then((r) => r.json());
      msg.textContent = JSON.stringify(res);
    } catch (err) {
      msg.textContent = String(err);
    }
  });

  refresh().catch((e) => (msg.textContent = String(e)));
  return {
    destroy() {
      el.remove();
    },
  };
}
