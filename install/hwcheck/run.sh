#!/bin/bash
# neo-hwcheck: the fixed script of the hardware check (second box, phase 2, milestone 4). Installed by stage 78 as
# /usr/share/neo/hwcheck/run.sh (root, 0755) and run as root by the fixed unit neo-hwcheck.service:
#   ExecStart=/usr/share/neo/hwcheck/run.sh run        the check (or a SMART reading); it starts "run.sh work" and only waits for it
#   ExecStop=/usr/share/neo/hwcheck/run.sh stop        sends the TERM of a cancel again every 2 s until the check is gone
#   ExecStopPost=/usr/share/neo/hwcheck/run.sh cleanup  removes the test files after any end: done, cancelled, crashed, killed
# and by neo-hwcheck-boot.service at every boot:
#   ExecStart=/usr/share/neo/hwcheck/run.sh boot-cleanup  the same after a power cut or a panic, when ExecStopPost never ran
#
# What it runs is decided by ONE file that only neo-helper (root) writes: $STATE/request, five fixed lines
#   run=<16 hex>   mode=check|smart   parts=<memory,disk,cpu in any order>   disk=quick|full   install=0|1
# Every value is checked here again against a fixed list; a request that is not exactly this stops the run. No argument, path or
# word of the request reaches a shell, and no command is built from it. The test files are in ONE folder, $STATE/files: it is
# emptied at the next start, when the run ends, when it is cancelled (TERM) and after a crash (ExecStopPost).
#
# Progress: neod stops a check whose status (part, percent, message) does not change for 30 minutes (STUCK_MS in
# apps/server/src/hwcheck/service.ts). So every step that can take long writes a message that changes while it works: the memory
# test with memtester's own position inside a test, the packages with apt's last line and the size of what was downloaded, the
# disk with every test file (one file is FILE_MIB = 1 GiB), and everything else is bounded by a time of its own (sysbench, fio).
#
# Output: $STATE/status (key=value lines: state, run, part, percent, message, started, ended) and $STATE/report (the transcript
# neod parses, apps/server/src/hwcheck/parse.ts). A line of the report that starts with "@@" is the script's own; every line of
# a tool's output is prefixed with "| " so that nothing a tool prints (a drive's model name) can look like one.
#
# Written for bash 3.2+ and POSIX tools so that the tests can run it anywhere; on the host it runs under Debian 13's bash.
# Test overrides (small sizes, fake tools, other folders) are read ONLY from a root-owned file whose first line is
# `neo-hwcheck-test-only` (/etc/neo/hwcheck-test.env; the tests set NEO_HWCHECK_TEST_CONF to another path). A host has no such file.

set -u
set -o pipefail
export LC_ALL=C LANG=C

MODE_ARG="${1:-}"

# ---- defaults and the test overrides -------------------------------------------------------------------------------------
STATE=/var/lib/neo-hwcheck
BIN_EXTRA=""
MISSING=""              # tests: tools to treat as not installed until $STATE/installed exists (the fake apt-get makes it)
PROC=/proc
SYS=/sys
FILE_MIB=1024           # size of one test file
QUICK_MIB=10240         # what the quick disk test writes
FULL_RESERVE_MIB=20480  # the full test leaves at least this free (and a tenth)
QUICK_RESERVE_MIB=5120  # the quick test leaves at least this free (and a tenth)
DISK_MIN_MIB=1024       # a disk test of less than this is not made
MEM_RESERVE_MIB=2048    # the memory test leaves at least this free (and a fifth)
MEM_MIN_MIB=256
MEM_MAX_MIB=0           # 0: no cap
FLOOR_MIN_MIB=2048      # the writing stops when less than this (and half the reserve) would stay free
CPU_SINGLE_S=10
CPU_MULTI_S=60
FIO_S=15
DROP_CACHES=1
DROP_FILE=/proc/sys/vm/drop_caches
RAW_CAP=60000
SMART_CAP=40000
# The whole report stays below this. Box 1 reads it through the helper and, for another box, through one line of the agent session
# (1 MiB, and quotes and newlines double in JSON): HWCHECK_REPORT_MAX_BYTES in packages/shared/src/hwcheck.ts is the bigger number.
REPORT_CAP=360000
REPORT_RESERVE=16384    # kept free for the lines that close the report; the raw blocks give way first

TEST_CONF="${NEO_HWCHECK_TEST_CONF:-/etc/neo/hwcheck-test.env}"
load_test_conf() {
	[ -f "$TEST_CONF" ] && [ ! -L "$TEST_CONF" ] || return 0
	local first key value
	IFS= read -r first <"$TEST_CONF" || return 0
	[ "$first" = "neo-hwcheck-test-only" ] || return 0
	while IFS='=' read -r key value; do
		case "$value" in
		*[!A-Za-z0-9_./,-]*) continue ;;
		esac
		case "$key" in
		STATE) STATE="$value" ;;
		BIN_EXTRA) BIN_EXTRA="$value" ;;
		MISSING) MISSING="$value" ;;
		PROC) PROC="$value" ;;
		SYS) SYS="$value" ;;
		FILE_MIB) FILE_MIB="$value" ;;
		QUICK_MIB) QUICK_MIB="$value" ;;
		FULL_RESERVE_MIB) FULL_RESERVE_MIB="$value" ;;
		QUICK_RESERVE_MIB) QUICK_RESERVE_MIB="$value" ;;
		DISK_MIN_MIB) DISK_MIN_MIB="$value" ;;
		MEM_RESERVE_MIB) MEM_RESERVE_MIB="$value" ;;
		MEM_MIN_MIB) MEM_MIN_MIB="$value" ;;
		MEM_MAX_MIB) MEM_MAX_MIB="$value" ;;
		FLOOR_MIN_MIB) FLOOR_MIN_MIB="$value" ;;
		CPU_SINGLE_S) CPU_SINGLE_S="$value" ;;
		CPU_MULTI_S) CPU_MULTI_S="$value" ;;
		FIO_S) FIO_S="$value" ;;
		DROP_CACHES) DROP_CACHES="$value" ;;
		DROP_FILE) DROP_FILE="$value" ;;
		REPORT_CAP) REPORT_CAP="$value" ;;
		esac
	done <"$TEST_CONF"
}
load_test_conf

isnum() { case "$1" in '' | *[!0-9]*) return 1 ;; esac; }
for v in FILE_MIB QUICK_MIB FULL_RESERVE_MIB QUICK_RESERVE_MIB DISK_MIN_MIB MEM_RESERVE_MIB MEM_MIN_MIB MEM_MAX_MIB \
	FLOOR_MIN_MIB CPU_SINGLE_S CPU_MULTI_S FIO_S DROP_CACHES RAW_CAP SMART_CAP REPORT_CAP REPORT_RESERVE; do
	val=""
	eval "val=\${$v}"
	isnum "$val" || {
		echo "neo-hwcheck: bad setting $v" >&2
		exit 2
	}
