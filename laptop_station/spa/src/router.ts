export type Route =
  | { name: "drive" }
  | { name: "dakar"; courseId?: string }
  | { name: "gps" }
  | { name: "account" }
  | { name: "diag" };

type Listener = (route: Route) => void;

const listeners = new Set<Listener>();

function parseHash(hash: string): Route {
  const raw = (hash || "#/drive").replace(/^#\/?/, "");
  const [head, ...rest] = raw.split("/").filter(Boolean);
  if (head === "dakar") {
    return { name: "dakar", courseId: rest[0] };
  }
  if (head === "gps" || head === "account" || head === "diag" || head === "drive") {
    return { name: head };
  }
  return { name: "drive" };
}

export function currentRoute(): Route {
  return parseHash(location.hash);
}

export function navigate(to: string): void {
  const hash = to.startsWith("#") ? to : `#/${to.replace(/^\//, "")}`;
  if (location.hash === hash) {
    listeners.forEach((fn) => fn(currentRoute()));
    return;
  }
  location.hash = hash;
}

export function routeHref(route: Route): string {
  if (route.name === "dakar") {
    return route.courseId ? `#/dakar/${route.courseId}` : "#/dakar";
  }
  return `#/${route.name}`;
}

export function onRoute(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

window.addEventListener("hashchange", () => {
  const route = currentRoute();
  listeners.forEach((fn) => fn(route));
});
