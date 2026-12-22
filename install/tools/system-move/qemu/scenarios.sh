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


# ---- running the move tool in the guest, as the runbook says ----
# mvx ANSWER... -- MOVE-ARGS...: runs `sudo bash $MOVE ARGS` with the typed answers as its standard input. An answer "@pw" is the disk password line (from the
# 0600 file under $QC/ssh); the file with the answers is made on the Mac with shell builtins only (no argv), copied into the guest (0600) and shredded there.
mvx() {
	local ans=() a f="$QC/run/m5-answers.$$" mv rc=0
	while [ "$#" -gt 0 ] && [ "$1" != -- ]; do ans+=("$1"); shift; done
	[ "${1:-}" = -- ] && shift
	( umask 077; : >"$f" )
	for a in "${ans[@]+"${ans[@]}"}"; do
		if [ "$a" = @pw ]; then cat "$M5_PW_FILE" >>"$f"; else printf '%s\n' "$a" >>"$f"; fi
	done
	gput "$f" /home/user/m5-answers.txt >/dev/null
	rm -f "$f"
	mv="$(move_path)"
	g "chmod 600 /home/user/m5-answers.txt; sudo bash $mv $* </home/user/m5-answers.txt; rc=\$?; shred -u /home/user/m5-answers.txt; exit \$rc" 2>&1 | out || rc=${PIPESTATUS[0]}
	return "$rc"
}
# the same without answers (stdin is closed): status, devices, check, copy of a plain move
mvq() {
	local mv
	mv="$(move_path)"
	g "sudo bash $mv $* </dev/null" 2>&1 | out
	return "${PIPESTATUS[0]}"
}
boot_id() { g cat /proc/sys/kernel/random/boot_id 2>/dev/null || true; }
# reboot_wait: reboots the running guest and waits until ssh answers from a NEW boot (the boot id changed)
reboot_wait() {
	local before now t=0
	before="$(boot_id)"
	g 'sudo systemctl reboot --no-block' || true
	until now="$(boot_id)" && [ -n "$now" ] && [ "$now" != "$before" ]; do
		[ "$t" -lt "${1:-1800}" ] || { m5_say "no new boot after $t s"; return 1; }
		sleep 10
		t=$((t + 10))
	done
	m5_say "booted again after $t s"
}
# wait until a command in the guest prints something (ssh answers): wait_page [S] for the lock page
wait_page() {
	local t=0 s
	until s="$(bash "$GUEST/unlock-page.sh" status 2>/dev/null)" && printf '%s' "$s" | grep -q locked; do
		[ "$t" -lt "${1:-900}" ] || { m5_say "the lock page did not answer after $t s"; return 1; }
		sleep 5
		t=$((t + 5))
	done
	m5_say "the lock page answers after $t s"
	printf '%s\n' "$t" >"$QC/run/m5-page-seconds"
}
# the checks of the guest (CHECK lines) into the log; returns 1 when any line says FAIL
gcheck() { # script args...
	local rc=0 tmp
	tmp="$(mktemp)"
	gs "$@" >"$tmp" 2>&1 || true
	out <"$tmp" >/dev/null
	grep -E '^CHECK ' "$tmp" | redact
	grep -q '^CHECK FAIL' "$tmp" && rc=1
	rm -f "$tmp"
	return "$rc"
}
# a typed word that names a disk of the harness
serial_new=NEOMOVE000002