done
[ "$FILE_MIB" -ge 1 ] || FILE_MIB=1
case "$STATE" in
/?*) ;;
*)
	echo "neo-hwcheck: bad state folder" >&2
	exit 2
	;;
esac
case "$STATE" in
*..* | */) echo "neo-hwcheck: bad state folder" >&2; exit 2 ;;
esac

PATH="${BIN_EXTRA:+$BIN_EXTRA:}/usr/sbin:/usr/bin:/sbin:/bin"
export PATH
REQUEST="$STATE/request"
STATUS="$STATE/status"
REPORT="$STATE/report"
SMARTTXT="$STATE/smart.txt"
FILES="$STATE/files"
SAMPLES="$STATE/samples.tmp"
KEY=6e656f2d6877636865636b2d6b657921

# ---- status and report -----------------------------------------------------------------------------------------------------
RUN=""
ST_state=running
ST_part=""
ST_percent=0
ST_message=""
ST_started=0
ST_ended=0
OUT="$REPORT"

now() { date +%s; }

write_status() {
	local tmp="$STATUS.tmp.$$"
	{
		printf 'state=%s\n' "$ST_state"
		printf 'run=%s\n' "$RUN"
		printf 'part=%s\n' "$ST_part"
		printf 'percent=%s\n' "$ST_percent"
		printf 'message=%s\n' "$ST_message"
		printf 'started=%s\n' "$ST_started"
		printf 'ended=%s\n' "$ST_ended"
	} >"$tmp" 2>/dev/null && mv -f "$tmp" "$STATUS"
}

say() { printf '%s\n' "$*" >>"$OUT"; }
kv() { say "@@ kv $1=$2"; }

# The tool's own output goes through this: control characters out, a size cap, and "| " in front of every line.
# The cap is the smaller of the one asked for and what is left of the report's budget (REPORT_CAP less a reserve for its end), so a
# box with many drives or a long dmidecode never makes a report that is too large to hand on. A SMART block that is cut does not
# parse, and the server then calls that drive unreadable (never good).
budget() { # <cap>
	local used left
	used=$(wc -c <"$OUT" 2>/dev/null | tr -d ' ')
	isnum "${used:-x}" || used=0
	left=$((REPORT_CAP - REPORT_RESERVE - used))
	[ "$left" -ge 0 ] || left=0
	min "$1" "$left"
}
rawfilter() {
	local cap
	cap=$(budget "${1:-$RAW_CAP}")
	tr -d '\000-\010\013-\037\177' | head -c "$cap" | sed 's/^/| /'
}

# emit_raw <name> <cap> <command...>: the command's output (stdout and stderr) as a block of the report; its exit code as a kv.
emit_raw() {
	local name="$1" cap="$2" rc
	shift 2
	say "@@ begin raw $name"
	"$@" 2>&1 | rawfilter "$cap" >>"$OUT"
	rc=${PIPESTATUS[0]}
	say "@@ end raw $name"
	kv "${name}_exit" "$rc"
}

# ---- progress: each part has a weight (about its seconds); the percent is the share of all weights done ------------------------
PARTS=""
TOTAL_W=0
DONE_W=0
CUR_W=0
INSTALLED=0
has_part() { case ",$PARTS," in *,"$1",*) return 0 ;; esac; return 1; }
part_begin() {
	ST_part="$1"
	CUR_W="$2"
	ST_message="$3"
	write_status
}
# part_progress <0-100 of this part> [message]
part_progress() {
	local frac="$1"
	[ "$frac" -le 100 ] || frac=100
	ST_percent=$(((DONE_W * 100 + CUR_W * frac) / (TOTAL_W > 0 ? TOTAL_W : 1)))
	[ "$ST_percent" -le 99 ] || ST_percent=99
	[ -z "${2:-}" ] || ST_message="$2"
	write_status
}
part_end() {
	DONE_W=$((DONE_W + CUR_W))
	CUR_W=0
	part_progress 0
}

# ---- cleaning up -----------------------------------------------------------------------------------------------------------
clean_files() {
	# only the one folder this script makes, and only when its path is what it must be
	[ "$FILES" = "$STATE/files" ] || return 0
	[ -d "$FILES" ] && [ ! -L "$FILES" ] || return 0
	rm -rf "$FILES"
}

end_run() { # <state> <message>
	ST_state="$1"
	ST_message="$2"
	ST_ended=$(now)
	[ "$1" != "done" ] || ST_percent=100
	write_status
}

# The shell that gets the TERM of a cancel (the one systemd signals) does NOTHING but wait for the worker: no command substitution,
# no redirection to a file but one, no trap that is set again. bash lost a TERM now and then when a trap ran or was changed in a
# shell that was busy (it printed "trap: line 2: unexpected EOF" and went on), and then a cancel took half an hour (until
# TimeoutStopSec). The work runs in a child shell (`run.sh work`) that has NO trap for TERM at all: the default action ends it at
# once. The only exception is an installation of packages (see install_packages): there the child ignores TERM, the signal shell
# has written $STATE/cancel before it sends it, and the child looks for that file when apt is over.
WORKER=""
CANCELLED=0
# shellcheck disable=SC2329  # runs from the trap
cancel_request() {
	CANCELLED=1
	: >"$STATE/cancel"
	[ -z "$WORKER" ] || kill -TERM "$WORKER" 2>/dev/null
}

# After the worker ended because of a TERM: the tools it started, the test files, the status and the report.
finish_cancel() {
	trap '' TERM INT HUP
	# the whole process group of the unit: the tool that runs, the pipes, the sampler
	kill -TERM 0 2>/dev/null
	sleep 1
	clean_files
	rm -f "$STATE/cancel"
	if read_request; then
		if [ "$REQ_mode" = smart ]; then OUT="$SMARTTXT"; else OUT="$REPORT"; fi
	fi
	ST_started=$(sed -n 's/^started=//p' "$STATUS" 2>/dev/null | head -n 1)
	isnum "${ST_started:-x}" || ST_started=0
	ST_percent=$(sed -n 's/^percent=//p' "$STATUS" 2>/dev/null | head -n 1)
	isnum "${ST_percent:-x}" || ST_percent=0
	ST_part=""
	end_run cancelled "Cancelled"
	say "@@ end cancelled"
	exit 143
}

