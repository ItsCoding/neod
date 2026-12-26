#!/usr/bin/env bash
# Renames this server: set-name.sh <name>. neo-helper starts it as root in a transient unit of its own (host.name.set,
# Settings > Date, time & name). Installed by stage 67 as /usr/local/lib/neo/host/set-name.sh. neod is restarted afterwards,
# by the helper, when the server asks for it.
#
# The order makes every stop between two steps harmless: a power cut or an error leaves a server that still resolves its own
# name (so sudo works without a warning) and whose panel still opens under the old name and the address. Running it again,
# with the same name or another, finishes the job; running it with the old name takes it back.
#   1. note what is being done          /etc/neo/host-rename (the names to drop at the end, so that a rerun knows them)
#   2. /etc/hosts gets BOTH names       the 127.0.1.1 line: the new one first, the old one still there
#   3. neo.env allows the new name too  NEO_ORIGINS: before every address that follows the server's name (plain http, and
#                                       Tailscale's https) the same with the new name
#   4. hostnamectl set-hostname
#   5. /etc/hosts drops the old name
#   6. forget the note
# No other line of either file changes. No address is ever taken out of NEO_ORIGINS: an earlier one may be in use, and a
# Tailscale name may have been set by hand. An https name of the owner's own (any https address that is not Tailscale's)
# stays as it is, also where it begins with the old name.
#
# A mounted file (neo.env of an encrypted server, mounted from the volume; a container) is written in place, which cannot
# happen at once. A whole, synced copy with the same owner and mode is laid down first, on the volume for a file of the
# volume, and removed after the write. A run that finds one finishes the write, and so does binds.sh when the volume is
# opened. A copy beside a file that holds something else is put aside (.neo-keep.aside).
#
# Exit: 0 done; 2 not a host name; 4 another run is at work; 5 cloud-init writes the hosts file (nothing was touched in
# these three); else a step failed.
set -euo pipefail
export LC_ALL=C
umask 022

# Test-only overrides: dropped unless NEO_NAME_TEST_MARKER names a file with this one line.
if [ "$(head -c 64 "${NEO_NAME_TEST_MARKER:-/nonexistent}" 2>/dev/null)" != "neo-name-test-only" ]; then
	unset NEO_NAME_HOSTS NEO_NAME_HOSTNAME NEO_NAME_ENV_FILE NEO_NAME_STATE NEO_NAME_LOCK NEO_NAME_CLOUD \
		NEO_NAME_BINDS NEO_NAME_LOCK_CONF NEO_NAME_STOP_AFTER
	PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
fi
HOSTS="${NEO_NAME_HOSTS:-/etc/hosts}"
HOSTNAME_FILE="${NEO_NAME_HOSTNAME:-/etc/hostname}"
ENV_FILE="${NEO_NAME_ENV_FILE:-/etc/neo/neo.env}"
STATE="${NEO_NAME_STATE:-/etc/neo/host-rename}"
LOCK="${NEO_NAME_LOCK:-/run/neo-set-name.lock}"
CLOUD="${NEO_NAME_CLOUD:-/etc/cloud}"
BINDS="${NEO_NAME_BINDS:-/srv/neo-state/binds}"
LOCK_CONF="${NEO_NAME_LOCK_CONF:-/etc/neo/state-lock.conf}"

fail() {
	echo "set-name: $1" >&2
	exit "${2:-1}"
}

