#!/usr/bin/env bash
# shellcheck disable=SC2034
# The encrypted-mode items E2 to E15 (plan T27) and the unlock-environment gates. Sourced by scenarios.sh (after plain.sh: it uses its c_pass/c_fail helpers).
# E1 is in scenarios.sh (cmd_e1) and leaves the checkpoints enc-copied, enc-cut and enc-finished behind.

# the checkpoint of a finished encrypted move, made by cmd_e1 (or by the stage command)
# A missing checkpoint is made (the CI job drops them when the disk runs low): enc-copied and enc-cut by the stage command, enc-finished by E1 itself.
need_enc() { # tag
	[ -f "$DISKS/$1-nuc.qcow2" ] && return 0
	m5_say "checkpoint $1 is missing: making it"
	case "$1" in
	enc-copied | enc-cut) cmd_stage "$1" ;;
	enc-finished) cmd_e1 ;;
	esac
	[ -f "$DISKS/$1-nuc.qcow2" ] || { m5_say "checkpoint $1 could not be made"; return 1; }
}
# the opened record of this boot: {"at":..., "source":..., "recovered":...}
opened_record() { g 'sudo cat /run/neo-preboot/opened 2>/dev/null || true'; }
# the first locked boot of enc-cut: restore and wait for the lock page
locked_from() { # tag
	need_enc "$1" || return 1
	cmd_restore "$1" page
}
secret_file() { # name -> path under $QC/ssh
	printf '%s/ssh/%s' "$QC" "$1"
}