# ---- reading the request ---------------------------------------------------------------------------------------------------
REQ_run=""
REQ_mode=""
REQ_parts=""
REQ_disk=""
REQ_install=""
read_request() {
	[ -f "$REQUEST" ] && [ ! -L "$REQUEST" ] || return 1
	local line n=0
	while IFS= read -r line || [ -n "$line" ]; do
		n=$((n + 1))
		[ "$n" -le 5 ] || return 1
		case "$line" in
		run=*) REQ_run="${line#run=}" ;;
		mode=*) REQ_mode="${line#mode=}" ;;
		parts=*) REQ_parts="${line#parts=}" ;;
		disk=*) REQ_disk="${line#disk=}" ;;
		install=*) REQ_install="${line#install=}" ;;
		*) return 1 ;;
		esac
	done <"$REQUEST"
	[ "${#REQ_run}" -eq 16 ] || return 1
	case "$REQ_run" in *[!0-9a-f]*) return 1 ;; esac
	case "$REQ_mode" in check | smart) ;; *) return 1 ;; esac
	case "$REQ_disk" in quick | full) ;; *) return 1 ;; esac
	case "$REQ_install" in 0 | 1) ;; *) return 1 ;; esac
	# the parts: each one of three words, no word twice
	local rest="$REQ_parts" word seen=","
	[ -n "$rest" ] || [ "$REQ_mode" = smart ] || return 1
	while [ -n "$rest" ]; do
		word="${rest%%,*}"
		if [ "$word" = "$rest" ]; then rest=""; else rest="${rest#*,}"; fi
		case "$word" in memory | disk | cpu) ;; *) return 1 ;; esac
		case "$seen" in *,"$word",*) return 1 ;; esac
		seen="$seen$word,"
	done
	RUN="$REQ_run"
	PARTS="$REQ_parts"
	return 0
}

# ---- packages (only when the owner agreed: install=1) -----------------------------------------------------------------------
tool_missing() {
	case ",$MISSING," in
	*,"$1",*) [ -e "$STATE/installed" ] || return 0 ;;
	esac
	! command -v "$1" >/dev/null 2>&1
}
needed_packages() {
	local out=""
	if [ "$REQ_mode" = smart ]; then
		tool_missing smartctl && out="smartmontools"
	else
		has_part memory && tool_missing memtester && out="$out memtester"
		has_part disk && tool_missing smartctl && out="$out smartmontools"
		has_part disk && tool_missing fio && out="$out fio"
		has_part cpu && tool_missing sysbench && out="$out sysbench"
	fi
	printf '%s' "${out# }"
}

APT_LINE=""
# A line of apt's output (or a tool's error) made safe for the status and the report: letters, digits and a few signs, cut short.
safe_text() { # <chars>
	tr -cd 'A-Za-z0-9 :._/+=-' | head -c "$1"
}
# What apt does now, for the status message: its last line, how many lines it wrote, how much of a package is downloaded. It changes
# whenever apt prints something or a download grows; a frozen apt shows the same text, and the watchdog of neod sees that.
apt_activity() {
	local last lines kb
	last=$(tr '\r' '\n' <"$STATE/apt.log" 2>/dev/null | grep -v '^ *$' | tail -n 1 | safe_text 50)
	lines=$(wc -l <"$STATE/apt.log" 2>/dev/null | tr -d ' ')
	isnum "${lines:-x}" || lines=0
	kb=$(du -sk /var/cache/apt/archives/partial 2>/dev/null | cut -f1)
	isnum "${kb:-x}" || kb=0
	printf '%s (%s lines, %s KB loading)' "${last:-starting}" "$lines" "$kb"
}
# The line of apt that says what went wrong: the first "E:" line, else the first "Err:" line, else its last line.
apt_error_line() {
	local line
	line=$(tr '\r' '\n' <"$STATE/apt.log" 2>/dev/null | grep -m 1 '^E: ')
	[ -n "$line" ] || line=$(tr '\r' '\n' <"$STATE/apt.log" 2>/dev/null | grep -m 1 '^Err:')
	[ -n "$line" ] || line=$(tr '\r' '\n' <"$STATE/apt.log" 2>/dev/null | grep -v '^ *$' | tail -n 1)
	printf '%s' "$line" | safe_text 110
}

install_packages() {
	local need="$1"
	part_begin install 1 "Installing $need"
	say "@@ section install"
	say "@@ kv packages=$need"
	# A cancel (TERM) while the packages go in must not cut apt or dpkg in half: that leaves the package system broken ("dpkg was
	# interrupted") and the box's own security updates fail. The unit's KillMode=mixed sends the TERM to the signal shell only, which
	# writes $STATE/cancel and passes the TERM on to this worker. Here TERM, INT and HUP are IGNORED (not trapped: an ignored signal
	# needs no handler and stays ignored in the programs this starts, apt and dpkg), and the worker looks at $STATE/cancel when the
	# installation is over: it ends itself then, with the default action of TERM, and the signal shell finishes the cancel.
	trap '' TERM INT HUP
	local smartd_before=0
	case " $need " in *" smartmontools "*) smartd_unit_known && smartd_before=1 ;; esac
	# the names come from the fixed list above, never from the request
	# apt writes into a FILE, never into a pipe: a pipe that is closed early (a size cap, a reader that ended) makes every later write
	# of apt-get, dpkg and the maintainer scripts fail, and dpkg treats that as fatal in the middle of an installation (packages
	# half unpacked, "dpkg --configure -a" needed). The report gets the filtered, capped text after apt is over. While it runs the
	# status shows its last line and how much was downloaded, so a long installation on a slow line does not look hung.
	rm -f "$STATE/apt.rc" "$STATE/apt.log"
	(
		trap '' TERM INT HUP
		DEBIAN_FRONTEND=noninteractive apt-get -q -o DPkg::Lock::Timeout=300 -o APT::Color=0 update
		# shellcheck disable=SC2086
		DEBIAN_FRONTEND=noninteractive apt-get -q -y --no-install-recommends -o DPkg::Lock::Timeout=300 -o APT::Color=0 install $need
		echo $? >"$STATE/apt.rc"
	) >"$STATE/apt.log" 2>&1 &
	local apt_pid=$!
	while kill -0 "$apt_pid" 2>/dev/null; do
		part_progress 0 "Installing $need: $(apt_activity)"
		sleep 1
	done
	wait "$apt_pid" 2>/dev/null
	local rc
	rc=$(cat "$STATE/apt.rc" 2>/dev/null)
	isnum "${rc:-x}" || rc=1
	say "@@ begin raw apt"
	rawfilter 40000 <"$STATE/apt.log" >>"$OUT"
	say "@@ end raw apt"
	kv apt_exit "$rc"
	APT_LINE=""
	if [ "$rc" -ne 0 ]; then
		APT_LINE=$(apt_error_line)
		[ -z "$APT_LINE" ] || kv apt_error "$APT_LINE"
	fi
	rm -f "$STATE/apt.rc" "$STATE/apt.log"
	# Installing smartmontools starts smartd on Debian, which then watches every drive and mails root. When this check brought the
	# package, it switches the service off again; a smartmontools that was there before is not touched.
	if [ "$smartd_before" = 0 ]; then
		case " $need " in
		*" smartmontools "*)
			if systemctl disable --now smartmontools.service >/dev/null 2>&1; then kv smartd_disabled 1; else kv smartd_disabled 0; fi
			;;
		esac
	fi
	# the default action again (the order matters: first the signals work again, then the file is read; a TERM that came before
	# wrote the file first, a TERM that comes after ends the worker)
	trap - TERM INT HUP
	if [ -e "$STATE/cancel" ]; then
		kv cancelled_after_install 1
		kill -TERM "$$"
		sleep 5
	fi
	return "$rc"
}
# whether Debian's smartmontools service is already known to systemd (the package was there before this check)
smartd_unit_known() {
	local state
	state=$(systemctl show -p LoadState --value smartmontools.service 2>/dev/null)
	[ "$state" = loaded ]
}

