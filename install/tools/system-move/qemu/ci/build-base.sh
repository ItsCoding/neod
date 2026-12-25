#!/usr/bin/env bash
# Builds the base image of the two-disk proof on a CI runner: the harness setup, the Debian host provisioned like the NUC (install of the release tarball, owner,
# share, stacks, VM, backups), the NAS, the NUC's layout, and the checkpoint "base". Each step is timed. Needs the release tarball as the first argument.
# The result is under $NEO_QEMU_CACHE (the workflow caches it for the scenario jobs).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
M5="$(cd "$HERE/.." && pwd)"
SQ="$(cd "$M5/../../state-lock/qemu" && pwd)"
TARBALL="${1:?release tarball}"
: "${NEO_QEMU_CACHE:?}" "${NEO_M5_RESULTS:?}"
mkdir -p "$NEO_M5_RESULTS/logs"
step() { # name command...
	local name="$1" t0
	shift
	t0="$(date +%s)"
	echo "::group::base: $name"
	# a step that hangs (a guest that never powers off) ends after 50 minutes with its log, not after the four hours of the job
	if ! timeout --kill-after=60 "${M5_STEP_TIMEOUT:-3000}" "$@" >"$NEO_M5_RESULTS/logs/base-$name.log" 2>&1; then
		tail -n 60 "$NEO_M5_RESULTS/logs/base-$name.log"
		echo "::endgroup::"
		echo "::error::the base step $name failed"
		return 1
	fi
	tail -n 8 "$NEO_M5_RESULTS/logs/base-$name.log"
	# a step that ended well but printed a failed check leaves a host that proves nothing (no VM, no autostart): no base is cached from it
	if grep '^CHECK FAIL' "$NEO_M5_RESULTS/logs/base-$name.log"; then
		echo "::endgroup::"
		echo "::error::the base step $name has a failed check"
		return 1
	fi
	echo "::endgroup::"
	echo "base step $name: $(($(date +%s) - t0)) s ($(bash -c '. "$0"; qc_accel_name' "$SQ/lib.sh"))" | tee -a "$NEO_M5_RESULTS/base-timings.txt"
}
step setup bash "$SQ/setup.sh"
step vms bash "$M5/provision.sh" vms
step base bash "$M5/provision.sh" base
step nas bash "$M5/provision.sh" nas
step lan bash "$M5/provision.sh" lan
step install bash "$M5/provision.sh" install "$TARBALL"
step prep bash "$M5/provision.sh" prep
step flatten bash "$M5/provision.sh" flatten
step layout bash "$M5/provision.sh" layout
step stage-base bash "$M5/scenarios.sh" stage base
# the preparation printed every check it has to
bash "$HERE/expect.sh" base "$NEO_M5_RESULTS/logs/base-prep.log"
bash "$M5/scenarios.sh" status || true
du -sh "$NEO_QEMU_CACHE"/disks/* | sort -h | tail -n 12
