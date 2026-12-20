# Connections to the outside

Every connection neod makes to a host outside the server it runs on, what it is for, when it happens and how to turn it off. This
list was written from the code (the files are named so you can check them). A change that adds a connection updates this file.

What is not here: nothing contacts the project's own servers. neod has no telemetry, no update check and no analytics, and the
browser interface loads no font, script or image from another site (links in the interface open another site only when you
click them). An update is installed from a release file you give it (Settings > Updates). The constant `releasesApiUrl` in
`packages/shared/src/project.ts` is not called by any code.

Features are switched with `NEO_FEATURES` in `/etc/neo/neo.env` (the settings file keeps the name `neo`); restart the service
afterwards. A feature that is off does not start the code below.

## While the panel runs

| What | To where | When | How to turn it off |
| --- | --- | --- | --- |
| **Speed test** (`apps/server/src/speedtest/`) | `speed.cloudflare.com` (downloads, uploads, latency); the list of Cloudflare's edge locations, kept 7 days | On a schedule, every 360 minutes by default, and when you press the button | Activity > Speed: set the schedule to off (the setting is `null`); or remove the feature `activity` |
| **Connectivity monitor** (`connectivity/probes.ts`, defaults in `packages/shared/src/connectivity.ts`) | The targets in its list. The defaults are your router, the host's DNS resolver (a lookup of `example.com`), `1.1.1.1`, `8.8.8.8` and `9.9.9.9` (ping, or a TCP connect when the host cannot ping) and `https://cp.cloudflare.com/generate_204`; no probe keeps anything the far side sends | Every 30 seconds per target by default | Delete or disable a target in Activity > Connectivity; or remove the feature `activity` |
| **Network flows: country and ASN databases** (`jobs/kinds/geoip-update.ts`, `netflows/service.ts`) | `download.db-ip.com` (DB-IP Lite, a redirect must stay on `db-ip.com`) | Only while Network flows is turned on, when a database is missing or older than 35 days, tried at most once a day; and on "Update now" | Leave Network flows turned off (it is off until you turn it on), or turn it off again |
| **App Store catalog** (`catalog/fetch.ts`, `shared/src/catalog.ts`) | `github.com`, a shallow `git clone` of the catalog repositories of Coolify, Runtipi, CasaOS, Umbrel, Dokploy, CapRover and the listed community stores | Once a day (checked every hour), and on "Refresh" | No switch of its own: it belongs to the feature `docker`. Remove `docker` to turn the App Store off |
| **README and images of an app** (`catalog/readme/`) | `raw.githubusercontent.com` and the other GitHub content hosts listed in `catalog/readme/sources.ts`, only https on port 443 | When you open the details of an app | Same as the App Store |
| **Docker image update check** (`docker/update-check.ts`, `docker/registry.ts`) | The registry of each image that a container runs (Docker Hub, ghcr.io, a registry you added); only the digest a tag points to. Credentials go to the registry's own host only | Every 6 hours, shortly after start, and on "Check now" | Remove the feature `docker`. There is no separate switch |
| **Weekly changelog report** (`changelogs/`) | GitHub's releases API (`api.github.com`, unauthenticated), the registry for image labels, Debian package changelogs read through `apt-get changelog` on the host or in a VM, and the Anthropic API (the model reads the notes) | Weekly, Sunday 06:00 host time by default; does nothing without an Anthropic key | Turn the schedule off (its `enabled` setting), do not enter an Anthropic key, or remove the feature `updates` |
| **Vulnerability scan** (`vulns/`, `install/stages/71-trivy.sh`) | Trivy downloads its vulnerability databases from its own default sources; scanning an image reads it from its registry. neod passes `--skip-version-check` and `--disable-telemetry` | The database update runs at 02:30 and the scan at 03:00 host time, and on "Check new image" | Remove the feature `updates` |
| **Host updates** (`updates/apt/`, `install/units/neo-apt-*.service`) | The Debian mirrors configured on the host, through `apt` | When you refresh or install updates in Settings > Updates, and by `unattended-upgrades` only if you switched automatic security updates on | Do not use the page; leave automatic security updates off; or remove the feature `updates` |
| **Stacks from git** (`git/`) | The repository URL you entered, with `git` pinned to the address it resolved once | On deploy, on a webhook and, for a stack whose auto-deploy is "poll", every `pollMinutes` (with jitter, doubling after a failure up to an hour) | Use another source for the stack (the feature `docker.git` only shows or hides the git option in the interface) |
| **Image pulls** | Docker pulls the images of a stack or an app when you deploy or update it | When you deploy or update | Do not deploy; remove the feature `docker` |
| **Drop direct mode** (`apps/web/src/features/drop/direct.ts`, `apps/server/src/drop/public/assets-direct.ts`) | A public STUN server, `stun.cloudflare.com:3478`, asked by the browsers of the room members (not by the server) to find their own public address; the file then goes from one browser to the other, never through a relay | Only in a room where direct mode is on, when a member sends a file directly | Leave direct mode off (the default) in every room, see `docs/drop.md` |
| **Claude Code chat view** (`apps/server/src/claude-view/`, `docs/claude-view.md`) | Nothing outside your own machines. neod reads and types over the SSH connection the Terminal app already has to the host and to your VMs, and a socket on each machine is forwarded back to neod with `ssh -R`; the plugin's hooks talk only to that socket. Claude Code's own connections to Anthropic are made by Claude Code on the machine, not by neod, and the plugin adds none. Push messages go out through the Web Push row above | While a chat is open, while a message waits for the plugin (up to 30 minutes); an open terminal page asks the server every 15 seconds whether Claude runs in it; a session that is switched on is looked at every 30 seconds for up to 24 hours and holds the forwarded socket meanwhile; and while Claude push is on, a look every 30 seconds to 2 minutes at every machine that has a running terminal session, with or without Claude in it | Do not install the plugin and do not open the chat, switch the four Claude switches off in Settings > Notifications, or remove the feature `terminal` |
| **Stack picture from an address** (`docker/stack-icons.ts`) | The address you typed in the stack settings: one `https` request on port 443 to a host name (private, loopback and link-local addresses are refused, redirects are checked again, raster pictures only) | When you set a stack's picture from an address | Upload a PNG instead of giving an address |
| **ISO download** (`iso/download.ts`) | The address you typed in Machines > ISO library (every address and redirect is checked; LAN addresses only when you ticked "Allow a LAN address") | When you start a download | Remove the feature `machines.iso-url` |
| **Assistant** (`assistant/runner.ts`) | `api.anthropic.com` with the API key you entered (the address can be changed by root with `ANTHROPIC_BASE_URL`). Its web search and fetch tools run at Anthropic; in Ask and Normal they need your approval, in Auto they run without asking (`docs/assistant-runbook.md`, "Web access") | On each message you send | Remove the feature `assistant`, or delete the API key in the Assistant settings |
| **Cloudflare** (`cloudflare/client.ts`, `gateway/cloudflare.ts`) | `api.cloudflare.com` with the token you entered: tunnel, DNS records and Access applications | When you publish or change a public name, and every 10 minutes (`RECONCILE_MS`) while a token is stored and the tunnel is set up; the code returns before any call when no token is stored | Do not enter a token, or delete it in Settings > Cloudflare (the feature `docker.tunnel` only shows or hides the pages in the interface) |
| **Cloudflare Tunnel** (`install/units/neo-cloudflared.service`) | `cloudflared` connects out to Cloudflare | The unit is enabled by the installer but starts only while the tunnel token file exists, which neod writes when you create a tunnel | Delete the tunnel in Settings > Cloudflare, or install with `--no-cloudflared` |
| **Certificates** (`gateway/caddy-config.ts`) | Let's Encrypt (`acme-v02.api.letsencrypt.org`; the staging address when `NEO_GATEWAY_ACME_CA=staging`) from Caddy, with the DNS challenge answered through Cloudflare | When the gateway has names that need a certificate | Set `NEO_GATEWAY_ISSUER=internal` for an internal CA, or install with `--skip-gateway` |
| **Private DNS** (`dns/`) | In LAN mode, names outside your zone are forwarded to the resolvers you listed, or else the host's own resolvers. The Tailscale instance has no upstream | When a device asks | Remove the feature `gateway.lan-dns` |
| **Tailscale** (`install/stages/62-tailscale.sh`) | `tailscaled` talks to Tailscale's servers once you have logged the host in (`sudo tailscale up`) | While logged in | `sudo tailscale down`, or install with `--no-tailscale` |
| **Web Push** (`notify/webpush.ts`, `notify/push-hosts.ts`) | The push service of the browser that subscribed: `fcm.googleapis.com`, `*.push.services.mozilla.com`, `*.push.apple.com`, `*.notify.windows.com`. The message is encrypted for that browser | When a notification fires and a browser is subscribed | Do not subscribe a browser, or remove it in Settings > Notifications |
| **Mail** (`notify/smtp.ts`) | The SMTP server you entered; the certificate is checked against the host you typed, STARTTLS is never skipped | When a notification fires and mail is switched on | Leave mail unset or switch it off in Settings > Notifications |
| **iCloud copy** (`apps/server/icloud/`, `backups/icloud/`) | Apple's iCloud, through the `pyicloud` library in a worker container, with the Apple ID you entered | On its schedule and when you start a run | Disconnect the account in Backups |
| **Backups of other servers** (`backups/servers/`) | The servers you added, over SSH with neod's own key; the host key is remembered and a changed one is refused | On the schedule and once a day to look for new containers | Remove the server in Backups |

