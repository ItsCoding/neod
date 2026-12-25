# neod as a sign-in for apps from outside

An app that can sign people in through OpenID Connect, and Cloudflare Access itself, can ask neod who somebody is, from
anywhere. A visitor proves it with a passkey on one public name of yours; nothing else of neod is reachable there. Feature
`app-login.provider`, **off by default**: add `app-login.provider` to `NEO_FEATURES` beside `app-login` and restart neod.

You set it up on **Settings > Sign-in from outside**; most of it works on the server too (`sudo neo app-login provider …`).

## What it needs

- Sign-in to apps ([app-login.md](app-login.md)) with the gateway's names, and Cloudflare connected with its tunnel
  (Settings > Cloudflare): the public name is one of your zone at Cloudflare.
- Your own e-mail address: `sudo neo app-login owner --email <address>`. Without one you cannot be named to an app.

## Setting it up

All of it is on **Settings > Sign-in from outside**, under "Account & security". Each step that lets more in asks for
your password; taking something away does not.

1. **Put it online**, for example as `signin.example.com`. **No Cloudflare Access policy may cover this name**, a
   wildcard one included: the service that signs people in cannot itself sit behind a sign-in.
2. **Check**: it reads the discovery document and the keys from the public name, and says so when Cloudflare Access stands
   in front of it (on the server: `sudo neo app-login provider check`).
3. **Add app**, or **Add Cloudflare**. The secret is shown **once**. In the app, give the app ID and the secret, and as
   issuer `https://signin.example.com`. On the server:
   `sudo neo app-login provider client add <name> --redirect https://<app>/<its callback path>`.
4. **Who may use it** gives the app to guests (`sudo neo app-login provider client give <id> <short name>`). You may use
   every app yourself. A guest signs in from outside with the passkey they made at home; what you gave them for your home
   addresses says nothing here.
5. **Add passkey**: your own passkey for outside. Add it while you have neod open at its own name (for example
   `https://neo.example.com`), not at an IP address. The passkeys you sign in to the panel with do not work outside, and
   this one does not open the panel.

A guest's page lists the apps outside they may use. **Take down** removes the public name and keeps passkeys, apps and
secrets. `sudo neo app-login provider show` lists the name, its addresses and how many apps there are.

### What an app must be able to do

The code flow with **PKCE**, with its secret at the token address (`client_secret_basic` or `client_secret_post`). Every
redirect address is `https`, written in full, without a `*`; an app registers up to five, and neod takes up to 20 apps. A
phone app with an address of its own kind needs its setting for an `https` redirect (Immich: the mobile redirect override).

Scopes `openid email profile groups`. An app is told `sub` (which never changes), `email`, `name`, `preferred_username` (the
short name) and `groups`: `owner` or `guest`.

### Cloudflare Access

**Add Cloudflare** on the settings page registers it by the team name (on the server:
`sudo neo app-login provider client add-cloudflare <team name>`). Cloudflare then needs a login method that asks neod:
neod makes it for you, or you add it by hand.

**An Access application with "Accept all available identity providers" on accepts a new login method at once.** neod
lists those before it adds its own; it does not change them. To keep this method out of one, choose that application's
login methods at Cloudflare first. neod's own applications name their login methods and never accept all.

#### Set it up at Cloudflare

Press **Set it up at Cloudflare** under **Cloudflare’s login method**, look at the list of applications, and give your
password or passkey. neod adds an OpenID Connect login method called `neod <name of the server>` with the three
addresses, the app ID, the secret, PKCE on, the scopes `openid email profile`, the claims `preferred_username` and
`groups` and the e-mail claim `email`. The secret goes from neod to Cloudflare and is not shown.

**The right it needs.** neod's Cloudflare key does not have it unless you add it: **Account > Access: Identity Providers:
Edit** (where you made the key: My Profile, API Tokens, or Manage account, Account API tokens). With it the key can add,
change and delete **every** login method of your account; neod touches only the one it made. If Cloudflare still refuses,
it wants **Account > Access: Organizations, Identity Providers, and Groups: Edit**, which also lets the key change your
Zero Trust organisation's settings and your Access groups. You can take the right away again afterwards: only **Repair**,
a new secret and **Remove from Cloudflare** need it. Everything else in neod works without it.

What the page says and what you can do:

