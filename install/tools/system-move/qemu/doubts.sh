#!/usr/bin/env bash
# shellcheck disable=SC2034
# The doubts of the runbook author (T28-report.md) that need a run of their own: D9 (no abort command after prepare or copy), D11 (finish and a VM that is not
# set to autostart). The others are settled inside the other scenarios (D3 in E2, D5 in checks-after.sh, D6 in the first check of a fresh NVRAM, D2 in P6). Sourced by scenarios.sh.

# ---- D9: what the operator can do to give up after prepare or copy ----
cmd_d9() {
	start_log d9 >/dev/null
	stage_if_missing plain-copied
	cmd_restore plain-copied
	local mark rc
	mark="$(log_mark)"
	mvq status || true
	c_info D9 "move.sh status after copy: $(log_since "$mark" | tr '\n' '|' | head -c 400)"
	mark="$(log_mark)"
	rc=0
	mvq way-back --confirm || rc=$?
	if [ "$rc" -ne 0 ] && log_since "$mark" | grep 'there is nothing to go back from' >/dev/null; then
		c_pass D9 "way-back --confirm on a copied (not cut over) host refuses: there is nothing to go back from"
	else
		c_fail D9 "way-back --confirm on a copied host: exit $rc: $(log_since "$mark" | tr '\n' '|' | head -c 300)"
	fi
	mark="$(log_mark)"
	rc=0
	mvq abort || rc=$?
	if [ "$rc" = 2 ] && log_since "$mark" | grep '^usage: move.sh' >/dev/null; then
		c_pass D9 "there is no abort command: move.sh abort prints the usage and exits 2"
	else
		c_fail D9 "move.sh abort: exit $rc: $(log_since "$mark" | tr '\n' '|' | head -c 300)"
	fi
	c_info D9 "the old disk after the copy holds: $(g 'ls /var/lib/neo-move /etc/neo/system-move.json 2>&1 | tr "\n" " "')"
	# the way the runbook offers: prepare --redo erases the copy and starts again; nothing else is needed to give up (the record and the run folder stay on the old disk)
	mark="$(log_mark)"
	rc=0
	mvx "$serial_new" "erase the earlier move copy" -- prepare --from /dev/sda --to /dev/nvme0n1 --plain --redo || rc=$?
	if [ "$rc" -eq 0 ]; then c_pass D9 "prepare --redo erases the copy of an earlier run and starts again (the only way back to a clean slate): exit 0"; else c_fail D9 "prepare --redo failed: exit $rc $(log_since "$mark" | tail -n 3 | tr '\n' '|')"; fi
	stop_vms
}

# ---- D11: finish and a VM that is not set to autostart ----
cmd_d11() {
	start_log d11 >/dev/null
	stage_if_missing plain-copied
	cmd_restore plain-copied
	g 'sudo virsh autostart --disable secretvm' | out
	flow_cutover plain || { c_fail D11 "cutover did not complete"; return 1; }
	# the cut-over does not reboot: stop the machine (a clean power off) and start it again, as the owner's reboot does; BootNext points to the new disk
	stop_vms
	boot_nas
	boot_both
	wait_ssh 1800
	c_info D11 "booted from $(g 'findmnt -no SOURCE /'); secretvm: $(g 'sudo virsh domstate secretvm 2>&1')"
	local mark rc=0
	mark="$(log_mark)"
	flow_finish || rc=$?
	if [ "$rc" -ne 0 ] && log_since "$mark" | grep '^refusing: these ran before the move and do not run now: vm:secretvm\. ' >/dev/null; then
		c_pass D11 "finish refuses and names the VM that does not run: $(log_since "$mark" | grep 'secretvm' | head -n 1 | cut -c1-200)"
	else
		c_fail D11 "finish did not refuse a VM that ran before and does not run now (exit $rc)"
	fi
	mark="$(log_mark)"
	rc=0
	flow_finish --accept-missing secretvm || rc=$?
	if [ "$rc" -eq 0 ]; then c_pass D11 "finish --accept-missing secretvm completes"; else c_fail D11 "finish --accept-missing secretvm failed (exit $rc): $(log_since "$mark" | tail -n 3 | tr '\n' '|')"; fi
	stop_vms
}

# ---- D10: neo-unlock recovery-kit, passwd and header-backup on a preboot host ----
# (header-backup is E12.) Each one asks on a terminal: the expect helper types the passwords from files, in this process only.
cmd_d10() {
	start_log d10 >/dev/null
	need_enc enc-finished || cmd_e1
	local port oldf="$QC/run/m5-oldpw" newf="$QC/run/m5-newpw" out_
	cmd_restore enc-finished page
	bash "$GUEST/unlock-page.sh" unlock 2>&1 | redact | out
	wait_ssh 1800
	port="$(cat "$QC/run/neo-host/ssh-port")"
	( umask 077; cp "$M5_PW_FILE" "$oldf"; printf '%s\n' 'a new disk password for the qemu proofs' >"$newf" )
	gput "$oldf" /home/user/m5-oldpw >/dev/null
	gput "$newf" /home/user/m5-newpw >/dev/null
	g 'chmod 0600 /home/user/m5-oldpw /home/user/m5-newpw'
	echo "--- sudo neo-unlock recovery-kit" | out
	out_="$(expect -f "$GUEST/user-tty.exp" "$port" "$SSH_KEY" "$M5_PW_FILE" 300 'sudo neo-unlock recovery-kit' 2>&1 | redact)"
	printf '%s\n' "$out_" | head -n 40 | out
	if printf '%s' "$out_" | grep -q '<recovery-key>'; then c_pass D10 "neo-unlock recovery-kit prints the recovery key on a preboot host"; else c_fail D10 "neo-unlock recovery-kit did not print a recovery key"; fi
	gcheck "$GUEST/d10-check.sh" D10 before || true
	echo "--- sudo neo-unlock passwd" | out
	M5_NEWPW_FILE="$newf" expect -f "$GUEST/user-tty.exp" "$port" "$SSH_KEY" "$M5_PW_FILE" 600 'sudo neo-unlock passwd' 2>&1 | redact | out
	gcheck "$GUEST/d10-check.sh" D10 after || true
	g 'sudo shred -u /home/user/m5-oldpw /home/user/m5-newpw' >/dev/null 2>&1 || true
	rm -f "$oldf" "$newf"
	stop_vms
}
