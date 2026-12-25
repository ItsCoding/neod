# neod as a sign-in for apps from outside

An app that can sign people in through OpenID Connect, and Cloudflare Access itself, can ask neod who somebody is, from
anywhere. A visitor proves it with a passkey on one public name of yours; nothing else of neod is reachable there. Feature
`app-login.provider`, **off by default**: add `app-login.provider` to `NEO_FEATURES` beside `app-login` and restart neod.

It has no screens yet. Apps are registered on the server (`sudo neo app-login provider …`) or through the API
(`signInProvider.*`); the public name is published, and your own passkey for outside is added, through the API only.

## What it needs

- Sign-in to apps ([app-login.md](app-login.md)) with the gateway's names, and Cloudflare connected with its tunnel
  (Settings > Cloudflare): the public name is one of your zone at Cloudflare.
- Your own e-mail address: `sudo neo app-login owner --email <address>`. Without one you cannot be named to an app.

## Setting it up

1. Publish the name, for example `signin.example.com`: `signInProvider.publish` with the label. It asks for your password.
   **No Cloudflare Access policy may cover this name**, a wildcard one included: the service that signs people in cannot
   itself sit behind a sign-in.
2. Check it: `sudo neo app-login provider check`. It reads the discovery document and the keys from the public name, and
   says so when Cloudflare Access stands in front of it.
3. Register each app:

       sudo neo app-login provider client add <name> --redirect https://<app>/<its callback path>

   The secret is shown **once**. In the app, give the client id and the secret, and as issuer `https://signin.example.com`.
4. Give it to guests: `sudo neo app-login provider client give <id> <short name>`. You may use every app yourself. A guest
   signs in from outside with the passkey they made at home; what you gave them for your home addresses says nothing here.
5. Your own passkey for outside: `signInProvider.ownerPasskeyOptions` and `ownerPasskeyAdd`, from the panel. The passkeys
   you sign in to the panel with do not work there, and this one does not open the panel.

`sudo neo app-login provider show` lists the name, its addresses and how many apps there are.

### What an app must be able to do

The code flow with **PKCE**, with its secret at the token address (`client_secret_basic` or `client_secret_post`). Every
redirect address is `https`, written in full, without a `*`; an app registers up to five, and neod takes up to 20 apps. A
phone app with an address of its own kind needs its setting for an `https` redirect (Immich: the mobile redirect override).

Scopes `openid email profile groups`. An app is told `sub` (which never changes), `email`, `name`, `preferred_username` (the
short name) and `groups`: `owner` or `guest`.

### Cloudflare Access

`sudo neo app-login provider client add-cloudflare <team name>` registers it. Then, in Cloudflare (Zero Trust, the login
methods under Authentication), add an **OpenID Connect** login method:

| Field | Value |
| --- | --- |
| App ID | the client id |
| Client secret | the secret |
| Auth URL | `https://signin.example.com/authorize` |
| Token URL | `https://signin.example.com/token` |
| Certificate URL | `https://signin.example.com/jwks` |
| Proof Key for Code Exchange (PKCE) | on |
| OIDC claims | `groups` |

## What Cloudflare sees

**Cloudflare ends the encryption for the public sign-in**, as for every name behind its tunnel, so it sees every request and
answer there: the passkey answers (useless a second time), the codes, the app secrets at the token address, and the e-mail
address, name and groups. Whoever controls your Cloudflare account can also change who it lets in. Cloudflare's free plan
has one rate limiting rule; you may put it on `/authorize` and `/interaction/`.

## Taking access away

**Switching someone off stops new sign-ins at once. A session that Cloudflare or an app already gave them lasts until it ends
there: revoke it there as well (Cloudflare: Zero Trust, Users, Revoke).**

Switching a guest off or removing them, taking an app from them, removing their passkey, "Sign out everywhere", a restore of
neod and `sudo neo app-login provider signout <short name>` end what neod gave them.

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
- `signInProvider.unpublish` takes the public name down.
- A restore of neod ends every sign-in and switches every guest off ([after a restore](app-login.md#after-a-restore)). The
  apps you registered come back as the backup had them.

## How it is built

`neo-signin-public` is the only part the internet reaches, through Cloudflare and Caddy. It is a throwaway user with no IP
address, no database and no file of yours; it asks neod over one socket (`/run/neo-signin/api.sock`), which only its group
can open. neod keeps the apps, people, passkeys, keys and the short-lived codes and tokens; app secrets and keys are sealed
like its other secrets. Nothing starts the service but a visitor: with the feature off Caddy has no way to it.

The overview says when an app has nobody who may use it, when there is no usable signing key, and when 20 sign-ins or more
were refused within an hour.
