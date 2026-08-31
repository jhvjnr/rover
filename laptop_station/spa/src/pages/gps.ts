import { api } from "../api";
import type { Shell } from "../shell";

type Page = { destroy: () => void };

export function mountGpsPage(shell: Shell): Page {
  const el = document.createElement("div");
  el.className = "mx-auto max-w-3xl space-y-4 p-4";
  el.innerHTML = `
    <h1 class="text-xl font-semibold">GPS</h1>
    <div class="card space-y-2">
      <div id="gpsSummary" class="text-lg font-semibold">…</div>
      <pre id="gpsRaw" class="overflow-auto rounded-lg bg-ink-950 p-3 font-mono text-xs text-mute"></pre>
      <button type="button" class="btn" id="gpsEnable">Enable GPS</button>
      <p id="gpsMsg" class="text-sm text-mute"></p>
    </div>
  `;
  shell.outlet.replaceChildren(el);
  const summary = el.querySelector("#gpsSummary") as HTMLElement;
  const raw = el.querySelector("#gpsRaw") as HTMLElement;
  const msg = el.querySelector("#gpsMsg") as HTMLElement;
  let timer = 0;

  async function refresh() {
    try {
      const [fix, status] = await Promise.all([api.gps(), api.gpsStatus()]);
      const has = !!(fix.fix && fix.lat != null);
      summary.textContent = has
        ? `${Number(fix.lat).toFixed(6)}, ${Number(fix.lon).toFixed(6)}`
        : "No fix";
      shell.setPill("gps", has ? "GPS: fix" : "GPS: …", has ? "ok" : "warn");
      raw.textContent = JSON.stringify({ fix, status }, null, 2);
    } catch (err) {
      msg.textContent = String(err);
    }
  }

  el.querySelector("#gpsEnable")!.addEventListener("click", async () => {
    msg.textContent = "Enabling…";
    try {
      const res = await fetch("/api/gps/enable", { method: "POST" }).then((r) => r.json());
      msg.textContent = JSON.stringify(res);
      await refresh();
    } catch (err) {
      msg.textContent = String(err);
    }
  });

  refresh();
  timer = window.setInterval(refresh, 2000);
  return {
    destroy() {
      window.clearInterval(timer);
      el.remove();
    },
  };
}
