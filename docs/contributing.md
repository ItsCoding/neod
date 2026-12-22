# Contributing: tests and the pre-push hook

## Where tests run

Full and larger runs happen in CI (GitHub Actions), not on your machine. Locally you run single files for a quick loop:
`pnpm exec vitest run <path>`, `pnpm e2e '<spec>\.spec' --project=desktop`, `pnpm exec biome check <path>`.

| Workflow | When | What |
| --- | --- | --- |
| `ci.yml` (CI) | every pull request and push to `main` | Biome, `tsc -b`, the server test types, unit and contract tests (4 shards), web tests (3 shards), the state-lock script tests under bash 5 |
| `real-host.yml` (Real host and e2e) | pull request that is not a draft, or a draft with the label `real-host`; push to `main`; run by hand | the release build, the real-host tests in the dev target (`integration-real`, sharded) and the Playwright specs (desktop and phone) |

To get the heavy run on a draft pull request, add the label `real-host` (`real-host-label.yml` starts it; a push to the branch
then runs it too); marking the pull request ready for review starts it as well. Any other label does nothing. A run by hand:
Actions > Real host and e2e > Run workflow.

The check **`Real host and e2e: all green`** is the one that says whether the heavy run is green: it succeeds only when the
release build, every real-host shard and every e2e job succeeded (skipped and cancelled do not count). On a draft without the
label, where nothing ran, it is red with that reason instead of claiming success. The matrix checks (`Real host (n/12)`,
`e2e ...`) are still there for the details; do not rely on them alone. It is a required check for `main` (repository ruleset
"Main protected"): a pull request is merged only when it is green, and a red run is fixed, not merged around.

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
