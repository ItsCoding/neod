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
	gcheck "$GUEST/plant-reserve.sh" G5 @/var/lib/neo-move/canary || true
	# the control, on the real disk and with the tool's own functions: can the leak check's read see this token at all?
	gcheck "$GUEST/leak-probe.sh" G5 "$(move_path)" || true
	local mark rc=0 found left
	mark="$(log_mark)"
	flow_cutover encrypted || rc=$?
	# this refusal and no other: a backup that is too old or a NAS that answers late stops the cut-over too, before the leak check
	found="$(log_since "$mark" | grep '^refusing: LEAK: the canary is in the reserve at the end of ' || true)"
	if [ "$rc" -ne 0 ] && [ -n "$found" ]; then
		c_pass G5 "the leak check found the token in the reserve and the cut-over stopped: $found"
	else
		c_fail G5 "the cut-over did not stop on a token in the reserve (exit $rc): $(log_since "$mark" | grep '^ *leak check' | tr '\n' '|')$(log_since "$mark" | tail -n 4 | tr '\n' '|')"
	fi
	c_info G5 "what the cut-over's leak check said: $(log_since "$mark" | grep 'leak check' | tr '\n' '|')"
	# after either outcome: whether the token is still on the disk (the check missed it) or left it on the way, and whether a second look agrees
	gcheck "$GUEST/leak-probe.sh" G5 "$(move_path)" || true
	gcheck "$GUEST/checks-old.sh" G5 normal || true
	mark="$(log_mark)"
	mvq status || true
	c_expect G5 "after the refusal the record says copied: status names cutover as next" '^==> next: move.sh copy .*or move.sh cutover$' "$mark"
	# /run/neo-move alone may stay: the memory file system of the recovery key, which lives until the reboot. No mount of either disk may.
	left="$(g 'findmnt -rn -o TARGET | grep neo-move | grep -vx /run/neo-move; ls /dev/mapper | grep -e neo-move-root -e neo-root; echo end' || true)"
	if [ "$left" = end ]; then
		c_pass G5 "after the refusal no mount of the move is left and the new volume is closed"
	else
		c_fail G5 "after the refusal something of the move is left open: $(printf '%s' "$left" | tr '\n' '|' | head -c 300)"
	fi
	local key_fs
	key_fs="$(g 'sudo findmnt -rn -o FSTYPE,OPTIONS /run/neo-move' || true)"
	# one line, so one mount: a second one on top would hide the first
	if [[ "$key_fs" =~ ^tmpfs\ ([^[:space:]]*,)?noswap(,[^[:space:]]*)?$ ]]; then
		c_pass G5 "the one mount that stays is the memory file system of the recovery key, never swapped out"
	else
		c_fail G5 "/run/neo-move is not one tmpfs with noswap: $(printf '%s' "$key_fs" | tr '\n' '|' | head -c 300)"
	fi
	gcheck "$GUEST/discard-reserve.sh" G5 || true
	mark="$(log_mark)"
	local t0
	t0="$(date +%s)"
	flow_cutover encrypted || { c_fail G5 "the cut-over did not pass after the reserve was discarded"; return 1; }
	c_expect G5 "after the discard the leak check passed and the cut-over completed ($(($(date +%s) - t0)) s, $(qc_accel_name))" 'leak check: the canary is in the new root' "$mark"
	old_baseline e7
	boot_nas
	boot_both
	wait_page 1800
	bash "$GUEST/unlock-page.sh" unlock 2>&1 | out
	wait_ssh 1800
	if flow_finish; then c_pass E7 "finish completed"; else c_fail E7 "finish did not complete"; fi
	gcheck "$GUEST/name-scan.sh" E7 "$CANARY" || true
	# through the mapping the data are there
	local n
	n="$(g "sudo grep -rl $CANARY /var/lib/neo /home/user /var/lib/libvirt/images 2>/dev/null | wc -l" | tr -d ' ')"
	[ "${n:-0}" -ge 3 ] && c_pass E7 "through the opened mapping the canary is present ($n files)" || c_fail E7 "the canary is missing in the new system ($n files)"
	local vol
	vol="$(g "sudo docker run --rm --network none -v secretstack_data:/d busybox:1.37 sh -c 'ls -la /d; cat /d/canary.txt' 2>&1; sudo docker volume ls 2>&1 | head -n 8; sudo systemctl is-active docker 2>&1")"
	if printf '%s' "$vol" | grep -q "$CANARY"; then c_pass E7 "the canary of the stack volume is in the new system"; else c_fail E7 "the stack volume lost its canary: $(printf '%s' "$vol" | head -n 14 | tr '\n' '|' | cut -c1-600)"; fi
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
	gcheck "$GUEST/mount-docker-partition.sh" G6 || true
	# the extra disk takes a /dev/sdX name of its own, so the old disk is found by its serial: a --from that is wrong is refused for that and proves nothing
	local mark rc=0 old only='^problem: these local file systems are mounted below /: /var/lib/docker ('
	old="$(g 'lsblk -dno NAME,SERIAL' | awk '$2 == "NEOSSD000001" { print "/dev/" $1 }')"
	[ -n "$old" ] || { c_fail G6 "the old disk was not found by its serial"; return 1; }
	mark="$(log_mark)"
	mvq check --from "$old" --to /dev/nvme0n1 --plain || rc=$?
	if [ "$rc" -ne 0 ] && refused_only_for "$only" '^problem: .*/var/lib/docker' "$mark"; then
		c_pass G6 "check refuses a separate /var/lib/docker partition, names it, and names nothing else"
	else
		c_fail G6 "check did not refuse for the separate /var/lib/docker alone (exit $rc): $(log_since "$mark" | grep '^problem' | head -n 4 | tr '\n' '|')"
	fi
	mark="$(log_mark)"
	rc=0
	mvx "$serial_new" -- prepare --from "$old" --to /dev/nvme0n1 --plain || rc=$?
	if [ "$rc" -ne 0 ] && refused_only_for "$only" '^problem: .*/var/lib/docker' "$mark" && log_since "$mark" | grep '^refusing: the checks found problems' >/dev/null; then
		c_pass G6 "prepare refuses for the same reason (the checks run first)"
	else
		c_fail G6 "prepare did not refuse for the separate /var/lib/docker (exit $rc)"
	fi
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
	until log_since "$mark" | grep 'step 5: the boot chain' >/dev/null; do
		kill -0 "$pid" 2>/dev/null || break
		[ "$t" -lt 5400 ] || break
		sleep 2
		t=$((t + 2))
	done
	sleep 40
	gcheck "$GUEST/kill-move.sh" G9 || true
	local killed=0
	wait "$pid" 2>/dev/null || killed=$?
	if [ "$killed" != 0 ] && log_since "$mark" | grep '^==> step 5' >/dev/null && ! log_since "$mark" | grep '^==> step 6' >/dev/null; then
		c_pass G9 "the run was killed in step 5 of the cut-over (it ended with status $killed, step 6 never began)"
	else
		c_fail G9 "the run was not killed in step 5 (status $killed): $(log_since "$mark" | grep '^==> step' | tail -n 3 | tr '\n' '|')"
	fi
	g 'findmnt -rn -o TARGET,SOURCE | grep -E "neo-move" || echo "(no move mounts left)"' | out
	c_info G9 "the old host after the kill: neo=$(g 'systemctl is-active neo.service' || true) docker=$(g 'systemctl is-active docker.service' || true)"
	local rc=0
	mark="$(log_mark)"
	flow_cutover encrypted || rc=$?
	if [ "$rc" -eq 0 ]; then c_pass G9 "cutover again works after a SIGKILL of the whole run (stale mounts and the opened volume were cleared)"; else c_fail G9 "cutover again failed after the SIGKILL: $(log_since "$mark" | tail -n 5 | tr '\n' '|')"; fi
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
	gs "$GUEST/wait-neod.sh" 2>&1 | out
	gcheck "$GUEST/g11.sh" G11 || true
	gcheck "$GUEST/g13.sh" G13 || true
	stop_vms
}

