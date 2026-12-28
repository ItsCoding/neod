# neod

neod is a self-hosted web panel for one small Linux server (Debian 13): virtual machines (libvirt), Docker stacks, files and
shares, backups, terminals, a network and activity view, notes, an assistant. One owner signs in; a root helper does the few things
that need root. This file is for coding agents and new contributors. If `CLAUDE.local.md` exists, read it too.

## Layout

pnpm monorepo, Node 26, TypeScript, Biome (tabs).

- `apps/server`: Fastify + tRPC server, drizzle/better-sqlite3 database, hand-written SQL migrations in `apps/server/drizzle/`.
- `apps/web`: React + TanStack Query, built with Vite. Features live in `apps/web/src/features/<name>/`.
- `apps/cli`: the `neod` command for the owner's computers, in Go with the standard library only. Check it with `gofmt -l .`,
  `go vet ./...` and `go test ./...` in the `golang` image of the release build's version.
- `packages/shared`: types, zod schemas and pure logic shared by server and web.
- `packages/host`: the host boundary (exec, libvirt, Docker, files, helper client) with a real implementation and a mock one.
- `install/`: the installer (`install.sh`, numbered `stages/`), `verify.sh`, systemd units, the release builder, the dev target.
- `e2e/`: Playwright specs that run against the mock host. `tests/`: unit-scripts (bash tools under vitest), fakes, real-host tests.
- `docs/`: user and operator docs.

## Dev loop (mock host)

`pnpm install`, then `pnpm dev`: builds the server, runs it on :3000 on a **mock host** and Vite on :5173. The mock host fakes
machines, containers, files, networks, disks, backups and the root helper, and keeps every folder the server writes to in a temporary
directory, so nothing needs root and nothing outside it is touched. Features that need a real Caddy or Cloudflare account are off by
default (see `scripts/dev.mjs`); set `NEO_FEATURES` to change the list. Look at a change in the browser before calling a UI task done.

## Tests

Full and larger runs happen in CI, not locally. Run single files (or one spec) for a quick loop while you work, push, and let
GitHub Actions do the rest. Do not run `pnpm check`, `pnpm test`, `pnpm test:real` or a whole `pnpm e2e` on your machine.

- Quick loops: `pnpm exec vitest run <path>`, `pnpm exec biome check <path>`, `pnpm exec tsc -b`,
  `pnpm e2e '<spec>\.spec' --project=desktop` (and `--project=phone`; never `pnpm e2e -- ...`).
  Web tests read the built project references: run `pnpm exec tsc -b` before `pnpm --filter @neo/web test <path>`.
- CI on a pull request (`.github/workflows/ci.yml`): a push runs **only** `Biome and types` (Biome, `tsc -b`, the server test
  types; it also runs on every push to main). Nothing else starts by itself.
- The **full run** (`.github/workflows/real-host.yml`): unit and contract tests, web tests, the state-lock script tests, the
  release build, the real-host tests in the dev target (`vitest run --project integration-real`, in shards split by measured
  duration, `docs/contributing.md`) and all Playwright specs, then the verdict. For a **pull request** it is started by adding the label `real-host` (draft or ready, branch or fork;
  once per adding, never by a push; after a push the new commit has no verdict: remove the label and add it again). Its verdict,
  the check main's ruleset requires, is `Full run for a pull request with the label real-host / Real host and e2e: all green`.
  A run started by `gh workflow run real-host.yml --repo ItsCoding/neod --ref <branch>` is for a branch without a pull request:
  GitHub ignores its checks when it judges a pull request.
  The full run also runs on every push to main, unless that exact commit already has a successful one (then the summary says the
  tests were not repeated and links the earlier run). See `docs/contributing.md`, including why a fork's change is never
  dispatched from a branch here without reading its whole diff. Failed shards upload their logs as artifacts
  (`real-host-logs-N`, `e2e-results-*`). `pnpm check` is the older all-in-one script; use it only on a machine that has to run it
  all (when CI is down, say).
- `pnpm test:real` (local, to reproduce one real-host file): starts the **dev target** (a privileged Debian 13 + systemd container,
  `install/dev-target/`, needs Docker) and runs the real-host tests in it. Pass one file:
  `bash install/dev-target/up.sh`, then `NEO_DEV_TARGET=1 pnpm exec vitest run --project integration-real <file>`. The login user is
  `NEO_DEV_TARGET_USER` (default `user`); personal settings go in the git-ignored `install/dev-target/local.env`. The dev target is
  the only "real host" a test may touch. The real-host tests are written for an arm64 target without KVM (TCG).
- Pushing: run `sh scripts/install-hooks.sh` once per clone. The pre-push hook refuses a push whose new commits match
  `publish/personal-patterns.local.txt` (see `docs/contributing.md`).
- Tests that assert changed copy are updated with the copy. Existing tests keep passing.

## Migrations

Hand-written SQL in `apps/server/drizzle/` with the next free number, a matching entry in `apps/server/drizzle/meta/_journal.json`,
idempotent statements (`IF NOT EXISTS`), and a migration test in the style of the existing `*-migration.test.ts`. Do not generate
migrations with drizzle-kit.

## Safety rules

- A test never touches a real host: no ssh to a real machine, no real Docker or libvirt outside the dev target, no real network
  services. Use the mock host, fakes, or the dev target.
- Anything that needs root goes through a helper operation (`apps/server/src/helper/`, called from the server through the helper
  client). The server runs as an unprivileged service account; do not add `sudo`, setuid or a new root path outside the helper.
- Secrets (passwords, API keys, tokens, private keys) are never logged, never put in an error message, and never sent to the browser.
  Store them through the secret store; redact them in job output.
- Every connection to the outside (update checks, API calls, downloads) is listed in `docs/outside-connections.md`. A change that
  adds one updates that file.
- Keep personal data out of the repository: use neutral values in code, tests and docs (`192.168.1.x`, `user`, `example.com`,
  `example-tailnet.ts.net`, `neo-host`, locally administered MACs `02:00:00:00:00:xx`).
- No new dependencies without a reason in the commit message.

## Storage rule

Every stored thing is one of three kinds: **yours** (home folder, Home share), **apps** (`/srv/stacks/<stack>`, volumes,
`<neo share>/<box>/docker`) or **neod** (`/var/lib/neo`, `/opt/neo`, `/etc/neo`, `<neo share>/<box>/{backups,machines,images}`).
A new feature names its kind and puts its data there. Fixed system paths are never moved. NAS paths of a box come from
`neoFolder()` (`packages/shared/src/storage-layout.ts`), never from a literal `neo-backups/...`. See `docs/storage-order.md`.

## Commits

Small commits, Conventional Commits style: `type(scope): subject` (`feat`, `fix`, `docs`, `test`, `refactor`, `chore`), imperative,
lower case. One concern per commit; tests and docs travel with the change they cover.

If `CLAUDE.local.md` exists, read it too.
