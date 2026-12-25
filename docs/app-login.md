# Sign in to apps with neod

An app's internal address can ask for neod's sign-in (`login`): neod's gateway checks every request before the app sees it.
Feature `app-login`, **off by default**: add `app-login` to `NEO_FEATURES` (it needs `gateway`) and restart neod. The sign-in
then has an address of its own, `login.<your zone>`, and no app can take that name. If an app already holds the name, the
feature stays off and neod says which one.

For now it signs in the owner of neod only, and it has no screens yet: an address is set through neod's API
(`network.gateway.route.set`), once the gateway has its certificate.

## What a visitor goes through

The first visit of a browser to such an app goes to `login.<zone>`, from there to the panel (which checks that you are signed
in there, on this network) and back to the app. No password is typed into anything but the panel. The sign-in at an app
lasts 12 hours at most. It ends earlier with the panel sign-in it came from, also when that one runs out because you have
not used the panel (using the app does not keep it alive), when the network changes, when you sign out of the app
(`https://<app>/.well-known/neo-login/logout`), or when the address or its rules say so. A browser that sends no fetch
metadata (a very old one) is told that it cannot open the app.

A window of such an app in the neod desktop works on the network your panel sign-in was made on. From the published panel
while you are at home it does not open: use a tab.

## The rules of an address

| Setting | What it does |
| --- | --- |
| Ask a passkey | Only a panel sign-in proven with a passkey opens the app |
| Tell the app | The app is told who signed in (headers below) |
| Home network without sign-in | Visitors on the home network reach the app, and nobody is named. What a page of another site loads or sends by itself does not pass this way; following its link to the address does, and so does a frame it shows the address in. Not with "Tell the app" |
| Open paths | Exact paths, or everything under a path ending in `/*`, that need no sign-in. A visitor without one is not named there; you are, when you are signed in and the app is told |

Only a path written plainly counts as an open path: with `%` escapes, `.` or `..` parts or doubled slashes it is not one.

Whatever makes an address let more in needs `widen: true` and your password: opening it, making it desktop-only, no longer
asking a passkey, letting the home network pass, adding an open path. An old browser tab, a renamed address and a deploy of
the stack never open it. If you cannot open an address from the panel: `sudo neo gateway route-auth <name> none` on the
server does, and prints what it was before.

The same holds for what would open such an app beside its address: removing the address, or moving it to another service or
another custom app's address; adding an open address for the same service, machine or custom app, or pointing one there; and
switching on a direct port of its service. These calls take `widen: true` and your password too, and an API token or the
Assistant cannot make them. A virtual machine's web addresses have no password step, so there neod refuses and says what to
open first.

Deleting a custom app that has sign-in takes you, signed in to the panel: an API token and the Assistant are refused. No
password is asked, and the same app added again in the panel starts without a sign-in. Deleting a whole stack or machine
works as before.

With the feature switched off again, addresses with sign-in are closed to the neod desktop too; only
`network.gateway.route.set` or the command line bring them back. Before going back to an earlier release, switch them to
desktop-only or open: the release before this one cannot read them.

`network.gateway.route.check` asks the gateway what a visitor who is not signed in gets for an address.

## What the app is told

| Header | Value |
| --- | --- |
| `Remote-User` | the person's short name |
| `Remote-Email` | the e-mail address, when there is one |
| `Remote-Name` | the display name |
| `Remote-Groups` | `owner` |

Header values are printable ASCII. In a name, control characters are dropped, and every byte of UTF-8 outside space to `~`,
and `%` itself, is written as `%XX`: percent-decoding gives the name back.

The gateway removes whatever a visitor sends under these names, and under those other sign-in proxies use, in every spelling.

## Limits

- **Open connections are not cut.** A websocket or a long download that is already running keeps running after you sign out,
  after you restore neod, after the network changes and after you change the rules of the address, until the app or the
  browser closes it.
- **Direct ports.** An app that is told who signed in believes the headers, so it must be reached through neod's gateway only.
  neod refuses "Tell the app" while the app's stack has a direct port, and when a port is added later it stops opening the app
  to you and says why. For a virtual machine, a device on your network and a stack with a network of its own or on the
  host's, neod cannot see the ports: you confirm once that nothing else reaches them. While a deploy runs, and after one
  that failed or was stopped, the ports it was applying count. After one that did not get as far as the containers, neod
  cannot see the ports until a deploy succeeds or you confirm. Switching a direct port on takes your confirmation back.
- **What runs on this server.** Every process on the server, every container with `network_mode: host` and every container
  that shares the proxy network with an app reaches it without passing neod, and could send these headers itself. Tell an
  app who signed in only if you trust what runs next to it.
- **Who counts as at home.** A Tailscale subnet router at home, or a router that rewrites the sender of forwarded ports,
  makes visitors from outside arrive with a home address. Do not use "Home network without sign-in" there.
- **Public names are their own door.** A public name of the same app does not ask for this sign-in; who may use it is set
  where the public name is (the Publishing tab of the stack or machine). The `Cf-Access-*` headers reach an app there when
  neod's own record says a Cloudflare Access policy protects the name: if you delete the Access application in
  Cloudflare's dashboard, change or remove the public name in neod too.
- **Restores.** After a restore of neod, addresses are as they were when the backup was made: one set to sign-in since then
  is open or desktop-only again. A restore of neod, from the command line or from the Backups app, starts with everybody signed
  out, of the panel and of the apps ([backups-disaster-recovery.md](backups-disaster-recovery.md#signing-in-after-a-restore)).
- **The browser keeps to https for a day.** With sign-in to apps, `neo.<zone>`, `login.<zone>` and the panel's public name
  tell a browser to use only https for that name for one day (`Strict-Transport-Security`, this name only, no subdomains).
  During that day `http://neo.<zone>` with another port than 80 (the plain panel address, a direct port of an app opened by
  that name) is turned into https and fails, and a certificate fault on the name cannot be clicked past. Use the server's IP
  address then: `http://<server address>:8080`, after `sudo neo gateway unlock` on the server if you had closed the plain address.
  Switching the feature off stops neod saying it, but it cannot take it back: a browser holds to it until one day after its
  last visit while the feature was on. Without the feature neod says nothing of this.
- **neod must be running.** While it is down, addresses with sign-in are closed.
- **Request headers.** With sign-in to apps the panel and the sign-in address take up to 64 KiB of request headers. Past
  that they answer with a page, which removes neod's own cookies there when cookies are what filled the headers.
