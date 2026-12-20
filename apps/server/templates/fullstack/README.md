# App (fullstack template)

A React + TypeScript frontend (Vite, in `web/`) and a Hono API (in `server/`) that also serves the built frontend. SQLite through
`node:sqlite`. The server is TypeScript run directly by Node (no compile step: Node strips the types).

## Layout

- `web/`: the frontend (`web/src/App.tsx`, one vitest test). `vite.config.ts` has `root: "web"` and builds into `dist/web`.
- `server/`: `index.ts` starts the server (`PORT`, default 3000; `DB_PATH`, default `/data/app.db`; `WEB_ROOT`, default `./dist/web`),
  `app.ts` has the routes (`GET /health`, `GET /api/hello`), `db.ts` the database, `app.test.ts` the tests (they call the app directly
  with an in-memory database).
- `dev.mjs`: what `npm run dev` runs: Vite on 5173 (it proxies `/api` to the API) and the API on 3001 with `node --watch`
  (database in `./data/app.db`).
- Imports between server files end in `.ts`, and only syntax that Node can strip is allowed (no `enum`, no parameter properties).

## Contract (keep it, and keep this file up to date)

- Node 26 LTS and npm (`node:26-alpine` in the Dockerfile); `package-lock.json` is committed. `package.json` says
  `"engines": { "node": ">=24" }` so a machine with Node 24 can still install; the image uses Node 26.
- `npm run dev` serves on `0.0.0.0:5173`.
- `npm test` runs the tests of both sides (vitest).
- `npm run build` type-checks and builds the frontend into `dist/web`.
- The Docker image (multi-stage `Dockerfile`) listens on port **3000** (`PORT`), answers `GET /health` with 200 and keeps its data
  in `/data` (`/data/app.db`).
- `.gitignore` and `.dockerignore` exclude `node_modules`, `dist` and `/data`.
- `vite.config.ts` sets `server.allowedHosts: true` for the dev server only: it has no published port and is reached through the neod
  sign-in. Do not copy that setting into anything that is published.
