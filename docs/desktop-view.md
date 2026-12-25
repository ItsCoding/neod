# The Desktop view: owner guide

The Desktop view (feature `desktop`) is how the panel looks on a computer: windows, a Dock, an App Drawer, and your
web apps in windows next to the terminal and the machine consoles. A phone gets the same apps full-screen with a phone dock. There is no
separate classic layout any more: every panel address opens in this shell, and "Open at start" in Settings > Desktop chooses what
`/` shows. This page covers
arranging windows (snapping and several desktops) and the parts that need the gateway: apps in windows and your own apps.

## Snapping windows

- **Green button.** A click maximizes, as before. Pointing at it, holding it (touch), a right click or Down arrow while it
  has the focus opens the layouts; so do Option/Alt+Shift+S and *Layouts…* in the window menu. A click on a place puts the
  window there.
- **While dragging** a title bar, a *Layouts* bar sits at the top; come near it and drop the window on a place. The screen
  edges work too: left and right give a half, a corner a quarter, the top maximizes, the bottom gives a third on a
  wide screen.
- **The free places** are then offered to the other windows of this desktop. Escape or a click elsewhere leaves them empty.
  Placed by keys, the offer has the keyboard (arrows and Enter pick). When you were typing in a terminal, an editor or a
  text field, the keyboard stays there: Enter never picks a window, a click still does, and the first character you type
  closes the offer.
- **The shared border** between snapped windows can be dragged (or focused and moved with the arrow keys); both sides
  follow.
- Thirds and columns are offered only where the narrowest one has at least 480 px. A snapped window keeps its share of the
  screen when the browser is resized.
- In *Settings > Desktop*, *Snap windows* off means dragging does not snap and no other windows are offered; the layouts
  at the green button still work. The switches for the bar and for the offer are kept in the browser you set them in.

## Several desktops

Up to eight desktops, switched at the end of the Dock. With one desktop only the grid button (*All desktops*) shows there;
add a second one in that overview.
When the Dock runs out of room (many desktops or minimised windows, a small screen) its icons and the small screens get
smaller together, the icons no smaller than 28 px. Then the minimised windows scroll (mouse wheel, a swipe over them, or
the arrow keys in the Dock). The apps scroll too only when they alone do not fit, on a very small screen.

- **Switch:** click a desktop's number, or use Option/Alt with the left and right arrows. A click on a Dock icon whose
  windows are all elsewhere goes to them.
- **Move a window:** drag its title bar onto a number, or use *Move to Desktop n* in the window menu. Dragging an app's Dock
  icon onto a number moves all of that app's windows on the shown desktop (also in the icon's menu). You stay where you
  are; hold over a number for a moment to go there first and place the window.
- **All desktops** (the grid button, or Option/Alt+Up): drag windows between desktops, press 1 to 8 to move the focused one,
  Delete to close a desktop, Escape or Option/Alt+Down to go back.
- **Closing a desktop** moves its windows to the desktop next to it. Nothing is closed.
- Windows on other desktops keep running: a terminal goes on and an upload continues. A page that pauses while its window
  is minimised also pauses there.

### Where the keyboard is

When you let the mouse button go, the keyboard is in the window that looks focused, where you were last typing in it: after
a press on a title bar, an edge or a shared border, a desktop's number, a drop, a move to another desktop, a layout, *All
desktops*, closing or minimising. A click on the desktop itself leaves no window focused.

- **Text you select outside the windows** (in a message, for example) stays selected, and the keyboard stays with it: keys
  you type then do not go to the window. Once you copy the text, or click anything else, the window has the keyboard again.
- **It stays where you put it** in an open menu, search or drawer, in a field beside the windows and on a desktop icon.
- **Embedded web apps**: a click inside one gives it the keyboard, but does not bring its window forward; another window may
  still look focused. A click outside it puts the keyboard back into the window that looks focused. A press on its own
  window's title bar leaves the cursor in the app; dragging the window, a shared border or a Dock icon takes it out, so
  that Escape gives the drag up.
- **If you use the keys**, it stays on the Dock or the menu you are using, and a title-bar button you were on has it again
  when you come back from another desktop or from *All desktops*.

### Keys and known limits

- Option/Alt with the arrows does what it did before in a text field, a terminal, a menu, a dialog, the notes tree and
  the Favorites of Files (word jump, reordering).
- While something is being dragged, or a window fills the screen, the keys that change the desktop do nothing.
- Keys typed into an embedded web app never reach neod. Click the menu bar or the Dock first.
- On Windows and Linux, Alt+Left and Alt+Right are the browser's Back and Forward. With two or more desktops neod takes
  them (also at the first and last desktop); with one desktop they stay the browser's.
- Keys the operating system keeps for itself (the Windows key, Ctrl+arrows on a Mac) are not used.
- The layout, including the desktops, is kept per browser. Two tabs of neod do not merge theirs: the last one to save wins.
  An older neod started afterwards reads the layout it last saved itself.
- The phone view has no windows, snapping or desktops.

## What it needs

