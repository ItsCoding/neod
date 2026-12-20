# App (blank template)

An empty skeleton. Scaffold the app here, for example `npm create vite@latest`, then fill in the scripts and the Dockerfile.

## Contract (keep it, and keep this file up to date)

- Node 26 LTS and npm (`node:26-alpine` in the Dockerfile); `package-lock.json` is committed. `package.json` says
  `"engines": { "node": ">=24" }` so a machine with Node 24 can still install; the image uses Node 26.
- `npm run dev` serves on `0.0.0.0:5173`.
- `npm test` runs the tests (vitest).
- `npm run build` builds the app.
- The Docker image (multi-stage `Dockerfile`) listens on port **3000** (`PORT`), answers `GET /health` with 200 and keeps its data
  in `/data`.
- `.gitignore` and `.dockerignore` exclude `node_modules`, `dist` and `/data`.
