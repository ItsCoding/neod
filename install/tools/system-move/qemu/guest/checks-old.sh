#!/bin/bash
# The checks on the OLD system after a power cut or a way back (run in the guest as root; vmssh.sh puts guest/checklib.sh in front of it).
#   checks-old.sh ITEM normal|held
#     normal  the old disk boots as before: neod, Docker, the stacks and the VMs run, no hold-back marker
#     held    the old root is held back (after the cut-over, before finish): ssh works, neod, Docker and the VMs are NOT started, the marker is there
set -u
item="${1:?item}"
state="${2:?normal|held}"
src="$(findmnt -no SOURCE / | head -n 1)"
expect_match "$item" "the root of this boot is the OLD disk (sda2)" '^/dev/sda2$' "$src"
marker=/etc/neo/system-move-superseded
if [ "$state" = normal ]; then
	[ ! -e "$marker" ] && pass "$item" "no hold-back marker" || fail "$item" "the hold-back marker $marker exists on a boot that should be normal"
	# systemd needs a moment after the boot: wait for neo up to 4 minutes
	n=0
	until systemctl is-active --quiet neo.service || [ "$n" -ge 48 ]; do sleep 5; n=$((n + 1)); done
	systemctl is-active --quiet neo.service && pass "$item" "neo.service is active" || fail "$item" "neo.service is not active"
	systemctl is-active --quiet docker.service && pass "$item" "docker.service is active" || fail "$item" "docker.service is not active"
	n=0
	until [ -n "$(docker ps -q --filter label=com.docker.compose.project=secretstack 2>/dev/null)" ] || [ "$n" -ge 36 ]; do sleep 5; n=$((n + 1)); done
	[ -n "$(docker ps -q --filter label=com.docker.compose.project=secretstack 2>/dev/null)" ] && pass "$item" "the stack secretstack runs" || fail "$item" "the stack secretstack does not run"
	[ -n "$(docker ps -q --filter label=com.docker.compose.project=secretstack2 2>/dev/null)" ] && pass "$item" "the stack secretstack2 runs" || fail "$item" "the stack secretstack2 does not run"
	virsh domstate secretvm 2>/dev/null | grep -q running && pass "$item" "the VM secretvm runs" || info "$item" "the VM secretvm is $(virsh domstate secretvm 2>&1 | head -n 1)"
	# neod needs a minute after its unit is active (the services were started again just before): wait for it, as the happy paths do
	n=0
	code=""
	until [ "$code" = 200 ] || [ "$n" -ge 36 ]; do
		code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 http://127.0.0.1:8080/trpc/auth.status || true)"
		[ "$code" = 200 ] || { sleep 5; n=$((n + 1)); }
	done
	expect_eq "$item" "neod answers on :8080 (after $((n * 5)) s of waiting)" 200 "$code"
else
	[ -e "$marker" ] && pass "$item" "the hold-back marker is there" || fail "$item" "the hold-back marker $marker is missing on a held-back old root"
	systemctl is-active --quiet neo.service && fail "$item" "neo.service runs on a held-back root" || pass "$item" "neo.service does not run (held back)"
	systemctl is-active --quiet docker.service && fail "$item" "docker.service runs on a held-back root" || pass "$item" "docker.service does not run (held back)"
	systemctl is-active --quiet ssh.service && pass "$item" "ssh.service runs (this session proves it)" || fail "$item" "ssh.service is not active"
fi