# ---- the happy paths ----
# flow_prepare_copy MODE: G1 to G2 of the runbook
flow_prepare_copy() {
	local mode="$1" flag
	flag="--$mode"
	m5_say "G1: devices and the plain check"
	mvq devices || true
	mvq check --from /dev/sda --to /dev/nvme0n1 --plain --self-test || return 1
	if [ "$mode" = encrypted ]; then
		m5_say "2.1: the unlock inputs (the harness has no gateway: the lock page certificate is the harness's self-signed pair, fake-cert.sh)"
		gs "$SQ/guest/fake-cert.sh" neo.example.com 2>&1 | out
		g 'sudo neo-preboot prepare --tailscale off' 2>&1 | out || return 1
		m5_say "2.2: the encrypted check"
		mvq check --from /dev/sda --to /dev/nvme0n1 --encrypted --self-test || return 1
		m5_say "2.3: prepare (encrypted)"
		mvx "$serial_new" "encrypt the new disk" @pw @pw -- prepare --from /dev/sda --to /dev/nvme0n1 --encrypted || return 1
		m5_say "2.4: copy"
		mvx @pw -- copy || return 1
	else
		m5_say "2.3: prepare (plain)"
		mvx "$serial_new" -- prepare --from /dev/sda --to /dev/nvme0n1 --plain || return 1
		m5_say "2.4: copy"
		mvq copy || return 1
	fi
	mvq status
}
# flow_cutover MODE: G3 3.1
flow_cutover() {
	local mode="$1"
	if [ "$mode" = encrypted ]; then
		mvx @pw "stop neod and move" -- cutover
	else
		mvx "stop neod and move" -- cutover
	fi
}
# the old disk's content is frozen at this moment: the VM stops, the file is cloned (an APFS copy), the VM starts again (boot_old)
old_baseline() { # tag
	stop_vms
	cp -c "$DISKS/nuc.qcow2" "$DISKS/$1-old-baseline.qcow2" 2>/dev/null || cp "$DISKS/nuc.qcow2" "$DISKS/$1-old-baseline.qcow2"
	m5_say "old disk frozen as $1-old-baseline.qcow2"
}
# the old disk is unchanged since the baseline: qemu-img compare of the two images (the old VM has been stopped before)
old_unchanged() { # tag
	if qemu-img compare -f qcow2 -F qcow2 "$DISKS/$1-old-baseline.qcow2" "$DISKS/nuc.qcow2" >/dev/null 2>&1; then
		echo "CHECK PASS $2 the old disk (sda) is bit-for-bit what it was after the cut-over (qemu-img compare of the images)" | out
	else
		echo "CHECK FAIL $2 the old disk (sda) differs from what it was after the cut-over" | out
		return 1
	fi
}

cmd_p1() {
	start_log p1 >/dev/null
	m5_say "P1: the plain move, the runbook's commands, log $LOG" | out
	flow_prepare_copy plain || { echo "CHECK FAIL P1 prepare or copy did not complete" | out; return 1; }
	flow_cutover plain || { echo "CHECK FAIL P1 cutover did not complete" | out; return 1; }
	old_baseline p1
	boot_both
	wait_ssh 1800
	m5_say "booted from: $(g 'findmnt -no SOURCE /')" | out
	gcheck "$GUEST/checks-after.sh" P1 plain trial "$(rel_dir)/install" || true
	mvq status || true
	mvx "finish the move" -- finish || { echo "CHECK FAIL P1 finish did not complete" | out; return 1; }
	gcheck "$GUEST/checks-after.sh" P1 plain finished "$(rel_dir)/install" || true
	stop_vms
	old_unchanged p1 P1 || true
	m5_say "P1 done: see $LOG" | out
}

cmd_e1() {
	start_log e1 >/dev/null
	m5_say "E1: the encrypted move, the runbook's commands, log $LOG" | out
	flow_prepare_copy encrypted || { echo "CHECK FAIL E1 prepare or copy did not complete" | out; return 1; }
	flow_cutover encrypted || { echo "CHECK FAIL E1 cutover did not complete" | out; return 1; }
	old_baseline e1
	local t0
	boot_both
	t0="$(date +%s)"
	wait_page 1800 || { echo "CHECK FAIL E1 the new disk's first boot never showed the lock page" | out; return 1; }
	echo "CHECK INFO E1 the first boot of the new disk shows the lock page after $(($(date +%s) - t0)) s (emulated: TCG)" | out
	bash "$GUEST/unlock-page.sh" get / 2>&1 | head -n 25 | out
	echo "--- one wrong password" | out
	bash "$GUEST/unlock-page.sh" wrong 2>&1 | out
	echo "--- the right password" | out
	bash "$GUEST/unlock-page.sh" unlock 2>&1 | out
	wait_ssh 1800
	gcheck "$GUEST/checks-after.sh" E1 encrypted trial "$(rel_dir)/install" || true
	mvq status || true
	mvx "finish the move" -- finish || { echo "CHECK FAIL E1 finish did not complete" | out; return 1; }
	gcheck "$GUEST/checks-after.sh" E1 encrypted finished "$(rel_dir)/install" || true
	stop_vms
	old_unchanged e1 E1 || true
	m5_say "E1 done: see $LOG" | out
}

cmd="${1:-}"
shift || true
case "$cmd" in
secrets) cmd_secrets ;;
fresh) cmd_fresh ;;
checkpoint) cmd_checkpoint "$@" ;;
restore) cmd_restore "$@" ;;
status) cmd_status ;;
p1) cmd_p1 ;;
e1) cmd_e1 ;;
*) sed -n 2,20p "$0"; exit 2 ;;
esac
