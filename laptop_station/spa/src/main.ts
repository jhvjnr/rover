import "./styles.css";
import { currentRoute, onRoute, type Route } from "./router";
import { mountShell } from "./shell";
import { mountDrivePage } from "./pages/drive";
import { mountDakarPage } from "./pages/dakar";
import { mountGpsPage } from "./pages/gps";
import { mountAccountPage } from "./pages/account";
import { mountDiagPage } from "./pages/diag";

const root = document.querySelector("#root");
if (!root) throw new Error("#root missing");

const shell = mountShell(root as HTMLElement);
let page: { destroy: () => void } | null = null;

function render(route: Route) {
  page?.destroy();
  page = null;
  if (route.name === "drive") page = mountDrivePage(shell);
  else if (route.name === "dakar") page = mountDakarPage(shell, route.courseId);
  else if (route.name === "gps") page = mountGpsPage(shell);
  else if (route.name === "account") page = mountAccountPage(shell);
  else if (route.name === "diag") page = mountDiagPage(shell);
}

render(currentRoute());
onRoute(render);
