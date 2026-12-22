#!/bin/sh
# Decides in the gate job of .github/workflows/real-host.yml, on a push to main, whether the full run is needed or this exact
# commit already has a successful one. A merge is a fast-forward, so the commit of main is the head of the pull request that was
# tested by hand (`gh workflow run real-host.yml --ref <branch>`).
#
#   usage: ci-full-run-evidence.sh <runs.json>
#   <runs.json>  the answer of GET /repos/<repo>/actions/workflows/real-host.yml/runs?head_sha=<sha>&status=success (may be missing
#                or broken: then the tests run)
#   env  SHA      the commit of this push (40 hex characters)
#        REPO     owner/name of this repository
#        SELF     the id of the running workflow run (never counts as evidence)
#        SERVER   https://github.com (the default)
#
# Prints `run=true` or `run=false` and, when false, `earlier_run=<url>` (lines for $GITHUB_OUTPUT). Only a run counts that is a
# finished, successful run of real-host.yml (GitHub Actions' own record, not a status or a check some other app may have posted
# under the same name) of THIS repository, for exactly this SHA, started by hand (`workflow_dispatch`, which always runs
# everything). Anything else, any doubt and any error: `run=true`, the tests run. The url is built here from the numeric run id.
set -u

runs="${1:-}"
sha="${SHA:-}"
repo="${REPO:-}"
self="${SELF:-}"
server="${SERVER:-https://github.com}"

again() {
	printf 'run=true\n'
	exit 0
}

case "$sha" in
*[!0-9a-f]* | "") again ;;
esac
[ "${#sha}" -eq 40 ] || again
case "$repo" in
*/*) ;;
*) again ;;
esac
[ -f "$runs" ] || again

id="$(jq -r --arg sha "$sha" --arg repo "$repo" --arg self "$self" '
	[ .workflow_runs[]?
		| select(.head_sha == $sha
			and .status == "completed"
			and .conclusion == "success"
			and .event == "workflow_dispatch"
			and ((.path // "") | startswith(".github/workflows/real-host.yml"))
			and .repository.full_name == $repo
			and .head_repository.full_name == $repo
			and (.id | type) == "number"
			and (.id | tostring) != $self) ]
	| sort_by(.created_at) | (last // empty) | .id | tostring
' "$runs" 2>/dev/null)" || again

case "$id" in
"" | *[!0-9]*) again ;;
esac
printf 'run=false\nearlier_run=%s/%s/actions/runs/%s\n' "$server" "$repo" "$id"
