#!/usr/bin/env bash
# shellcheck disable=SC2034
# The scenarios of the system move in QEMU (plan T25 to T27; the items are in ../MUST-PROVE.md). Each command is one step or one whole item; every one prints its
# transcript and writes it to $LOGS/<command>-<time>.log. Nothing here touches the Mac's disks or any real machine: the guests get qcow2 files.
#
# Preparation
#   scenarios.sh secrets                 the test password files under $QC/ssh (0600)
#   scenarios.sh fresh                   new overlays (old disk, NAS, an empty NVMe disk), both VMs up, the runbook's G0 (release folder) and tools
#   scenarios.sh checkpoint TAG          stops both VMs and clones the disks (disks.sh save); scenarios.sh restore TAG brings them back and boots
#   scenarios.sh status                  what is running
# The two happy paths and what follows
#   scenarios.sh p1                      plain move, runbook literally: devices, check, prepare, copy, cutover, reboot, trial, finish
#   scenarios.sh e1                      encrypted move: the same, then the unlock environment, unlock by the page, finish
# (more commands are added with the items they prove)
#
# Waiting is done by scripts (run.sh wait-ssh, wait-log), never by chained sleeps. Passwords travel in files (0600) and answer files inside the guest.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
qc_mkdirs
GUEST="$HERE/guest"
# the runbook's folder of the release on the host (G0)
REL_VERSION_FILE=/home/user/neo/VERSION

# ---- logging: the recovery key is replaced in every transcript (it is a throw-away value of a throw-away disk, but a key is never printed twice) ----
redact() { sed -E 's/[A-Z2-7]{7}(-[A-Z2-7]{7}){7}/<recovery-key>/g'; }
stamp() { date +%Y%m%d-%H%M%S; }
LOG=""
start_log() { LOG="$LOGS/$1-$(stamp).log"; : >"$LOG"; printf '%s\n' "$LOG"; }
out() { redact | tee -a "$LOG"; }

# ---- secrets: test values only ----
cmd_secrets() {
	mkdir -p "$QC/ssh"
	umask 077
	printf '%s\n' "$M5_PW" >"$M5_PW_FILE"
	printf '{"password":"%s"}' "$M5_PW" >"$QC/ssh/m5-unlock-body.json"
	printf '{"password":"%s"}' "$M5_WRONG" >"$QC/ssh/m5-wrong-body.json"
	printf '%s\n' "$M5_WRONG" >"$QC/ssh/m5-wrong-password"
	m5_say "secret files written under $QC/ssh (0600)"
}

# ---- machines ----
cmd_status() { printf 'neo-host %s, nas %s\n' "$(run status neo-host)" "$(run status nas)"; }

# the version folder of the release the host runs (the runbook's ~/.neo/deploy/neo-<version>/neo)
rel_dir() { g 'ls -d /home/user/.neo/deploy/neo-*/neo | head -n 1'; }
move_path() { printf '%s/install/tools/system-move/move.sh' "$(rel_dir)"; }

cmd_fresh() {
	stop_vms
	NEO_QEMU_NUC_BASE="$BASE_NUC" bash "$SQ/disks.sh" fresh neo-host
	rm -f "$DISKS/nas.qcow2"
	qemu-img create -q -f qcow2 -b "$BASE_NAS" -F qcow2 "$DISKS/nas.qcow2"
	bash "$SQ/disks.sh" fresh nvme
	boot_nas
	boot_old --fresh-vars
	wait_ssh 1500
	m5_say "the old host is up: $(g 'lsblk -dno NAME,SIZE,SERIAL,TRAN | tr "\n" ";"')"
}

cmd_checkpoint() {
	local tag="${1:?tag}"
	stop_vms
	bash "$SQ/disks.sh" save "$tag"
	cp -c "$QC/run/neo-host/vars.fd" "$DISKS/$tag-vars.fd" 2>/dev/null || cp "$QC/run/neo-host/vars.fd" "$DISKS/$tag-vars.fd"
	m5_say "checkpoint $tag saved"
}

cmd_restore() {
	local tag="${1:?tag}"
	stop_vms
	bash "$SQ/disks.sh" load "$tag"
	mkdir -p "$QC/run/neo-host"
	cp -c "$DISKS/$tag-vars.fd" "$QC/run/neo-host/vars.fd" 2>/dev/null || cp "$DISKS/$tag-vars.fd" "$QC/run/neo-host/vars.fd"
	boot_nas
	boot_old
	wait_ssh 1500
	m5_say "checkpoint $tag restored, the old host is up"
}

cmd="${1:-}"
shift || true
case "$cmd" in
secrets) cmd_secrets ;;
fresh) cmd_fresh ;;
checkpoint) cmd_checkpoint "$@" ;;
restore) cmd_restore "$@" ;;
status) cmd_status ;;
*) sed -n 2,20p "$0"; exit 2 ;;
esac
