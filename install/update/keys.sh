# shellcheck shell=bash disable=SC2034
# The release keys on the host (spec 3.7 "Keys on the host"): reading a key file's id, checking the folder a release ships against
# its pinned list, making the host's folder equal to it, and listing what is installed. Sourced by stage 78 and by cli.sh (and the
# tests); self-contained (no lib.sh). Nothing here reads a key's secret half or creates a key: a key reaches the host only through a
# release that an earlier key signed.

# Test-only overrides: dropped unless NEO_UPDATE_TEST_MARKER names a file with the line below (see lib.sh; keep the four lines equal).
if [ "$(head -c 64 "${NEO_UPDATE_TEST_MARKER:-/nonexistent}" 2>/dev/null)" != "neo-update-test-only" ]; then
	unset NEO_UPDATE_ROOT NEO_UPDATE_OPT NEO_UPDATE_STATE NEO_UPDATE_ENV NEO_UPDATE_SYSTEMD NEO_UPDATE_USER NEO_UPDATE_ROOT_UID \
		NEO_UPDATE_HEALTH_SECONDS NEO_UPDATE_HEALTH_AGAIN NEO_UPDATE_KEYS NEO_UPDATE_HOST_KEYS NEO_UPDATE_ROOT_DIR NEO_UPDATE_LIB_DIR
fi

# update_key_id <file>: the key id of a public key file as minisign shows it (the 8 id bytes reversed, 16 upper-case hex
# characters). Fails for anything that is not a two-line, SLH-DSA ("SL"), 42-byte key file of at most 1 KiB.
update_key_id() {
	local file="$1" line hex id k
	[ -f "$file" ] && [ ! -L "$file" ] || return 1
	[ "$(wc -c <"$file" | tr -d ' ')" -le 1024 ] || return 1
	[ "$(wc -l <"$file" | tr -d ' ')" -le 2 ] || return 1
	line="$(sed -n 2p "$file" | tr -d '\r')"
	# 42 bytes are exactly 56 base64 characters, without padding
	[[ "$line" =~ ^[A-Za-z0-9+/]{56}$ ]] || return 1
	hex="$(printf '%s' "$line" | base64 -d 2>/dev/null | od -An -v -tx1 | tr -d ' \n')" || return 1
	[ "${#hex}" -eq 84 ] || return 1
	[ "${hex:0:4}" = 534c ] || return 1
	id=""
	for k in 0 1 2 3 4 5 6 7; do id="${hex:$((4 + 2 * k)):2}$id"; done
	printf '%s' "$id" | tr 'a-f' 'A-F'
}

# update_shipped_key_lines <folder>: `<id> <path below the folder> <scope>` of every key file, sorted; fails (and says why on stderr)
# for anything in the folder that is not a regular `.pub` key file at the top or in nightly/.
update_shipped_key_lines() {
	local dir="$1" file rel scope id bad=0 found=""
	for file in "$dir"/* "$dir"/.[!.]* "$dir"/nightly/* "$dir"/nightly/.[!.]*; do
		[ -e "$file" ] || [ -L "$file" ] || continue
		rel="${file#"$dir"/}"
		case "$rel" in
		nightly)
			[ -d "$file" ] && [ ! -L "$file" ] || {
				echo "keys: nightly is not a folder" >&2
				bad=1
			}
			continue
			;;
		nightly/*) scope=nightly ;;
		*/*)
			echo "keys: $rel is in a folder that may not hold keys" >&2
			bad=1
			continue
			;;
		*) scope=any ;;
		esac
		if [ -L "$file" ] || [ ! -f "$file" ]; then
			echo "keys: $rel is not a regular file" >&2
			bad=1
			continue
		fi
		case "$rel" in *.pub) ;; *)
			echo "keys: $rel is not a .pub file" >&2
			bad=1
			continue
			;;
		esac
		id="$(update_key_id "$file")" || {
			echo "keys: $rel is not an SLH-DSA key file" >&2
			bad=1
			continue
		}
		found="$found$id $rel $scope"$'\n'
	done
	printf '%s' "$found" | LC_ALL=C sort
	return "$bad"
}

# update_check_shipped_keys <folder> <list>: the folder holds exactly the keys of the list (id, path and scope), no more and no
# less. The same rule as install/release/check-shipped-keys.mts, which the build runs; this one needs no Node and no repository.
update_check_shipped_keys() {
	local dir="$1" list="$2" have want
	[ -d "$dir" ] && [ ! -L "$dir" ] || {
		echo "keys: $dir is not a folder" >&2
		return 1
	}
	[ -f "$list" ] || {
		echo "keys: the list of trusted keys is missing" >&2
		return 1
	}
	have="$(update_shipped_key_lines "$dir")" || return 1
	want="$(grep -v '^[[:space:]]*#' "$list" | awk 'NF { print $1 " " $2 " " $3 }' | LC_ALL=C sort)"
	if [ "$have" != "$want" ]; then
		echo "keys: the keys of this release are not the keys of its trusted list" >&2
		return 1
	fi
}

# update_sync_keys <release's keys folder> <host's keys folder>: makes the host folder (and its nightly/) equal to the release's:
# keys are added, replaced and removed; root 0755 for folders and 0644 for files. A link in place of either folder is refused.
# Sets UPDATE_KEYS_CHANGED to 1 when something changed, else 0.
update_sync_keys() {
	local src="$1" dst="$2" new="$2.new" old="$2.old" file
	UPDATE_KEYS_CHANGED=0
	if [ -L "$dst" ] || [ -L "$dst/nightly" ]; then
		echo "keys: $dst is a symbolic link; remove it and run the installer again" >&2
		return 1
	fi
	rm -rf "$new"
	install -d -m 0755 -o root -g root "$new" "$new/nightly" || return 1
	for file in "$src"/*.pub; do
		[ -f "$file" ] && [ ! -L "$file" ] || continue
		install -m 0644 -o root -g root "$file" "$new/${file##*/}" || return 1
	done
	for file in "$src"/nightly/*.pub; do
		[ -f "$file" ] && [ ! -L "$file" ] || continue
		install -m 0644 -o root -g root "$file" "$new/nightly/${file##*/}" || return 1
	done
	if [ -d "$dst" ] && diff -r "$new" "$dst" >/dev/null 2>&1 &&
		[ -z "$(find "$dst" \( -type f ! -perm 0644 -o -type d ! -perm 0755 -o ! -uid "${NEO_UPDATE_ROOT_UID:-0}" \) -print 2>/dev/null)" ]; then
		rm -rf "$new"
		return 0
	fi
	rm -rf "$old"
	if [ -e "$dst" ]; then mv "$dst" "$old" || return 1; fi
	mv "$new" "$dst" || return 1
	rm -rf "$old"
	UPDATE_KEYS_CHANGED=1
}

# update_list_keys <folder> [<folder> ...]: one line per installed key, `<id> <name> <scope> <where>`; a folder named
# `nightly` in a path gives the scope `nightly`. Read only.
update_list_keys() {
	local dir file id scope where
	for dir in "$@"; do
		[ -d "$dir" ] && [ ! -L "$dir" ] || continue
		case "$dir" in */nightly) scope=nightly ;; *) scope=any ;; esac
		case "$dir" in "${NEO_UPDATE_HOST_KEYS:-/etc/neo/update-keys.d}"*) where=host ;; *) where=release ;; esac
		for file in "$dir"/*.pub; do
			[ -f "$file" ] && [ ! -L "$file" ] || continue
			id="$(update_key_id "$file")" || continue
			printf '%s %s %s %s\n' "$id" "$(basename "$file" .pub)" "$scope" "$where"
		done
	done
}
