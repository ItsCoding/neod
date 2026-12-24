#!/bin/sh
# The verdict of the job "Real host and e2e: all green" (.github/workflows/real-host.yml). The job passes the results of the jobs
# it needs in the environment (job results and the gate's decision are constants of GitHub, never text of a pull request):
#   GATE        result of the gate job             (success | failure | cancelled | skipped)
#   WANTED      the gate's output `run`            (true | false)
#   EARLIER_RUN the gate's output `earlier_run`    (the url of the earlier full run of this commit; only set when WANTED is false)
#   UNIT, WEB, STATE_LOCK, TAKEOUT, RELEASE, REAL_HOST, E2E   results of the unit and contract shards, the web shards, the
#               state-lock job, the Takeout worker job, the release job, ALL real-host shards, ALL e2e jobs (a matrix job reports success only when every leg succeeded)
# Exit 0 only when every one of the seven succeeded. "skipped" and "cancelled" are not success: the run was supposed to happen, so a
# job that did not finish is a test that did not run. The one exception is a push to main whose exact commit already has a
# successful full run (WANTED false, EARLIER_RUN set by the gate from GitHub's record): the tests are not repeated, this says so
# plainly with the link, and is green because that run is. Without that link, "not wanted" is never green.
# The lines are also appended to the job summary ($GITHUB_STEP_SUMMARY), when there is one.
set -u

fail=0
say() {
	printf '%s\n' "$*"
	if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
		printf '%s\n' "$*" >> "$GITHUB_STEP_SUMMARY"
	fi
}

if [ "${GATE:-}" != success ]; then
	say "NOT GREEN: the gate job ended with '${GATE:-unknown}', so it is not known whether the full run was wanted."
	exit 1
fi

if [ "${WANTED:-}" != true ]; then
	if [ -n "${EARLIER_RUN:-}" ]; then
		say "The tests were NOT repeated: this exact commit already passed the full run (unit, web, state-lock, Takeout worker, real host and e2e)."
		say "Earlier run: ${EARLIER_RUN}"
		exit 0
	fi
	say "NOT GREEN: the full run was not started and there is no earlier successful run of this commit. Nothing was tested."
	exit 1
fi

for pair in "unit and contract shards:${UNIT:-unknown}" "web shards:${WEB:-unknown}" "state-lock tests:${STATE_LOCK:-unknown}" "Takeout worker tests:${TAKEOUT:-unknown}" "release build:${RELEASE:-unknown}" "real-host shards:${REAL_HOST:-unknown}" "e2e jobs:${E2E:-unknown}"; do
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
	say "All unit, web, state-lock, Takeout worker, real-host and e2e jobs succeeded."
fi
exit "$fail"
