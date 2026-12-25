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

## Measured

On GitHub's `ubuntu-latest` (2026-12-25): the suite takes the throwaway certificate (`CONFORMANCE_SERVER_MTLS` is not
needed), and its browser finishes the one-button page. A run takes about 3 minutes, under 1 minute of it for the two plans
(36 test modules).

The warnings and skips the suite reports are not in the two lists yet, so a run still ends as failed.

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
