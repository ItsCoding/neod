# Contributing: tests and the pre-push hook

## Where tests run

Full and larger runs happen in CI (GitHub Actions), not on your machine. Locally you run single files for a quick loop:
`pnpm exec vitest run <path>`, `pnpm e2e '<spec>\.spec' --project=desktop`, `pnpm exec biome check <path>`.

| Workflow | When | What |
| --- | --- | --- |
| `ci.yml` (CI) | every push to a pull request (draft or ready) and to `main` | **only** `Biome and types`: Biome, `tsc -b`, the server test types |
| `real-host.yml` (Real host and e2e) | **the label `real-host`** on a pull request (via `real-host-label.yml`); by hand on a branch without a pull request; push to `main` | the **full run**: unit and contract tests (4 shards), web tests (3), the state-lock script tests under bash 5, the Python tests of the Takeout and iCloud workers in their own images, the release build, the real-host tests in the dev target (`integration-real`, 12 shards), the Playwright specs (desktop and phone, 6 jobs) and the verdict `Real host and e2e: all green` |

A push to a pull request therefore starts nothing but `Biome and types` (and GitHub's own CodeQL). The tests run once, when the
change is ready, as the **full run**.

**How the real-host files are split.** Each of the 12 shards gets its files by measured duration, not by number: longest first,
each onto the shard with the least so far (`tests/integration-real/name-sequencer.ts`); `zz-leftovers.test.ts` runs last in every
shard. The seconds are in `tests/integration-real/file-seconds.json`. A new file needs no entry (it counts as the median one);
when the shards drift apart, refresh the list from two or three green runs:
`node scripts/ci-real-host-durations.mjs <run id> <run id>`. Which files a shard runs:
`pnpm exec vitest list --project integration-real --filesOnly --shard=3/12`. A file runs next to other neighbours after a new
file or a refresh, so a real-host test must set up what it needs itself and leave nothing behind.

**Starting the full run for a pull request: the label.** Add the label `real-host` to the pull request. That is the one way to
start it, for a draft or a ready pull request, from a branch of this repository or from a fork. It starts **once, when the label
is added**: a push to the pull request starts nothing, and another label starts nothing. The run tests the **head commit** of
the pull request as it is at that moment.

- After a push the new commit has **no verdict** (the check is missing, so main's ruleset cannot be satisfied) until the label
  is added again. **Remove the label and add it again**; adding it again always starts a new run, and a run that is still going
  for the older commit is replaced.
- The check to look at, and the one the ruleset of `main` requires (together with `Biome and types`), is exactly
  `Full run for a pull request with the label real-host / Real host and e2e: all green`. It is green only when the unit, web,
  state-lock, Python worker, release, real-host and e2e jobs all succeeded (skipped and cancelled do not count). The other checks of the run
  (`... / Real host (n/12)` and so on) are for the details.
- A label with another name leaves one skipped check named `Full run for a pull request with the label real-host`. It is not the
  verdict and satisfies nothing.

**A branch without a pull request** (a long-running branch, a quick look before the pull request exists) is run by dispatch:

```sh
gh workflow run real-host.yml --repo ItsCoding/neod --ref <branch>
```

(or Actions > Real host and e2e > Run workflow). This is honest about what it is: GitHub does **not** count the checks of a
dispatched run when it judges a pull request, so a dispatched run never satisfies a required check, and a pull request needs the
label run in any case. A dispatch is still real evidence for `main` (below).

**What `main` enforces, and what it does not.** The ruleset of `main` requires the two checks above on a pull request, and
requires the branch to be up to date with `main` (so after every merge to `main` another pull request must be updated, which gives
a new commit and needs the label again). The owner is a bypass actor and pushes fast-forwards directly, which no required check
stops. "Merges are fast-forwards" is a working rule, not something GitHub can enforce (the ruleset allows merge, squash and
rebase). The guard that holds in every case is the full run on `main` itself (below) and the check before a release.

**Push to `main`.** The full run starts, unless this exact commit already has a full run that succeeded: the first job (`Full run
wanted`) asks GitHub for the runs for the commit (read-only token). The **newest finished** run decides (cancelled and skipped
runs are ignored): when it is a successful label run, a successful run by dispatch or a successful push run, all of this
repository's own and never a fork's, the test jobs are skipped. Then `Real host and e2e: all green` is green, says in its
summary that **the tests were not repeated** and links the earlier run. If a newer run of the same commit failed, or on any doubt
or API error, the tests run. A label run tests the head commit itself (not GitHub's test merge), which is the tree a fast-forward
puts on `main`. A commit that is *not* a fast-forward of a tested commit (merge button, squash, rebase, Dependabot) is a new
commit with no earlier run, so the full run happens on `main`, and `Biome and types` runs on every push to `main` as well, because
that new commit never had it. `release.yml` and `nightly.yml` use the same script (`scripts/ci-full-run-evidence.sh`) and accept a
commit of `main` only under the same rule.

**Pull request from a fork.** The label route is the normal way, and the only one that is safe: the run is a `pull_request` run
in the restricted fork context (read-only token, no secrets), the head commit of the fork is tested, and the result is the merge
evidence. A maintainer reads the diff first anyway (any workflow of a fork can name a job like a required check; the protection is
reading `.github/` changes). Do **not** dispatch a fork's change by pushing it to a branch here without reading the whole diff
first, above all everything under `.github/` (workflows and actions), `scripts/ci-*.sh` and the scripts in `package.json`: a
dispatched run uses the workflow files of that branch with this repository's rights, and a workflow may ask for write permissions.
A new contributor's first pull request may also wait for approval before any workflow starts.

Failed real-host and e2e runs upload their logs as artifacts (`real-host-logs-*`, `e2e-results-*`); they are kept for 7 days.

## Updating from a published release

`tests/integration-real/upgrade-from-release.test.ts` installs a published release with its own `install.sh` on the dev target and
a second box, makes an owner's data, updates through that release's Updates page to a build of your checkout (signed with a test
key it makes), checks what was kept, and rolls back with the database copy. CI does not run it. Put the release's tarball,
`.manifest.json` and `.manifest.json.minisig2` for your machine's arch into one folder, start the dev target
(`bash install/dev-target/up.sh`), then:

```sh
NEO_DEV_TARGET=1 NEO_UPGRADE_FROM_DIR=<folder> NEO_RELEASE_ARCH=amd64 NEO_RELEASE_VERSION=<version the build gets> \
  pnpm exec vitest run --project integration-real tests/integration-real/upgrade-from-release.test.ts --bail=1
```

`NEO_RELEASE_ARCH` is `arm64` when left out; without `NEO_RELEASE_VERSION` the build is a local version. The second box is the
container `NEO_DEV_TARGET_SECOND_NAME` (default `neo-dev-vm`), which the test creates and removes. It takes about ten minutes.

## Database migrations

The numbers 0145 to 0149 in `apps/server/drizzle/` stay unused, because Drizzle applies only an entry with a later `when` than the
last one applied: a migration added there with an earlier time would silently never run on an installation that already has 0150.

## The OpenID conformance suite

`.github/workflows/conformance.yml` runs the OpenID Foundation's suite against the public sign-in. It starts by hand only
(`gh workflow run conformance.yml --ref <branch>`): run it after a change to the sign-in or to one of its libraries. It is not
a required check and not a certification. What is under test, what is expected to fail and what to do when a sign-in library is
updated: `tests/conformance/README.md`.

## The pre-push hook

`scripts/hooks/pre-push` refuses a push whose new commits match a personal pattern (your login name, your domain, host
names, MAC addresses, LAN range). It prints only the names of the files that match, never the matched text.

```sh
sh scripts/install-hooks.sh        # once per clone: git config core.hooksPath scripts/hooks
```

- Patterns: `publish/personal-patterns.local.txt` (git-ignored, format in `publish/personal-patterns.example.txt`, the same
  file the publish export uses). Git does not copy git-ignored files into a linked worktree (`git worktree add`), so the hook
  (and the publish export) look in the work tree first and then in the main checkout. Without the file anywhere the hook
  prints a warning and lets the push through. `sh scripts/install-hooks.sh` says which file it found.
- Allow-list: `publish/personal-patterns.allow.local.txt` (git-ignored), one fixed string per line. Every occurrence of such a
  string is ignored before the patterns are applied, for example `ugreen`, a NAS panel's enum value that is also a brand name.
- Only the commits the push adds to the remote are checked: the added lines and the file paths. A value that a later commit
  of the same push removes again is still found, because the earlier commit would publish it.
