#!/usr/bin/env bash
# shellcheck disable=SC2034
# The plain-mode items P2 to P14 (plan T26). Sourced by scenarios.sh; every cmd_<item> function is one scenario command. P1 is in scenarios.sh.
# A power cut here is the SIGKILL of the QEMU process (run_cut): see MUST-PROVE.md for what that does not prove.

prepare_plain() { mvx "$serial_new" -- prepare --from /dev/sda --to /dev/nvme0n1 --plain; }
redo_plain() { mvx "$serial_new" "erase the earlier move copy" -- prepare --from /dev/sda --to /dev/nvme0n1 --plain --redo; }

log_mark() { wc -l <"$LOG" | tr -d ' '; }
log_since() { tail -n +"$(($1 + 1))" "$LOG"; }
# refused_only_for WANTED ALLOWED MARK: since MARK a "problem:" line matches WANTED and every "problem:" line matches ALLOWED. A refusal for another reason
# proves nothing about the one that was meant.
refused_only_for() {
	local problems others
	problems="$(log_since "$3" | grep '^problem:' || true)"
	grep -e "$1" <<<"$problems" >/dev/null || return 1
	others="$(grep -v -e "$2" <<<"$problems" || true)"
	[ -z "$others" ]
}
c_pass() { printf 'CHECK PASS %s %s\n' "$1" "$2" | out; }
c_fail() { printf 'CHECK FAIL %s %s\n' "$1" "$2" | out; }
c_info() { printf 'CHECK INFO %s %s\n' "$1" "$2" | out; }
# c_expect ITEM TEXT REGEX MARK: the log since MARK matches REGEX
c_expect() {
	if log_since "$4" | grep -Eq -- "$3"; then c_pass "$1" "$2"; else c_fail "$1" "$2 (no match for /$3/)"; fi
}

# the stages the plain scenarios start from
stage_if_missing() { # tag
	[ -f "$DISKS/$1-nuc.qcow2" ] || cmd_stage "$1"
}

# trial_is_up ITEM: what is cut or finished next is the trial boot of the new disk, not the old system
trial_is_up() {
	local src
	src="$(g 'findmnt -no SOURCE /' || true)"
	case "$src" in
	/dev/nvme0n1*) c_pass "$1" "the trial boot is up: the root is $src on the new disk" ;;
	*) c_fail "$1" "this is not the trial boot: the root is '$src'" ;;
	esac
}

# ---- P2: a power cut during prepare ----
cmd_p2() {
	start_log p2 >/dev/null
	local spec re delay mark rc program when word
	# a plain prepare runs all its steps in about a second: a call of the step waits (guest/hold.sh), so that the cut lands inside it
	for spec in "step 2: the new disk|8|sfdisk|after|--quiet" "step 3: the file systems|8|mkfs.ext4|before|-"; do
		IFS='|' read -r re delay program when word <<<"$spec"
		m5_say "P2: cut at '$re' (+$delay s)" | out
		cmd_restore base
		gcheck "$GUEST/hold.sh" P2 "$program" "$when" "$word" || true
		run_cut "$re" "$delay" prepare_plain || c_fail P2 "no cut inside '$re'"
		boot_after_cut normal P2
		gcheck "$GUEST/hold.sh" P2 "$program" off || true
		mark="$(log_mark)"
		rc=0
		prepare_plain || rc=$?
		if [ "$rc" -ne 0 ] && log_since "$mark" | grep -q -- '--redo'; then
			c_pass P2 "after a cut at '$re' prepare refuses and names --redo"
			mark="$(log_mark)"
			redo_plain && c_pass P2 "prepare --redo works after the cut at '$re'" || c_fail P2 "prepare --redo did not work after the cut at '$re'"
		elif [ "$rc" -eq 0 ]; then
			c_info P2 "a plain prepare after the cut at '$re' picked the run up (the runbook: a stop before the new partition table exists is picked up)"
		else
			c_fail P2 "prepare after the cut at '$re' failed without naming --redo: $(log_since "$mark" | tail -n 3 | tr '\n' '|')"
		fi
		mvq status | grep -q 'move.sh copy' && c_pass P2 "status says move.sh copy is next" || c_fail P2 "status does not say copy is next"
		cmd_checkpoint "p2-done" >/dev/null
	done
}

