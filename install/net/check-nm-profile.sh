#!/usr/bin/env bash
# Pure check: can the NetworkManager profile of NIC be copied onto a bridge without losing anything? Reads the terse
# output of `nmcli -t connection show uuid UUID` on stdin and prints nothing but exits 0 when br0 can take over. When
# the profile has something the renderer would drop silently, it exits 3 and prints, one per line, what it has and the
# exact nmcli command that removes it, so the owner can simplify the profile and run the installer again (or install with
# --skip-bridge). Nothing here touches the host.
#   nmcli -t connection show uuid UUID | check-nm-profile.sh UUID
set -euo pipefail

uuid="${1:-}"
[[ "$uuid" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || { echo "invalid profile uuid" >&2; exit 2; }

profile="$(cat)"

# The value of a key in the terse listing (the first line `key:value`), without surrounding blanks; `--` means unset.
value() {
	local v
	v="$(sed -n "s/^$1://p" <<<"$profile" | head -n 1)"
	v="${v#"${v%%[![:space:]]*}"}"
	v="${v%"${v##*[![:space:]]}"}"
	[ "$v" = -- ] && v=""
	printf '%s' "$v"
}

problems=0
say() {
	printf '%s\n' "$*"
	problems=1
}

# Addresses are separated by ", " (or "," when the listing is machine-made); only the first is copied.
addresses="$(value ipv4.addresses)"
if [ -n "$addresses" ]; then
	list=()
	while IFS= read -r address; do
		if [ -n "$address" ]; then list+=("$address"); fi
	done < <(tr ',' '\n' <<<"$addresses" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
	if [ "${#list[@]}" -gt 1 ]; then
		say "the profile has ${#list[@]} IPv4 addresses (${list[*]}) and br0 would keep only the first; remove the others first:"
		for extra in "${list[@]:1}"; do
			[[ "$extra" =~ ^[0-9.]+/[0-9]{1,2}$ ]] || { say "an address in the profile is not plain IPv4/prefix (\"$extra\"), simplify it by hand"; continue; }
			say "  nmcli connection modify uuid $uuid -ipv4.addresses $extra"
		done
	fi
fi

routes="$(value ipv4.routes)"
if [ -n "$routes" ]; then
	say "the profile has extra IPv4 routes ($routes) that br0 would not get; remove them first:"
	say "  nmcli connection modify uuid $uuid ipv4.routes \"\""
fi

search="$(value ipv4.dns-search)"
if [ -n "$search" ]; then
	say "the profile has a DNS search list ($search) that br0 would not get; remove it first:"
	say "  nmcli connection modify uuid $uuid ipv4.dns-search \"\""
fi

v6="$(value ipv6.method)"
if [ "$v6" = manual ]; then
	say "the profile has static IPv6 settings that br0 would not get; remove them first:"
	say "  nmcli connection modify uuid $uuid ipv6.method ignore ipv6.addresses \"\""
fi

if [ "$problems" -ne 0 ]; then
	echo "or run the installer with --skip-bridge and make br0 yourself"
	exit 3
fi
