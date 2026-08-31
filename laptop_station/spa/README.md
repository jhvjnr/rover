# JRover SPA (Vite + Tailwind)

Source: `laptop_station/spa/`  
Built output: `laptop_station/control_station/app/` (served at `/app/`)

```bash
cd laptop_station/spa
npm install
npm run build
```

Dev with API proxy to a running rover:

```bash
npm run dev
# open http://localhost:5173/app/
```

Classic UI remains at `/`. SPA nav includes Classic link back.