# the same run proves G11 and G13
cmd_g11() { cmd_g13; }

# ---- G10: the recovery key after a reboot between prepare/copy and the cut-over ----
cmd_g10() {
	start_log g10 >/dev/null
	need_enc enc-copied || cmd_stage enc-copied
	cmd_restore enc-copied
	m5_say "G10: the host was rebooted after copy (the checkpoint enc-copied is a cold start); cutover now" | out
	if g 'sudo test ! -e /run/neo-move/recovery-key'; then
		c_pass G10 "the key that prepare made is not in /run any more: the host was rebooted before the cut-over"
	else
		c_fail G10 "the key of prepare is still in /run: this is no run with a reboot in between"
	fi
	flow_cutover encrypted || { c_fail G10 "the cutover after the reboot did not complete"; return 1; }
	cmd_checkpoint g10-cut >/dev/null
	boot_nas
	boot_both
	wait_page 1800 || { c_fail G10 "the new disk's first boot never showed the lock page"; return 1; }
	bash "$GUEST/unlock-page.sh" unlock 2>&1 | redact | out
	wait_ssh 1800
	gcheck "$GUEST/g10.sh" G10 || true
	stop_vms
}

# ---- G8: an open ssh menu session does not delay the boot ----
# Two unlocks of the same locked checkpoint, timed from the unlock call to ssh of the real system: once without any session, once while another ssh session sits
# at the menu's password prompt. A held session must not keep the unlock environment from switching root.
g8_unlock_time() { # held 0|1 -> seconds on stdout; status 1 when the unlock or the held session did not happen (two time limits would compare equal)
	local held="$1" t0 holder="" ans="" rc=0 t=0 seen="$QC/run/m5-g8-holder.txt"
	cmd_restore enc-cut page >/dev/null 2>&1 || return 1
	if [ "$held" = 1 ]; then
		M5_HOLD=900 M5_TIMEOUT=900 bash "$GUEST/unlock-ssh.sh" root unlock - >"$seen" 2>&1 &
		holder=$!
		until grep 'SSH: holding at the prompt' "$seen" >/dev/null 2>&1; do
			if ! kill -0 "$holder" 2>/dev/null || [ "$t" -ge 120 ]; then
				kill "$holder" 2>/dev/null || true
				return 1
			fi
			sleep 2
			t=$((t + 2))
		done
	fi
	t0="$(date +%s)"
	ans="$(bash "$GUEST/unlock-page.sh" unlock 2>&1)" || true
	grep '"result":"opened"' <<<"$ans" >/dev/null || rc=1
	wait_ssh 1800 >/dev/null 2>&1 || rc=1
	echo "$(($(date +%s) - t0))"
	[ -z "$holder" ] || kill "$holder" 2>/dev/null || true
	return "$rc"
}
cmd_g8() {
	start_log g8 >/dev/null
	need_enc enc-cut || cmd_e1
	local a b
	a="$(g8_unlock_time 0)" || { c_fail G8 "the unlock without a session did not happen"; return 1; }
	b="$(g8_unlock_time 1)" || { c_fail G8 "the unlock with a session held at the menu's prompt did not happen"; return 1; }
	c_pass G8 "both unlocks opened the disk, the second with a session held at the menu's prompt"
	c_info G8 "unlock to ssh of the real system: $a s without a session, $b s with a session held at the menu ($(qc_accel_name))"
	if [ "$b" -le $((a * 2 + 30)) ]; then c_pass G8 "a held ssh session did not delay the boot ($b s against $a s)"; else c_fail G8 "a held ssh session delayed the boot: $b s against $a s"; fi
	stop_vms
}