- **Set up by neod**: **Repair** sends neod's values and the secret again. A secret somebody changed at Cloudflare cannot
  be seen (neod does not read it back), so press Repair when signing in fails although nothing else is wrong.
- **Changed at Cloudflare**: the fields that differ are named. **Repair** puts them back.
- **What you added there** (SCIM, a further setting) does not survive a write of neod's: Cloudflare replaces the whole
  login method. The windows of **Repair** and **New secret** name those settings first.
- **Gone at Cloudflare**: **Set it up again**.
- **Set up by hand**, or an entry whose app ID is not neod's any more: neod leaves it alone. It changes and deletes only
  the entry it made itself. Where neod asked for one, heard nothing back and finds one that differs, it says that it
  cannot tell: delete it at Cloudflare, or **Let neod forget it**.
- **A new secret** (**New secret** beside the app) goes to Cloudflare at once. The old one stays in use until Cloudflare
  has the new one; if Cloudflare refuses, the page and the overview say so and **Repair** tries again. If the old secret
  may be known to somebody else and Cloudflare cannot be reached, remove the app: that ends it at once. On the server,
  `provider client secret` refuses such an app. Where the login method is gone, or has another app ID, **New secret**
  says so and changes nothing.
- **New secret not confirmed**: an answer got lost, or neod stopped on the way, so Cloudflare may have either one. For
  24 hours neod accepts both for this app (it made both, and the new one went to Cloudflare only); after that only the
  old one, and the new one is thrown away. Within the day **Repair** sends the new one again, after it the old one.
  After a clear answer only one is right. Until then there is no further new secret.
- **Let neod forget it** changes nothing at Cloudflare. It asks first, with your password or passkey: a new secret
  Cloudflare has not confirmed is thrown away, and the sign-in page's name is free afterwards: remove the login method
  at Cloudflare first.
- **Remove from Cloudflare** is refused while an Access application names **only** this login method: left without one,
  it may accept every method. neod names those applications; choose another method for each at Cloudflare first (for
  neod's own names, in Settings > Cloudflare). It is refused too when neod cannot read every application. neod says
  "removed" only once it has seen that the login method is gone.
- **Removing** the app, or taking the sign-in page down, offers to remove the login method too. Where one of those two
  reasons stands, neod removes its own side and leaves the login method at Cloudflare. Remove it later: the card stays
  in Settings > Cloudflare while the feature is off.
- **The name:** neod keeps the sign-in page's name while its login method stands, or while neod cannot see whether it
  is gone.
- **When neod cannot read its own note** about the login method, the card says so and neod gives no new public name until
  that is settled: remove the login method at Cloudflare, then press **Let neod forget it**.
- **After a restore, and on another server** (a copy of the database), neod changes nothing at Cloudflare until you say
  so: **Repair** with the box ticked points the login method at this neod, **Let neod forget it** leaves it as it is.

Cloudflare's own **Test** button, at the login method, shows what arrives.

#### By hand

In Cloudflare (Zero Trust, the login methods under Authentication), add an **OpenID Connect** login method:

| Field | Value |
| --- | --- |
| App ID | the client id |
| Client secret | the secret |
| Auth URL | `https://signin.example.com/authorize` |
| Token URL | `https://signin.example.com/token` |
| Certificate URL | `https://signin.example.com/jwks` |
| Proof Key for Code Exchange (PKCE) | on |
| OIDC Claims | `groups`, and `preferred_username` if you want it |

- **PKCE is off in Cloudflare's form at first.** Switch it on: neod requires it.
- Each claim goes into a field of its own, under **OIDC Claims**. `groups` and `preferred_username` are claims, not scopes:
  they do not belong under **OIDC Scopes**.
- Take the values with the copy buttons of neod's page (there the three addresses are **Sign-in address**, **Token
  address** and **Keys address**). A value copied from a terminal can lose its last character, and Cloudflare's test then
  fails with "not found" or another error.
- Cloudflare's own **Test** button shows what arrives: the e-mail address, and the claims under `oidc_fields`.

Remove the login method at Cloudflare before you take the sign-in page down, or before you use its name for something
else.

