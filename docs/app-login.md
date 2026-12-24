# Sign in to apps with neod

An app's internal address can ask for neod's sign-in (`login`): neod's gateway checks every request before the app sees it.
Feature `app-login`, **off by default**: add `app-login` to `NEO_FEATURES` (it needs `gateway`) and restart neod. The sign-in
then has an address of its own, `login.<your zone>`, and no app can take that name. If an app already holds the name, the
feature stays off and neod says which one.

For now it signs in the owner of neod only, and it has no screens yet: an address is set through neod's API
(`network.gateway.route.set`).

## What a visitor goes through

The first visit of a browser to such an app goes to `login.<zone>`, from there to the panel (which checks that you are signed
in there, on this network) and back to the app. No password is typed into anything but the panel. The sign-in at an app ends
with the sign-in of the panel it came from, when the network changes, when you sign out of the app
(`https://<app>/.well-known/neo-login/logout`), or when the address or its rules say so.

## The rules of an address

| Setting | What it does |
| --- | --- |
| Ask a passkey | Only a panel sign-in proven with a passkey opens the app |
| Tell the app | The app is told who signed in (headers below) |
| Home network without sign-in | Visitors on the home network reach the app, and nobody is named. Not with "Tell the app" |
| Open paths | Exact paths, or everything under a path ending in `/*`, that need no sign-in. Nobody is named on them |

Only a path written plainly counts as an open path: with `%` escapes, `.` or `..` parts or doubled slashes it is not one.

Whatever makes an address let more in needs `widen: true` and your password: opening it, making it desktop-only, no longer
asking a passkey, letting the home network pass, adding an open path. An old browser tab, a renamed address and a deploy of
the stack never open it. If you cannot open an address from the panel: `sudo neo gateway route-auth <name> none` on the
server does, and prints what it was before.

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

The gateway removes whatever a visitor sends under these names himself, in every spelling.

## Limits

- **Open connections are not cut.** A websocket or a long download that is already running keeps running after you sign out,
  after the network changes and after you change the rules of the address, until the app or the browser closes it.
- **Direct ports.** An app that is told who signed in believes the headers, so it must be reached through neod's gateway only.
  neod refuses "Tell the app" while the app's stack has a direct port, and when a port is added later it stops opening the app
  to you and says why. For a virtual machine or a device on your network neod cannot see the ports: you confirm once that
  nothing else reaches them.
- **Other containers.** Containers on this server that share the proxy network with an app reach it without passing neod, and
  could send these headers themselves. Tell an app who signed in only if you trust what runs next to it.
- **Public names are their own door.** A public name of the same app does not ask for this sign-in; who may use it is set
  where the public name is.
- **neod must be running.** While it is down, addresses with sign-in are closed.
- **Many cookies.** Apps on neighbouring names can set cookies for the whole zone. On your home network and Tailscale the
  panel and the sign-in address take up to 64 KiB of request headers; past that they answer with a page that removes neod's
  own cookies.