# ---- P3: a power cut during copy, pass 1 and pass 1b ----
cmd_p3() {
	start_log p3 >/dev/null
	stage_if_missing plain-prepared
	local spec re delay mark rc nth
	for spec in "step 3: pass 1, while|25|" "step 4: pass 1b|8|3"; do
		IFS='|' read -r re delay nth <<<"$spec"
		m5_say "P3: cut at '$re' (+$delay s)" | out
		cmd_restore plain-prepared
		# pass 1b takes a few seconds: its first rsync (the third of the copy) waits, so that the cut lands inside the pass
		[ -z "$nth" ] || gcheck "$GUEST/hold.sh" P3 rsync before - "$nth" || true
		run_cut "$re" "$delay" mvq copy || c_fail P3 "no cut inside '$re'"
		boot_after_cut normal P3
		[ -z "$nth" ] || gcheck "$GUEST/hold.sh" P3 rsync off || true
		mark="$(log_mark)"
		rc=0
		mvq copy || rc=$?
		[ "$rc" -eq 0 ] && c_pass P3 "copy again works after the cut at '$re'" || c_fail P3 "copy again failed after the cut at '$re': $(log_since "$mark" | tail -n 3 | tr '\n' '|')"
		mvq status | grep -q 'move.sh cutover' && c_pass P3 "status says cutover is next" || c_fail P3 "status does not say cutover is next"
	done
}

# ---- P4: a power cut during cutover, at each step ----
# In two halves, one job each: after every cut a whole cut-over runs (a quarter of an hour and more on a slow runner), and four of them with the setup did not
# fit the time limit of one scenario (run 51350824313: stopped at 6600 s in the second cut-over after the last cut, every phase before it had ended).
cmd_p4a() { p4_cuts p4a "step 2: stopping|3" "step 3: the final copy|20"; }
cmd_p4b() { p4_cuts p4b "step 4: verifying|20" "step 5: the boot chain|6"; }
p4_cuts() { # scenario "step|seconds after it shows"...
	start_log "$1" >/dev/null
	shift
	stage_if_missing plain-copied
	local spec re delay mark rc
	for spec in "$@"; do
		re="${spec%|*}"
		delay="${spec#*|}"
		m5_say "P4: cut at '$re' (+$delay s)" | out
		cmd_restore plain-copied
		run_cut "$re" "$delay" flow_cutover plain || c_fail P4 "cutover ended before '$re' showed"
		boot_after_cut normal P4
		mark="$(log_mark)"
		rc=0
		flow_cutover plain || rc=$?
		if [ "$rc" -eq 0 ]; then c_pass P4 "cutover again works after the cut at '$re'"; else c_fail P4 "cutover again failed after the cut at '$re': $(log_since "$mark" | tail -n 4 | tr '\n' '|')"; fi
		mvq status | grep -q 'boot-new\|reboot' && c_pass P4 "status after the second cut-over names the reboot" || c_info P4 "status text after the second cut-over: $(mvq status | tail -n 2 | tr '\n' '|')"
	done
}

# ---- P5: a power cut after the hold-back, before BootNext ----
cmd_p5() {
	start_log p5 >/dev/null
	stage_if_missing plain-copied
	local mark rc
	cmd_restore plain-copied
	# the call that sets BootNext waits (guest/efi-hold.sh): the cut lands after the hold-back and the entries, before BootNext
	gcheck "$GUEST/efi-hold.sh" P5 n || true
	run_cut "step 7: the firmware boot entries" 8 flow_cutover plain || c_fail P5 "cutover ended before step 7 showed"
	boot_after_cut held P5
	mark="$(log_mark)"
	mvq status || true
	c_expect P5 "status names move.sh boot-new" 'move.sh boot-new' "$mark"
	mark="$(log_mark)"
	mvq boot-new && c_pass P5 "boot-new sets the next boot to the new disk" || c_fail P5 "boot-new failed"
	reboot_wait 1800 || c_fail P5 "no reboot after boot-new"
	gcheck "$GUEST/checks-after.sh" P5 plain trial "$(rel_dir)/install" || true
}

# ---- P6: a power cut during the trial boot ----
cmd_p6() {
	start_log p6 >/dev/null
	stage_if_missing plain-cut
	local mark
	cmd_restore plain-cut
	trial_is_up P6
	m5_say "P6: power cut now" | out
	power_cut
	boot_after_cut held P6
	mark="$(log_mark)"
	mvq status || true
	c_expect P6 "after the cut the next boot was the old disk and status says boot-new" 'move.sh boot-new' "$mark"
	mvq boot-new && c_pass P6 "boot-new works again" || c_fail P6 "boot-new failed"
	reboot_wait 1800 || c_fail P6 "no reboot"
	gcheck "$GUEST/checks-after.sh" P6 plain trial "$(rel_dir)/install" || true
}