# ---- sizes (the same numbers as hwDiskTestBytes and hwMemoryTestBytes in packages/shared/src/hwcheck.ts) ---------------------------
max() { if [ "$1" -ge "$2" ]; then echo "$1"; else echo "$2"; fi; }
min() { if [ "$1" -le "$2" ]; then echo "$1"; else echo "$2"; fi; }

# disk_target_mib <mode> <free_mib>: what the test writes; 0 when there is no room
disk_target_mib() {
	local mode="$1" free="$2" reserve size floor
	if [ "$mode" = full ]; then floor="$FULL_RESERVE_MIB"; else floor="$QUICK_RESERVE_MIB"; fi
	reserve=$(max $((free / 10)) "$floor")
	size=$((free - reserve))
	[ "$mode" != quick ] || size=$(min "$size" "$QUICK_MIB")
	if [ "$size" -ge "$DISK_MIN_MIB" ]; then echo "$size"; else echo 0; fi
}
disk_reserve_mib() {
	local mode="$1" free="$2" floor
	if [ "$mode" = full ]; then floor="$FULL_RESERVE_MIB"; else floor="$QUICK_RESERVE_MIB"; fi
	max $((free / 10)) "$floor"
}
# mem_target_mib <avail_mib>
mem_target_mib() {
	local avail="$1" reserve size
	reserve=$(max $((avail / 5)) "$MEM_RESERVE_MIB")
	size=$((avail - reserve))
	[ "$MEM_MAX_MIB" -eq 0 ] || size=$(min "$size" "$MEM_MAX_MIB")
	if [ "$size" -ge "$MEM_MIN_MIB" ]; then echo "$size"; else echo 0; fi
}

meminfo_kb() { sed -n "s/^$1:[[:space:]]*\([0-9][0-9]*\) kB.*/\1/p" "$PROC/meminfo" 2>/dev/null | head -n 1; }
# df_mib <path> <column: 2 total, 4 available>: the numbers of `df -P -k` in MiB
df_mib() {
	local kb
	kb=$(df -P -k "$1" 2>/dev/null | awk -v c="$2" 'NR == 2 { print $c }')
	isnum "${kb:-x}" || kb=0
	echo $((kb / 1024))
}

# ---- memory ----------------------------------------------------------------------------------------------------------------
MEM_MIB=0
DISK_MIB=0
plan() {
	local total avail
	total=$(meminfo_kb MemTotal)
	avail=$(meminfo_kb MemAvailable)
	[ -n "$avail" ] || avail=$(meminfo_kb MemFree)
	isnum "${total:-x}" || total=0
	isnum "${avail:-x}" || avail=0
	MEM_TOTAL_KB="$total"
	MEM_AVAIL_KB="$avail"
	MEM_MIB=$(mem_target_mib $((avail / 1024)))
	mkdir -p "$FILES" && chmod 0700 "$FILES"
	DISK_FREE_MIB=$(df_mib "$FILES" 4)
	DISK_TOTAL_MIB=$(df_mib "$FILES" 2)
	DISK_MIB=$(disk_target_mib "$REQ_disk" "$DISK_FREE_MIB")
	TOTAL_W=0
	has_part memory && TOTAL_W=$((TOTAL_W + 30 + MEM_MIB * 180 / 1024))
	has_part disk && TOTAL_W=$((TOTAL_W + 150 + DISK_MIB * 8 / 1024))
	has_part cpu && TOTAL_W=$((TOTAL_W + 180))
	[ "$INSTALLED" = 0 ] || TOTAL_W=$((TOTAL_W + 60))
	[ "$TOTAL_W" -gt 0 ] || TOTAL_W=1
}

# mem_position <memtester output>: " (Bit Flip, testing 212)": the test that runs and the last position memtester printed in it
# (it writes "setting N" and "testing N" over each other with backspaces); empty while there is none
mem_position() {
	local text name pos
	text=$(tr '\010\015' '\n' <"$1" 2>/dev/null)
	pos=$(printf '%s\n' "$text" | sed -n -E 's/.*(setting|testing) +([0-9]+).*/\1 \2/p' | tail -n 1)
	name=$(printf '%s\n' "$text" | sed -n -E 's/^ *([A-Za-z0-9][A-Za-z0-9 -]*[A-Za-z0-9]) *: .*/\1/p' | tail -n 1 | safe_text 30)
	if [ -n "$name" ] && [ -n "$pos" ]; then
		printf ' (%s, %s)' "$name" "$pos"
	elif [ -n "$name$pos" ]; then
		printf ' (%s%s)' "$name" "$pos"
	fi
}

run_memory() {
	local w=$((30 + MEM_MIB * 180 / 1024))
	part_begin memory "$w" "Testing memory"
	say "@@ section memory"
	kv mem_total_kb "$MEM_TOTAL_KB"
	kv mem_avail_kb "$MEM_AVAIL_KB"
	kv mem_tested_mib "$MEM_MIB"
	if command -v dmidecode >/dev/null 2>&1; then
		emit_raw dmidecode "$RAW_CAP" dmidecode -t memory
	else
		kv dmidecode missing
	fi
	if [ "$MEM_MIB" -eq 0 ]; then
		kv memtester skipped
		say "@@ end section memory"
		part_end
		return 0
	fi
	local out="$STATE/memtester.tmp" pid rc oks
	: >"$out"
	memtester "${MEM_MIB}M" 1 >"$out" 2>&1 &
	pid=$!
	while kill -0 "$pid" 2>/dev/null; do
		oks=$(tr '\010\015' '\n' <"$out" 2>/dev/null | grep -c '^ok$')
		# One memtester test on a big memory takes longer than the watchdog's limit (Bit Flip makes 512 passes over it), and the
		# count of finished tests stays the same all that time. memtester's position inside the test changes every few seconds, so
		# it goes into the message: a hung memtester still shows the same text, a working one never does.
		part_progress $((oks * 100 / 18)) "Testing memory: $oks of 18 tests done$(mem_position "$out")"
		sleep 1
	done
	wait "$pid"
	rc=$?
	say "@@ begin raw memtester"
	tr '\010\015' '\n' <"$out" | grep -v '^$' | rawfilter "$RAW_CAP" >>"$OUT"
	say "@@ end raw memtester"
	kv memtester_exit "$rc"
	rm -f "$out"
	say "@@ end section memory"
	part_end
}

