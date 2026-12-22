#!/usr/bin/env bash
# shellcheck disable=SC2034
# The gates the reviews of M2 and M3 asked for (MUST-PROVE.md, G1 to G14). Sourced by scenarios.sh after plain.sh and encrypted.sh.

CANARY=NEOCANARYM5SECRET

# ---- E7 + G5: the canary, and a leak check against a really discarded reserve (and one that finds a token in it) ----
# From enc-copied: the private data of the old host carries a token; a token is also written into the reserve of the new disk, so that the leak check of the
# cut-over must refuse; then the reserve is discarded and the cut-over passes; after finish a raw scan of everything outside the encrypted volume finds nothing.
cmd_e7() {
	start_log e7 >/dev/null
	need_enc enc-copied || { cmd_stage enc-copied; }
	cmd_restore enc-copied
	gcheck "$GUEST/plant-canary.sh" E7 "$CANARY" || true
	gcheck "$GUEST/plant-reserve.sh" G5 "$CANARY" || true
	local mark rc=0
	mark="$(log_mark)"
	flow_cutover encrypted || rc=$?
	if [ "$rc" -ne 0 ] && log_since "$mark" | grep -qi 'leak\|plaintext\|found'; then
		c_pass G5 "the leak check found the token in the reserve and the cut-over stopped: $(log_since "$mark" | grep -i 'leak\|plaintext\|found' | head -n 2 | tr '\n' '|')"
	else
		c_fail G5 "the cut-over did not stop on a token in the reserve (exit $rc): $(log_since "$mark" | tail -n 4 | tr '\n' '|')"
	fi
	gcheck "$GUEST/checks-old.sh" G5 normal || true
	gcheck "$GUEST/discard-reserve.sh" G5 || true
	mark="$(log_mark)"
	local t0
	t0="$(date +%s)"
	flow_cutover encrypted || { c_fail G5 "the cut-over did not pass after the reserve was discarded"; return 1; }
	c_info G5 "the leak check read the discarded reserve and the cut-over passed ($(($(date +%s) - t0)) s for the whole cut-over, $(qc_accel_name))"
	log_since "$mark" | grep -i 'leak' | head -n 3 | out
	old_baseline e7
	boot_nas
	boot_both
	wait_page 1800
	bash "$GUEST/unlock-page.sh" unlock 2>&1 | out
	wait_ssh 1800
	mvx "finish the move" -- finish || c_fail E7 "finish did not complete"
	gcheck "$GUEST/name-scan.sh" E7 "$CANARY" || true
	# through the mapping the data are there
	local n
	n="$(g "sudo grep -rl $CANARY /var/lib/neo /home/user /var/lib/libvirt/images 2>/dev/null | wc -l" | tr -d ' ')"
	[ "${n:-0}" -ge 3 ] && c_pass E7 "through the opened mapping the canary is present ($n files)" || c_fail E7 "the canary is missing in the new system ($n files)"
	g "sudo docker run --rm --network none -v secretstack_data:/d busybox:1.37 cat /d/canary.txt" | grep -q "$CANARY" && c_pass E7 "the canary of the stack volume is in the new system" || c_fail E7 "the stack volume lost its canary"
}

# ---- G6: a separate partition at /var/lib/docker is refused ----
cmd_g6() {
	start_log g6 >/dev/null
	cmd_restore base
	stop_vms
	qemu-img create -q -f qcow2 "$DISKS/g6-extra.qcow2" 8G
	cp -c "$DISKS/nvme.qcow2" "$DISKS/g6-nvme-before.qcow2" 2>/dev/null || cp "$DISKS/nvme.qcow2" "$DISKS/g6-nvme-before.qcow2"
	boot_nas
	boot_old --extra "$DISKS/g6-extra.qcow2"
	wait_ssh 1500
	gs "$GUEST/mount-docker-partition.sh" 2>&1 | out
	local mark rc=0
	mark="$(log_mark)"
	mvq check --from /dev/sda --to /dev/nvme0n1 --plain || rc=$?
	if [ "$rc" -ne 0 ] && log_since "$mark" | grep -q '/var/lib/docker'; then
		c_pass G6 "check refuses a separate /var/lib/docker partition and names it: $(log_since "$mark" | grep '/var/lib/docker' | head -n 1)"
	else
		c_fail G6 "check did not refuse a separate /var/lib/docker (exit $rc)"
	fi
	mark="$(log_mark)"
	mvx "$serial_new" -- prepare --from /dev/sda --to /dev/nvme0n1 --plain && c_fail G6 "prepare went on with a separate /var/lib/docker" || c_pass G6 "prepare refuses too (the checks run first)"
	stop_vms
	if qemu-img compare -f qcow2 -F qcow2 "$DISKS/g6-nvme-before.qcow2" "$DISKS/nvme.qcow2" >/dev/null 2>&1; then c_pass G6 "nothing was written to the new disk"; else c_fail G6 "the new disk changed"; fi
	rm -f "$DISKS/g6-extra.qcow2" "$DISKS/g6-nvme-before.qcow2"
}

# ---- G9: SIGKILL of a real cut-over (the whole process group, no trap), then a rerun ----
cmd_g9() {
	start_log g9 >/dev/null
	need_enc enc-copied || cmd_stage enc-copied
	cmd_restore enc-copied
	local mark pid
	mark="$(log_mark)"
	flow_cutover encrypted &
	pid=$!
	local t=0
	until log_since "$mark" | grep -q 'step 5: the boot chain'; do
		kill -0 "$pid" 2>/dev/null || break
		[ "$t" -lt 5400 ] || break
		sleep 2
		t=$((t + 2))
	done
	sleep 40
	gcheck "$GUEST/kill-move.sh" G9 || true
	wait "$pid" 2>/dev/null || true
	g 'findmnt -rn -o TARGET,SOURCE | grep -E "neo-move" || echo "(no move mounts left)"' | out
	c_info G9 "the old host after the kill: neo=$(g 'systemctl is-active neo.service' || true) docker=$(g 'systemctl is-active docker.service' || true)"
	local rc=0
	mark="$(log_mark)"
	flow_cutover encrypted || rc=$?
	if [ "$rc" -eq 0 ]; then c_pass G9 "cutover again works after a SIGKILL of the whole run (stale binds and the opened volume were cleared)"; else c_fail G9 "cutover again failed after the SIGKILL: $(log_since "$mark" | tail -n 5 | tr '\n' '|')"; fi
	mvq status | out
}

# ---- G11 (the parser of luksDump against the real volume) and G13 (one run: both need neod on the finished encrypted host) ----
# ---- G13: a failing program through systemd-run --pipe returns its text and its exit code (the helper's unit(), and neod's "Rebuild now") ----
cmd_g13() {
	start_log g13 >/dev/null
	need_enc enc-finished || cmd_e1
	cmd_restore enc-finished page
	bash "$GUEST/unlock-page.sh" unlock 2>&1 | redact | out
	wait_ssh 1800
	gcheck "$GUEST/g11.sh" G11 || true
	gcheck "$GUEST/g13.sh" G13 || true
	stop_vms
}

# the same run proves G11 and G13
cmd_g11() { cmd_g13; }