# One label, lower case. Not a name /etc/hosts already gives to this computer, and not a number: a browser reads an address
# that ends in one as an IPv4 address.
valid_name() {
	[[ "$1" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || return 1
	case "$1" in localhost | ip6-localhost | ip6-loopback) return 1 ;; esac
	[[ ! "$1" =~ ^([0-9]+|0x[0-9a-f]*)$ ]]
}

[ $# -eq 1 ] || fail "usage: set-name.sh <name>" 2
name="$1"
valid_name "$name" || fail "that is not a host name" 2

# One run at a time, also when the caller of an earlier one has given up waiting for it.
exec 9>"$LOCK"
flock -n 9 || fail "another rename is still running: wait a moment and try again" 4

[ -f "$HOSTS" ] || fail "$HOSTS is not a file"
hosts="$(readlink -f "$HOSTS")"
env_file="$(readlink -f "$ENV_FILE")"

if [ -e "$LOCK_CONF" ] && [ -e "$env_file" ] && ! [ "$BINDS$env_file" -ef "$env_file" ]; then
	fail "this server is encrypted and $ENV_FILE is not the file of the encrypted volume: nothing was changed"
fi

# Where the whole copy of a file lies while it is written in place: beside it, or beside its source on the volume.
copy_of() {
	if [ -e "$BINDS$1" ] && [ "$BINDS$1" -ef "$1" ]; then
		printf '%s.neo-keep' "$BINDS$1"
	else
		printf '%s.neo-keep' "$1"
	fi
}

# $1 the file, $2 its whole copy: empty or cut off, or with the zero bytes a power cut can leave.
half_written() {
	local size
	size="$(stat -c %s "$1")"
	{ [ "$size" -lt "$(stat -c %s "$2")" ] && cmp -s -n "$size" "$1" "$2"; } ||
		[ "$(tr -d '\0' <"$1" | wc -c)" -ne "$size" ]
}

# A write that stopped half way left the whole copy: it goes in now. A copy beside a file that holds something else (not
# begun, or written since) is put aside: it may be the only whole one.
recover() {
	local copy
	copy="$(copy_of "$1")"
	rm -f "$copy.part"
	[ -f "$copy" ] || return 0
	if ! cmp -s "$1" "$copy"; then
		if ! half_written "$1" "$copy"; then
			mv -f "$copy" "$copy.aside"
			echo "set-name: $1 was not finished from its copy, which is now $copy.aside" >&2
			return 0
		fi
		cat "$copy" >"$1"
		sync "$1"
	fi
	rm -f "$copy"
}

recover "$hosts"
if [ -f "$env_file" ]; then recover "$env_file"; fi

# cloud-init writes the hosts file from its template at every start: the new name would be gone from it after a reboot,
# and sudo would not resolve the server's own name.
cloud_writes_hosts() {
	grep -q '^#.*manage_etc_hosts' "$hosts" && return 0
	grep -qsE "^[[:space:]]*manage_etc_hosts:[[:space:]]*[\"']?([Tt]rue|localhost|template)" \
		"$CLOUD/cloud.cfg" "$CLOUD"/cloud.cfg.d/*.cfg
}
if cloud_writes_hosts; then
	fail "cloud-init writes $HOSTS at every start of this server, so a new name would not last" 5
fi

trap 'rm -f "$(copy_of "$hosts").part" "$(copy_of "$env_file").part"' EXIT

# Where the new content of $1 is written: a file with its mode and owner, on the same volume.
new_for() {
	local part
	part="$(copy_of "$1").part"
	# inside $(), where `set -e` does not stop: a copy without the file's owner and mode must not be filled
	cp -p "$1" "$part" || return 1
	printf '%s' "$part"
}

# $1 the file, $2 what new_for gave, now filled. A new file is moved over it; a mounted one is written from the copy.
replace() {
	local file="$1" part="$2" copy="${2%.part}"
	[ -s "$part" ] || fail "refusing to empty $file"
	if cmp -s "$part" "$file"; then
		rm -f "$part"
		return 0
	fi
	sync "$part"
	if findmnt --mountpoint "$file" >/dev/null 2>&1; then
		mv -f "$part" "$copy"
		sync "$(dirname "$copy")"
		cat "$copy" >"$file"
		sync "$file"
		rm -f "$copy"
	else
		mv -f "$part" "$file"
		sync "$(dirname "$file")"
	fi
}

# $1 a small file of our own, $2 what it says.
put() {
	printf '%s' "$2" >"$1.neo-new"
	sync "$1.neo-new"
	mv -f "$1.neo-new" "$1"
	sync "$(dirname "$1")"
}

# For a test: stop as a power cut would, right after the named step.
stop_after() {
	if [ "${NEO_NAME_STOP_AFTER:-}" = "$1" ]; then exit 99; fi
}

# The first label, lower case.
short() {
	local label="${1%%.*}"
	printf '%s' "${label,,}"
}

# The names among the arguments that are not the new one: each once, never localhost.
others() {
	local out="" word
	for word in "$@"; do
		word="$(short "$word")"
		[[ "$word" =~ ^[a-z0-9_-]+$ ]] || continue
		case "$word" in "$name" | localhost) continue ;; esac
		case " $out " in *" $word "*) continue ;; esac
		out="${out:+$out }$word"
	done
	printf '%s' "$out"
}

# What the server is called now, and what an unfinished run noted.
current="$(awk '!/^[[:space:]]*(#|$)/ { print $1; exit }' "$HOSTNAME_FILE" 2>/dev/null || true)"
[ -n "$current" ] || current="$(hostname)"
current="$(short "$current")"
noted_to="" noted_was="" noted_from=""
if [ -f "$STATE" ]; then
	noted_to="$(sed -n 's/^to=//p' "$STATE")"
	noted_was="$(sed -n 's/^was=//p' "$STATE")"
	noted_from="$(sed -n 's/^from=//p' "$STATE" | tr '\n' ' ')"
fi
was="${noted_was:-$current}"

# shellcheck disable=SC2086 # lists of labels
stale="$(others $noted_from $noted_to $current)"

# The https names of the owner's own in the hosts file, which no rename touches.
own=""
if [ -f "$env_file" ]; then
	own="$(sed -n 's/^[[:space:]]*NEO_ORIGINS=//p' "$env_file" | tr -d "\"'" | tr ',' '\n' |
		sed -n 's|^[[:space:]]*https://\([A-Za-z0-9._-]*\).*|\1|p' | tr '[:upper:]' '[:lower:]' |
		grep '\.' | grep -v '\.ts\.net$' | tr '\n' ' ' || true)"
fi

# 1
put "$STATE" "$(printf 'to=%s\nwas=%s\nfrom=%s' "$name" "$was" "$stale")
"
stop_after state

# What the two rewrites share: `rest_of(word, old)` is what follows the old name in a word ("" or ".domain"), or "-" for a
# word that is not that name or is one of the owner's own.
AWK_COMMON='
function rest_of(word, old,   low) {
	low = tolower(word)
	if (low in keep) return "-"
	if (low == old) return ""
	if (index(low, old ".") == 1) return substr(word, length(old) + 1)
	return "-"
}
BEGIN {
	olds = split(stale, old_name, " ")
	split(own, mine, " ")
	for (m in mine) keep[mine[m]] = 1
}
'

# The hosts file with the 127.0.1.1 line rewritten: `add` puts the new name before the old ones, `drop` removes those.
hosts_with() {
	local part
	part="$(new_for "$hosts")" || exit 1
	awk -v mode="$1" -v name="$name" -v stale="$stale" -v own="$own" "$AWK_COMMON"'
	/^[[:space:]]*127\.0\.1\.1([[:space:]]|$)/ {
		found = 1
		comment = ""
		line = $0
		at = index(line, "#")
		if (at) { comment = " " substr(line, at); line = substr(line, 1, at - 1) }
		$0 = line
		split("", have)
		for (i = 2; i <= NF; i++) have[tolower($i)] = 1
		first = ""
		kept = ""
		for (i = 2; i <= NF; i++) {
			is_old = 0
			for (o = 1; o <= olds; o++) {
				rest = rest_of($i, old_name[o])
				if (rest == "-") continue
				is_old = 1
				if (mode == "add" && !((name tolower(rest)) in have)) {
					first = first " " name rest
					have[name tolower(rest)] = 1
				}
			}
			if (mode == "add" || !is_old) kept = kept " " $i
		}
		if (!(name in have)) first = first " " name
		words = first kept
		if (words == "") words = " " name
		print "127.0.1.1\t" substr(words, 2) comment
		next
	}
	{ print }
	END {
		if (!found) print "127.0.1.1\t" name (mode == "add" && stale != "" ? " " stale : "")
	}
	' "$hosts" >"$part"
	replace "$hosts" "$part"
}

# neo.env with NEO_ORIGINS rewritten: before each address that follows an old name stands the same with the new name, also
# one that was listed further back. Nothing is taken away. No name is kept out here: which addresses follow is decided per
# address, so an https one of the owner's own says nothing about the http one with the same host.
env_with_new() {
	[ -f "$env_file" ] || return 0
	local part
	part="$(new_for "$env_file")" || exit 1
	awk -v name="$name" -v stale="$stale" -v own="" "$AWK_COMMON"'
	/^[[:space:]]*NEO_ORIGINS=/ && !/\\$/ {
		at = index($0, "=")
		key = substr($0, 1, at)
		value = substr($0, at + 1)
		sub(/[[:space:]]+$/, "", value)
		quote = substr(value, 1, 1)
		if ((quote == "\"" || quote == "\047") && length(value) > 1 && substr(value, length(value)) == quote)
			value = substr(value, 2, length(value) - 2)
		else quote = ""
		count = split(value, entry, ",")
		# where each address is listed, and which ones were moved ahead
		split("", have)
		split("", moved)
		for (i = 1; i <= count; i++) {
			one = entry[i]
			gsub(/^[[:space:]]+|[[:space:]]+$/, "", one)
			have[tolower(one)] = i
		}
		out = ""
		written = 0
		changed = 0
		for (i = 1; i <= count; i++) {
			one = entry[i]
			gsub(/^[[:space:]]+|[[:space:]]+$/, "", one)
			if (tolower(one) in moved) continue
			ahead = ""
			if (one ~ /^https?:\/\/[A-Za-z0-9._-]+(:[0-9]+)?\/?$/) {
				colon = index(one, "://")
				scheme = substr(one, 1, colon + 2)
				host = substr(one, colon + 3)
				sub(/\/$/, "", host)
				port = ""
				colon = index(host, ":")
				if (colon) { port = substr(host, colon); host = substr(host, 1, colon - 1) }
				# not an address by number, and only what follows the name of the server
				if (host !~ /^[0-9]+(\.[0-9]+)*$/ && (tolower(scheme) == "http://" || tolower(host) ~ /\.ts\.net$/)) {
					for (o = 1; o <= olds; o++) {
						rest = rest_of(host, old_name[o])
						if (rest == "-") continue
						new = scheme name rest port
						low = tolower(new)
						if (low in moved || (low in have && have[low] <= i)) continue
						if (low in have) new = entry[have[low]]
						moved[low] = 1
						ahead = ahead new ","
						changed = 1
					}
				}
			}
			out = (written++ ? out "," : "") ahead entry[i]
		}
		if (changed) $0 = key quote out quote
	}
	{ print }
	' "$env_file" >"$part"
	replace "$env_file" "$part"
}

# 2
hosts_with add
stop_after hosts

# 3
env_with_new
stop_after origins

# 4
hostnamectl set-hostname -- "$name"
stop_after hostname

# 5
hosts_with drop
stop_after clean

# 6
rm -f "$STATE"
