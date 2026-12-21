#!/usr/bin/env bash
# shellcheck disable=SC2034
# Shared helpers of the preboot tools (neo-preboot, the system move, the in-place encryption). Sourced, never run.
# docs/encrypted-state.md. It sources the conversion helpers (common.sh) from its own folder when the installer put a copy there
# (stage 80: /usr/local/lib/neo/preboot/common.sh), otherwise from the source tree (install/tools/state-lock/common.sh).
#
# The promises of common.sh hold for every tool that sources this file: only a block device the operator names, only Linux and root, no
# stray test switches (NEO_CONV_* and NEO_PREBOOT_* are refused unless NEO_CONV_TESTING=1), typed confirmations that name the device, and a
# password only in a shell variable of the process and the stdin of cryptsetup. One deliberate exception: the in-place pass keeps the
# password in the root-only tmpfs file /run/neo-preboot/resume.key (0600) until the pass ends, because `cryptsetup reencrypt
# --resume-only` needs a passphrase after every restart (docs/encrypt-in-place.md).

PB_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$PB_LIB_DIR/common.sh" ]; then
	# shellcheck source=/dev/null
	. "$PB_LIB_DIR/common.sh"
else
	# shellcheck source=../tools/state-lock/common.sh
	. "$PB_LIB_DIR/../tools/state-lock/common.sh"
fi

PB_CONF=/etc/neo/preboot.conf
PB_DIR=/etc/neo/preboot
PB_RUN=/run/neo-preboot
PB_STATE=/var/lib/neo-preboot
PB_MAPPER=neo-root
PB_SSH_PORT=2222
# relative to the ESP
PB_ESP_JOURNAL=EFI/neod/inplace.json
PB_CONF_MAX_BYTES=1024

# pb_refuse_overrides: a stray NEO_PREBOOT_* variable must not redirect a real run (the tests set NEO_CONV_TESTING=1).
pb_refuse_overrides() {
	local name
	if [ "${NEO_CONV_TESTING:-}" = 1 ]; then return 0; fi
	while IFS= read -r name; do
		case "$name" in NEO_PREBOOT_*) conv_die "$name is set in the environment. These variables are for the tests; unset it." ;; esac
	done < <(compgen -e)
}

# pb_conf_get <file> <key>: the value of one key of the flat one-line JSON of preboot.conf (no jq: it is not on every host).
# Dies on a file larger than 1 KiB, a nested object or array, a duplicate key, a value outside ^[A-Za-z0-9._:-]*$ (a quote, a
# backslash, a space), or a missing key. Strings are printed without their quotes.
pb_conf_get() {
	local file="$1" key="$2" size out
	[ -f "$file" ] || conv_die "$file does not exist."
	size="$(wc -c <"$file" | tr -d ' ')"
	[ "$size" -le "$PB_CONF_MAX_BYTES" ] || conv_die "$file is larger than $PB_CONF_MAX_BYTES bytes."
	out="$(awk -v want="$key" '
		{ text = text " " $0 }
		END {
			gsub(/^[ \t]+|[ \t]+$/, "", text)
			if (substr(text, 1, 1) != "{" || substr(text, length(text), 1) != "}") exit 2
			body = substr(text, 2, length(text) - 2)
			if (body ~ /[{}\[\]]/) exit 3
			n = split(body, pairs, ",")
			found = 0
			for (i = 1; i <= n; i++) {
				pair = pairs[i]
				if (pair !~ /^[ \t]*"[A-Za-z0-9]+"[ \t]*:[ \t]*("[A-Za-z0-9._:-]*"|[0-9]+)[ \t]*$/) exit 4
				k = pair
				sub(/^[ \t]*"/, "", k)
				sub(/".*$/, "", k)
				v = pair
				sub(/^[^:]*:[ \t]*/, "", v)
				sub(/[ \t]+$/, "", v)
				gsub(/"/, "", v)
				if (k in seen) exit 5
				seen[k] = 1
				if (k == want) { value = v; found = 1 }
			}
			if (!found) exit 6
			print value
		}
	' "$file")" || conv_die "$file is not a valid preboot config, or has no key '$key'."
	printf '%s\n' "$out"
}

# pb_conf_write <file> <partUuid> <layout> <tailscale>: the preboot config, atomic (.new + mv + sync), 0644, no secrets. Refuses a partUuid that
# is not a lower-case GPT partition UUID, a layout other than fresh|inplace and a tailscale mode other than host|off.
pb_conf_write() {
	local file="$1" uuid="$2" layout="$3" ts="$4" at
	[[ "$uuid" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || conv_die "'$uuid' is not a partition UUID."
	case "$layout" in fresh | inplace) ;; *) conv_die "layout must be fresh or inplace." ;; esac
	case "$ts" in host | off) ;; *) conv_die "tailscale must be host or off." ;; esac
	at=$(($(conv_now) * 1000))
	(
		umask 022
		printf '{ "version": 1, "partUuid": "%s", "mapper": "%s", "layout": "%s", "sshPort": %s, "tailscale": "%s", "createdAt": %s }\n' \
			"$uuid" "$PB_MAPPER" "$layout" "$PB_SSH_PORT" "$ts" "$at" >"$file.new"
	) || conv_die "cannot write $file.new"
	chmod 0644 "$file.new"
	sync "$file.new" 2>/dev/null || sync
	mv -f "$file.new" "$file"
	sync "$file" 2>/dev/null || sync
}

# pb_device <conf>: the device the config names, /dev/disk/by-partuuid/<partUuid>. Dies when the UUID is not a UUID or the path is not a
# block device (a regular file counts only in the tests: NEO_CONV_TESTING=1 and NEO_PREBOOT_FILE_AS_DEVICE=1).
pb_device() {
	local conf="$1" uuid dev
	uuid="$(pb_conf_get "$conf" partUuid)" || exit 1
	[[ "$uuid" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || conv_die "$conf names no valid partition UUID."
	dev="$(conv_path "/dev/disk/by-partuuid/$uuid")"
	if [ -b "$dev" ]; then
		:
	elif [ "${NEO_CONV_TESTING:-}" = 1 ] && [ "${NEO_PREBOOT_FILE_AS_DEVICE:-}" = 1 ] && [ -e "$dev" ]; then
		:
	else
		conv_die "$dev is not a block device."
	fi
	printf '%s\n' "$dev"
}