# ---- G3: the package install in the chroot works offline from the packages fetched before the downtime (and with the dangling resolv.conf of Debian 13) ----
# The packages are fetched at the start of `cutover` (move_predownload_packages). Once step 2 shows, the host's way out is cut (a prohibit route as default: the
# connected networks, the ssh forward and the NAS segment keep working), so the chroot's apt can only use what was fetched. The host's /etc/resolv.conf is a link into
# /run (checked first): that is the dangling link the chroot sees.
cmd_g3() {
	start_log g3 >/dev/null
	need_enc enc-copied || cmd_stage enc-copied
	cmd_restore enc-copied
	c_info G3 "the host's resolv.conf: $(g 'ls -l /etc/resolv.conf | cut -c1-120')"
	if g 'readlink /etc/resolv.conf' | grep run/ >/dev/null; then
		c_pass G3 "the host's resolv.conf is a link into /run (the chroot sees it dangling)"
	else
		c_fail G3 "the host's resolv.conf is not a link into /run"
	fi
	local mark pid t=0 rc=0 cut=1
	mark="$(log_mark)"
	flow_cutover encrypted &
	pid=$!
	until log_since "$mark" | grep 'step 2: stopping' >/dev/null; do
		kill -0 "$pid" 2>/dev/null || break
		[ "$t" -lt 3600 ] || break
		sleep 2
		t=$((t + 2))
	done
	# a way out before (the control), none after, while the cut-over is still at work
	g 'ip route get 192.0.2.1 >/dev/null 2>&1' || cut=0
	g 'sudo ip route replace prohibit default && ip route | head -n 3 | tr "\n" ";"' | out
	if g 'ip route get 192.0.2.1 >/dev/null 2>&1'; then cut=0; fi
	kill -0 "$pid" 2>/dev/null || cut=0
	log_since "$mark" | grep 'step 2: stopping' >/dev/null || cut=0
	if [ "$cut" = 1 ]; then c_pass G3 "the way out was cut while the cut-over ran (step 2 had begun)"; else c_fail G3 "the way out was not cut while the cut-over ran: nothing is proven about an offline install"; fi
	wait "$pid" || rc=$?
	if [ "$rc" -eq 0 ]; then c_pass G3 "the encrypted cut-over completed with the way out cut after the fetch: the packages came from what was fetched before"; else c_fail G3 "the cut-over failed offline: $(log_since "$mark" | tail -n 6 | tr '\n' '|')"; fi
	# quoted with a mark in front: a CHECK line of this log, printed a second time, would count twice
	log_since "$mark" | grep -iE 'offline|apt cache|fetched|ensure-packages|Reading package|Get:[0-9]' | head -n 12 | sed 's/^/| /' | out
	g 'sudo ip route del prohibit default 2>/dev/null; true' >/dev/null 2>&1 || true
	stop_vms
}

# ---- G14: erase the old disk with the real helper on a virtual disk (after the keep period: the guest clock goes 8 days on) ----
cmd_g14() {
	start_log g14 >/dev/null
	[ -f "$DISKS/plain-finished-nuc.qcow2" ] || cmd_stage_plain_finished
	cmd_restore plain-finished
	gput "$GUEST/drive-digest.mjs" /home/user/drive-digest.mjs
	g 'sudo cp /home/user/drive-digest.mjs /var/tmp/drive-digest.mjs'
	gs "$GUEST/wait-neod.sh" 2>&1 | out
	c_info G14 "before: $(g 'lsblk -no NAME,SIZE,SERIAL /dev/sda | tr "\n" ";"')"
	gcheck "$GUEST/g14.sh" G14 || true
	stop_vms
}
