# Releasing neod

For maintainers. neod installs only builds that were signed with a key its host trusts: there is no unsigned install path.
Releases are signed with **minisign 2.0.1** (post-quantum SLH-DSA-SHA2-128s) by a GitHub workflow after the owner approves it;
nightly builds are signed by a second, nightly-only key; a build made on the owner's own machine is signed locally.

## Channels and version forms

A host follows one channel (Settings, Updates) and also takes every more stable one: `release` takes releases, `beta` takes betas and
releases, `nightly` takes all three. A `local` build never comes from the feed; it is installed only by a manual upload. All
versions are semver 2.0 without build metadata.

| Channel | Version | Made by | On GitHub |
|---|---|---|---|
| `release` | `X.Y.Z` | a tag `vX.Y.Z` | a release |
| `beta` | `X.Y.Z-alpha.N`, `-beta.N`, `-rc.N` | a tag `v<version>` | a pre-release |
| `nightly` | `X.Y.(Z+1)-nightly.<YYYYMMDDHHMM>.g<short sha>`, `X.Y.Z` = the newest release (the `package.json` version while there is none) | a build of `main` started by hand | a pre-release; the newest 7 are kept |
| `local` | `X.Y.(Z+1)-local.<YYYYMMDDHHMMSS>.g<short sha>`, `X.Y.Z` = the `package.json` version | `pnpm release` on the owner's Mac | never published |

Date and time are one numeric identifier, so a second nightly on one day sorts after the first; the sha has a `g` in front because an
all-digit sha would be a number and one with a leading zero is not valid semver. `package.json` holds the **target** `X.Y.Z`: a
release tag must equal it, a beta tag's `X.Y.Z` must equal it.

Semver orders the pre-release names `alpha < beta < local < nightly < rc`. A nightly of `X.Y.(Z+1)` therefore sorts above that version's
alphas and betas and below its release candidates: while `X.Y.(Z+1)-rc.N` exists, a `nightly` host may move to the rc once (only if
its database migrations do not go back) and takes nightlies again after `X.Y.(Z+1)` is released and the nightly base moves on. Moving
to a more stable channel never downgrades: neod stays on its version until that channel has a newer one, because database
migrations only go forward.

## A release or a beta

1. Set `package.json` (root) to the target `X.Y.Z`. For a release write `docs/releases/X.Y.Z.md` (see [`docs/releases/README.md`](releases/README.md):
   Markdown with an optional front matter `security: true|false` and `minFrom: X.Y.Z`, at most 16 KiB of text after it). For a
   beta write `docs/releases/X.Y.Z-beta.N.md`; without it the beta takes `docs/releases/X.Y.Z.md`, or else only the note
   "Pre-release of X.Y.Z from <commit>", and the run warns about the missing file. A `security` or `minFrom` that the beta's file
   does not hold is taken from `docs/releases/X.Y.Z.md` when that exists (the build log says which file gave which value). The
   text goes into the signed manifest, and the GitHub release is made from it.
2. Merge to `main` and wait for the full run (`real-host.yml`) to finish with success on that commit (a merge repeats no test that already passed on the same commit; see `docs/contributing.md`).
3. Push the tag: `git tag vX.Y.Z` (or `vX.Y.Z-beta.1`, `-rc.1`, `-alpha.1`), `git push origin vX.Y.Z`.
4. The workflow `release.yml` checks the tag, builds, and then **waits for your approval** of the environment `release` (Actions, the
   run, Review deployments). Approve it. It signs the manifest with the release key, checks the signature with minisign and with
   neod's own verifier, and creates the GitHub release (a pre-release for a beta) with the tarball, the manifest, the `.minisig2` and
   `SHA256SUMS`.

The `check` job refuses the tag unless: it is exactly `v<release or beta version>` and agrees with `package.json`; its commit is on
`main` and the newest full run (`real-host.yml`, a push run, a label run or a run by hand of this repository) of that commit succeeded; the version is **greater than every published release and beta**; a release has `docs/releases/X.Y.Z.md`.
The first tag is `v0.1.0-beta.1`.

## The dry run

Actions, Release, Run workflow (on any branch): builds the `package.json` version as a release with every check, and stops. It never
signs and never publishes, and needs no approval. Run it once after the workflows change, and before the first tag.

