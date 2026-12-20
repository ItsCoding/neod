# App Store: further sources and ideas (sources 3 to 6 built, 7 and the Later list planned)

Status as of 2026-12-18. This file lists what is **not** built yet, in the order the owner wants it. What exists is described in `docs/app-store.md`.

Built so far on `feat/app-store-v2`: Coolify, Runtipi, CasaOS and Umbrel adapters, the merged catalog with ranked source choices, the repository
registry (`CATALOG_REPOSITORIES` in `packages/shared/src/catalog.ts`), two community catalogs that reuse existing adapters: LinuxServer (CasaOS
format) and GeiserX (Runtipi format), and sources 3 to 6 of the table below: the CasaOS store discovery report (3, a developer report only, nothing
enabled), the Dokploy adapter (4), the CapRover adapter (5) and Haxxnet Compose Examples through the plain Compose importer (6). Their conversion
results are summarised below.

## How a source is added today

1. Add an entry to `CATALOG_REPOSITORIES` and the `CatalogSource` enum in `packages/shared/src/catalog.ts` (id, name, format, url, branch,
   `catalogPath`, `kind` official or community, `priority` for ranking).
2. If the format already has an adapter (`coolify`, `runtipi`, `casaos`, `umbrel`, `dokploy`, `caprover`, `compose`), nothing else converts anything: the fetch job in
   `apps/server/src/catalog/fetch.ts` checks out the repository with a sparse, HTTPS-only, hook-free shallow clone and feeds each app to the adapter
   in `packages/catalog/src/<format>.ts`.
3. If the format is new, write an adapter that turns one upstream app into neod's manifest (`casaos.ts` and `runtipi.ts` are the models; adapters are
   pure, with no network and no disk, and take the `SourceFiles` of `source.ts`; `index.ts` re-exports them) and add the format to the `CatalogFormat`
   enum in `packages/shared/src/catalog.ts`. Variables and generated secrets go through
   `packages/catalog/src/variables.ts` and `generate.ts`, rendering through `render.ts`; the existing analyzer and refusals still decide
   confirm / refuse / manual.
4. Wire the source into the conversion report (`apps/server/src/catalog/report.ts`), the service tests and `docs/app-store.md`. Search for
   `geiserx` to find every place a source is named: `fetch.ts`, `report.ts`, `service.test.ts`, `report.test.ts`, `fetch.test.ts`, the docs.
5. Measure before enabling (see "Measuring a source").

## Rules that apply to every source

- Every byte from a catalog is untrusted data. Never execute upstream install scripts, hooks or `before`/`after` commands.
- Keep the existing analyzer and install path for every repository. Converted compose goes through the same refusals (host paths, docker.sock,
  privileged, host networking, devices, capabilities) as the first four sources.
- Manifest keys are qualified by the repository id (`<source>.<appId>`) so two repositories with the same app id never overwrite each other.
- Show publisher and repository provenance in the picker. Distinguish official, community and owner-added sources (`owner-added` does not exist yet).
- Parsers get caps (size, depth, entry count), linear regexes with timing tests at 64 KiB and 4 MiB, and a fuzz-style test: any mutated input ends as
  converted / confirm / refused / manual with a reason, never as an uncaught exception.
- A source or conversion failure keeps the last good manifests; the refresh job stays cancellable.
- Each new source is enabled only after its conversion report is recorded and an opus-style security review has no Critical or Important findings.

## Measuring a source

Run the conversion report (`apps/server/src/catalog/report.ts`) against a live shallow checkout and record the result in the pull request:
manifests read, converted, no-flags, confirmation prompts, refusals, manual setups and compose errors, plus against the current baseline (six sources:
1,586 manifests, 1,299 tiles, 209 tiles with several choices; the same six sources replayed in one run on 18 December gave 1,587 manifests, 1,300 tiles and 209 tiles with several choices, because Coolify added one template upstream): **new unique tiles**, additional choices on existing tiles, and category mapping gaps. Compare new sources against a six-source replay from the same run, not against the older baseline alone.
Counts from a repository listing are not installability. Do not claim installability without an install trial.

## Sources, in order

Sources 3 to 6 are built, and 7 is still planned. Each row's status is in the Status column.

