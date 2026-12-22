#!/usr/bin/env bash
# shellcheck disable=SC2034
# E4 and D4 (plan T27): the unlock environment over Tailscale, with headscale (Docker on the runner) as the control server. Sourced by scenarios.sh.

# ---- E4: unlock over Tailscale ----
# The host joins the test tailnet as its own node, `neo-preboot prepare --tailscale host` makes the separate tagged unlock node (tag:neod-unlock), the encrypted move
# runs, and the first boot of the new disk is reached from the test client over the tailnet: the lock page on :443 and dropbear on :2222. After the unlock the host's
# own tailscaled is logged in with the IP it had before (O2). Deviation: the unlock environment gets /etc/hosts from a harness-only initramfs hook (guest/ts-hosts-hook.sh).
cmd_e4() {
	start_log e4 >/dev/null
	command -v docker >/dev/null 2>&1 || { c_info E4 "NOT RUN: no docker on this machine (headscale runs in Docker)"; return 1; }
	bash "$SQ/headscale.sh" up 2>&1 | out || return 1
	bash "$SQ/headscale.sh" client-up 2>&1 | out || return 1
	cmd_restore base
	local hk="$QC/run/m5-ts-host.key" uk="$QC/run/m5-ts-unlock.key" ca before uip mark i=0
	ca="$(bash "$SQ/headscale.sh" ca)"
	(
		umask 077
		bash "$SQ/headscale.sh" authkey >"$hk"
		bash "$SQ/headscale.sh" authkey --tag tag:neod-unlock >"$uk"
	)
	gput "$hk" /home/user/m5-ts-host.key >/dev/null
	gput "$uk" /home/user/m5-ts-unlock.key >/dev/null
	gput "$ca" /home/user/neo-test-ca.pem >/dev/null
	rm -f "$hk" "$uk"
	gcheck "$GUEST/ts-host-join.sh" E4 || { c_fail E4 "the host could not join the test tailnet"; return 1; }
	before="$(g 'cat /var/tmp/m5-host-ts-ip' 2>/dev/null || true)"
	[ -n "$before" ] || { c_fail E4 "the host has no Tailscale address after the join"; return 1; }
	gs "$GUEST/ts-hosts-hook.sh" 2>&1 | out
	M5_TS=1 flow_prepare_copy encrypted || { c_fail E4 "prepare or copy did not complete"; return 1; }
	flow_cutover encrypted || { c_fail E4 "cutover did not complete"; return 1; }
	cmd_checkpoint enc-ts-cut >/dev/null
	boot_nas
	boot_both
	wait_page 1800 || { c_fail E4 "the new disk never showed the lock page"; return 1; }
	# the unlock node: the node of headscale that carries the tag
	uip=""
	while [ "$i" -lt 36 ] && [ -z "$uip" ]; do
		# any node whose record names the tag (the field is forced_tags, forcedTags or tags, by version of headscale), its first IPv4 address
		uip="$(docker exec neo-headscale headscale nodes list -o json 2>/dev/null | jq -r '[.[] | select(tostring | contains("tag:neod-unlock"))][0] | ((.ip_addresses // .ipAddresses // []) | map(select(test("^[0-9.]+$")))[0]) // empty' 2>/dev/null || true)"
		[ -n "$uip" ] || sleep 5
		i=$((i + 1))
	done
	if [ -z "$uip" ]; then
		c_fail E4 "no node with tag:neod-unlock joined headscale while the host is locked"
		docker exec neo-headscale headscale nodes list 2>&1 | out
		return 1
	fi
	c_pass E4 "the locked host is a node of the tailnet with the tag: $uip"
	echo "--- the lock page over the tailnet" | out
	docker exec neo-hs-client wget -q --no-check-certificate -O - -T 20 "https://$uip:443/status" 2>&1 | head -c 200 | out
	if docker exec neo-hs-client wget -q --no-check-certificate -O - -T 20 "https://$uip:443/status" 2>/dev/null | grep -q '"state":"locked"'; then
		c_pass E4 "the lock page answers over the tailnet (state locked)"
	else
		c_fail E4 "no lock page over the tailnet"
	fi
	if docker exec neo-hs-client sh -c "echo | nc -w 8 $uip 2222 | head -c 30" 2>&1 | grep -q 'SSH-2.0'; then
		c_pass E4 "dropbear answers over the tailnet on 2222"
	else
		c_fail E4 "no ssh banner over the tailnet on 2222"
	fi
	docker exec neo-hs-client sh -c "nc -z -w 6 $uip 8080; echo rc=\$?" 2>&1 | tail -n 1 | out
	echo "--- unlock by the page (the forward), then the host's own node" | out
	bash "$GUEST/unlock-page.sh" unlock 2>&1 | redact | out
	wait_ssh 1800
	sleep 30
	mark="$(g 'tailscale ip -4 2>/dev/null | head -n 1')"
	c_info E4 "the host's own tailscaled after the boot: $mark (before the move: $before)"
	if [ "$mark" = "$before" ]; then c_pass E4 "the host's tailscaled came back with the same tailnet IP ($before)"; else c_fail E4 "the host's tailscale IP is '$mark', it was '$before'"; fi
	c_info E4 "tailscale status: $(g 'tailscale status 2>&1 | head -n 4 | tr "\n" "|"')"
	stop_vms
	bash "$SQ/headscale.sh" down 2>&1 | out
}