## Nightlies

`nightly.yml` is started by hand (Actions, Nightly, Run workflow, on `main`); it has no schedule. It stops quietly when `main` has not changed since the newest nightly or when the full run (`real-host.yml`) has not
passed for its head. Otherwise it builds `X.Y.(Z+1)-nightly.<time>.g<sha>`, signs it with the **nightly key** in the environment
`nightly`, and publishes a pre-release with the commit subjects since the previous nightly as plain-text notes. Without the nightly
secrets the job says so and publishes nothing.

A separate `cleanup` job (no secrets, no environment) keeps the newest **7** nightlies and deletes the older ones with `gh release
delete <tag> --cleanup-tag --yes`. It lists only releases that are pre-releases **and** whose tag is exactly `v<nightly version>`, so a
release or a beta can never be deleted by it. Seven is a week of history: enough to find the build that broke something, and it keeps
the release list and the feed small (the feed reads the newest 30 releases).

## The two environments, and why

GitHub's required reviewers are a property of the environment and apply to every job that uses it, whatever started the run. A
release needs the owner's approval, a nightly does not (it is started by hand and signed with a key that only nightly hosts
accept), and the two have different deployment rules. So there are two environments and two keys:

| Environment | Key | Secrets | Rules |
|---|---|---|---|
| `release` | release key `1EA499032C73CC22` | `MINISIGN_SECRET_KEY`, `MINISIGN_PASSWORD` | required reviewer: the owner; deployment rule: tags `v*` |
| `nightly` | nightly key `E683D8227164ED83` | `MINISIGN_NIGHTLY_SECRET_KEY`, `MINISIGN_NIGHTLY_PASSWORD` | no reviewer; deployment branch: `main` only |

The nightly key is accepted by hosts **only for `channel=nightly`** (it sits in `install/update/keys/nightly/`): a leaked nightly key
exposes only hosts that chose the nightly channel, never `release` or `beta` hosts.

**The secrets must be environment secrets, not repository secrets.** A repository secret can be read by a workflow run on any branch
and would bypass the approval. Delete any repository-level copy.

The stored secrets may lack the first line of the key file (`untrusted comment: ...`); the action adds it, because minisign refuses a
key file without it.

Each publish job runs no `pnpm install` and no build, so nothing from the dependency tree shares a machine with a key. The key is
written with `umask 077` to the runner's temp folder, the password goes to minisign through stdin from the `printf` builtin (it is in
no command line), and the key file is removed in a step that always runs.

## What the workflows check before anything is published

Every build (tag, nightly, dry run) is built the same way by `build-release.yml`: free disk space, a strict version check (a dirty tree,
a release that is not the `package.json` version, a nightly that is not one patch above its base fail), the tarball in Docker,
`verify-tarball.sh --fresh` (the native modules load on a clean Debian), the manifest, the strict schema check, and a check that
the key folder inside the tarball equals the pinned list (below).

Before `gh release create` the signing action checks the manifest's channel against what the key may sign, re-checks the tarball's
hash and size, signs, then runs **both** `minisign -V` against the signing key's public key **and** neod's own verifier
(`scripts/verify-release.mts`: signature, key id, key scope, trusted comment, tarball hash and size). A build that a host would
refuse is never published. Then it attests the provenance of the tarball and the manifest (Sigstore; hosts do not require it).

## Local builds and signing

The owner's Mac builds and signs with the same release key; this is a maintainer step, not part of neod.

```
pnpm release                                  # dist-release/neo-X.Y.(Z+1)-local.<time>.g<sha>-linux-amd64.tar.gz
pnpm release:sign -- --key <your secret key file>
```

`release:sign` runs `install/release/sign.sh`. There is no default key path, so `~/.minisign` is never used by accident. It takes the newest
tarball of each architecture in `dist-release/`, refuses a `.dirty` build, a version that is not of the `local` form and a build of
another commit than `HEAD`, refuses when `install/update/keys/` differs from `install/release/trusted-keys.txt` and when minisign is
older than 2.0, writes the manifest (`channel: local`), signs it with `minisign -S` (minisign asks for the password in your terminal; the
script never sees it), checks the result with `minisign -V` and with `verify-release.mts`, and prints the three files. Upload them in
Settings, Updates (tarball, manifest and signature are all required).

