import { currentRoute, navigate, onRoute, routeHref, type Route } from "./router";

const NAV: { route: Route; label: string }[] = [
  { route: { name: "drive" }, label: "Drive" },
  { route: { name: "dakar" }, label: "Dakar" },
  { route: { name: "gps" }, label: "GPS" },
  { route: { name: "account" }, label: "Airtime" },
  { route: { name: "diag" }, label: "Diag" },
];

export type Shell = {
  root: HTMLElement;
  outlet: HTMLElement;
  setPill: (id: string, text: string, kind?: "ok" | "warn" | "bad") => void;
  destroy: () => void;
};

export function mountShell(parent: HTMLElement): Shell {
  parent.innerHTML = `
    <div class="flex h-full min-h-0 flex-col">
      <header class="flex flex-wrap items-center justify-between gap-3 border-b border-ink-700 bg-gradient-to-b from-ink-900 to-ink-950 px-3 py-2.5 pt-[max(0.65rem,env(safe-area-inset-top))]">
        <div class="flex items-center gap-3">
          <div class="text-lg font-semibold tracking-wide text-mist">JRover</div>
          <nav class="flex flex-wrap gap-1" id="spaNav"></nav>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <span id="pillWs" class="pill pill-warn">Pi: …</span>
          <span id="pillGps" class="pill pill-warn">GPS: …</span>
          <span id="pillPower" class="pill">—°C</span>
          <a class="btn" href="/" title="Classic multi-page UI">Classic</a>
        </div>
      </header>
      <main id="spaOutlet" class="min-h-0 flex-1 overflow-auto"></main>
    </div>
  `;

  const nav = parent.querySelector("#spaNav") as HTMLElement;
  const outlet = parent.querySelector("#spaOutlet") as HTMLElement;
  const pills = {
    ws: parent.querySelector("#pillWs") as HTMLElement,
    gps: parent.querySelector("#pillGps") as HTMLElement,
    power: parent.querySelector("#pillPower") as HTMLElement,
  };

  function renderNav(active: Route) {
    nav.innerHTML = "";
    for (const item of NAV) {
      const a = document.createElement("a");
      a.href = routeHref(item.route);
      a.className =
        "nav-link" + (item.route.name === active.name ? " nav-link-active" : "");
      a.textContent = item.label;
      a.addEventListener("click", (e) => {
        e.preventDefault();
        navigate(routeHref(item.route).slice(1));
      });
      nav.appendChild(a);
    }
  }

  function setPill(id: string, text: string, kind?: "ok" | "warn" | "bad") {
    const el = pills[id as keyof typeof pills];
    if (!el) return;
    el.textContent = text;
    el.className = "pill" + (kind ? ` pill-${kind}` : "");
  }

  renderNav(currentRoute());
  const off = onRoute((route) => renderNav(route));

  if (!location.hash) navigate("/drive");

  return {
    root: parent,
    outlet,
    setPill,
    destroy: () => {
      off();
      parent.innerHTML = "";
    },
  };
}
