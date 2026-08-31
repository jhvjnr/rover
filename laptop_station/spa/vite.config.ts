import { defineConfig } from "vite";

export default defineConfig({
  base: "/app/",
  build: {
    outDir: "../control_station/app",
    emptyOutDir: true,
  },
  server: {
    proxy: {
      "/api": "http://127.0.0.1:8090",
      "/ws": { target: "ws://127.0.0.1:8090", ws: true },
      "/go2rtc": "http://127.0.0.1:8090",
    },
  },
});