# ---- P7: a power cut during finish ----
cmd_p7() {
	start_log p7 >/dev/null
	stage_if_missing plain-cut
	local mark rc
	cmd_restore plain-cut
	trial_is_up P7
	# a call of efibootmgr waits (guest/efi-hold.sh): the cut lands between two writes of the firmware entries
	gcheck "$GUEST/efi-hold.sh" P7 B || true
	run_cut "step 4: the boot entries" 6 flow_finish || c_fail P7 "finish ended before step 4 showed"
	boot_nas
	boot_old
	wait_ssh 1800
	c_info P7 "after the cut the machine booted from: $(g 'findmnt -no SOURCE /') (BootOrder: $(g 'sudo efibootmgr | sed -n "s/^BootOrder: //p"'))"
	if g 'findmnt -no SOURCE /' | grep -q nvme; then
		:
	else
		mark="$(log_mark)"
		mvq status || true
		mvq boot-new || true
		reboot_wait 1800 || c_fail P7 "no reboot to the new disk"
	fi
	mark="$(log_mark)"
	rc=0
	flow_finish || rc=$?
	[ "$rc" -eq 0 ] && c_pass P7 "finish again completes" || c_fail P7 "finish again failed: $(log_since "$mark" | tail -n 4 | tr '\n' '|')"
	gcheck "$GUEST/checks-after.sh" P7 plain finished "$(rel_dir)/install" || true
}

# ---- the plain finished checkpoint (P8 to P11, P13) ----
cmd_stage_plain_finished() {
	start_log stage-plain-finished >/dev/null
	stage_if_missing plain-cut
	cmd_restore plain-cut
	flow_finish
	cmd_checkpoint plain-finished
}

# ---- P8: both disks after finish: the new one boots, the old one is not mounted ----
cmd_p8() {
	start_log p8 >/dev/null
	[ -f "$DISKS/plain-finished-nuc.qcow2" ] || cmd_stage_plain_finished
	cmd_restore plain-finished
	gcheck "$GUEST/checks-after.sh" P8 plain finished "$(rel_dir)/install" || true
	local old_mounted
	old_mounted="$(g 'findmnt -rno SOURCE | grep -c "^/dev/sda" || true')"
	[ "$old_mounted" = 0 ] && c_pass P8 "nothing of the old disk (sda) is mounted" || c_fail P8 "$old_mounted mounts of the old disk"
}

# ---- P9: only the new disk ----
cmd_p9() {
	start_log p9 >/dev/null
	[ -f "$DISKS/plain-finished-nuc.qcow2" ] || cmd_stage_plain_finished
	cmd_restore plain-finished
	stop_vms
	boot_nas
	boot_new
	wait_ssh 1800
	c_info P9 "booted with only the new disk: root $(g 'findmnt -no SOURCE /'), disks: $(g 'lsblk -dno NAME,SERIAL | tr "\n" ";"')"
	g 'findmnt -no SOURCE /' | grep -q nvme0n1p3 && c_pass P9 "the new disk boots alone" || c_fail P9 "the new disk did not boot alone"
}

# ---- P10: only the old disk after finish ----
cmd_p10() {
	start_log p10 >/dev/null
	[ -f "$DISKS/plain-finished-nuc.qcow2" ] || cmd_stage_plain_finished
	cmd_restore plain-finished
	stop_vms
	boot_nas
	run start neo-host --disk "$DISKS/nuc.qcow2" --lan connect:5577 --lan-mac 52:54:00:77:00:02 --fwd 2224:2222
	if wait_ssh 1500; then
		gcheck "$GUEST/checks-old.sh" P10 held || true
	else
		c_fail P10 "the old disk alone did not boot (no ssh)"
	fi
}

# ---- P11: way back after changes on the new disk ----
cmd_p11() {
	start_log p11 >/dev/null
	[ -f "$DISKS/plain-finished-nuc.qcow2" ] || cmd_stage_plain_finished
	cmd_restore plain-finished
	g 'echo "changed after the move" | sudo tee /var/lib/neo/m5-after-move.txt >/dev/null; sudo docker run --rm --network none -v secretstack_data:/d busybox:1.37 sh -c "echo after > /d/after-move"' | out
	mvx "go back to the old disk" -- way-back || c_fail P11 "way-back on the new disk failed"
	reboot_wait 1800 || c_fail P11 "no reboot"
	gcheck "$GUEST/checks-old.sh" P11 held || true
	mvx "use the old disk again" -- way-back --confirm || c_fail P11 "way-back --confirm failed"
	gcheck "$GUEST/checks-old.sh" P11 normal || true
	g 'test ! -e /var/lib/neo/m5-after-move.txt' && c_pass P11 "the old disk has the state of the cut-over (the change of the new disk is not there)" || c_fail P11 "the new disk's change is on the old disk"
	mvq status | out
}

