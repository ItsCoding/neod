#!/usr/bin/env bash
# Runs scenarios of the two-disk proof one after the other in one CI job (the workflow .github/workflows/preboot-proof.yml), each from the checkpoint "base"
# of the cached base image, and writes a summary of the CHECK lines. A scenario that fails does not stop the next one.
#
#   ci-run.sh SCENARIO...        e.g. ci-run.sh p1   or   ci-run.sh e1 e2 e3
#
# Environment: NEO_QEMU_CACHE (the harness cache with the restored base), NEO_M5_RESULTS (logs go to $NEO_M5_RESULTS/logs), GITHUB_STEP_SUMMARY (optional).
# Exit code: 0 when every scenario ended, none printed "CHECK FAIL" and each printed every check that ci/expected.txt lists for it; 1 otherwise. A FAIL is a
# finding, not a defect of the runner.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
M5="$(cd "$HERE/.." && pwd)"
: "${NEO_M5_RESULTS:?}"
mkdir -p "$NEO_M5_RESULTS/logs"
SUM="$NEO_M5_RESULTS/summary.md"
# shellcheck source=../../../state-lock/qemu/lib.sh
# shellcheck source-path=SCRIPTDIR/../../../state-lock/qemu
. "$M5/../../state-lock/qemu/lib.sh"
{
	echo "## Preboot proof: $*"
	echo
	echo "Accelerator: **$(qc_accel_name)** (KVM numbers are from a hosted x64 runner; TCG numbers from an emulated run). Runner CPUs: $(nproc), memory: $(free -g | awk '/^Mem:/ { print $2 }') GiB."
	echo
} >"$SUM"
rc=0
# the move tool and the checks of THIS commit into the guest of the cached base (the base is cached by what it is built from, not by them)
echo "::group::sync-tool"
if ! bash "$M5/scenarios.sh" sync-tool >"$NEO_M5_RESULTS/logs/sync-tool.out" 2>&1; then
	tail -n 30 "$NEO_M5_RESULTS/logs/sync-tool.out"
	echo "::endgroup::"
	echo "the move tool could not be put into the guest" >>"$SUM"
	[ -z "${GITHUB_STEP_SUMMARY:-}" ] || cat "$SUM" >>"$GITHUB_STEP_SUMMARY"
	exit 1
fi
tail -n 5 "$NEO_M5_RESULTS/logs/sync-tool.out"
echo "::endgroup::"
if ! bash "$HERE/expect.sh" sync-tool "$NEO_M5_RESULTS/logs/sync-tool.out"; then
	echo "the step that puts the move tool into the guest did not show that it did" >>"$SUM"
	rc=1
fi
for s in "$@"; do
	echo "::group::scenario $s"
	t0="$(date +%s)"
	# a scenario that hangs (a dead guest accepts the connection of the forward and never answers) must not use up the job and its artifacts
	timeout --kill-after=60 "${M5_SCENARIO_TIMEOUT:-6600}" bash "$M5/scenarios.sh" "$s" >"$NEO_M5_RESULTS/logs/$s.out" 2>&1
	code=$?
	[ "$code" != 124 ] || echo "CHECK FAIL $s did not end in ${M5_SCENARIO_TIMEOUT:-6600} s: stopped (the guests are killed below)" >>"$NEO_M5_RESULTS/logs/$s.out"
	t1="$(date +%s)"
	# a scenario that printed less than it has to is a failed one, whatever its exit code says
	if ! missing="$(bash "$HERE/expect.sh" "$s" "$NEO_M5_RESULTS/logs/$s.out")"; then
		printf '%s\n' "${missing:-CHECK FAIL $s the list of expected checks could not be applied}" >>"$NEO_M5_RESULTS/logs/$s.out"
	fi
	tail -n 40 "$NEO_M5_RESULTS/logs/$s.out"
	echo "::endgroup::"
	fails="$(grep -c '^CHECK FAIL' "$NEO_M5_RESULTS/logs/$s.out" || true)"
	passes="$(grep -c '^CHECK PASS' "$NEO_M5_RESULTS/logs/$s.out" || true)"
	{
		echo "### $s: exit $code, $passes pass, $fails fail, $((t1 - t0)) s ($(qc_accel_name))"
		echo
		echo '```'
		grep -E '^CHECK (FAIL|INFO)' "$NEO_M5_RESULTS/logs/$s.out" | cut -c1-300 | head -n 60
		echo '```'
		echo
	} >>"$SUM"
	if [ "$code" != 0 ] || [ "$fails" != 0 ]; then rc=1; fi
	# the machines of a scenario that died are not left running into the next one
	bash "$M5/scenarios.sh" status >>"$NEO_M5_RESULTS/logs/status-after-$s.txt" 2>&1 || true
	# the checkpoints (about 16 GiB each) stay for the next scenario of the job (E2 starts from the ones of E1); when the disk runs low they go, and a scenario
	# that needs one makes it again (need_enc, stage)
	df -h / | tail -n 1 | sed "s/^/disk after $s: /" >>"$NEO_M5_RESULTS/logs/status-after-$s.txt"
	free_gb="$(df --output=avail -BG / | tail -n 1 | tr -dc '0-9')"
	if [ "${free_gb:-0}" -lt "${M5_MIN_FREE_GB:-40}" ]; then
		echo "only ${free_gb:-0} GiB free: the checkpoints go" >>"$NEO_M5_RESULTS/logs/status-after-$s.txt"
		find "$NEO_QEMU_CACHE/disks" -maxdepth 1 -type f \( -name '*-nuc.qcow2' -o -name '*-nas.qcow2' -o -name '*-usb.qcow2' -o -name '*-nvme.qcow2' -o -name '*-vars.fd' -o -name '*-old-baseline.qcow2' \) ! -name 'base-*' ! -name 'provisioned-*' -delete 2>/dev/null || true
	fi
done
# the serial logs of the last run of each machine (console output: boot messages, the unlock environment); the disks and the ssh folder stay out
mkdir -p "$NEO_M5_RESULTS/serial"
for n in neo-host nas; do
	[ -f "$QC/run/$n/serial.log" ] && cp "$QC/run/$n/serial.log" "$NEO_M5_RESULTS/serial/$n.log"
done
[ -z "${GITHUB_STEP_SUMMARY:-}" ] || cat "$SUM" >>"$GITHUB_STEP_SUMMARY"
exit "$rc"
