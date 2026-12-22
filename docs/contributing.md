# Contributing: tests and the pre-push hook

## Where tests run

Full and larger runs happen in CI (GitHub Actions), not on your machine. Locally you run single files for a quick loop:
`pnpm exec vitest run <path>`, `pnpm e2e '<spec>\.spec' --project=desktop`, `pnpm exec biome check <path>`.

| Workflow | When | What |
| --- | --- | --- |
| `ci.yml` (CI) | every push to a pull request, draft or ready | **only** `Biome and types`: Biome, `tsc -b`, the server test types |
| `real-host.yml` (Real host and e2e) | **by hand** on a branch; push to `main` | the **full run**: unit and contract tests (4 shards), web tests (3), the state-lock script tests under bash 5, the release build, the real-host tests in the dev target (`integration-real`, 12 shards), the Playwright specs (desktop and phone, 6 jobs) and the verdict `Real host and e2e: all green` |

A push to a pull request therefore starts nothing but `Biome and types` (and GitHub's own CodeQL). Start the full run when the
change is ready to be tested, on the pull request's branch:

```sh
gh workflow run real-host.yml --repo ItsCoding/neod --ref <branch>
```

(or Actions > Real host and e2e > Run workflow). A new run on the same branch replaces its older one; push first, then start the
run, because a push does not start it and the run tests the commit the branch has when it starts.

**Required checks of `main`.** The ruleset needs `Biome and types`, `Unit and contract tests (1/4)` to `(4/4)` and `Web tests
(1/3)` to `(3/3)` on the merged commit. The unit and web jobs live in `real-host.yml`, which has no `pull_request` trigger, so
on a pull request these names **do not exist** until a full run was started (GitHub counts a skipped check as passing, so a
skipped job would have been a false green). A pull request that was never run cannot be merged because the checks are missing.
Merges are fast-forwards, so the checks of the pull request's head commit are the checks of `main`.

**Push to `main`.** The full run starts, unless this exact commit already has a successful full run that was started by hand: the
first job (`Full run wanted`) asks GitHub for the runs of `real-host.yml` for the commit (read-only token) and, when it finds one
from this repository, skips every test job. Then `Real host and e2e: all green` is green, says in its summary that **the tests
were not repeated** and links the earlier run. On any doubt or API error the tests run. `release.yml` and `nightly.yml` accept a
commit of `main` when `real-host.yml` has a successful run for it, which is true in both cases.

**Pull request from a fork.** A run by hand cannot use the branch of a fork. A maintainer adds the label `real-host` to the pull
request (`real-host-label.yml`): that starts the full run once, on the merge of the pull request, and later pushes start nothing
(remove and add the label to run it again). The checks of such a run are named `Full run for a pull request with the label
real-host / Unit and contract tests (1/4)` and so on, so they do **not** satisfy the required checks of `main`. To merge a fork's
change the owner takes it into a branch of this repository, runs the full run on that branch by hand and merges that pull
request.

The check **`Real host and e2e: all green`** is the one that says whether the full run is green: it succeeds only when the unit,
web, state-lock, release, real-host and e2e jobs all succeeded (skipped and cancelled do not count), or when the run on `main`
found the earlier run described above. The matrix checks are still there for the details; do not rely on them alone.


Failed real-host and e2e runs upload their logs as artifacts (`real-host-logs-*`, `e2e-results-*`); they are kept for 7 days.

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