The older fallback still exists: deploying by ssh from the Mac. Everything installed through neod is signed.

## Checking a build by hand

You need minisign **2.0.x** (minisign 0.12 and older cannot read SLH-DSA keys; Debian and Ubuntu packages are too old: use the release
tarball from <https://github.com/jedisct1/minisign/releases/tag/2.0.1>, Homebrew has 2.0.1).

```
minisign -V -p install/update/keys/release-1.pub -m neo-X.Y.Z-linux-amd64.manifest.json -x neo-X.Y.Z-linux-amd64.manifest.json.minisig2
sha256sum -c SHA256SUMS
```

The first line verifies the manifest, whose signed text carries the tarball's SHA-256 and size and the notes. The trusted comment that
minisign prints must read `neo-release format=1 channel=<c> version=<v> arch=amd64 file=<tarball>`. The release key id is
`1EA499032C73CC22` (the README is to name it too); compare it with the one minisign shows. Anyone can check the provenance with
`gh attestation verify <file> --repo ItsCoding/neod`.

## Keys

Two public keys ship with every release, in `install/update/keys/` (root-owned on a host, `/usr/local/lib/neo/update/keys/`):

| File | Key id | Scope |
|---|---|---|
| `release-1.pub` | `1EA499032C73CC22` | any channel |
| `nightly/nightly-1.pub` | `E683D8227164ED83` | `nightly` only |

**The shipped key folder is pinned.** `install/release/trusted-keys.txt` lists exactly the key ids, files and scopes that may ship.
`build.sh` (every build: CI, nightly, local), `sign.sh` and a unit test fail when the folder holds any other file or key, so a test key
(whatever its random id) can never ship. Changing a key means editing the folder and the list together, on purpose. Test keys are
generated at test time and never committed; only public test vectors are (`apps/server/src/updates/fixtures/minisign2/README.md`).

**Key ceremony.** Keys are made by the owner on their own machine with minisign 2.0.1 (`minisign -G`), never by an agent or by CI. Keep
the secret key file and its password safe; the public key is committed under `install/update/keys/`.

**Rotation.** Release N, signed with the old key, ships the new public key too; N+1 is signed with the new key; a release at least 90
days later drops the old key file, and a host that installs it removes the old key (the folder is made equal to the release's).
A host that skipped releases updates in two steps (the update screen says so). If the nightly key is lost or stolen, the next release
drops it and ships a new one; only `nightly` hosts were exposed.

**There is no backup key.** If the **release key is lost or stolen**, hosts can no longer take a new release through neod, and neod has
no switch for that. Recovery is root running a release's installer by hand on each host: make a new release key, publish a release
that ships it (and, if the old key was stolen, no longer ships the old one), and on each host download that release as root, check it
by hand against the new key's id (published in the README), unpack it and run `sudo bash neo/install/install.sh`
with the flags `update_flags` would pass (as for a fresh install). From then on one-click updates work again. Until a host does this,
a stolen key can sign builds that host would take, if the attacker can also get them onto its feed.

## Before the first tag: what the owner does

1. In GitHub, create the environment **`release`**: required reviewer = you, deployment rule = tags `v*`. Add the environment secrets
   `MINISIGN_SECRET_KEY` and `MINISIGN_PASSWORD`, then delete the repository-level copies.
2. Create the environment **`nightly`**: deployment branch = `main` only, no reviewer. Add `MINISIGN_NIGHTLY_SECRET_KEY` and
   `MINISIGN_NIGHTLY_PASSWORD`. Without them the nightly job publishes nothing.
3. After this is merged, run the **dry run** once (Actions, Release, Run workflow) and check that the build passes on a hosted runner.
   Tag nothing before that.
4. First tag: set `package.json` to `0.1.0`, merge, wait for CI, push `v0.1.0-beta.1`, approve the `release` environment.
5. A host that runs an older, unsigned build takes **one last update the old way** (the existing upload with a SHA-256 line, or the
   usual deploy of a build that contains the signed update); after that every install goes through neod signed, and the host takes its
   updates through its channel.
