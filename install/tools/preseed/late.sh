#!/bin/sh
# Runs inside the Debian installer (busybox ash) as preseed/late_command, after the base system is installed and /target
# is mounted. Everything here is best effort and logged to /var/log/neo-reinstall-late.log in the new system. Password login
# is turned off only when a key was installed and sshd -t accepts the result, so a failure here never locks the owner out.
. /neo/env
T="${NEO_TARGET:-/target}"
LOG="$T/var/log/neo-reinstall-late.log"
mkdir -p "$T/var/log" "$T/var/lib"

say() {
	echo "neo-late: $*" >>"$LOG"
	echo "neo-late: $*" 2>/dev/null >/dev/console
}
# in-target, but the tests replace it with a plain chroot-less shim
chroot_run() { in-target "$@" >>"$LOG" 2>&1; }

# ---- SSH key for the login user ----
KEYS_OK=0
if [ -s /neo/authorized_keys ]; then
	mkdir -p "$T/home/$NEO_USER/.ssh"
	cp /neo/authorized_keys "$T/home/$NEO_USER/.ssh/authorized_keys"
	chmod 700 "$T/home/$NEO_USER/.ssh"
	chmod 600 "$T/home/$NEO_USER/.ssh/authorized_keys"
	chroot_run chown -R "$NEO_USER:$NEO_USER" "/home/$NEO_USER/.ssh"
	KEYS_OK=1
	say "authorized_keys installed for $NEO_USER"
else
	say "WARNING: no authorized_keys in the installer; password login stays enabled"
fi

# ---- sudo without a password: a first-boot convenience; remove /etc/sudoers.d/90-$NEO_USER after installing neo ----
SUDOERS="/etc/sudoers.d/90-$NEO_USER"
printf '%s ALL=(ALL) NOPASSWD:ALL\n' "$NEO_USER" >"$T$SUDOERS"
chmod 440 "$T$SUDOERS"
if chroot_run visudo -c -f "$SUDOERS"; then
	say "sudoers drop-in $SUDOERS is valid"
else
	say "ERROR: $SUDOERS did not validate; removed it (the user can still sudo with its password)"
	rm -f "$T$SUDOERS"
fi

# ---- SSH: keys only, no root login (only when a key is in place) ----
if [ "$KEYS_OK" = 1 ]; then
	mkdir -p "$T/etc/ssh/sshd_config.d"
	printf 'PasswordAuthentication no\nPermitRootLogin no\n' >"$T/etc/ssh/sshd_config.d/10-neo-keys-only.conf"
	# sshd -t refuses to run without its privilege separation directory, which only exists while sshd runs (found in the
	# QEMU rehearsal: the check failed here, the drop-in was removed and password login stayed on)
	chroot_run mkdir -p /run/sshd
	if ! chroot_run sshd -t; then
		say "ERROR: sshd -t failed with the keys-only drop-in; removed it (password login stays on)"
		rm -f "$T/etc/ssh/sshd_config.d/10-neo-keys-only.conf"
	fi
fi

# ---- network: the wired NIC keeps "allow-hotplug NIC" + "iface NIC inet dhcp" only ----
# Debian's installer also writes "iface NIC inet6 auto" (with a comment). neo's bridge stage refuses an interface that has an
# inet6 stanza (found on the real NUC), and without the stanza IPv6 autoconfiguration (SLAAC) still happens in the kernel.
# Removes every "iface X inet6 ..." stanza with its option lines and the installer's comment; no sed -i, the busybox may lack it.
IFACES="$T/etc/network/interfaces"
if [ -f "$IFACES" ] && grep -q '^iface[[:space:]][^[:space:]]*[[:space:]]*inet6' "$IFACES"; then
	if awk '
		/^# This is an autoconfigured IPv6 interface/ { next }
		/^iface[[:space:]]+[^[:space:]]+[[:space:]]+inet6[[:space:]]/ { skip = 1; next }
		skip && /^[[:space:]]+[^[:space:]#]/ { next }
		{ skip = 0; print }
	' "$IFACES" >"$IFACES.neo" && mv "$IFACES.neo" "$IFACES"; then
		say "removed the inet6 stanza from /etc/network/interfaces (neod's bridge stage does not move one)"
	else
		rm -f "$IFACES.neo"
		say "WARNING: could not remove the inet6 stanza from /etc/network/interfaces; delete it by hand before installing neod"
	fi
fi

# ---- 4 GiB swapfile (no swap partition) ----
if chroot_run sh -c 'fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile'; then
	echo '/swapfile none swap sw 0 0' >>"$T/etc/fstab"
	say "swapfile /swapfile 4G"
else
	rm -f "$T/swapfile"
	say "WARNING: could not create the swapfile"
fi

# ---- non-free-firmware in the installed system's apt sources, and firmware-realtek ----
# sed without -i (the installer's busybox may not have it): write a copy, then move it over
add_firmware_component() { # file sed-expression
	if ! grep -q non-free-firmware "$1"; then
		sed -E "$2" "$1" >"$1.neo" && mv "$1.neo" "$1"
	fi
}
if [ -f "$T/etc/apt/sources.list" ]; then
	add_firmware_component "$T/etc/apt/sources.list" 's/^(deb(-src)? .* main)( |$)/\1 non-free-firmware\3/'
fi
for f in "$T"/etc/apt/sources.list.d/*.sources; do
	[ -f "$f" ] || continue
	add_firmware_component "$f" 's/^(Components:.*main)/\1 non-free-firmware/'
done
chroot_run apt-get update
if chroot_run apt-get install -y firmware-realtek; then
	say "firmware-realtek installed"
else
	say "WARNING: firmware-realtek is not installed (the NIC may work without it; install it by hand)"
fi

# ---- the old system's NVRAM boot entry: drop only an entry called exactly "ubuntu" whose loader file is gone ----
if [ -d "${NEO_SYSEFI:-/sys/firmware/efi}" ] && [ ! -e "$T/boot/efi/EFI/ubuntu" ]; then
	if chroot_run sh -c 'command -v efibootmgr >/dev/null'; then
		for n in $(in-target --pass-stdout efibootmgr 2>/dev/null | sed -n -E 's/^Boot([0-9A-Fa-f]{4})\* ubuntu[[:space:]].*[Ss][Hh][Ii][Mm].*$/\1/p'); do
			chroot_run efibootmgr -B -b "$n" && say "removed the stale NVRAM entry Boot$n (ubuntu)"
		done
	fi
fi

# ---- facts for later ----
{
	echo "reinstalled (UTC): $(date -u +%Y-%m-%dT%H:%M:%SZ)"
	echo "source OS:         $NEO_SOURCE_OS"
	echo "login user:        $NEO_USER (keys installed: $KEYS_OK)"
	echo "previous network:  nic $NEO_PREV_NIC, mac $NEO_PREV_MAC, address $NEO_PREV_ADDR, gateway $NEO_PREV_GW, dns $NEO_PREV_DNS"
	echo "sudoers drop-in:   $SUDOERS (a convenience; remove it once neod is installed)"
} >"$T/var/lib/neo-reinstall-done"
chmod 644 "$T/var/lib/neo-reinstall-done"
say "marker /var/lib/neo-reinstall-done written"
# the installer's own logs of this tool (why and when the watchdog stopped, what the disk check saw) survive in the new system
for f in /var/log/neo-watchdog.log /var/log/neo-select-disk.log; do
	[ -f "$f" ] && cp -- "$f" "$T/var/log/" 2>/dev/null
done
exit 0
