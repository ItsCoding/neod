# Sign in to apps with neod

An app's internal address can ask for neod's sign-in (`login`): neod's gateway checks every request before the app sees it.
Feature `app-login`, **off by default**: add `app-login` to `NEO_FEATURES` (it needs `gateway`) and restart neod. The sign-in
then has an address of its own, `login.<your zone>`, and no app can take that name. If an app already holds the name, the
feature stays off and neod says which one.

It signs in the owner of neod and the [guests](#guests) the owner invites. Both are set up [in the panel](#in-the-panel),
once the gateway has its certificate, and also through neod's API (`network.gateway.route.set`, `guests.*`) or on the
server.

## In the panel

**An address.** Every internal address of a stack, a machine or an app of your own carries a badge that says how it opens
(its Publishing tab, or the app's dialog in the desktop). The badge opens the choice: no sign-in at neod, only inside the
neod desktop, or sign in with neod. With sign-in you choose which guests get in and, further down, whether the app is told
who signed in, whether the home network passes and which paths its phone app may reach. "Check" asks the address as a
visitor who is not signed in and shows what was answered. A change that lets more in says what would open and asks for your
password; so does the same change made beside the address, such as switching on a direct port of the app.

**Guests.** Settings > Guests has your own e-mail and short name (set them first), the list of guests, "Add guest" with its
link, which is shown once, and one page per guest: their apps, passkeys and sign-ins, a new link, switching off and
removing. The key that signs what apps are told is changed there too.

**A public address** behind Cloudflare Access has its line under "Who gets in at public addresses" in the Publishing tab:
what neod does with the people Cloudflare lets in, "Tell the app who signed in" and "Check". See
[below](#public-addresses-behind-cloudflare-access).

**The Assistant.** When it needs an app, the chat shows a question of neod's under its request: the app, its address, for
how long. While it may use the app, the chat says until when, with "End". "Access to apps", reached from the Assistant's
settings, lists what it was let into and every request it sent there.

neod can also sign people in to apps from outside, and be the login method of Cloudflare Access:
[app-login-provider.md](app-login-provider.md).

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
asking a passkey, letting the home network pass, adding an open path, no longer telling the app who signed in. An old
browser tab, a renamed address and a deploy of the stack never open it. If you cannot open an address from the panel: `sudo neo gateway route-auth <name> none` on the
server does, and prints what it was before (see below for an app that is told who signed in).

The same holds for what would open such an app beside its address: removing the address, or moving it to another service or
another custom app's address; adding an open address for the same service, machine or custom app, or pointing one there; and
switching on a direct port of its service. A public name without Cloudflare Access that leads to the same service or
machine is such a way too, in both orders: adding it or changing a public name into it beside a sign-in, and switching
sign-in on while it stands. These calls take `widen: true` and your password too, and an API token or the Assistant cannot
make them. Removing a virtual machine's web address that has the sign-in asks the same way, and its guests
lose it. Another such opening by a machine's web address has no password step: there neod refuses and says what to do first.

Deleting a custom app that has sign-in asks the same way, because the same app added again starts without a sign-in; its
guests lose it. Deleting a whole stack or machine works as before.

With the feature switched off again, addresses with sign-in are closed to the neod desktop too; only
`network.gateway.route.set` or the command line bring them back. Before going back to an earlier release, switch them to
desktop-only or open: the release before this one cannot read them.

`network.gateway.route.check` asks the gateway what a visitor who is not signed in gets for an address.

An address with sign-in lets somebody through only when the gateway's configuration is up to date for it. After a change
to where it leads (another app, another port, another network address of a machine) or to what stands at its name, it
answers with a page that says so, to everybody: signed-in visitors, open paths and the home network. That lasts until the
gateway has loaded the change, usually a moment. If the gateway does not take it, neod tries again every minute and the
overview says so. Until it is loaded, the gateway goes on as it was: an address that did not ask for sign-in before, or
let a wider network in, still does.

## Guests

A guest is somebody you let into some of your apps, and into nothing of neod. They get an account, a sign-in and cookies of
their own: a guest's sign-in opens no page, desktop, terminal, file, setting or API of neod.

Set your own e-mail first (`sudo neo app-login owner --email <address>`). Then, on the server:

    sudo neo app-login guest add --name <name> --email <address> --short <short name>
    sudo neo app-login guest give <short name> <address name>
    sudo neo app-login guest list

`off`, `on`, `remove`, `undo`, `take`, `link` and `passkey-remove <short name> <id>` work the same way. Through the API
(`guests.*`), whatever lets somebody in asks for your password. Apps keep their accounts by the e-mail and the short name, so
neither changes later, and a removed guest's stay refused for others. Only addresses with sign-in let a guest in; neod's own
page and VS Code are never given. Asking for a sign-in on a desktop-only address lets in the guests who were given it, so
neod asks your password for that.

A name that is switched off keeps what guests were given: the list shows it as switched off, `take` takes it away, and
switched on again it opens to them again. Where another address has that name by then, `take` takes both. With the feature off the command line only takes away (`list`, `take`, `off`,
`remove`, `passkey-remove`).

Adding a guest prints a link **once**: `https://login.<zone>/invite#…`. It works once, for three days. Send it to them. They
see their apps and set up a passkey, on a device that can hold one. A new or a lost device needs a new link
(`guest link <short name>`); a guest has five passkeys at most. Later they open an app and use "Sign in with passkey", or go
to `https://login.<zone>/`, their own page: their apps, their passkeys, sign out here or everywhere.

- **At home and over Tailscale only.** neod refuses a guest from the Internet at these addresses. A sign-in lasts 12 hours,
  and another network asks for the passkey again. [The sign-in from outside](app-login-provider.md) is the one thing a guest
  can use from there, for the apps you gave them in it.
- **What an app is told:** the guest's short name, e-mail and name, and the group `guest`.
- **Signing out of one app** ends that app only. The guest stays signed in at `login.<zone>`, so the same browser opens the
  app again without the passkey; the page says so and leads to "Sign out everywhere".
- **At a public address** behind Cloudflare Access, Cloudflare decides who gets in, not the apps you gave. An app that is
  told who signed in sees a guest there as `external`, and neod refuses one who is switched off or removed.
- **Taking away works at the next request, at home and over Tailscale:** an app taken, a guest switched off or removed, a
  passkey removed. At a public address only switching off and removing count, and "Sign out everywhere" ends nothing that
  Cloudflare holds. A connection that is already open (a websocket, a download) goes on until it ends, and a signed pass an
  app was given stays good for up to five minutes.
- **The screens and the guest's own page say so** wherever a public name is behind Cloudflare Access: what neod ends at
  its own door ends at the next request, and who gets in at the public name stays Cloudflare's list.
- **Switching someone off stops new sign-ins at once. A session that Cloudflare or an app already gave them lasts until it
  ends there:** revoke it there as well (Cloudflare: Zero Trust, Users, Revoke).
- **The audit log** says when a guest was added, given or refused an app, signed in or was switched off, by id.

### After a restore

A restore of neod, from the command line or from the Backups app, **switches every guest off** and ends their links and
sign-ins. **Their passkeys are as in the backup**, so one you removed since then works again: look through them before you
switch a guest on (their page in the panel lists them while they are off), and remove what should not work there or with
`guest passkey-remove <short name> <id>`. Then switch them on again (`guest on <short name>`); doing so says it once more
and lists the passkeys. Which apps a guest may open is as it was when the backup was made, so look at the list.
In the same way your own passkeys for outside wait until you confirm them
([the sign-in from outside](app-login-provider.md#after-a-restore)).

A guest you removed stays removed: neod keeps who is switched off or removed in `app-login-gone.json` beside its database,
in no backup, and applies it when it starts. A restore onto a new disk has no such list: look at your guests then.

## The Assistant and one app

The Assistant can use an app for you, one app at a time, after you say yes. Nothing is asked again while the leave runs, so
these are its bounds:

- **Only your click in the panel gives it**, with your password; for an address that asks for a passkey, with a passkey. An
  API token, the MCP server and the Assistant itself cannot. You see the app, its address and the time before you say yes:
  15 minutes, at most an hour.
- **One app, one conversation.** A new leave ends the one before. Only addresses with sign-in of a stack, a machine or an app
  of your own: never neod itself, the sign-in address or VS Code, and never a stack with a container that can reach the
  server (privileged, the Docker socket, host networking and the like) or that neod cannot judge.
- **It reads and changes there as you**: the app is told your name, with the groups `owner` and `assistant`.
- **It ends** when the time is over, when you end it, when the neod sign-in you gave it from is signed out (signing out on
  another device does not end it), when the address or its sign-in is switched off or it is pointed elsewhere, after a
  restore, and after 500 requests. A request already on its way finishes. A restart of neod does not end it: only the app's
  cookies it had are gone.
- **Every request is written down before it is sent**: time, method, path (without the query). No body and no header. The
  overview says so while a leave runs.
- neod sends the request through its own gateway and follows no redirect. The app's cookies stay in neod, in memory, for that
  leave only; no token or cookie comes back to the Assistant, except the value an app wants returned against forged requests.
- The request comes from this server's own address: its home address, or its Tailscale address where the app is open over
  Tailscale only. An address that is limited to a list with neither of them in it is not offered, and neod says why.
- The request goes to this server's gateway or nowhere: it is made from an address the server holds at that moment, and the
  certificate is checked for the app's name before anything is sent. With no certificate that checks, the Assistant is not
  given the app; that includes a gateway with an authority of its own (`NEO_GATEWAY_ISSUER=internal`) or with Let's
  Encrypt's staging certificates.

What it cannot do, and what neod cannot promise:

- Requests only: no pages clicked through, no script run, no websockets, no file upload.
- neod cannot see what a machine or a device can reach from there.
- neod does not limit what an app connects to by itself.
- neod judges a stack by what its containers are given (privileged, the Docker socket, host networking and the like).
- A shell on the server that you let the Assistant use is as strong as you are, leave or no leave.

The Assistant may also switch a sign-in **on** for an address, where that lets nobody new in. It can never switch one off,
loosen its rules or tell an app who signed in. In a conversation these are the tools `app_list`, `app_request` and
`app_signin_on`.

The calls are `network.gateway.assistant.*`. In the panel, the chat asks under the Assistant's request and shows the running
leave, and "Access to apps" in the Assistant's settings lists them ([In the panel](#in-the-panel)).

## What the app is told

| Header | Value |
| --- | --- |
| `Remote-User` | the person's short name |
| `Remote-Email` | the e-mail address, when there is one |
| `Remote-Name` | the display name |
| `Remote-Groups` | `owner`, or `guest`; `owner,assistant` for the Assistant; at a [public address](#public-addresses-behind-cloudflare-access) `external`, also for a guest |
| `X-Neo-Jwt-Assertion` | the signed pass, see below |

Header values are printable ASCII. In a name, control characters are dropped, and every byte of UTF-8 outside space to `~`,
and `%` itself, is written as `%XX`: percent-decoding gives the name back.

The gateway removes whatever a visitor sends under these names, and under those other sign-in proxies use: in any case,
and whatever stands between the words, `-`, `_`, `.` or another character, because servers differ in how they read a
name. With a character other than `-` and `_`, a few names that only begin like one of these (`x~forwarded…`) go too.
Other headers arrive as they were sent, with one rule of Caddy, the web server the gateway is made of: it passes on no
header whose name holds `_` or `.`. All of this is about the headers of a request: never take who somebody is from a
trailer.

Set your e-mail address under Settings > Guests, or on the server:

```
sudo neo app-login owner --email sam@example.com --name "Sam"
```

## Checking who signed in

The `Remote-*` headers are only as good as the way to the app: an app that trusts them alone trusts whoever can reach it past
neod. The pass, the header `X-Neo-Jwt-Assertion`, is a token neod signs for exactly one app. Whoever does not hold neod's key
cannot make one, and one made for another app does not count. neod itself takes it nowhere.

It is a JWT signed with ES256, with `typ` `neod-app+jwt` and the id of the key (`kid`) in its header:

| Claim | Value |
| --- | --- |
| `iss` | `https://login.<zone>` |
| `aud` | a list with the app's own id; every address with sign-in has its own |
| `sub` | the person's id, which stays the same |
| `preferred_username` | the short name, as `Remote-User` |
| `name` | the display name as it is written |
| `email` | the e-mail address, when there is one |
| `groups` | `["owner"]` |
| `iat`, `nbf`, `exp` | when it was made, and until when it is good: five minutes |

An app checks the signature, `typ`, `iss`, `aud` and `exp`, and in doing so:

- accepts `ES256` only, whatever the token's own header says, and takes keys from the list only, never from the token;
- treats **no pass as nobody**: it does not fall back to `Remote-*`. neod opens the app without the pass when it cannot
  sign, so a check that only looks at a pass when there is one checks nothing;
- keeps a list it fetched for less than an hour, and fetches again for an unknown `kid`, at most every half minute;
- does not write the header to a log: whoever reads it there is you at this app for five minutes.

`sudo neo app-login show` prints what it needs for that: the
issuer, the header, the address of the keys, and the audience of every address with sign-in.

**The audience changes when the address leads somewhere else:** another service or port behind a stack's name, another port
of a machine, another origin of an app of your own, or an address taken away and added again. The sign-ins of that address
end with it, and every guest who was given the address loses it: give it to them again if the new place is meant for them.
Put the new audience into the app's setting. Renaming an address keeps both, and so does a machine that only got another IP
address.

### The example

For Node with the `jose` package (`apps/server/examples/app-login/check-pass.mjs`):

```js
// Checks the pass neod gives an app, the request header `X-Neo-Jwt-Assertion`. Needs Node 22 or newer and `jose`.
import { createLocalJWKSet, createRemoteJWKSet, jwtVerify } from "jose";

/**
 * `issuer` is `https://login.<zone>` and `audience` the app's own id, both as `sudo neo app-login show` prints them.
 * `keys` is the key list for an app that cannot fetch it (`sudo neo app-login show --keys`); without it the list is
 * fetched from the sign-in address and kept.
 */
export function createPassCheck({ issuer, audience, keys }) {
	// without these two a pass made for another app, or by somebody else, would be taken
	if (!issuer || !audience) throw new Error("issuer and audience are needed");
	const keySet = keys
		? createLocalJWKSet(keys)
		: createRemoteJWKSet(new URL("/.well-known/jwks.json", issuer));
	return async (token) => {
		if (!token) throw new Error("no pass");
		const { payload } = await jwtVerify(token, keySet, {
			issuer,
			audience,
			typ: "neod-app+jwt",
			algorithms: ["ES256"],
			requiredClaims: ["exp", "sub"],
			clockTolerance: 60,
		});
		return payload;
	};
}
```

```js
const check = createPassCheck({ issuer: "https://login.lab.example.net", audience: "<the app's audience>" });
const who = await check(request.headers["x-neo-jwt-assertion"]); // throws for anything that does not hold
```

### Getting the keys to the app

**Copying the list by hand always works.** `sudo neo app-login show --keys` prints it; give it to the app, and do that again
after each change of the key. The list holds public keys only.

An app can fetch it from `https://login.<zone>/.well-known/jwks.json` instead, where it can reach that address. From a
container on this server that takes all of these:

- **A network with a way out.** An internal network has none, and `neo-proxy` is internal. A container that is in an
  internal network and also in an ordinary one is fine.
- **The name.** `login.<zone>` has to resolve inside the container to this server's home-network address. A DNS server
  that answers it does that: the one the server itself asks, or one named with `dns:` in the stack. Or put the name into
  the stack:

  ```yaml
  services:
    app:
      extra_hosts:
        - "login.lab.example.net:192.168.1.10"
  ```

  Containers do not see the server's `/etc/hosts`. `host-gateway` in place of the address does not work: the gateway
  does not listen there.
- **The certificate.** Ordinary images trust one from Let's Encrypt. A server set to its own certificate authority
  (`NEO_GATEWAY_ISSUER=internal`) has to give the app that authority's root: copy
  `/var/lib/neo-caddy/xdg-data/caddy/pki/authorities/local/root.crt`, as root, to a file the app can read (Node:
  `NODE_EXTRA_CA_CERTS`).

neod's firewall for containers does not stand in the way of this connection. Your DNS, or a firewall of your own, may:
try it from inside the app's container before you rely on it.

### Changing the key

The key changes only when you say so:

```
sudo neo app-login rotate-key [--now]
```

The new key is listed at once and signs an hour later, so that apps have fetched it by then; the old one leaves the list a
few minutes after that. A list you copied by hand has to be copied twice: within that hour, and once more after the old key
has left (the command says when). The list copied in between still holds the old key, and an app goes on accepting passes
made with it for as long as its list holds it.

**If somebody else may know the key,** use `--now` and give every app with a copied list the new one at once. The new key
signs at once and the old ones leave neod's list, but **an app accepts what an old key signed until it has the new list**: an
app with a copied list until you copy it, an app that fetches the list until it fetches again: the example within ten
minutes, another app may keep its list for up to an hour, so restart it. Until an app has the new list it may also refuse
the new passes.

If neod can no longer open its key, apps still open, with the headers and without the pass, and the overview says so. If `secret.key` is missing, bring it back with
`sudo neo secrets recover` and restart neod (`sudo systemctl restart neo`), which reads it only when it starts. Make a new
key with `rotate-key --now` only if the notice stays.

## Public addresses behind Cloudflare Access

At a public name behind Cloudflare Access (set in the Publishing tab), Cloudflare decides who gets in. Adding an e-mail
address to the list of such a name, making it public for anyone, and adding an address to the list of a published panel
ask for your password, with sign-in to apps on or off; taking somebody off does not.

While sign-in to apps is on, neod also checks the public names of stacks and machines that are behind Cloudflare Access.
neod asks of every request that it carries Cloudflare's pass for exactly this address (the header `Cf-Access-Jwt-Assertion`), signed with the keys of your team, and refuses it
otherwise. It also refuses while it cannot read those keys or the Access application of the address; the overview says so
for the latter.

As at home, a public name lets somebody through only when the gateway's configuration is up to date for it. After a change
to where it leads or to the id its passes are made for, it answers "Try again in a moment" until the gateway has loaded
the change. A change made with the command line is loaded within a minute.

- **Who is let in, and as what.** Whoever Cloudflare lets in. An e-mail address that neod knows names that person, one it
  does not know names itself. An app that is told who signed in (below) sees everybody there in the group `external`, you
  too: only Cloudflare checked who it is.
  A person switched off or removed in neod is refused, by their e-mail address.
- **What stops working.** Whatever Cloudflare lets through without its pass for this address is refused at every such
  name: Bypass policies, public paths and applications for one path that you made yourself in Cloudflare, and "Bypass
  options requests" (a preflight carries no pass). The overview names such rules beside these names. Service tokens keep
  working, except at a name that tells the app who signed in: a token names nobody.
- **What the app receives.** `Cf-Access-Jwt-Assertion` as Cloudflare wrote it and, for a person,
  `Cf-Access-Authenticated-User-Email`. A visitor's own copies of these are not passed on, and neither are other
  `Cf-Access-*` headers or the `CF_Authorization` cookie.
- **Tell the app.** Off until you switch it on, name by name:

  ```
  sudo neo app-login public music.example.com tell on
  ```

  The app then gets the headers and the pass of [What the app is told](#what-the-app-is-told), as at home, with
  `Remote-Groups: external`; the pass also says `"via": "cloudflare"`. A visitor neod cannot name is refused. What
  [Direct ports](#limits) says holds here too: for a virtual machine or a stack with a network of its own you confirm once,
  with `--nothing-else-reaches-it`, that only neod reaches it. A name that tells the app is never a public address for
  anyone, and no such address stands beside it on the same port. `tell off` ends it.
- **Which audience.** `sudo neo app-login public` lists the names, whether each one is told or held, and the audience of a
  told one; the panel shows it under "For people building an app". It is the audience of the address at home that asks for sign-in and leads to the same service and port, so the
  app takes both as itself; without such an address it is the name's own. It changes when the name leads somewhere else.

Such an app may take a request without a name for its owner's. So these take your password too, as `tell off` does, and
an API token or the Assistant cannot make them: removing a told name or pointing it at another service, port or machine,
and adding, switching on or pointing beside it a name that is not told (in the calls: `widen: true`).

The same holds for an address at home that tells the app. Your password is asked to switch "Tell the app" off, and to add
beside a told address or name one that tells nothing: an address with sign-in, an open address, a direct port or a public
name. An address for the neod desktop only is just you and asks nothing. An address at home does not begin to tell while
a public address for anyone leads to the same app. On the server, `sudo neo gateway route-auth <name> none` asks for
`--yes` where it would open such an app.

A guest can end up there too. While another address or name of an app tells it who is there, the Guests page and
`sudo neo app-login guest give` do not give a guest an address of that app that tells nothing, and a guest who has one is
not switched on. Switching "Tell the app" on, and pointing a told address or name elsewhere, are refused where a guest
has another address of the app that tells nothing; the refusal says what to do first. The sign-in panel of an address does
give it to guests beside a told one: there the step says what that opens and asks your password. An address that tells
nothing and comes to lead to another app that is told a name loses its guests.

"Beside" means the same service and port. A service that also answers on a second port can be given a name there that
does not tell the app, behind Access or, where no address asks for sign-in at that port, for anyone, and nothing is asked.

With the feature switched off, names that do not tell the app behave as before. A name that does is closed until you switch
the feature on again or end it with `tell off`.

### An app that takes who you are from a header

Such an app needs settings only:

1. Tell the app which header to read (`Remote-Email`, in its own settings) and deploy. Give it no direct port in neod
   (neod leaves out the compose file's own `ports`).
2. `sudo neo app-login public <its public name> tell on`.
3. For the same account at home, give its home address sign-in with "Tell the app", and give yourself the e-mail address
   you sign in with at Cloudflare: `sudo neo app-login owner --email <address>`.

A home address without sign-in names nobody, and such an app may then take whoever opens it for its owner.

## Limits

- **Open connections are not cut.** A websocket or a long download that is already running keeps running after you sign out,
  after you restore neod, after the network changes and after you change the rules of the address, until the app or the
  browser closes it. At a public address the same holds after a session revoked at Cloudflare or a person switched off.

- **A pass outlives what ended it.** After a sign-out, a session that ran out, a changed rule of the address or a person
  switched off, a pass already given stays good for up to five minutes, six with the clock tolerance of the example. A
  websocket is checked when it is opened, not again.
- **Direct ports.** An app that is told who signed in believes the headers, so it must be reached through neod's gateway only.
  neod refuses "Tell the app" while the app's stack has a direct port, and when a port is added later it stops opening the app
  to you and says why. That holds for the pass as for the headers, also for an app that checks it. For a virtual machine, a device on your network and a stack with a network of its own or on the
  host's, neod cannot see the ports: you confirm once that nothing else reaches them. While a deploy runs, and after one
  that failed or was stopped, the ports it was applying count. After one that did not get as far as the containers, neod
  cannot see the ports until a deploy succeeds or you confirm. Switching a direct port on takes your confirmation back.
- **What runs on this server.** Every process on the server, every container with `network_mode: host` and every container
  that shares the proxy network with an app reaches it without passing neod or Cloudflare, and could send these headers
  itself. Tell an
  app who signed in only if you trust what runs next to it, or let the app check the pass.
- **Who counts as at home.** A Tailscale subnet router at home, or a router that rewrites the sender of forwarded ports,
  makes visitors from outside arrive with a home address. Do not use "Home network without sign-in" there.
- **Public names are their own door.** A public name does not ask for this sign-in. One without Cloudflare Access lets
  anyone in; who may use one behind Access is set where the public name is (the Publishing tab of the stack or machine).
- **Cloudflare's word at a public address.** neod trusts the e-mail address Cloudflare verified. A login method that lets
  people choose their e-mail address lets them choose who they are there, and whoever controls your Cloudflare account or
  your mailbox arrives with your e-mail address.
- **Restores.** After a restore of neod, addresses are as they were when the backup was made: one set to sign-in since then
  is open or desktop-only again. A restore of neod, from the command line or from the Backups app, starts with everybody signed
  out, of the panel and of the apps ([backups-disaster-recovery.md](backups-disaster-recovery.md#signing-in-after-a-restore)),
  and [every guest switched off](#after-a-restore).
  The key that signs the pass ends with it: neod makes a new one when an app is next opened, and an app with a copied list
  needs the new list (`sudo neo app-login show --keys`).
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
