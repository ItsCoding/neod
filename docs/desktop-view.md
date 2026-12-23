# The Desktop view: owner guide

The Desktop view (feature `desktop`) is how the panel looks on a computer: windows, a Dock, an App Drawer, and your
web apps in windows next to the terminal and the machine consoles. A phone gets the same apps full-screen with a phone dock. There is no
separate classic layout any more: every panel address opens in this shell, and "Open at start" in Settings > Desktop chooses what
`/` shows. This page is
about the parts that need the gateway: apps in windows and your own apps.

## What it needs

- Features `desktop` and `desktop.services` in `NEO_FEATURES`. They are part of the installer's default: a new install has
  them, and an upgrade whose list is still exactly the previous default gets them added (a list you edited is left alone: add
  the two names by hand). `--skip-gateway` leaves out `desktop.services`. The installer also adds `desktop` to a list that lacks it, because the shell is
  the only layout now. The gateway must be set up (Settings > Network). Apps in windows
  need the **panel locked to the gateway** (Settings > Network > "Close the plain HTTP address"), because a window asks for a
  one-time ticket that only works over the panel's own `https://neo.<zone>` name.
- Open the panel at its own name (`https://neo.lab.<base>`). Opened under any other address (the plain LAN address, a
  `localhost` tunnel) the app cannot sign in to its window, because the sign-in cookie only works inside the zone; the window
  says so and offers "Open in new tab".

## Apps in windows

Everything the gateway serves under `*.lab.<base>` can open in a window: stacks with an internal name, a machine's web address,
and the custom apps below. A window shows the app in a sandboxed frame (scripts, forms, popups and downloads work; it can
never navigate the desktop) and the real address in a strip above it.

- **Only through the neod desktop** (Publishing, Web address, or when adding an app) makes the name answer only to a browser
  that opened the app from the signed-in desktop. Anyone else gets "Open this app from the neod desktop". This covers the
  internal name only: a Cloudflare public hostname of the same stack is a different door.
- Every app behind an internal name opens in a window. neod replaces the app's own anti-framing headers (`X-Frame-Options`, `frame-ancestors`) on those names with its own rule, so only the neod panel can frame the app. An app that breaks out of frames with a script, or that signs in at another site, can still fail inside a window; "Open in new tab" is always there. See `superpowers/specs/frame-all-as-built.md`.
- **Headers that say who signed in.** The gateway removes them from every request before an app sees it, on internal names and
  through the tunnel: `Remote-User`, `Remote-Email`, `Remote-Name`, `Remote-Groups`, `X-Forwarded-User`, `X-Forwarded-Email`,
  `X-Forwarded-Preferred-Username`, `X-Forwarded-Groups`, `X-Webauth-User` and `X-Neo-Jwt-Assertion`, in any case and also
  written with `_`. So a visitor cannot pretend to be somebody by sending one. `X-Neo-*` headers are removed for apps too.
  `Cf-Access-*` headers and the `CF_Authorization` cookie are what Cloudflare Access sets. They are passed on only on a
  public name that neod knows to be protected: neod made the Access application for it (Publishing, Web address, "Only
  these e-mail addresses"). Everywhere else they are removed: on internal names, on public names open to everyone and on
  public names whose Access application neod does not know. So an app behind a policy you made by hand in the Cloudflare
  dashboard gets neither.
- **Remote use.** Over the Cloudflare-published panel the desktop itself works, but the app windows load only where
  `*.lab.<base>` resolves and routes: at home (LAN mode) or on the tailnet. Elsewhere a window shows "This app did not answer
  from this network" after 15 seconds, with "Open in new tab" and "Try again". Desktop-only apps are never published through
  the tunnel.

## App icons

Services, machines' web addresses and routed custom apps show **the app's own icon** in the App Drawer, the Dock, the
launcher, the Browser's list and the window title bar. neod finds it at the app itself (the page's `<link rel="icon">` or
`apple-touch-icon`, then `/favicon.ico`, then `/apple-touch-icon.png`), keeps it, and serves it from the panel's own address,
so your browser never contacts the app or the internet for it. Until an app has one, or when it does not load, the built-in
globe (monitor for a machine) is shown. A moment after an app starts answering, its icon appears without a reload.

- **Choose another icon.** *Customize* on a service, or *Edit* on a routed custom app, has **Use the app's own icon** (on by
  default). Switch it off and pick one of the built-in icons; that choice always wins. A plain link (not routed through neod) has
  no device neod can ask, so it keeps the picker. Custom apps saved before this feature held the globe, which was the default
  then; an update converted them once to "the app's own icon", so a globe you pick now stays a globe.