# ---- P15: way back, prepare --redo, and a second cut-over (review I1) ----
# The new disk gets new partition ids from the second prepare. An entry that the move finds by its name only then points nowhere, the firmware skips
# it and starts the old disk, which is held back: "the new disk does not start", with no way out in the tool.
cmd_p15() {
	start_log p15 >/dev/null
	stage_if_missing plain-cut
	cmd_restore plain-cut
	trial_is_up P15
	mvx "go back to the old disk" -- way-back || c_fail P15 "way-back on the new disk failed"
	reboot_wait 1800 || c_fail P15 "no reboot to the old disk"
	gcheck "$GUEST/checks-old.sh" P15 held || true
	mvx "use the old disk again" -- way-back --confirm || c_fail P15 "way-back --confirm failed"
	gcheck "$GUEST/checks-old.sh" P15 normal || true
	gcheck "$GUEST/p15.sh" P15 plant || true
	redo_plain && c_pass P15 "prepare --redo after the way back" || c_fail P15 "prepare --redo after the way back failed"
	gcheck "$GUEST/p15.sh" P15 gone || true
	mvq copy && c_pass P15 "copy after the redo" || c_fail P15 "copy after the redo failed"
	flow_cutover plain && c_pass P15 "the second cut-over completed" || c_fail P15 "the second cut-over failed"
	reboot_wait 1800 || c_fail P15 "no reboot after the second cut-over"
	trial_is_up P15
	gcheck "$GUEST/checks-after.sh" P15 plain trial "$(rel_dir)/install" || true
	gcheck "$GUEST/p15.sh" P15 after || true
}

# ---- P12: a full old disk ----
cmd_p12() {
	start_log p12 >/dev/null
	cmd_restore base
	stop_vms
	cp -c "$DISKS/nvme.qcow2" "$DISKS/p12-nvme-before.qcow2" 2>/dev/null || cp "$DISKS/nvme.qcow2" "$DISKS/p12-nvme-before.qcow2"
	boot_nas
	boot_old
	wait_ssh 1500
	gs "$GUEST/fill-root.sh" 0 2>&1 | out
	local mark rc=0
	mark="$(log_mark)"
	mvq check --from /dev/sda --to /dev/nvme0n1 --plain || rc=$?
	if [ "$rc" -ne 0 ] && refused_only_for '^problem: the old root is full: ' '^problem: the old root is full: ' "$mark"; then
		c_pass P12 "check refuses on a full old root, and for nothing else"
	else
		c_fail P12 "check did not refuse for the full old root alone (exit $rc): $(log_since "$mark" | grep '^problem' | head -n 3 | tr '\n' '|')"
	fi
	gs "$GUEST/fill-root.sh" undo | out
	stop_vms
	if qemu-img compare -f qcow2 -F qcow2 "$DISKS/p12-nvme-before.qcow2" "$DISKS/nvme.qcow2" >/dev/null 2>&1; then
		c_pass P12 "nothing was written to the new disk (qemu-img compare)"
	else
		c_fail P12 "the new disk changed during a refused check"
	fi
}

# ---- P13: an NVRAM reset after finish ----
cmd_p13() {
	start_log p13 >/dev/null
	[ -f "$DISKS/plain-finished-nuc.qcow2" ] || cmd_stage_plain_finished
	cmd_restore plain-finished
	stop_vms
	boot_nas
	boot_new --fresh-vars
	wait_ssh 1800
	g 'findmnt -no SOURCE /' | grep -q nvme0n1p3 && c_pass P13 "with fresh NVRAM and only the new disk the fallback path EFI/BOOT/BOOTX64.EFI boots the new system" || c_fail P13 "no boot with fresh NVRAM"
	stop_vms
	boot_both --fresh-vars
	wait_ssh 1800
	c_info P13 "with fresh NVRAM and BOTH disks the firmware boots: $(g 'findmnt -no SOURCE /') (its own device order decides; the product cannot)"
}
