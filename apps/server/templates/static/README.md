# App (static template)

Vite + React + TypeScript. The production image serves the built site with nginx.

## Layout

- `src/main.tsx`, `src/App.tsx`: the app. `src/App.test.tsx`: a vitest test (renders to a string, no browser needed).
- `vite.config.ts`: dev server on `0.0.0.0:5173` (any Host header is allowed, the gateway reaches it under another name).
- `nginx.conf`: listens on 3000, answers `/health`, falls back to `index.html`.

## Contract (keep it, and keep this file up to date)

- Node 26 LTS and npm (`node:26-alpine` in the Dockerfile); `package-lock.json` is committed. `package.json` says
  `"engines": { "node": ">=24" }` so a machine with Node 24 can still install; the image uses Node 26.
- `npm run dev` serves on `0.0.0.0:5173`.
- `npm test` runs the tests (vitest).
- `npm run build` type-checks and builds into `dist/`.
- The Docker image (multi-stage `Dockerfile`) listens on port **3000**, answers `GET /health` with 200. A static site keeps no data;
  if you add some, it lives in `/data`.
- `.gitignore` and `.dockerignore` exclude `node_modules`, `dist` and `/data`.
- `vite.config.ts` sets `server.allowedHosts: true` for the dev server only: it has no published port and is reached through the neod
  sign-in. Do not copy that setting into anything that is published.
