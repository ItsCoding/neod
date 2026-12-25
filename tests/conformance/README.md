# The OpenID conformance suite against neod's public sign-in

The OpenID Foundation's [conformance suite](https://gitlab.com/openid/conformance-suite) (release-v5.3.6) asks the public
sign-in (`apps/server/src/signin-public/`) what a relying app may ask. **This is a test, not a certification**, and neod
claims none.

`.github/workflows/conformance.yml` runs it, **by hand only**: `gh workflow run conformance.yml --ref <branch>`, or "Run
workflow" on the Actions page. GitHub offers a workflow that is started by hand only once its file is on `main`. Run it after a change to the public sign-in, to neod's side of it or to a sign-in library.

## What is under test

`harness.ts` starts the server as built, in front of a stand-in for neod, behind a TLS front with a certificate made for the
run. It differs from an install in two switches that only a test harness has: the sign-in page is one button (the suite's
browser cannot use a passkey), and PKCE is not asked for (the suite's basic plan sends none). PKCE and the passkey are tested
by the server's own tests. The limits per address do not apply here either: the front passes each request on as from an address
of its own.

`config.json` is the suite's configuration and the one list of the clients. It also says what the suite's browser does.

The suite asks for a screenshot where a person has to judge a page: the second sign-in page, and the refusal of a redirect
address that is not the app's. Its browser takes them itself, which fills the suite's placeholder and gives the check the
result `REVIEW`; nobody has looked at those pictures. It can take one only of an HTML page, so the front passes the
sign-in's refusal at the authorization address, which is plain text, on as HTML with the same status and words.

## Expected failures and skips

`expected-failures.json` and `expected-skips.json` hold what may fail or be skipped, each with a line in this section that says
why. A run that shows something not listed fails, and so does a listed thing that no longer happens.

- A `POST` to the authorization address is not taken: the sign-in answers `GET` only there, so the plan's check of a `POST`
  request is expected to fail (`oidcc-ensure-post-request-succeeds`: the browser gets a 404).
- Warning in `oidcc-scope-profile`, fewer `profile` claims: neod tells an app the name, the user name and the groups,
  nothing it does not have.
- Warning in `oidcc-scope-email` and `oidcc-alternate-happy-flow`, the e-mail address in the ID token: on purpose
  (`conformIdTokenClaims: false`), because not every app asks userinfo.
- Warning in `oidcc-ensure-request-with-acr-values-succeeds`, no `acr`: neod states no level of sign-in.
- Warning in `oidcc-claims-essential`, no name: the `claims` parameter is off, an app gets what its scopes give.
- Skipped, `oidcc-scope-address`, `oidcc-scope-phone` and `oidcc-scope-all`: the scopes `address` and `phone` are not
  offered.
- Skipped, `oidcc-unsigned-request-object-supported-correctly-or-rejected-as-unsupported`: request objects are not taken.
- Skipped, `oidcc-refresh-token`: no refresh tokens are issued.

Four results are `REVIEW` and need a person's look at a screenshot: in `oidcc-prompt-login` and `oidcc-max-age-1` the
second visit must show the sign-in page again, and in `oidcc-ensure-registered-redirect-uri` and
`oidcc-ensure-request-object-with-redirect-uri` the page must refuse with `invalid_redirect_uri`.

## Measured

On GitHub's `ubuntu-latest` (2026-12-25): the suite takes the throwaway certificate (`CONFORMANCE_SERVER_MTLS` is not
needed), and its browser finishes the one-button page. A run takes about 3 minutes, under 1 minute of it for the two plans
(36 test modules).

## By hand

The harness alone, on this machine:

```sh
pnpm exec tsc -b apps/server
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=op.example.com -addext subjectAltName=DNS:op.example.com \
  -keyout /tmp/conformance-key.pem -out /tmp/conformance-cert.pem
CONFORMANCE_TLS_CERT=/tmp/conformance-cert.pem CONFORMANCE_TLS_KEY=/tmp/conformance-key.pem node tests/conformance/harness.ts
```

It answers on `127.0.0.1:9443` as `op.example.com`.

## When a sign-in library changes

`.github/dependabot.yml` proposes updates of `oidc-provider`, `koa`, `jose` and `@simplewebauthn/*` every week; their
versions stay exact. For each: read the library's changelog (it also hardens without an advisory), run the sign-in's tests and
this suite, and name the update under "Security" in neod's release notes, so that an owner's update notice says it.
