# App (api template)

A Hono API with SQLite (`node:sqlite`), TypeScript run directly by Node (no compile step: Node strips the types).

## Layout

- `server/index.ts`: starts the server (`PORT`, default 3000; `DB_PATH`, default `/data/app.db`).
- `server/app.ts`: the routes (`GET /health`, `GET /api/hello`). `server/db.ts`: the database. `server/app.test.ts`: vitest tests,
  they call the app directly with an in-memory database.
- Imports between server files end in `.ts`, and only syntax that Node can strip is allowed (no `enum`, no parameter properties).

## Contract (keep it, and keep this file up to date)

- Node 26 LTS and npm (`node:26-alpine` in the Dockerfile); `package-lock.json` is committed. `package.json` says
  `"engines": { "node": ">=24" }` so a machine with Node 24 can still install; the image uses Node 26.
- `npm run dev` serves on `0.0.0.0:5173` (`node --watch`, database in `./data/app.db`).
- `npm test` runs the tests (vitest).
- `npm run build` type-checks the server.
- The Docker image (multi-stage `Dockerfile`) listens on port **3000** (`PORT`), answers `GET /health` with 200 and keeps its data
  in `/data` (`/data/app.db`).
- `.gitignore` and `.dockerignore` exclude `node_modules`, `dist` and `/data`.
