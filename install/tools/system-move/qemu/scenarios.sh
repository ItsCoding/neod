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
#   scenarios.sh sync-tool               the move tool of this checkout into the guest of the base (CI), then the checkpoint base again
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
redact() { # line-buffered sed: -u is GNU's, -l is BSD's
	local rx='s/[A-Z2-7]{7}(-[A-Z2-7]{7}){7}/<recovery-key>/g'
	if sed --version >/dev/null 2>&1; then sed -u -E "$rx"; else sed -l -E "$rx"; fi
}
stamp() { date +%Y%m%d-%H%M%S; }
LOG=""
start_log() { LOG="$LOGS/$1-$(stamp).log"; : >"$LOG"; printf '%s\n' "$LOG"; }
# A program that ends without a newline (head -c, a curl body) is ended with one: the next CHECK line would be glued behind it, and a line that does not start
# with CHECK is no check.
out() {
	redact | tee -a "$LOG"
	[ -z "$(tail -c 1 "$LOG")" ] || echo | tee -a "$LOG"
}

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

# cmd_sync_tool: the move tool and the state-lock tools of THIS checkout (install/tools/system-move/*.sh, install/tools/state-lock/*.sh) over the copy of the
# release that the base's guest carries (~/.neo/deploy/neo-*/neo/install/tools), then the checkpoint base again. A base is built from a release tarball and is
# cached by what it is built from; the move tool is not part of that key, so a fix of it reaches the guest this way. The files are those of the commit that runs.
cmd_sync_tool() {
	start_log sync-tool >/dev/null
	cmd_restore base >/dev/null
	local dest tgz="$QC/run/m5-tool.tgz" want got
	dest="$(rel_dir)"
	(cd "$REPO_DIR" && COPYFILE_DISABLE=1 tar -czf "$tgz" install/tools/system-move/*.sh install/tools/state-lock/*.sh)
	gput "$tgz" /home/user/m5-tool.tgz
	g "tar -xzf /home/user/m5-tool.tgz -C $dest && rm -f /home/user/m5-tool.tgz"
	want="$(cd "$REPO_DIR" && LC_ALL=C cat install/tools/system-move/*.sh install/tools/state-lock/*.sh | cksum)"
	got="$(g "cd $dest && LC_ALL=C cat install/tools/system-move/*.sh install/tools/state-lock/*.sh | cksum")"
	if [ "$want" = "$got" ]; then c_pass TOOL "the guest has the move tool of this commit ($(printf '%s' "$want" | cut -d' ' -f1))"; else c_fail TOOL "the guest's move tool differs from the checkout (want $want, got $got)"; return 1; fi
	# the host of the proof boots like a Debian installer's (a base built before this script existed gets it here; for a new base it is a second time)
	gcheck "$GUEST/grub-uuid.sh" || { c_fail TOOL "the host could not be made to boot by UUID"; return 1; }
	cmd_checkpoint base >/dev/null
}

cmd_checkpoint() {
	local tag="${1:?tag}"
	stop_vms
	bash "$SQ/disks.sh" save "$tag"
	cp -c "$QC/run/neo-host/vars.fd" "$DISKS/$tag-vars.fd" 2>/dev/null || cp "$QC/run/neo-host/vars.fd" "$DISKS/$tag-vars.fd"
	m5_say "checkpoint $tag saved"
}

# cmd_restore TAG [page]: the state of a checkpoint, both VMs up. Waits for ssh, or (page) for the lock page of an encrypted host that boots locked.
# load_checkpoint TAG: the disks and the UEFI variables of a checkpoint become the current ones; nothing is booted
load_checkpoint() {
	local tag="${1:?tag}"
	stop_vms
	bash "$SQ/disks.sh" load "$tag"
	mkdir -p "$QC/run/neo-host"
	cp -c "$DISKS/$tag-vars.fd" "$QC/run/neo-host/vars.fd" 2>/dev/null || cp "$DISKS/$tag-vars.fd" "$QC/run/neo-host/vars.fd"
}
cmd_restore() {
	local tag="${1:?tag}"
	stop_vms
	bash "$SQ/disks.sh" load "$tag"
	mkdir -p "$QC/run/neo-host"
	cp -c "$DISKS/$tag-vars.fd" "$QC/run/neo-host/vars.fd" 2>/dev/null || cp "$DISKS/$tag-vars.fd" "$QC/run/neo-host/vars.fd"
	boot_nas
	boot_old
	if [ "${2:-ssh}" = page ]; then wait_page 1800; else wait_ssh 1800; fi
	m5_say "checkpoint $tag restored: $(if [ "${2:-ssh}" = page ]; then echo 'the lock page answers'; else echo "booted from $(g 'findmnt -no SOURCE /'); firmware: $(g 'sudo efibootmgr 2>&1 | head -n 8 | tr "\n" "|"')"; fi)"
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
# locked_probe: runs guest/locked-probe.sh INSIDE the unlock environment through the forced menu's `shell` word (ssh -p 2222, no pty: the commands come on stdin)
locked_probe() {
	ssh -T -p 2224 -i "$SSH_KEY" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o BatchMode=yes -o ConnectTimeout=30 \
		"${M5_UNLOCK_LOGIN:-root}@127.0.0.1" shell <"$GUEST/locked-probe.sh" 2>&1
}
# the checks of the guest (CHECK lines) into the log; returns 1 when any line says FAIL, and when there is no verdict to read
gcheck() { # script args...
	local rc=0 st=0 tmp
	tmp="$(mktemp)"
	gs "$@" >"$tmp" 2>&1 || st=$?
	out <"$tmp" >/dev/null
	grep -E '^CHECK ' "$tmp" | redact || true
	if grep -q '^CHECK FAIL' "$tmp"; then rc=1; fi
	# a script that died or an ssh that dropped: what it did not say is not a pass
	if [ "$st" != 0 ]; then
		c_fail harness "$(basename "$1") ${2:-} ended with status $st: its checks are not complete"
		rc=1
	elif ! grep -q '^CHECK ' "$tmp"; then
		c_fail harness "$(basename "$1") ${2:-} printed no CHECK line"
		rc=1
	fi
	rm -f "$tmp"
	return "$rc"
}
# console_check ITEM: the unlock at the serial console left no password on it. The log of this boot holds the prompt (it is the right log) and not the password.
console_check() {
	local f
	f="$(serial_log)"
	if [ ! -s "$f" ] || ! grep -a -F 'Password or recovery key: ' "$f" >/dev/null; then
		c_fail "$1" "the console log of this boot does not hold the unlock prompt: nothing is proven about the password on the console"
	elif grep -a -F -f "$M5_PW_FILE" "$f" >/dev/null; then
		c_fail "$1" "the console showed the disk password"
	else
		c_pass "$1" "the console log holds the unlock prompt and not the password"
	fi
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
		[ "${PIPESTATUS[0]}" = 0 ] || { echo "CHECK FAIL prep the stand-in certificate could not be written" | out; return 1; }
		if [ "${M5_TS:-0}" = 1 ]; then
			g 'sudo neo-preboot prepare --tailscale host --ts-authkey-file /home/user/m5-ts-unlock.key' 2>&1 | out || return 1
		else
			g 'sudo neo-preboot prepare --tailscale off' 2>&1 | out || return 1
		fi
		m5_say "apt on the old host: $(g 'apt-cache policy dropbear-initramfs 2>&1 | head -n 3 | tr "\n" "|"; ls /var/lib/apt/lists | wc -l; ls /etc/apt/sources.list.d 2>&1 | tr "\n" " "')"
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
	gs "$GUEST/wait-vm-idle.sh" 2>&1 | out
	if [ "$mode" = encrypted ]; then
		mvx @pw "stop neod and move" -- cutover
	else
		mvx "stop neod and move" -- cutover
	fi
}
# finish: neod comes up first (finish runs verify.sh and refuses while /healthz does not answer)
flow_finish() {
	gs "$GUEST/wait-neod.sh" 2>&1 | out
	mvx "finish the move" -- finish "$@"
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
	cmd_restore base >/dev/null
	flow_prepare_copy plain || { echo "CHECK FAIL P1 prepare or copy did not complete" | out; return 1; }
	cmd_checkpoint plain-copied >/dev/null
	cmd_restore plain-copied >/dev/null
	local cut_t0 cut_t1
	cut_t0="$(date +%s)"
	flow_cutover plain || { echo "CHECK FAIL P1 cutover did not complete" | out; return 1; }
	cut_t1="$(date +%s)"
	local estimate
	estimate="$(grep -h 'estimated downtime' "$LOG" | tail -n 1 | sed 's/^ *//' || true)"
	if [ -n "$estimate" ]; then
		c_pass P14 "the cut-over took $((cut_t1 - cut_t0)) s of wall time ($(qc_accel_name)); the estimate printed by copy: $estimate"
	else
		c_fail P14 "copy printed no downtime estimate to compare the $((cut_t1 - cut_t0)) s of the cut-over with"
	fi
	old_baseline p1
	cmd_checkpoint plain-cut >/dev/null
	boot_nas
	boot_both
	wait_ssh 1800
	m5_say "booted from: $(g 'findmnt -no SOURCE /')" | out
	gcheck "$GUEST/checks-after.sh" P1 plain trial "$(rel_dir)/install" || true
	mvq status || true
	flow_finish || { echo "CHECK FAIL P1 finish did not complete" | out; return 1; }
	gcheck "$GUEST/checks-after.sh" P1 plain finished "$(rel_dir)/install" || true
	stop_vms
	old_unchanged p1 P1 || true
	cmd_checkpoint plain-finished >/dev/null
	m5_say "P1 done: see $LOG" | out
}

cmd_e1() {
	start_log e1 >/dev/null
	m5_say "E1: the encrypted move, the runbook's commands, log $LOG" | out
	cmd_restore base >/dev/null
	flow_prepare_copy encrypted || { echo "CHECK FAIL E1 prepare or copy did not complete" | out; return 1; }
	# no checkpoint and no reboot here: the recovery key waits in /run/neo-move until the cut-over (G10 is the run with a reboot in between: stage enc-copied)
	flow_cutover encrypted || { echo "CHECK FAIL E1 cutover did not complete" | out; return 1; }
	old_baseline e1
	cmd_checkpoint enc-cut >/dev/null
	local t0 page
	boot_nas
	boot_both
	t0="$(date +%s)"
	wait_page 1800 || { echo "CHECK FAIL E1 the new disk's first boot never showed the lock page" | out; return 1; }
	echo "CHECK INFO E1 the first boot of the new disk shows the lock page after $(($(date +%s) - t0)) s ($(qc_accel_name))" | out
	m5_shot_page e1-lock-page
	m5_shot_vga e1-console-locked
	bash "$GUEST/unlock-page.sh" get / 2>&1 | head -n 25 | out
	echo "--- inside the unlock environment (ssh -p 2222 root@HOST shell < locked-probe.sh)" | out
	locked_probe | out
	echo "--- one wrong password" | out
	bash "$GUEST/unlock-page.sh" wrong 2>&1 | out
	echo "--- the right password" | out
	local u0 ans
	u0="$(date +%s)"
	ans="$(bash "$GUEST/unlock-page.sh" unlock 2>&1)"
	printf '%s\n' "$ans" | out
	printf '%s' "$ans" | grep -q '"result":"opened"' && printf '%s' "$ans" | grep -q 'HTTP 200' && c_pass G7 "curl sees the answer {\"result\":\"opened\"} with HTTP 200 after the unlock (the page child lives until the answer is written)" || c_fail G7 "the unlock answer was not opened/200: $ans"
	wait_ssh 1800
	page="$(cat "$QC/run/m5-page-seconds" 2>/dev/null || true)"
	if [ -n "$page" ]; then
		c_pass E15 "measured: from the unlock call to ssh of the real system $(($(date +%s) - u0)) s ($(qc_accel_name)); from the first boot of the new disk to the lock page $page s"
	else
		c_fail E15 "the time to the lock page was not measured"
	fi
	gcheck "$GUEST/checks-after.sh" E1 encrypted trial "$(rel_dir)/install" || true
	mvq status || true
	flow_finish || { echo "CHECK FAIL E1 finish did not complete" | out; return 1; }
	gcheck "$GUEST/checks-after.sh" E1 encrypted finished "$(rel_dir)/install" || true
	stop_vms
	old_unchanged e1 E1 || true
	cmd_checkpoint enc-finished >/dev/null
	m5_say "E1 done: see $LOG" | out
}


# ---- power cuts: SIGKILL of the QEMU process while the move tool runs ----
# run_cut REGEX DELAY CMD...: starts CMD (a function of this file, its output goes to $LOG) in the background, waits until REGEX shows in the log
# after its start, waits DELAY more seconds, cuts the power (SIGKILL of QEMU) and waits for CMD to end. Prints CHECK PASS CUT only when the cut hit what
# REGEX names: CMD did not end well by itself and no later "step" line showed. Else returns 1.
# A SIGKILL of the QEMU process loses nothing that the guest already handed to the host: it is not a cache-dropping power loss (MUST-PROVE says so).
run_cut() {
	local re="$1" delay="$2" mark pid t=0 seen=0 rc=0 gone=0 later
	shift 2
	mark="$(wc -l <"$LOG")"
	"$@" &
	pid=$!
	while :; do
		if tail -n +"$((mark + 1))" "$LOG" | grep -Eq -- "$re"; then seen=1; break; fi
		kill -0 "$pid" 2>/dev/null || break
		[ "$t" -lt "${M5_CUT_WAIT:-5400}" ] || break
		sleep 2
		t=$((t + 2))
	done
	if [ "$seen" = 1 ]; then
		sleep "$delay"
		# a command that ended during the delay, however it ended, leaves nothing to cut
		kill -0 "$pid" 2>/dev/null || gone=1
		power_cut
		m5_say "POWER CUT $delay s after '$re' showed" | out
	fi
	wait "$pid" 2>/dev/null || rc=$?
	[ "$seen" = 1 ] || return 1
	if [ "$rc" = 0 ] || [ "$gone" = 1 ]; then
		c_fail CUT "'$re' (+$delay s): the command had ended by itself before the power went, so nothing was cut"
		return 1
	fi
	# anywhere in a line: a step line can come behind a prompt that waits without a newline
	later="$(tail -n +"$((mark + 1))" "$LOG" | awk -v re="$re" '$0 ~ re { seen = 1; next } seen && /==> step [0-9]+:/')"
	if [ -n "$later" ]; then
		c_fail CUT "'$re' (+$delay s): the power went after that step, a later one had begun: ${later%%$'\n'*}"
		return 1
	fi
	c_pass CUT "the power went while '$re' ran (+$delay s)"
}
# after a cut: the old host boots again, and what it should look like (checks-old.sh: normal or held)
boot_after_cut() { # normal|held ITEM
	boot_nas
	boot_old
	wait_ssh 1800
	gcheck "$GUEST/checks-old.sh" "$2" "$1" || true
}


# ---- checkpoints: the states the scenarios branch from (each is made once; restore brings it back in seconds) ----
#   base          the provisioned old host, an empty NVMe disk, nothing started
#   plain-copied  after prepare and copy of a plain move
#   plain-cut     after the plain cut-over (old root held back, BootNext = new disk), powered off
#   enc-copied    after the encrypted prepare and copy
#   enc-cut       after the encrypted cut-over, powered off
cmd_stage() {
	local name="${1:?stage}"
	start_log "stage-$name" >/dev/null
	case "$name" in
	base)
		cmd_secrets
		cmd_fresh
		gs "$GUEST/nuc-fidelity.sh" 2>&1 | out
		cmd_checkpoint base
		;;
	plain-prepared)
		cmd_restore base
		m5_say "G1 and prepare (plain)"
		mvq check --from /dev/sda --to /dev/nvme0n1 --plain --self-test
		mvx "$serial_new" -- prepare --from /dev/sda --to /dev/nvme0n1 --plain
		cmd_checkpoint plain-prepared
		;;
	plain-copied)
		cmd_restore base
		flow_prepare_copy plain || return 1
		cmd_checkpoint plain-copied
		;;
	plain-cut)
		stage_if_missing plain-copied
		cmd_restore plain-copied
		flow_cutover plain || return 1
		cmd_checkpoint plain-cut
		;;
	enc-copied)
		cmd_restore base
		flow_prepare_copy encrypted || return 1
		cmd_checkpoint enc-copied
		;;
	enc-cut)
		stage_if_missing enc-copied
		cmd_restore enc-copied
		flow_cutover encrypted || return 1
		cmd_checkpoint enc-cut
		;;
	*) die "no such stage: $name" ;;
	esac
}

# the items live in their own files (each defines cmd_<name> functions)
for f in plain.sh encrypted.sh gates.sh ts.sh doubts.sh; do
	# shellcheck source=/dev/null
	[ ! -f "$HERE/$f" ] || . "$HERE/$f"
done

cmd="${1:-}"
shift || true
fn="cmd_${cmd//-/_}"
if [ -n "$cmd" ] && declare -F "$fn" >/dev/null; then
	"$fn" "$@"
else
	sed -n 2,24p "$0"
	exit 2
fi