# ---- E2: unlock by ssh -p 2222 (and which login names the forced menu accepts: D3) ----
cmd_e2() {
	start_log e2 >/dev/null
	locked_from enc-cut || return 1
	local login out_ rc said
	for login in user neo root; do
		rc=0
		M5_TIMEOUT=60 bash "$GUEST/unlock-ssh.sh" "$login" status - >"$QC/run/m5-ssh-$login.txt" 2>&1 || rc=$?
		said="exit $rc: $(tail -n 3 "$QC/run/m5-ssh-$login.txt" | tr '\r\n' '  ' | tail -c 160)"
		if [ "$login" = root ]; then
			if [ "$rc" = 0 ]; then c_pass D3 "ssh -p 2222 root@HOST status is accepted"; else c_fail D3 "ssh -p 2222 root@HOST status was not accepted ($said)"; fi
		elif [ "$rc" != 0 ] && grep 'Permission denied\|permission denied' "$QC/run/m5-ssh-$login.txt" >/dev/null; then
			c_pass D3 "ssh -p 2222 $login@HOST is refused: permission denied"
		else
			c_fail D3 "ssh -p 2222 $login@HOST was not refused with permission denied ($said)"
		fi
	done
	out_="$(bash "$GUEST/unlock-ssh.sh" root unlock 2>&1 | redact)" || true
	printf '%s\n' "$out_" | out
	wait_ssh 1800
	local rec
	rec="$(opened_record)"
	printf 'opened: %s\n' "$rec" | out
	printf '%s' "$rec" | grep -q '"source":"ssh:' && c_pass E2 "opened by ssh, source $(printf '%s' "$rec" | sed -n 's/.*"source":"\([^"]*\)".*/\1/p')" || c_fail E2 "the opened record does not say ssh: $rec"
	gcheck "$GUEST/checks-after.sh" E2 encrypted trial "$(rel_dir)/install" || true
}

# ---- E3: unlock at the serial console ----
cmd_e3() {
	start_log e3 >/dev/null
	locked_from enc-cut || return 1
	expect -f "$GUEST/unlock-console.exp" 3222 "$M5_PW_FILE" 600 2>&1 | redact | out
	wait_ssh 1800
	local rec
	rec="$(opened_record)"
	printf 'opened: %s\n' "$rec" | out
	printf '%s' "$rec" | grep -q '"source":"console"' && c_pass E3 "opened at the serial console, source console" || c_fail E3 "the opened record does not say console: $rec"
	console_check E3
}

# ---- E5: the recovery key, with its dashes, at the page ----
cmd_e5() {
	start_log e5 >/dev/null
	need_enc enc-finished || return 1
	cmd_restore enc-finished page
	# the key was written into the new root by the cut-over; it is read from there after an unlock (a throw-away value of a throw-away disk)
	bash "$GUEST/unlock-page.sh" unlock 2>&1 | out
	wait_ssh 1800
	( umask 077; g 'sudo cat /etc/neo/preboot/recovery/recovery-key' | tr -d '\r\n' >"$QC/ssh/m5-recovery-key" )
	printf '%s' "$(wc -c <"$QC/ssh/m5-recovery-key" | tr -d ' ') bytes in the recovery key file (56 letters and digits plus 7 dashes = 63)" | out
	( umask 077; printf '{"password":"%s"}' "$(cat "$QC/ssh/m5-recovery-key")" >"$QC/ssh/m5-recovery-body.json" )
	cmd_checkpoint enc-finished-keyed >/dev/null
	cmd_restore enc-finished-keyed page
	bash "$GUEST/unlock-page.sh" unlock "$QC/ssh/m5-recovery-body.json" 2>&1 | redact | out
	wait_ssh 1800
	local rec
	rec="$(opened_record)"
	printf 'opened: %s\n' "$rec" | out
	printf '%s' "$rec" | grep -q '"recovered":true' && c_pass E5 "the recovery key with dashes opened the disk (recovered: true)" || c_fail E5 "the recovery key did not open the disk: $rec"
}

# ---- E6: tries ----
cmd_e6() {
	start_log e6 >/dev/null
	locked_from enc-cut || return 1
	local i code wrongs=0
	for i in 1 2 3 4 5 6; do
		code="$(bash "$GUEST/unlock-page.sh" wrong 2>&1 | tail -n 3 | tr '\n' ' ')"
		printf 'wrong %s at the page: %s\n' "$i" "$code" | out
		if [ "$i" -le 5 ] && grep '"result":"wrong"' <<<"$code" >/dev/null; then wrongs=$((wrongs + 1)); fi
	done
	[ "$wrongs" = 5 ] && c_pass E6 "the first five wrong tries from one address are answered wrong" || c_fail E6 "only $wrongs of the first five tries were answered wrong"
	printf '%s' "$code" | grep -q 'HTTP 429' && c_pass E6 "the 6th wrong try from one address is answered 429 ($code)" || c_fail E6 "the 6th wrong try was not 429: $code"
	printf '%s' "$code" | grep -q 'retryAfterS' && c_pass E6 "the 429 carries retryAfterS" || c_fail E6 "the 429 has no retryAfterS"
	# 15 more wrong tries through ssh bring the total to 21: the opener refuses the network. Each answer goes to the log as it comes, so a run that hits the
	# time limit still says which try it was in and how long the ones before took.
	local sshout mark
	mark="$(log_mark)"
	expect -f "$GUEST/ssh-tries.exp" 2224 root 40 "$QC/ssh/m5-wrong-password" "$SSH_KEY" 2>&1 | out || true
	sshout="$(log_since "$mark" | grep '^SSH: ' || true)"
	# 5 wrong tries of the page reached the opener (the sixth did not), its limit is 20: 15 more over ssh, and the 16th is refused. Page and ssh count together.
	grep '^SSH: network refused after 16 tries' <<<"$sshout" >/dev/null && c_pass E6 "the unlock environment refused the network at the ssh menu after 16 tries: the 5 of the page count too" || c_fail E6 "the ssh menu did not refuse the network after 16 tries: $(printf '%s' "$sshout" | tail -n 2 | tr '\n' '|')"
	# the page refuses this address by its own limit anyway, so the network's refusal of the right password is shown over ssh, which has none
	mark="$(log_mark)"
	expect -f "$GUEST/ssh-tries.exp" 2224 root 1 "$M5_PW_FILE" "$SSH_KEY" 2>&1 | out || true
	log_since "$mark" | grep '^SSH: network refused after 1 tries' >/dev/null && c_pass E6 "the right password over ssh is refused too: the network is refused as a whole" || c_fail E6 "the right password over ssh was not refused: $(log_since "$mark" | grep '^SSH: ' | tail -n 2 | tr '\n' '|')"
	code="$(bash "$GUEST/unlock-page.sh" unlock 2>&1 | tail -n 3 | tr '\n' ' ')"
	printf 'the right password at the page after 21 wrong tries: %s\n' "$code" | out
	printf '%s' "$code" | grep -q 'HTTP 429' && c_pass E6 "after 21 wrong tries across page and ssh the network is refused even with the right password" || c_fail E6 "the network was not refused after 21 wrong tries: $code"
	expect -f "$GUEST/unlock-console.exp" 3222 "$M5_PW_FILE" 600 2>&1 | redact | out
	wait_ssh 1800
	local rec
	rec="$(opened_record)"
	printf '%s' "$rec" | grep -q '"source":"console"' && c_pass E6 "the console still works after the network was refused" || c_fail E6 "the console did not open the disk: $rec"
	console_check E6
	# the tries in neod's unlock log, and Home
	sleep 30
	local tries home
	tries="$(g 'sudo /opt/neo/node/bin/node /root/harness/neoapi.mjs login "an owner password for the dry runs" >/dev/null 2>&1; sudo /opt/neo/node/bin/node /root/harness/neoapi.mjs query statelock.attempts "{\"limit\":50}"' 2>&1 || true)"
	printf '%s\n' "$tries" | head -c 3000 | out
	# wrong tries from ssh ("ssh:<address>") and from the page (the bare address)
	printf '%s' "$tries" | grep -Eq '"source":"ssh:[^"]*","result":"wrong"' && c_pass E6 "neod's unlock log has the wrong tries made over ssh" || c_fail E6 "neod's unlock log has no wrong try over ssh"
	printf '%s' "$tries" | grep -Eq '"source":"[0-9][0-9.]*","result":"wrong"' && c_pass E6 "neod's unlock log has the wrong tries made at the page" || c_fail E6 "neod's unlock log has no wrong try at the page"
	home="$(g 'sudo /opt/neo/node/bin/node /root/harness/neoapi.mjs query attention.list' 2>&1 || true)"
	printf '%s\n' "$home" | head -c 1500 | out
	printf '%s' "$home" | grep -q 'unlock-failed-tries' && c_pass E6 "Home shows the failed unlock tries" || c_fail E6 "Home does not show the failed unlock tries"
}

# ---- E8 and E9: a kernel package install; the next boot unlocks ----
# kernel_scenario e8|e9: restore the finished encrypted host, unlock it, install the kernel package again (E8 happy, E9 with the ssh keys gone), reboot with
# systemctl (not the panel's button: E9's button refuses), expect the lock page and an unlock that works.
kernel_scenario() { # e8|e9
	local mode="$1" item rec
	item="$(printf '%s' "$mode" | tr a-z A-Z)"
	start_log "$mode" >/dev/null
	need_enc enc-finished || cmd_e1
	cmd_restore enc-finished page
	bash "$GUEST/unlock-page.sh" unlock 2>&1 | redact | out
	wait_ssh 1800
	gcheck "$GUEST/kernel-update.sh" "$item" "$mode" || true
	g 'sudo systemctl reboot' >/dev/null 2>&1 || true
	if wait_page 1800; then
		c_pass "$item" "after the kernel install the next boot reaches the unlock environment (the lock page answers)"
	else
		c_fail "$item" "the next boot never showed the lock page"
		return 1
	fi
	bash "$GUEST/unlock-page.sh" unlock 2>&1 | redact | out
	wait_ssh 1800
	rec="$(opened_record)"
	printf '%s' "$rec" | grep -q '"source"' && c_pass "$item" "and the unlock works: $rec" || c_fail "$item" "no opened record after the unlock: $rec"
	[ "$mode" != e9 ] || gcheck "$GUEST/e9-restore.sh" E9 || true
	stop_vms
}
cmd_e8() { kernel_scenario e8; }
cmd_e9() { kernel_scenario e9; }

# ---- E10: a power cut while locked, during the trial boot ----
cmd_e10() {
	start_log e10 >/dev/null
	need_enc enc-cut || cmd_e1
	local mark
	load_checkpoint enc-cut
	stop_vms
	boot_nas
	boot_both
	wait_page 1800 || { c_fail E10 "the trial boot never showed the lock page"; return 1; }
	c_pass E10 "the new disk is locked and waits at the lock page: the power is cut now"
	power_cut
	boot_after_cut held E10
	mark="$(log_mark)"
	mvq status || true
	c_expect E10 "after the cut the next boot was the old disk and status says boot-new" 'move.sh boot-new' "$mark"
	mvq boot-new && c_pass E10 "boot-new sets the next boot to the new disk again" || c_fail E10 "boot-new failed"
	g 'sudo systemctl reboot' >/dev/null 2>&1 || true
	if wait_page 1800; then
		c_pass E10 "locked again: the lock page answers"
	else
		c_fail E10 "after boot-new the new disk did not show the lock page"
		return 1
	fi
	bash "$GUEST/unlock-page.sh" unlock 2>&1 | redact | out
	wait_ssh 1800
	gcheck "$GUEST/checks-after.sh" E10 encrypted trial "$(rel_dir)/install" || true
	stop_vms
}

# ---- E11: a power cut during the encrypted cut-over, before the records ----
# In two halves, one job each, like P4: the four cuts took 6571 of 6600 s in run 51350824313.
cmd_e11a() { e11_cuts e11a "step 2: stopping|3" "step 3: the final copy|20"; }
cmd_e11b() { e11_cuts e11b "step 4: verifying|20" "step 5: the boot chain|60"; }
e11_cuts() { # scenario "step|seconds after it shows"...
	start_log "$1" >/dev/null
	shift
	need_enc enc-copied || cmd_stage enc-copied
	local spec re delay mark rc
	for spec in "$@"; do
		re="${spec%|*}"
		delay="${spec#*|}"
		m5_say "E11: cut at '$re' (+$delay s)" | out
		cmd_restore enc-copied
		run_cut "$re" "$delay" flow_cutover encrypted || c_fail E11 "cutover ended before '$re' showed"
		boot_after_cut normal E11
		mark="$(log_mark)"
		rc=0
		flow_cutover encrypted || rc=$?
		if [ "$rc" -eq 0 ]; then c_pass E11 "the encrypted cutover again works after the cut at '$re'"; else c_fail E11 "the encrypted cutover again failed after the cut at '$re': $(log_since "$mark" | tail -n 4 | tr '\n' '|')"; fi
	done
}

# ---- E13: the way back from the encrypted new disk to the old one ----
cmd_e13() {
	start_log e13 >/dev/null
	need_enc enc-cut || cmd_e1
	cmd_restore enc-cut page
	bash "$GUEST/unlock-page.sh" unlock 2>&1 | redact | out
	wait_ssh 1800
	g 'echo "changed after the move" | sudo tee /var/lib/neo/m5-after-move.txt >/dev/null' | out
	mvx "go back to the old disk" -- way-back || c_fail E13 "way-back on the new disk failed"
	# a new boot id, not "ssh answers": the old system still answers for a while after `reboot`
	reboot_wait 1800 || c_fail E13 "the machine did not boot again after the way back"
	gcheck "$GUEST/checks-old.sh" E13 held || true
	mvx "use the old disk again" -- way-back --confirm || c_fail E13 "way-back --confirm failed"
	gcheck "$GUEST/checks-old.sh" E13 normal || true
	g 'test ! -e /var/lib/neo/m5-after-move.txt' && c_pass E13 "the old disk has the state of the cut-over" || c_fail E13 "the new disk's change is on the old disk"
	c_info E13 "the new disk after the way back: $(g 'lsblk -no NAME,FSTYPE /dev/nvme0n1 | tr "\n" ";"; ls /dev/mapper | tr "\n" " "')"
	# the old system is plain: whatever name the new disk's volume was opened under, no crypt device may be there
	g 't="$(lsblk -rno TYPE)" && ! printf "%s\n" "$t" | grep -qx crypt' && c_pass E13 "the encrypted volume of the new disk is closed (locked)" || c_fail E13 "the new disk's volume is open on the old disk"
	mvq status | out
}

# ---- E12: header backup to the NAS, a destroyed header, restore from the unlock environment with the recovery key ----
cmd_e12() {
	start_log e12 >/dev/null
	need_enc enc-finished || cmd_e1
	local copy="$QC/run/m5-header-copy.bin.enc" rkfile="$QC/ssh/m5-recovery-key" ans path
	cmd_restore enc-finished page
	bash "$GUEST/unlock-page.sh" unlock 2>&1 | redact | out
	wait_ssh 1800
	echo "--- sudo neo-unlock header-backup (the password asked on a terminal)" | out
	expect -f "$GUEST/user-tty.exp" "$(cat "$QC/run/neo-host/ssh-port")" "$SSH_KEY" "$M5_PW_FILE" 600 'sudo neo-unlock header-backup' 2>&1 | redact | out
	gcheck "$GUEST/e12-find.sh" E12 || true
	path="$(g 'cat /var/tmp/e12-backup-path 2>/dev/null || sudo cat /var/tmp/e12-backup-path')"
	( umask 077; g "sudo cat '$path'" >"$copy"; g 'sudo cat /etc/neo/preboot/recovery/recovery-key' >"$rkfile" )
	c_info E12 "the backup copy on the harness host: $(wc -c <"$copy") bytes"
	gcheck "$GUEST/e12-damage.sh" E12 || true
	g 'sudo systemctl reboot' >/dev/null 2>&1 || true
	if ! wait_page 1800; then c_fail E12 "after the damage the unlock environment did not come up (it needs only the file systems of the ESP and /boot)"; return 1; fi
	ans="$(bash "$GUEST/unlock-page.sh" unlock 2>&1 | redact)"
	printf '%s\n' "$ans" | out
	# the opener's own answer for a volume that cryptsetup cannot open: an empty answer or a curl that timed out says nothing about the header
	if grep '"result":"error"' <<<"$ans" >/dev/null && grep '^HTTP 503' <<<"$ans" >/dev/null; then
		c_pass E12 "with the header gone the unlock fails: $(printf '%s' "$ans" | tr '\n' ' ' | head -c 200)"
	else
		c_fail E12 "with the header gone the unlock did not answer error: $(printf '%s' "$ans" | tr '\n' ' ' | head -c 200)"
	fi
	echo "--- ssh -p 2222 root@HOST restore-header < copy (first call: the copy waits in the stash)" | out
	ssh -T -p 2224 -i "$SSH_KEY" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o BatchMode=yes root@127.0.0.1 restore-header <"$copy" 2>&1 | redact | out
	echo "--- ssh -t -p 2222 root@HOST restore-header (second call: recovery key, phrase)" | out
	M5_RECOVERY_FILE="$rkfile" M5_TIMEOUT=120 bash "$GUEST/unlock-ssh.sh" root restore-header - 2>&1 | redact | out
	ans="$(bash "$GUEST/unlock-page.sh" unlock 2>&1 | redact)"
	printf '%s\n' "$ans" | out
	printf '%s' "$ans" | grep -q '"result":"opened"' && c_pass E12 "after the restore the unlock works again" || c_fail E12 "after the restore the unlock still fails"
	wait_ssh 1800
	gcheck "$GUEST/checks-after.sh" E12 encrypted trial "$(rel_dir)/install" || true
	rm -f "$copy" "$rkfile"
	stop_vms
}