- **Say where a stack's icon is.** Add a label to the service an internal name of the stack points at (each name has its own
  icon):

  ```yaml
  services:
    web:
      labels:
        neo.icon: /static/logo.png   # a path on the service itself, asked first
        # neo.icon: database         # or the name of a built-in icon, used instead of a picture
  ```

  A path is fetched through the service's route like any icon; a name must be one of the built-in icons (otherwise it is ignored).
  A changed label (after a redeploy or an edit of the compose file) is noticed within a minute of the next time the desktop
  lists its apps.
- **Safety.** The server asks the app only at the address the route is pinned to, never follows a link or redirect to another
  host, and serves only a still picture it has checked (PNG, JPEG, GIF, WebP, ICO; SVG without scripts or links) of at most
  256 KB. Pages are read for 64 KB at most, in linear time, so an app (or a compromised device) cannot stall neod with a
  hostile page or picture. An https app that answers to a name is asked for that name, like at the gateway. How it works: `superpowers/specs/app-icons-as-built.md`.

## Apps that cannot run in a window

Some web apps break inside a frame: they look at `window.top` or `window.parent` and fail (some NAS panels do). Give such
an app **Open in: Browser tab**: *Customize* on a service, or *Edit* on a routed custom app (in "Route through neod"), has the
select; the default is **Desktop window**. The App Drawer, the Dock, the launcher, desktop icons, deep links and the Browser
then open the app in a real browser tab at its own address (`https://<name>.lab.<base>`). An app that is "only through the neod
desktop" gets a one-time ticket first, so the tab is signed in; if neod cannot issue one (the panel is not locked to the
gateway) it shows the reason and opens nothing. Browsers may hold back a tab that no click opened (a link such as
`/desktop?open=svc:...`); then use the app's icon.

## The Browser app

The Browser shows neod's own addresses (`https://<name>.lab.<base>`) in tabs. Any other address (the internet, a device that is
not routed through neod, `http://` addresses) opens in a **real browser tab** and is never put in a frame, whatever is typed;
`javascript:`, `data:`, `file:`, addresses with a user name, loopback and link-local addresses are refused with a sentence. The
panel's content security policy allows frames from `https://*.lab.<base>` only, so even a bug in the page could not frame
anything else.

## Your own apps

*App Drawer > Add app.* An address is either a **link** (opens in a browser tab) or, for a device on your home network, a
**route through neod**: the device gets a name `<label>.lab.<base>`, opens inside the desktop, can be limited to the desktop
(or to your LAN/tailnet), and is served over HTTPS by neod's certificate. Creating, changing or re-checking a route needs a
password sign-in from the last 12 hours.

What can be routed: a private IPv4 address (10.x, 172.16-31.x, 192.168.x) or a host name that resolves to such addresses, on
http or https. A name is looked up **once** and the route is pinned to the address it gave; if the device moves, use "Re-check
address" in the app's menu (it needs the 12 h sign-in). Refused, with the reason in plain words: this host's own addresses (including 127.0.0.1), the Docker networks
on this host (publish the stack instead), virtual machine networks while they are running (use the machine's web address), the network and broadcast
address of your LAN, public addresses, link-local and cloud metadata addresses, IPv6, and a name that resolves to several
addresses of which one is forbidden.

**https devices.** neod checks the device's certificate for the **name you typed**. Routers and NAS boxes with a certificate from
your own CA work after you install that CA on the neod host (Debian: copy it to `/usr/local/share/ca-certificates/` as
`.crt`, run `update-ca-certificates`, then `sudo systemctl restart neo-caddy`); "Check address" then says the certificate is
trusted. A device that has only a self-signed certificate, or that you typed by IP address, shows "untrusted": choose
**Accept a self-signed certificate** (neod then does not verify that device at all, on your home network only). Until you do,
its name answers 502.

If a route's address stops being allowed (the host got that address, a Docker network now covers it) the route is switched
off and an attention item names the app. If you turn the `desktop` feature off, custom apps are not served either (their
routes come back with the feature). Deleting an app removes its route first.

## Checking it on a real host

`tests/integration-real/desktop-services.test.ts` runs all of the above against the release on the dev target (real neod, real
Caddy, a real Chromium on your Mac): `NEO_DEV_TARGET_NAME=neo-d-m7 NEO_DEV_TARGET_SSH_PORT=22731 bash install/dev-target/up.sh`,
then the same variables plus `NEO_DEV_TARGET=1 pnpm exec vitest run --project integration-real tests/integration-real/desktop-services.test.ts`.
It needs `ip`, `openssl` and `socat` in the target (the image has them) and a Chromium for Playwright on the Mac.