| # | Status | Source | Repository | Size | Approach |
| --- | --- | --- | --- | --- | --- |
| 3 | built as a developer report (nothing enabled); reviewed with the branch | CasaOS third-party store directory | https://github.com/IceWhaleTech/Awesome-CasaOS/blob/main/content/3rd-party-app-stores/list.md | a list of store repositories | Discovery only. Parse the list into candidate repositories (name, url, branch guess); each one is reviewed and enabled separately by the owner, never auto-enabled. Many of those stores use the CasaOS format, so enabling one is a registry entry, but check each for duplicates of LinuxServer content and for unusual compose features. |
| 4 | built and shipped; reviewed with the branch (see "The final review of the branch") | Dokploy templates | https://github.com/Dokploy/templates | about 804 blueprints | The first new adapter. Each blueprint combines `docker-compose.yml`, `template.toml` and `meta.json`. Map variables, generated secrets (the helper functions and variables that `template.toml` supports; read upstream's current documentation, this file does not copy their syntax) and domains into the wizard's settings; translate Dokploy's domain/port declarations into neod's routing choices; mark unsupported platform features manual. Needs a TOML parser with size/depth caps (check what is already in the lockfile before adding a dependency). |
| 5 | built and shipped; reviewed with the branch (see "The final review of the branch") | CapRover one-click apps | https://github.com/caprover/one-click-apps | about 370 v5 YAML definitions | Translate the v5 definitions: variables (`$$cap_*` placeholders, required/default/validation), service names, `captainVersion`, routing (`$$cap_appname` hosts, `containerHttpPort`), persistent directories, `dockerCompose` blocks. Anything that needs CapRover platform features (captain-defined networks, `caproverExtra` notes with scripts) is marked manual. |
| 6 | built and shipped; reviewed with the branch (see "The final review of the branch") | Haxxnet Compose Examples | https://github.com/Haxxnet/Compose-Examples | about 157 examples | A generic Compose importer, piloted on this repository. Infer required settings (environment values that look like secrets or are empty), ports and storage, and ask the owner to confirm ambiguous mappings in the wizard. This importer can later serve owner-added plain Compose repositories. |
| 7 | planned | Custom repositories in Settings | owner-provided | any | Only after the registry is proven by sources 1 to 6. A Settings form (repository URL, branch, catalog path, format) stored in the database, HTTPS only, `owner-added` provenance label, same checks as the built-in sources, a per-repository enable switch and a clear removal that keeps already installed stacks working. Needs its own access rules: adding a repository is a critical action. |

Notes on the counts: they come from repository snapshots in a comment on PR #3, include duplicates, and do not establish installability.

## Open items for the sources already in the branch

- Umbrel converts 19 apps fewer than the design baseline of no-flags apps (207 against 226). 182 of 244 manual apps need exports or hooks and 47
  declare dependencies. The restrictions stay; revisit only with real installs.
- LinuxServer: 4 refused templates (paths neod never permits). Desktop containers (Firefox, Gimp, LibreWolf, Remmina, Steam) are allowed with a
  confirmation: the owner decided this on 18 December. Built: the manifest marks such an app (`desktop: true`, converter version 8); the wizard
  starts a home address with the neod sign-in on and, for a home address without it, a direct port or a public address for anyone, shows a box
  ("This desktop has no login of its own. Anyone who can open this address controls it.") that Continue and Install wait for; the server refuses
  such an address unless the install input carries `desktopAcknowledged`. The "no login" note stays.
- GeiserX: all 17 entries are YAML-only Runtipi entries and open in the stack editor, not the guided wizard.
- Sources 3 to 6: built, shipped and reviewed with the branch (see "The final review of the branch"); no review beyond that has been published, so the gate under "Rules that apply to every source" applies to every later source.

## The final review of the branch (18 December)

Fixed after the whole-branch review, with tests: a Dokploy mounted file no longer ships a secret that neod replaced elsewhere (manual,
"has a file that uses a secret"); a secret that neod replaced and that is still written in a command or a URL makes the app manual in the
Compose, Dokploy and CapRover adapters ("uses a password in more than one place"); a setting that ends in a password word is generated
even when its value is a number or has a `$` in it; `SALT`, `PW` and a trailing `AUTH` count as secret words; the size watcher of a
checkout moved into `sparseCheckout`, so the discovery report has it too; link tests for the CapRover app file, the Compose file, an example
README, the top-level README and a linked Dokploy blueprint folder.

Re-measured on fresh shallow clones (guided / basic / manual, before then after the fixes): CapRover 255 / 2 / 113 to the same;
Dokploy 397 / 252 / 155 to 391 / 249 / 164 (10 apps with "uses a password in more than one place"); Haxxnet 0 / 126 / 31 to 0 / 122 / 35
(4 such apps). No real Dokploy, CapRover or Haxxnet app ended manual with "has a file that uses a secret" as its first reason.

## Later, not source-related (deferred by the plan until the owner has tested)

- App updates from the catalog. The origin record (source, app id, upstream version, source hash, converter version, compose as installed) is already
  stored for this.
- An awesome-selfhosted scanner that suggests apps with a known container image but no catalog entry.
- Domains outside Cloudflare for published apps.
- Official/community/owner-added labels everywhere an app is shown (stack detail, updates).
