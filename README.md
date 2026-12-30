<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/neod-on-dark.svg">
    <img src="docs/brand/neod-on-light.svg" alt="neod" height="56">
  </picture>
</h1>

**Early and moving fast.** neod runs daily on my own server, but it isn't a polished release yet. Expect breaking changes, rough setup and missing docs. It's only tested on Debian 13. It manages VMs, Docker and disks with root access, so don't put it on a machine you can't afford to reinstall. v1.0 will be the first version I recommend to others.

## What neod is

neod is a self-hosted web panel for one small Linux server. One owner signs in; a small root helper does the few things that need root, and the panel itself runs as an unprivileged service account. It looks like a desktop in the browser (windows, a dock, a phone layout), and the apps in it manage the machine they run on.

## What it does today

- **Machines:** virtual machines on libvirt/QEMU, with a library of ISO files, disk images and ready systems ([how](docs/images-and-ready-systems.md)), consoles, snapshots and disk changes.
- **Docker:** Compose stacks (written in the panel, or pulled from git), with logs, updates and rollback, and an App Store with catalogs of ready-made apps.
- **Files and Disk:** a file browser (also inside VMs), network shares, drives and what uses the space.
- **Backups:** restic backups of folders, VMs and Docker data, other servers over SSH, an iCloud copy and an import of Google Photos exports.
- **Network:** devices on the LAN (with wake-on-LAN), traffic per flow, a speed test, a gateway (Caddy) with names for your apps, Tailscale and Cloudflare tunnels.
- **Terminal, Notes, Drop:** terminals on the host and in VMs, with a chat view of Claude Code sessions that can send messages and answer permission dialogs from a phone (`docs/claude-view.md`), a notes app, and file sharing with links.
- **Maintenance and Activity:** pending updates on the host and in Debian VMs, an image vulnerability scan (Trivy), and a view of what the server is doing.
- **Assistant:** a chat that works the panel's tools. It needs your own Anthropic API key. There is also an MCP endpoint with API tokens, so a coding agent can use the same tools.
- **Sign-in:** a password with a one-time code, passkeys, and an approval step for new browsers, also from a device you already use ([approving a new browser](docs/browser-approval.md)). Where the sign-in page opens with the passkey, neod asks for it by itself, except right after you logged out. Access can be limited per app and per network ([access by network](docs/access-by-network.md)).
- **Updates:** neod can update itself from a release tarball you give it. Optionally the state lives in an encrypted volume that stays locked until you unlock it.

Each of these has rough edges. The guides in `docs/` cover some of them in more detail.

## Requirements

- A machine running **Debian 13** that you can afford to reinstall. For virtual machines it needs KVM (the installer refuses a host without it).
- Root access for the installer.
- To try it or work on it: **Node 26** (see `.nvmrc`) and **pnpm** (the version in `package.json`).

## Trying it on the mock host

You don't need a server to look at neod. The mock host fakes machines, containers, files, networks, disks and the root helper, and keeps everything it writes in a temporary directory.

```sh
pnpm install
pnpm dev
```

This builds the server and runs it on port 3000 with the mock host, and starts the web app on port 5173. Features that need a real Caddy or a Cloudflare account are off by default (`scripts/dev.mjs`; set `NEO_FEATURES` to change that).

## Installing on Debian 13

The installer lives in `install/`: `install/install.sh` and numbered stages, a `verify.sh` and an `uninstall.sh`. It installs libvirt, Docker, Caddy and other packages, so read [install/README.md](install/README.md) first. It describes the installer's flags and what each stage changes on the host.

There is no one-line installer and no published release download yet. A release tarball is built from a checkout with `pnpm release` (see `install/release/`).

**A note on names:** the project is called neod, but on a host its parts keep the name `neo`: the systemd service (`neo.service`), the service user and group, `/opt/neo`, `/etc/neo`, `/var/lib/neo`, the `neo` command, the `NEO_*` settings, the Docker names and the backup folders. The name was changed late and these stay as they are, so an installation keeps running across the rename without a migration.

## Development and tests

- `pnpm check` runs Biome, `tsc -b`, the server test project, the vitest projects (unit, contract) and the web tests. Run it before a commit.
- `pnpm test` runs the vitest projects; `pnpm exec vitest run <path>` runs one file.
- Web tests read the built project references, so run `pnpm exec tsc -b` before `pnpm --filter @neo/web test`.
- `pnpm e2e '<spec>\.spec' --project=desktop` runs Playwright specs against the mock host (also `--project=phone`).
- `pnpm test:real` starts a privileged Debian 13 container with systemd (the dev target, `install/dev-target/`) and runs the real-host tests in it. It needs Docker. It is the only "real host" a test may touch.

[CLAUDE.md](CLAUDE.md) describes the layout, the conventions and the safety rules, for people and for coding agents.

## What is still missing before v1.0

- A setup wizard for a first run.
- A documentation site.
- Signed releases, and updates that verify them.
- Real-host tests in CI (today they run on my machine, and CI runs the mock-host tests only).

## Contributing

Issues and pull requests are welcome. Expect churn: things move, get renamed and get removed while this is pre-1.0, so for anything bigger than a small fix, open an issue first. [CLAUDE.md](CLAUDE.md) has the commit style and the rules a change has to follow.

## Security

neod runs as root through a helper, so please report a vulnerability privately instead of in a public issue. Use the repository's **Security** tab and **Report a vulnerability** (GitHub's private vulnerability reporting).

## Licence

[AGPL-3.0-or-later](LICENSE). Third-party components and their licences are listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