## At install and update

These run when you run the installer (`install/install.sh`), as root, and need the network once.

- **Debian packages** from the configured mirrors with `apt-get` (libvirt, QEMU, NFS tools, `tmux`, `openssh-server`, `polkitd`, `dnsmasq-base` and others, per stage).
- **Docker's apt repository** (`download.docker.com`): the signing key is checked against a pinned SHA-256 and fingerprint (stage 72). `--no-docker` skips it.
- **Tailscale's apt repository** (`pkgs.tailscale.com`, stage 62). `--no-tailscale` skips it.
- **Trivy** from `github.com/aquasecurity/trivy/releases`, checked against `install/trivy.sha256` (stage 71).
- **The VirtIO Windows driver ISO** from `fedorapeople.org`, checked against `install/virtio-win.sha256` (stage 65). `--no-virtio-win` skips it, and `--virtio-win-iso PATH` uses a copy you already have.
- **The restic image** pinned by digest in `install/restic.image`, pulled with `docker pull` (stage 72).
- **The iCloud and Google Photos import worker images** are built with `docker build` from the release (stage 72), which needs Docker Hub and PyPI.
- **Node.js, Caddy and `cloudflared`** are not downloaded at install: they are part of the release tarball, which `pnpm release` builds from `nodejs.org` and from GitHub (`install/release/build.sh`).

A virtual machine's code-server (feature `vscode`, off by default) is downloaded by the machine itself from `github.com/coder/code-server`, one pinned file checked against a SHA-256 (`vscode/pins.ts`), when you enable it.

## Not checked

- The exact set of hosts Trivy and `pyicloud` contact is decided by those programs, not by neod.
- Programs you run yourself (stacks, machines, terminals) make whatever connections they make.