# ---- disk ------------------------------------------------------------------------------------------------------------------
gen_stream() { # <index> <bytes>: the pattern of a file: AES-CTR keystream with the file's index in the high half of the counter
	local iv
	iv=$(printf '%016x%016x' "$1" 0)
	head -c "$2" /dev/zero | openssl enc -aes-128-ctr -K "$KEY" -iv "$iv" 2>/dev/null
}
DIRECT=0
REREAD_MAX=16 # how many wrong files are read a second time before the rest are no longer looked at twice
# read_kind <cmp output> <dd's error line>: what a file that did not compare equal was: mismatch (other data), io_error (the drive
# said so), short (fewer bytes, no error from dd) or read_error (dd failed for another reason: nothing about the disk)
read_kind() {
	case "$1" in
	*differ*) echo mismatch ;;
	*)
		case "$2" in
		*"Input/output error"*) echo io_error ;;
		"") echo short ;;
		*) echo read_error ;;
		esac
		;;
	esac
}
# read_file <path> <mib>: exactly <mib> MiB of the file; dd's own error line goes to read.err (one file at a time)
read_file() {
	if [ "$DIRECT" = 1 ]; then
		dd if="$1" bs=1048576 count="$2" iflag=direct status=none 2>"$STATE/read.err"
	else
		dd if="$1" bs=1048576 count="$2" status=none 2>"$STATE/read.err"
	fi
}
# size_text <mib>: "512 MiB" or "12 GiB", for the messages that show how far a part is
size_text() {
	if [ "$1" -ge 10240 ]; then echo "$(($1 / 1024)) GiB"; else echo "$1 MiB"; fi
}
# the first line of a tool's error file, safe to put in the report
first_line() { # <file> <chars>
	grep -v '^$' "$1" 2>/dev/null | head -n 1 | tr -cd 'A-Za-z0-9 :._/-' | head -c "$2"
}
# drop_caches: the page cache is emptied (0), or it could not be or was not asked for (1)
drop_caches() {
	[ "$DROP_CACHES" = 1 ] || return 1
	echo 3 >"$DROP_FILE" 2>/dev/null
}

