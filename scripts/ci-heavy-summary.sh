#!/bin/sh
# The verdict of the job "Real host and e2e: all green" (.github/workflows/real-host.yml). The job passes the results of the jobs
# it needs in the environment (job results and the gate's decision are constants of GitHub, never text of a pull request):
#   GATE        result of the gate job             (success | failure | cancelled | skipped)
#   WANTED      the gate's output `run`            (true | false)
#   RELEASE, REAL_HOST, E2E   results of the release job, of ALL real-host shards, of ALL e2e jobs (a matrix job reports success
#               only when every one of its legs succeeded)
# Exit 0 only when the heavy run was wanted and every one of the three succeeded. "skipped" and "cancelled" are not success:
# the run was supposed to happen, so a job that did not finish is a test that did not run. When the run was NOT wanted (a draft
# pull request without the label `real-host`) nothing was tested, so this does not say green either: the job fails with that
# reason. A draft cannot be merged anyway; marking it ready (or adding the label and pushing) starts the run and this job is
# then judged on the real results.
set -u

fail=0
say() { printf '%s\n' "$*"; }

if [ "${GATE:-}" != success ]; then
	say "NOT GREEN: the gate job ended with '${GATE:-unknown}', so it is not known whether the heavy run was wanted."
	exit 1
fi

if [ "${WANTED:-}" != true ]; then
	say "NOT GREEN: the real-host and e2e tests were not started for this event (a draft pull request without the label 'real-host')."
	say "Nothing was tested. Mark the pull request ready for review, or add the label 'real-host' and push, to run them."
	exit 1
fi

for pair in "release build:${RELEASE:-unknown}" "real-host shards:${REAL_HOST:-unknown}" "e2e jobs:${E2E:-unknown}"; do
	name="${pair%%:*}"
	result="${pair#*:}"
	if [ "$result" = success ]; then
		say "ok: $name succeeded"
	else
		say "NOT GREEN: $name ended with '$result' (every one of them has to succeed; skipped and cancelled count as not green)."
		fail=1
	fi
done

if [ "$fail" -eq 0 ]; then
	say "All real-host shards and all e2e jobs succeeded."
fi
exit "$fail"
