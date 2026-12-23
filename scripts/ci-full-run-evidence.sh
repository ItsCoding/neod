#!/bin/sh
# Says whether this exact commit already has a successful FULL RUN (.github/workflows/real-host.yml). Used by the gate job of
# real-host.yml on a push to main (then the tests are not repeated) and by release.yml and nightly.yml (a commit is only
# released when this says so).
#
#   usage: ci-full-run-evidence.sh            (needs `gh` and `jq`)
#   env  EVENT    github.event_name of the caller; anything but `push` always gives run=true (unset: no such rule)
#        SHA      the commit (40 hex characters)
#        REPO     owner/name of this repository
#        SELF     the id of the running workflow run, if it is one of them (never counts as evidence); may be empty
#        SERVER   https://github.com (the default)
#        GH_TOKEN the token `gh` uses (read access to the actions of this repository is enough)
#
# Prints `run=true` or `run=false` and, when false, `earlier_run=<url>` (lines for $GITHUB_OUTPUT). `run=false` means: the
# NEWEST finished full run of this commit succeeded and is one of
#   - real-host.yml started by hand (workflow_dispatch) on a branch of this repository, or the push run on main,
#   - real-host-label.yml (the label `real-host` on a pull request; this is the workflow that CALLS real-host.yml, so the run
#     shows up in the API under its name and with the event pull_request, never as a run of real-host.yml), whose pull request
#     head is a branch of this repository, never a fork.
# Cancelled and skipped runs do not count either way (a label of another name ends in a skipped run, conclusion `skipped`). A
# newer run that failed beats an older one that passed (the commit is flaky or the runner changed): the tests run. Every
# doubt, any error and an answer with more runs than one page: `run=true`. The url is built here from the numeric run id.
# Only GitHub's own run record counts, not a check or status that some app may have posted under the same name.
#
# Why the label run proves the commit that lands on main: the jobs of a label run check out the head commit of the pull request
# itself (`ref: github.event.pull_request.head.sha`), not GitHub's test merge of head and base, and the run record's head_sha is
# that same commit (both come from the event). So the tests ran on exactly the tree that a fast-forward puts on main, whatever
# the base was. Nothing here reasons about a merge; a run that tested a merge would have to be refused (no such run exists).
set -u

sha="${SHA:-}"
repo="${REPO:-}"
self="${SELF:-}"
server="${SERVER:-https://github.com}"

again() {
	printf 'run=true\n'
	exit 0
}

# Only a push (to main) can skip the tests: a run by hand or by label always runs everything. release.yml and nightly.yml leave
# EVENT unset.
case "${EVENT-push}" in
push) ;;
*) again ;;
esac

case "$sha" in
*[!0-9a-f]* | "") again ;;
esac
[ "${#sha}" -eq 40 ] || again
case "$repo" in
*/*) ;;
*) again ;;
esac

tmp="$(mktemp -d)" || again
trap 'rm -rf "$tmp"' EXIT
gh api "repos/$repo/actions/workflows/real-host.yml/runs?head_sha=$sha&per_page=100" > "$tmp/full.json" 2> /dev/null || again
gh api "repos/$repo/actions/workflows/real-host-label.yml/runs?head_sha=$sha&per_page=100" > "$tmp/label.json" 2> /dev/null || again

[ -s "$tmp/full.json" ] && [ -s "$tmp/label.json" ] || again

id="$(jq -rs --arg sha "$sha" --arg repo "$repo" --arg self "$self" '
	def is_full: .path == ".github/workflows/real-host.yml"
		and (.event == "workflow_dispatch" or (.event == "push" and .head_branch == "main"));
	def is_label: .path == ".github/workflows/real-host-label.yml" and .event == "pull_request";
	if any(.[]; (.total_count // 0) > ((.workflow_runs // []) | length)) then empty
	else
		[ .[] | .workflow_runs[]?
			| select(.head_sha == $sha
				and (is_full or is_label)
				and .status == "completed"
				and .conclusion != "cancelled"
				and .conclusion != "skipped"
				and (.id | type) == "number"
				and (.id | tostring) != $self) ]
		| sort_by(.run_started_at // .created_at)
		| (last // empty)
		| select(.conclusion == "success"
			and .repository.full_name == $repo
			and .head_repository.full_name == $repo)
		| .id | tostring
	end
' "$tmp/full.json" "$tmp/label.json" 2> /dev/null)" || again

case "$id" in
"" | *[!0-9]*) again ;;
esac
printf 'run=false\nearlier_run=%s/%s/actions/runs/%s\n' "$server" "$repo" "$id"