smart_all() { # the readings of every drive smartctl finds, each in its own block
	local line dev kind n=0
	say "@@ begin raw smartscan"
	smartctl --scan 2>&1 | rawfilter 20000 >>"$OUT"
	say "@@ end raw smartscan"
	smartctl --scan 2>/dev/null | while IFS= read -r line; do
		# shellcheck disable=SC2086  # the words of one line of smartctl --scan
		set -- $line
		dev="${1:-}"
		kind=""
		[ "${2:-}" != "-d" ] || kind="${3:-}"
		case "$dev" in /dev/*) ;; *) continue ;; esac
		case "$dev" in *[!A-Za-z0-9/_-]* | *..*) continue ;; esac
		case "$kind" in *[!a-z0-9,+]*) continue ;; esac
		n=$((n + 1))
		[ "$n" -le 16 ] || break
		say "@@ begin smart $dev"
		if [ -n "$kind" ]; then
			smartctl --json -a -d "$kind" "$dev" 2>&1 | rawfilter "$SMART_CAP" >>"$OUT"
		else
			smartctl --json -a "$dev" 2>&1 | rawfilter "$SMART_CAP" >>"$OUT"
		fi
		say "@@ end smart $dev"
	done
}

run_disk() {
	local w=$((150 + DISK_MIB * 8 / 1024))
	part_begin disk "$w" "Reading SMART"
	say "@@ section disk"
	kv disk_mode "$REQ_disk"
	kv disk_fs_total_mib "$DISK_TOTAL_MIB"
	kv disk_free_mib "$DISK_FREE_MIB"
	kv disk_planned_mib "$DISK_MIB"
	kv disk_file_mib "$FILE_MIB"
	smart_all
	part_progress 5

	local sizes="$STATE/sizes.tmp" stopped=none written=0 idx=0 left size need free floor rc pipe_rc gen_rc write_error=""
	: >"$sizes"
	if [ "$DISK_MIB" -eq 0 ]; then
		kv disk_test skipped
		say "@@ end section disk"
		part_end
		return 0
	fi
	if tool_missing openssl; then
		kv disk_test skipped_no_openssl
		say "@@ end section disk"
		part_end
		return 0
	fi
	if dd if=/dev/zero of="$FILES/probe" bs=4096 count=1 oflag=direct 2>/dev/null; then DIRECT=1; fi
	rm -f "$FILES/probe"
	kv disk_direct "$DIRECT"
	# What kind of file system the files are on: ZFS and the memory file systems keep their own cache that neither O_DIRECT nor
	# drop_caches reaches, so a read back from them proves nothing about the disk. (`stat -f -c` is GNU; an answer that is not one
	# word of letters and digits counts as not known.)
	local fstype
	fstype=$(stat -f -c %T "$FILES" 2>/dev/null | head -n 1 | tr -cd 'a-z0-9_.-')
	kv disk_fstype "${fstype:-unknown}"
	local dropped=0

	# the writing stops when this little would stay free: half the reserve, never less than FLOOR_MIN_MIB
	floor=$(max $(($(disk_reserve_mib "$REQ_disk" "$DISK_FREE_MIB") / 2)) "$FLOOR_MIN_MIB")
	kv disk_floor_mib "$floor"
	left="$DISK_MIB"
	ST_message="Writing test files"
	local t0
	t0=$(now)
	while [ "$left" -gt 0 ]; do
		size=$(min "$left" "$FILE_MIB")
		free=$(df_mib "$FILES" 4)
		if [ $((free - size)) -lt "$floor" ]; then
			stopped=space
			break
		fi
		# conv=fsync: a write that the disk refuses later (full, a drive that fails) is reported here and not lost in the cache; a file
		# counts as written only when dd finished it and synced it
		gen_stream "$idx" $((size * 1048576)) | dd of="$FILES/f$idx" bs=1048576 conv=fsync status=none 2>"$STATE/write.err"
		pipe_rc="${PIPESTATUS[*]}"
		gen_rc="${pipe_rc%% *}"
		rc="${pipe_rc##* }"
		if [ "$rc" -ne 0 ] || [ "$gen_rc" -ne 0 ]; then
			# What went wrong, in the tool's words. Only a full disk is "the disk filled up" (the free space was taken by someone else:
			# not a finding about the disk); an input/output error is the drive itself saying no; anything else is an error the test
			# cannot explain. A file that was not written whole is not part of the comparison: it is removed.
			write_error=$(first_line "$STATE/write.err" 160)
			if [ "$rc" -eq 0 ]; then write_error="The test data could not be made"; fi
			[ -n "$write_error" ] || write_error="dd stopped with code $rc"
			case "$write_error" in
			*"No space left"* | *"Disk quota exceeded"*) stopped=enospc ;;
			*"Input/output error"*) stopped=io_error ;;
			*) stopped=write_error ;;
			esac
			rm -f "$FILES/f$idx"
			break
		fi
		echo "$idx $size" >>"$sizes"
		written=$((written + size))
		left=$((left - size))
		idx=$((idx + 1))
		# the message changes with every file: neod stops a check that shows the same thing for half an hour, and a long full test of
		# a big slow disk must show that it moves
		ST_message="Writing test files: $(size_text "$written") of $(size_text "$DISK_MIB")"
		part_progress $((5 + 40 * written / DISK_MIB))
	done
	sync
	local t1
	t1=$(now)
	kv disk_write_seconds $((t1 - t0))
	kv disk_written_mib "$written"
	kv disk_stopped "$stopped"
	[ -z "$write_error" ] || kv disk_write_error "$write_error"
	if [ "$DROP_CACHES" = 1 ]; then
		if drop_caches; then dropped=1; else kv disk_cache_not_dropped 1; fi
	fi
	# A file system may take a direct write and give a wrong answer to a direct read of what was written (an error, or data that is
	# not the data) without anything being wrong with the disk. So the first file is read the way the read back will read it, with
	# the real block size and all of it, and compared with the pattern. If that is not right the files are read the usual way, and
	# the result counts as proof only when the page cache was really dropped. A drive that answers with an input/output error is
	# not a reason to read differently: that is a finding, and the read back reports it.
	if [ "$DIRECT" = 1 ] && [ "$written" -gt 0 ]; then
		local probe_idx probe_size probe_out probe_text
		read -r probe_idx probe_size <"$sizes"
		if ! probe_out=$(cmp -- <(gen_stream "$probe_idx" $((probe_size * 1048576))) <(read_file "$FILES/f$probe_idx" "$probe_size") 2>&1); then
			probe_text=$(first_line "$STATE/read.err" 120)
			[ -n "$probe_text" ] || probe_text=$(printf '%s' "$probe_out" | head -n 1 | tr -cd 'A-Za-z0-9 :._/-' | head -c 120)
			case "$probe_text" in
			*"Input/output error"*) ;;
			*)
				DIRECT=0
				kv disk_direct_read_failed "$probe_text"
				# the cache once more: nothing the failed reads touched may answer
				dropped=0
				if drop_caches; then dropped=1; fi
				;;
			esac
		fi
	fi
	# "verified": the read back came from the disk. Direct reads that gave the right data bypass the page cache; a cache that was
	# dropped is gone. Neither works on ZFS (the ARC) or in memory. Anything else is "unverified": the result then proves nothing
	# about the disk.
	local cache=unverified
	if [ "$DIRECT" = 1 ] || [ "$dropped" = 1 ]; then cache=verified; fi
	case "$fstype" in zfs | tmpfs | ramfs) cache=unverified ;; esac

	# read back what was written and compare it with the pattern; every file, so that a hole in the middle is seen. A file that
	# differs, is short, or that the drive could not read (input/output error) is wrong; a read that failed for another reason says
	# nothing about the disk and is reported as an error of its own.
	ST_message="Reading the test files back"
	local verified=0 first_bad="" bad_off=0 bad_kind="" read_idx read_size at out t2 done_mib=0 logged_ok=0 logged_bad=0
	local kind rerr read_errors=0 first_read_error="" logged_err=0 rereads=0 reread_ok=0 was_direct
	t2=$(now)
	while read -r read_idx read_size; do
		[ -n "$read_idx" ] || continue
		if out=$(cmp -- <(gen_stream "$read_idx" $((read_size * 1048576))) <(read_file "$FILES/f$read_idx" "$read_size") 2>&1); then
			verified=$((verified + read_size))
			# a full test of a big disk has thousands of files: the first ones are named, the rest are only counted
			logged_ok=$((logged_ok + 1))
			[ "$logged_ok" -gt 64 ] || say "@@ kv file=$read_idx mib=$read_size result=ok"
		else
			rerr=$(first_line "$STATE/read.err" 120)
			kind=$(read_kind "$out" "$rerr")
			# A second look before a disk is called wrong (until the first wrong file is confirmed): a read that went wrong and is
			# right when it is done again says nothing certain about the disk (a direct read that misbehaves, a transient error of a
			# cable or a bus): it is counted (disk_reread_ok), the file is not counted as verified, and the result says "worth watching". A file that is wrong again, whatever
			# the way, is wrong: that is the disk. After a direct read that went wrong the second read is the usual one, and only when
			# the cache could be dropped for it (else the cache would answer with what was written).
			if [ "$kind" != read_error ] && [ -z "$first_bad" ]; then
				if [ "$rereads" -ge "$REREAD_MAX" ]; then
					kind=read_error
					rerr="Wrong, and not read again (too many files to look at twice)"
				else
					rereads=$((rereads + 1))
					# the second read of a slow, sick drive is as long as the first: the status shows it, so the watchdog of neod sees a
					# message that changed (and the owner sees why it takes long)
					ST_message="Reading the test files back: file $read_idx again ($(size_text "$done_mib") of $(size_text "$written") done)"
					write_status
					was_direct="$DIRECT"
					if [ "$DIRECT" = 1 ]; then
						if drop_caches; then DIRECT=0; fi
					else
						drop_caches || true
					fi
					if cmp -s -- <(gen_stream "$read_idx" $((read_size * 1048576))) <(read_file "$FILES/f$read_idx" "$read_size"); then
						kind=reread_ok
						reread_ok=$((reread_ok + 1))
					fi
					DIRECT="$was_direct"
				fi
			fi
			if [ "$kind" = reread_ok ]; then
				# wrong once, right when read again: not proof against the disk, and not counted as verified
				logged_err=$((logged_err + 1))
				[ "$logged_err" -gt 64 ] || say "@@ kv file=$read_idx mib=$read_size result=reread"
			elif [ "$kind" = read_error ]; then
				read_errors=$((read_errors + 1))
				logged_err=$((logged_err + 1))
				[ "$logged_err" -gt 64 ] || say "@@ kv file=$read_idx mib=$read_size result=error"
				[ -n "$first_read_error" ] || first_read_error="$rerr"
			else
				case "$out" in
				*EOF*) at=$(printf '%s' "$out" | sed -n 's/.*after byte \([0-9][0-9]*\).*/\1/p') ;;
				*) at=$(printf '%s' "$out" | sed -n 's/.*byte \([0-9][0-9]*\).*/\1/p') ; at=$(( ${at:-1} - 1 )) ;;
				esac
				isnum "${at:-x}" || at=0
				logged_bad=$((logged_bad + 1))
				[ "$logged_bad" -gt 256 ] || say "@@ kv file=$read_idx mib=$read_size result=bad at=$at"
				if [ -z "$first_bad" ]; then
					first_bad="$read_idx"
					bad_kind="$kind"
					bad_off=$((read_idx * FILE_MIB * 1048576 + at))
					# what dd said while reading the first wrong file and what cmp said: a read error is not a wrong block
					kv disk_first_bad_dd "$rerr"
					kv disk_first_bad_cmp "$(printf '%s' "$out" | head -n 1 | tr -cd 'A-Za-z0-9 :._/-' | head -c 120)"
				fi
				# a drive that said "input/output error" anywhere is named as such, whatever the first wrong file was
				[ "$kind" != io_error ] || bad_kind=io_error
			fi
		fi
		done_mib=$((done_mib + read_size))
		ST_message="Reading the test files back: $(size_text "$done_mib") of $(size_text "$written")"
		part_progress $((45 + 40 * done_mib / (written > 0 ? written : 1)))
	done <"$sizes"
	kv disk_verified_mib "$verified"
	[ "$rereads" -eq 0 ] || kv disk_rereads "$rereads"
	[ "$reread_ok" -eq 0 ] || kv disk_reread_ok "$reread_ok"
	kv disk_read_seconds $(($(now) - t2))
	kv disk_cache "$cache"
	if [ -n "$first_bad" ]; then
		kv disk_readback bad
		kv disk_bad_at "$bad_off"
		kv disk_bad_kind "$bad_kind"
	elif [ "$read_errors" -gt 0 ]; then
		kv disk_readback error
		kv disk_read_error "$first_read_error"
	elif [ "$written" -le 0 ]; then
		# nothing was written (the free space went before the first file): there was nothing to read back
		kv disk_readback none
	elif [ "$reread_ok" -gt 0 ]; then
		# every file came back right in the end, but some only on the second read: not proven bad, worth watching
		kv disk_readback unstable
	else
		kv disk_readback ok
	fi

	# speed with fio on the first test file (read, then write over it: the pattern is no longer needed)
	if [ -f "$FILES/f0" ] && command -v fio >/dev/null 2>&1; then
		local fsize
		fsize=$(sed -n '1s/^[0-9]* //p' "$sizes")
		isnum "${fsize:-x}" || fsize=1
		ST_message="Measuring speed"
		part_progress 88
		emit_raw fio_read "$RAW_CAP" fio --name=neo-read --filename="$FILES/f0" --rw=read --bs=1M --size="${fsize}M" \
			--direct="$DIRECT" --runtime="$FIO_S" --output-format=json
		part_progress 94
		emit_raw fio_write "$RAW_CAP" fio --name=neo-write --filename="$FILES/f0" --rw=write --bs=1M --size="${fsize}M" \
			--direct="$DIRECT" --end_fsync=1 --runtime="$FIO_S" --output-format=json
	else
		kv fio missing
	fi
	rm -f "$sizes" "$STATE/read.err" "$STATE/write.err"
	clean_files
	say "@@ end section disk"
	part_end
}

