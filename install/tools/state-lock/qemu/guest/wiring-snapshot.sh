#!/bin/bash
# Item 95/18: a hash of everything the installer's stages 58 and 89 (and wire-root.sh offline) write for the state lock, so that a second installer run on the converted host can be
# compared: unit files and drop-ins, the wants links, the lists, the apt hook, neo-unlock, the ssh keys and the sshd drop-in, the default target.
# Usage: wiring-snapshot.sh OUTFILE   (prints the hash of OUTFILE as a CHECK INFO line)
set -u
out="${1:?outfile}"
{
	find /etc/systemd/system -mindepth 1 \( -type f -o -type l \) -not -path '*/multi-user.target.wants/*neo-job*' -printf '%p %y %l\n' | sort
	for f in $(find /etc/systemd/system -type f | sort); do printf '%s %s\n' "$f" "$(sha256sum <"$f" | cut -c1-16)"; done
	for f in $(find /usr/local/lib/neo/state-lock /etc/apt/apt.conf.d/53neo-state-lock /usr/local/sbin/neo-unlock /etc/ssh/sshd_config.d /etc/ssh/authorized_keys -type f 2>/dev/null | sort); do printf '%s %s\n' "$f" "$(sha256sum <"$f" | cut -c1-16)"; done
	printf 'default %s\n' "$(systemctl get-default)"
	for u in $(awk '$1 !~ /^#/ && NF { print $1 }' /usr/local/lib/neo/state-lock/units.list); do printf 'enabled %s %s\n' "$u" "$(systemctl is-enabled "$u" 2>&1 | head -1)"; done
} >"$out"
info 95 "wiring snapshot $out: $(wc -l <"$out") lines, hash $(sha256sum <"$out" | cut -c1-16)"
