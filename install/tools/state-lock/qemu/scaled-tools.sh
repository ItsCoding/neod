#!/usr/bin/env bash
# A copy of the conversion tools with another target root size, for the runs that need a small root (MUST-PROVE 106: the state is larger than the
# target root). Nothing else changes: only the CONV_TARGET_ROOT_GIB line of common.sh. The copy is the one to put on the HOT CD (mkhot.sh reads
# $NEO_HOT_SRC if set) or to run directly in a guest; it is NOT what a proof run of the default 64 GiB path uses.
#
#   scaled-tools.sh GIB DEST_DIR      (GIB at least 16, convert.sh refuses less)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$HERE/.."
gib="${1:?target root size in GiB}"
dest="${2:?destination directory}"
[[ "$gib" =~ ^[0-9]+$ ]] && [ "$gib" -ge 16 ] || {
	echo "scaled-tools: GIB must be a number of at least 16" >&2
	exit 2
}
mkdir -p "$dest"
cp "$SRC"/*.sh "$dest"/
sed -i.bak "s/^CONV_TARGET_ROOT_GIB=64\$/CONV_TARGET_ROOT_GIB=$gib/" "$dest/common.sh"
rm -f "$dest/common.sh.bak"
grep -q "^CONV_TARGET_ROOT_GIB=$gib\$" "$dest/common.sh" || {
	echo "scaled-tools: the target size line was not found in common.sh" >&2
	exit 1
}
echo "scaled copy of the tools in $dest: target root $gib GiB"