# ---- processor -------------------------------------------------------------------------------------------------------------
sample_mhz() {
	local sum=0 n=0 f v
	for f in "$SYS"/devices/system/cpu/cpu[0-9]*/cpufreq/scaling_cur_freq; do
		[ -r "$f" ] || continue
		v=$(cat "$f" 2>/dev/null)
		isnum "${v:-x}" || continue
		sum=$((sum + v))
		n=$((n + 1))
	done
	if [ "$n" -gt 0 ]; then
		echo $((sum / n / 1000))
		return
	fi
	awk -F: '/^cpu MHz/ { s += $2; n++ } END { if (n > 0) printf "%d\n", s / n; else print "-" }' "$PROC/cpuinfo" 2>/dev/null
}
sample_temp() { # the highest temperature of the thermal zones and hwmon sensors, in millidegrees
	local best="" f v
	for f in "$SYS"/class/thermal/thermal_zone*/temp "$SYS"/class/hwmon/hwmon*/temp*_input; do
		[ -r "$f" ] || continue
		v=$(cat "$f" 2>/dev/null)
		isnum "${v:-x}" || continue
		if [ -z "$best" ] || [ "$v" -gt "$best" ]; then best="$v"; fi
	done
	echo "${best:--}"
}
throttle_count() {
	local sum=0 n=0 f v
	for f in "$SYS"/devices/system/cpu/cpu[0-9]*/thermal_throttle/*_throttle_count; do
		[ -r "$f" ] || continue
		v=$(cat "$f" 2>/dev/null)
		isnum "${v:-x}" || continue
		sum=$((sum + v))
		n=$((n + 1))
	done
	echo "$n $sum"
}

run_cpu() {
	part_begin cpu 180 "Testing the processor"
	say "@@ section cpu"
	local threads model cores
	threads=$(getconf _NPROCESSORS_ONLN 2>/dev/null)
	isnum "${threads:-x}" || threads=1
	model=$(sed -n 's/^model name[[:space:]]*:[[:space:]]*//p' "$PROC/cpuinfo" 2>/dev/null | head -n 1 | tr -cd 'A-Za-z0-9 ()@.,_/-')
	cores=$(awk -F: '/^physical id/ { p = $2 } /^core id/ { seen[p ":" $2] = 1 } END { n = 0; for (k in seen) n++; print n }' "$PROC/cpuinfo" 2>/dev/null)
	isnum "${cores:-x}" || cores=0
	[ "$cores" -gt 0 ] || cores="$threads"
	kv cpu_model "${model:-unknown}"
	kv cpu_threads "$threads"
	kv cpu_cores "$cores"
	local before after
	before=$(throttle_count)
	part_progress 5 "Processor, one thread"
	emit_raw sysbench_single "$RAW_CAP" sysbench cpu --threads=1 --time="$CPU_SINGLE_S" run

	part_progress 20 "Processor, all threads under load"
	: >"$SAMPLES"
	(
		local t=0
		while :; do
			t=$((t + 1))
			printf '@@ sample t=%s mhz=%s temp_mc=%s\n' "$t" "$(sample_mhz)" "$(sample_temp)" >>"$SAMPLES"
			sleep 1
		done
	) &
	local sampler=$!
	sysbench cpu --threads="$threads" --time="$CPU_MULTI_S" run >"$STATE/sysbench.tmp" 2>&1 &
	local pid=$! rc elapsed=0
	while kill -0 "$pid" 2>/dev/null; do
		elapsed=$((elapsed + 1))
		part_progress $((20 + 75 * elapsed / (CPU_MULTI_S > 0 ? CPU_MULTI_S : 1)))
		sleep 1
	done
	wait "$pid"
	rc=$?
	kill "$sampler" 2>/dev/null
	wait "$sampler" 2>/dev/null
	say "@@ begin raw sysbench_multi"
	rawfilter "$RAW_CAP" <"$STATE/sysbench.tmp" >>"$OUT"
	say "@@ end raw sysbench_multi"
	kv sysbench_multi_exit "$rc"
	grep '^@@ sample ' "$SAMPLES" >>"$OUT"
	after=$(throttle_count)
	kv throttle_before "$before"
	kv throttle_after "$after"
	rm -f "$STATE/sysbench.tmp" "$SAMPLES"
	say "@@ end section cpu"
	part_end
}