- Features `desktop` and `desktop.services` in `NEO_FEATURES`. They are part of the installer's default: a new install has
  them, and an upgrade whose list is still exactly the previous default gets them added (a list you edited is left alone: add
  the two names by hand). `--skip-gateway` leaves out `desktop.services`. The installer also adds `desktop` to a list that lacks it, because the shell is
  the only layout now. The gateway must be set up (Settings > Names & DNS). Apps in windows
  need the **panel locked to the gateway** (Settings > Names & DNS > "Close the plain HTTP address"), because a window asks for a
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
  through the tunnel, in any case and also written with `_`. So a visitor cannot pretend to be somebody by sending one.
  - `Remote-User`, `Remote-Email`, `Remote-Name`, `Remote-Groups`
  - `X-Forwarded-User`, `X-Forwarded-Email`, `X-Forwarded-Preferred-Username`, `X-Forwarded-Groups`,
    `X-Forwarded-Access-Token`
  - `X-Authentik-Username`, `-Groups`, `-Entitlements`, `-Email`, `-Name`, `-Uid`, `-Jwt`, and all `X-Authentik-Meta-*`
  - all `X-Remote-*`, `X-Auth-Request-*`, `X-Webauth-*` and `Tailscale-User-*`
  - `Tailscale-App-Capabilities`, `X-Authenticated-User`, `X-Neo-Jwt-Assertion`

  Other headers pass, such as `X-authentik-CSRF`, which authentik's own page sends to authentik. A sign-in proxy that
  stands in front of neod is not heard: its identity headers are removed like a visitor's. Before an app (not before the panel)
  `X-Original-URL` and `X-Rewrite-URL` go too: they could name another address than the one asked for. So do all `X-Neo-*`
  headers, which are neod's own. An nginx elsewhere (also SWAG or Nginx Proxy Manager) that asks Authelia or authentik
  through its neod name therefore gets no access: point that check at the app's own address and port instead.
- **A second neod behind this gateway** can be signed in to only at an address you marked for it, see
  [A second neod](#a-second-neod). At any other address its sign-in cookies and `X-Neo-*` headers are removed, as for any
  app.
- **What Cloudflare Access sets.** `Cf-Access-*` headers and the `CF_Authorization` cookie are passed on only on a public
  name that neod knows to be protected: neod made the Access application for it (Publishing, Web address, "Only these e-mail
  addresses"). Everywhere else they are removed: on internal names, on public names open to everyone and on public names whose
  Access application neod does not know. So an app behind a policy you made by hand in the Cloudflare dashboard gets neither.
  With [sign-in to apps](app-login.md#public-addresses-behind-cloudflare-access) on, neod checks Cloudflare's pass at the
  public names of stacks and machines, and passes on only what it checked.
- **Remote use.** Over the Cloudflare-published panel the desktop itself works, but the app windows load only where
  `*.lab.<base>` resolves and routes: at home (LAN mode) or on the tailnet. Elsewhere a window shows "This app did not answer
  from this network" after 15 seconds, with "Open in new tab" and "Try again". Desktop-only apps are never published through
  the tunnel.

## A second neod

You can publish another neod under a name of this one, such as `second.lab.example.com`, and sign in to it there. That is
two commands, one on each server.

1. On this server, publish the other neod as usual: an app of your own (or a machine's web address) that leads to it over
   **https, with the certificate check on**. Then mark that address, here `second`, and give the name of the other neod's
   own panel, which its certificate is for:

   ```
   sudo neo gateway other-neod second --host neo.lab2.example.com
   ```

2. On the other server, add the address it is published under:

   ```
   sudo neo gateway also-at https://second.lab.example.com
   ```

The other server needs its own gateway with a certificate. The first command takes effect within a minute, the second
with the next request. `sudo neo gateway status` lists, on each server, the addresses it marked and the other addresses
its panel answers to.

Do not mark the address of an app that is told who signed in (**Tell the app**): a marked address is told no name, and an
ordinary app may take everybody without one for its owner. The command says so and asks for `--yes`. It does the same for
an address that guests were given: they would reach the other neod's sign-in, which takes them for visitors from its home
network.

**What the mark changes, at that one internal address:** the request reaches the other neod under its own name (`Host`
and the certificate's name), with its session and device cookie and its `X-Neo-*` headers. This server's own cookies for
the address, its signed pass and every header that says who signed in are still removed, so with sign-in on that address
the other neod is not told who you are. Public names through the tunnel are not affected: they keep removing all of it.

With sign-in on a marked address, a guest gets through only when given that address, and nothing of their sign-in here goes
on; the other neod asks them for its own. The Assistant is not given such an address.

**Good to know:**

- This server passes your sign-in on, so it sees everything you type and get there: publish only a neod that this server
  may see that much of.
- The mark goes when the address leads somewhere else or is removed. A renamed address keeps it: on the other server, run
  `also-at` with the new name **and `also-at off` with the old one**. To take the mark away yourself:
  `sudo neo gateway other-neod second off`. It holds once the gateway has loaded the change; an address with sign-in lets
  nobody in until then. It is refused where the address would then leave a guest without a name at an app that is told
  one, or tell its app a name beside a public address for anyone; the refusal says what to do first.
- When you remove or repoint the address, also run `sudo neo gateway also-at off https://second.lab.example.com` on the
  other server: until then it trusts pages of that address.
- Do not use the name of a marked address again, for another neod or for an app. Your browser still holds what it got
  there: the sign-in cookie of the first neod would go to the next one, and whatever the first one left running in the
  browser would see its pages.
- To add a box to the other server (**Add a box**), open that server at its own address: the setup command
  points at the address you are using, and would otherwise go through this server.
- The other neod sees every visitor with this server's address, so as **home network**. Whatever it allows the home
  network, it allows everyone who reaches this address; choose who may open it accordingly. Its limits on failed
  sign-ins also count all these visitors as one.
- Passkeys of the other neod work there only if the new name is under its own base domain. Otherwise sign in with
  password and code.
- The mark is refused for an address over plain http or without the certificate check: the other neod's sign-in would
  go to whoever answers there.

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