A changed signing key (see [below](#keys-names-and-restores)) needs nothing done at Cloudflare and works at once: in a test,
Cloudflare read the keys at every sign-in. Cloudflare does not document this, so press **Test** after you change the key.

Who may open which address is then **decided by your policies at Cloudflare, not by neod**: a guest you give this app to can
pass every Access application whose policy accepts their address or this login method. **Write none that lets in anybody who
signed in this way.**

## What Cloudflare sees

**Cloudflare ends the encryption for the public sign-in**, as for every name behind its tunnel, so it sees every request and
answer there: the passkey answers (useless a second time), the codes, the app secrets at the token address, and the e-mail
address, name and groups. Whoever controls your Cloudflare account can also change who it lets in. Cloudflare's free plan
has one rate limiting rule; you may put it on `/authorize` and `/interaction/`.

## What neod writes down

The activity log says of every sign-in from outside who it was, which app, from which address and with which passkey, and of
a further app opened without the passkey the same without it. Refused tries are one line for a person or an address and ten
minutes, with a count. No code, token or secret is in it.

## Taking access away

**Switching someone off stops new sign-ins at once. A session that Cloudflare or an app already gave them lasts until it ends
there: revoke it there as well (Cloudflare: Zero Trust, Users, Revoke).**

Switching a guest off or removing them, taking an app from them, removing their passkey, "Sign out everywhere", a restore of
neod and `sudo neo app-login provider signout <short name>` end what neod gave them. `sudo neo reset-password` removes your
own passkeys for outside and ends what you were signed in with there: add the passkeys again afterwards.

| What | How long it stays valid |
| --- | --- |
| A code or a token neod issued | 60 seconds, 5 minutes; refused by neod at once when the person is switched off |
| neod's sign-in at the public name | 10 minutes; ended at once |
| Cloudflare's session | Cloudflare's setting, 24 hours unless changed; neod cannot end it |
| An app's own session | whatever the app does; some never end it |
| Apps behind the neod gateway | until the next request |

An app that checks a token itself, without asking neod, takes it for up to five minutes.

## Keys, names and restores

- `sudo neo app-login provider rotate-key` lists a new signing key at once and signs with it after an hour; `--now` signs
  with it at once, and an app that keeps an old list of keys refuses sign-ins until it has read it again.
- **Take down** on Settings > Sign-in from outside takes the public name down.

### With the feature switched off

Taking away still works. The page Sign-in from outside is gone then, so:

- **The public name:** Settings > Cloudflare says that it is still there and has **Take down**.
- **Apps and passkeys:** `sudo neo app-login provider client remove <app ID>` and
  `sudo neo app-login provider passkey remove <passkey ID>` (`client list` and `passkey list` show the IDs).
- **Guests:** `sudo neo app-login guest off <short name>`.

### After a restore

A restore of neod ends every sign-in and switches every guest off ([after a restore](app-login.md#after-a-restore)). Also
**your own passkeys for outside do not work until you have looked through them and confirmed** with your password
(**Confirm them** on Settings > Sign-in from outside, or on the server: `sudo neo app-login provider passkey list`, remove
what you no longer have, then `sudo neo app-login provider passkey confirm`). One you make after the restore works at once.

The apps you registered come back as the backup had them: an app you removed after the backup is there again, a secret you
made anew after the backup is the old one again, and who may use which app is as it was then. Look at
`sudo neo app-login provider client list`, and make a new secret where one may be known to somebody else. Where neod made
the [login method at Cloudflare](#set-it-up-at-cloudflare), Cloudflare may hold a newer secret than the restored one:
press **Repair** there first.

## How it is built

`neo-signin-public` is the only part the internet reaches, through Cloudflare and Caddy. It is a throwaway user with no IP
address, no database and no file of yours; it asks neod over one socket (`/run/neo-signin/api.sock`), which only its group
can open. neod keeps the apps, people, passkeys, keys and the short-lived codes and tokens; app secrets and keys are sealed
like its other secrets. Nothing starts the service but a visitor: with the feature off Caddy has no way to it.

**If somebody took over that service**, they would hold what it needs to do its work: it holds the private signing keys and
every app secret, and may tell neod of sign-ins, so whoever controls it can sign anybody in to every app, you included. It
reaches nothing else of neod. Then: take the name down, update neod, `sudo neo app-login provider rotate-key --now`, and
make a new secret for every app.

The overview says when an app has nobody who may use it, when there is no usable signing key, and when 20 sign-ins or more
were refused within an hour.
