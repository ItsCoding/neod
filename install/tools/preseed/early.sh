#!/bin/sh
# Runs inside the Debian installer (busybox ash) as preseed/early_command, right after the preseed is loaded.
# Starts a watchdog: if the installer is still waiting NEO_WATCHDOG_SEC seconds after this script started (DHCP or the
# mirror does not work, or it stopped on a question nobody can answer), the machine reboots into the old system. The
# watchdog stops, and leaves the installer alone, as soon as the target disk looks written to: /target is mounted, or the
# first MiB of the target disk or of one of its partitions no longer matches the snapshot select-disk.sh took just before
# partman started (snap.sh). Until then the installer has changed nothing that these checks can see, and the one-shot GRUB
# entry is used up, so the old system simply comes back.
#
# The start time (seconds of uptime) goes to /tmp/neo-watchdog.start: select-disk.sh refuses to go on when too little of
# the watchdog's time is left, so the deadline cannot fall in the middle of partitioning. And the watchdog looks once more
# right before it reboots.
. /neo/env
. /neo/snap.sh

# The installer loads the preseed twice (once from the initrd, once again by its "file-preseed" step) and so runs this
# command twice (found in the QEMU rehearsal). One watchdog only, and it is the first one: it counts from the start.
if [ -s /tmp/neo-watchdog.pid ] && kill -0 "$(cat /tmp/neo-watchdog.pid)" 2>/dev/null; then
	exit 0
fi

# The installer runs this script under log-output, which does not return until every process that inherited one of its
# pipes has exited (found in the QEMU rehearsal: the installer sat idle after this script, forever, because the sleeping
# watchdog still held a pipe). The watchdog must outlive this script, so it gets none of them: no stdin, no stdout/stderr
# and no inherited descriptors above 2.
for fd in 3 4 5 6 7 8 9; do
	eval "exec $fd>&-"
done

# NEO_MOUNTS and NEO_WATCHDOG_STEP and NEO_FINAL_WAIT only exist for the tests
MOUNTS="${NEO_MOUNTS:-/proc/mounts}"
STEP="${NEO_WATCHDOG_STEP:-5}"
FINAL_WAIT="${NEO_FINAL_WAIT:-5}"
WLOG=/var/log/neo-watchdog.log

uptime_s() {
	read -r up _rest </proc/uptime
	echo "${up%%.*}"
}

# what the watchdog says, in its log, on both consoles and in the installer's syslog
wlog() {
	echo "neo-reinstall: watchdog: $*" >>"$WLOG" 2>/dev/null
	echo "neo-reinstall: watchdog: $*" 2>/dev/null >/dev/console
	echo "neo-reinstall: watchdog: $*" 2>/dev/null >/dev/tty1
	logger -t neo-reinstall "watchdog: $*" 2>/dev/null
}

# prints why and returns 0 when the target disk has been (or may have been) written to
written() {
	if grep -q ' /target ' "$MOUNTS" 2>/dev/null; then
		echo "/target is mounted"
		return 0
	fi
	if snap_changed; then
		echo "the start of the target disk or of one of its partitions has changed"
		return 0
	fi
	return 1
}

start="$(uptime_s)"
echo "$start" >/tmp/neo-watchdog.start

(
	deadline=$((start + NEO_WATCHDOG_SEC))
	wlog "started; it reboots into the old system $NEO_WATCHDOG_SEC s from now unless the target disk has been written to by then"
	while [ "$(uptime_s)" -lt "$deadline" ]; do
		sleep "$STEP"
		# the disk has been written to: from here on a reboot would do harm, not good
		if why="$(written)"; then
			wlog "stopped, the installer is left alone: $why"
			exit 0
		fi
	done
	wlog "the installer did not start writing to the disk within $NEO_WATCHDOG_SEC s (network or mirror problem, or a question nobody can answer); the disk looks untouched. Rebooting into the old system in $FINAL_WAIT s."
	sleep "$FINAL_WAIT"
	# the last look: the install may have begun writing while the message was up
	if why="$(written)"; then
		wlog "stopped at the last moment, the installer is left alone: $why"
		exit 0
	fi
	wlog "rebooting now"
	reboot -f || echo b >/proc/sysrq-trigger
) </dev/null >/dev/null 2>&1 &
echo $! >/tmp/neo-watchdog.pid