# ---- the run ---------------------------------------------------------------------------------------------------------------
# `run`: what the unit starts. It only starts the worker and waits for it (see cancel_request); it is the shell that gets the TERM.
do_run() {
	umask 077
	mkdir -p "$STATE" || exit 2
	rm -f "$STATE/cancel"
	trap cancel_request TERM INT HUP
	"$BASH" "$0" work &
	WORKER=$!
	# a TERM that came before the worker existed
	[ "$CANCELLED" = 0 ] || kill -TERM "$WORKER" 2>/dev/null
	local rc
	while :; do
		wait "$WORKER"
		rc=$?
		# a trapped signal ends `wait` early (rc above 128) while the worker is still there: wait again
		kill -0 "$WORKER" 2>/dev/null || break
	done
	# a TERM that landed just as the worker ended on its own leaves the code of the interrupted wait (143) in rc: ask once more
	# for the worker's own (127 means the shell has already given it up, then rc stays)
	local own
	wait "$WORKER" 2>/dev/null
	own=$?
	[ "$own" = 127 ] || rc=$own
	# the worker was ended by a TERM (its own exit codes are 0, 2, 3 and 4)
	[ "$rc" != 143 ] || finish_cancel
	exit "$rc"
}

# `stop`: ExecStop of the unit (systemd runs it first on any stop: neod's cancel, `systemctl stop`, a shutdown). systemd sends ONE TERM
# and never another; a TERM that is lost (or that comes while the shell is not able to take it) must not make the stop take until
# TimeoutStopSec. So the TERM is sent again every 2 s until the script is gone. A repeated TERM does no harm: the signal shell ignores
# it once the cancel is under way, and during an installation of packages it is ignored by design. systemd's own TERM follows
# when this ends, and by then there is nobody to receive it.
do_stop() {
	local pid="${MAINPID:-}" n
	isnum "${pid:-x}" && [ "$pid" -gt 1 ] || exit 0
	while kill -0 "$pid" 2>/dev/null; do
		kill -TERM "$pid" 2>/dev/null
		# up to 2 s for it to end, looking every 0.2 s, so that a stop that works is not slowed down
		n=0
		while [ "$n" -lt 10 ] && kill -0 "$pid" 2>/dev/null; do
			sleep 0.2
			n=$((n + 1))
		done
	done
	exit 0
}

# `work`: the check itself, in a child of the shell above. No trap for TERM here (the default action ends it at once).
do_work() {
	umask 077
	mkdir -p "$STATE" || exit 2
	if ! read_request; then
		RUN=""
		ST_started=$(now)
		: >"$REPORT"
		end_run failed "The request was not valid"
		exit 2
	fi
	ST_started=$(now)
	clean_files
	rm -f "$STATE/samples.tmp" "$STATE/sizes.tmp" "$STATE/memtester.tmp" "$STATE/sysbench.tmp" "$STATE/read.err" "$STATE/write.err" \
		"$STATE/apt.log" "$STATE/apt.rc" "$STATE/report" "$STATE/smart.txt" "$STATE"/status.tmp.*
	if [ "$REQ_mode" = smart ]; then OUT="$SMARTTXT"; else OUT="$REPORT"; fi
	: >"$OUT"
	say "@@ neo-hwcheck 1"
	say "@@ run id=$RUN started=$ST_started mode=$REQ_mode parts=$PARTS disk=$REQ_disk"
	ST_state=running
	write_status

	local need
	need=$(needed_packages)
	if [ -n "$need" ]; then
		if [ "$REQ_install" != 1 ] || [ "$REQ_mode" = smart ]; then
			end_run failed "Needs $need; install it first"
			say "@@ end failed"
			exit 3
		fi
		TOTAL_W=60
		if ! install_packages "$need"; then
			clean_files
			end_run failed "The packages could not be installed${APT_LINE:+: $APT_LINE}"
			say "@@ end failed"
			exit 4
		fi
		INSTALLED=1
		DONE_W=60
	fi

	if [ "$REQ_mode" = smart ]; then
		part_begin disk 1 "Reading SMART"
		smart_all
		clean_files
		end_run "done" "SMART read"
		say "@@ end done"
		exit 0
	fi

	plan
	has_part memory && run_memory
	has_part disk && run_disk
	has_part cpu && run_cpu
	clean_files
	ST_part=""
	end_run "done" "Finished"
	say "@@ end done"
	exit 0
}

do_cleanup() {
	umask 077
	clean_files
	rm -f "$STATE/samples.tmp" "$STATE/sizes.tmp" "$STATE/memtester.tmp" "$STATE/sysbench.tmp" "$STATE/read.err" "$STATE/write.err" \
		"$STATE/apt.log" "$STATE/apt.rc" "$STATE/cancel" "$STATE"/status.tmp.*
	# a run that the system ended while it said "running" (killed, out of memory, power) did not finish
	if [ -f "$STATUS" ] && [ ! -L "$STATUS" ] && grep -q '^state=running$' "$STATUS" 2>/dev/null; then
		RUN=$(sed -n 's/^run=//p' "$STATUS" | head -n 1)
		ST_started=$(sed -n 's/^started=//p' "$STATUS" | head -n 1)
		isnum "${ST_started:-x}" || ST_started=0
		ST_percent=$(sed -n 's/^percent=//p' "$STATUS" | head -n 1)
		isnum "${ST_percent:-x}" || ST_percent=0
		ST_part=""
		end_run failed "The check stopped unexpectedly"
	fi
	exit 0
}

# After a power cut, a panic or a reboot the unit's own ExecStopPost never ran: the test files of a full disk test (a tenth of the
# disk is all that is left free) would stay until somebody starts the next check. neo-hwcheck-boot.service runs this at every boot,
# before any check can be started. It does nothing while the check unit itself is up (someone started this unit by hand later).
do_boot_cleanup() {
	local active
	active=$(systemctl show -p ActiveState --value neo-hwcheck.service 2>/dev/null)
	case "$active" in
	active | activating | deactivating | reloading) exit 0 ;;
	esac
	do_cleanup
}

case "$MODE_ARG" in
run) do_run ;;
work) do_work ;;
stop) do_stop ;;
cleanup) do_cleanup ;;
boot-cleanup) do_boot_cleanup ;;
*)
	echo "usage: run.sh run|stop|cleanup|boot-cleanup" >&2
	exit 2
	;;
esac
