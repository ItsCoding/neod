#!/usr/bin/env bash
# The "hot" ISO: the current install/tools/state-lock/*.sh as a second CD (volume HOT) for the live VM, so that a script fixed during the dry runs can be tried on the
# live system at once (mount it, copy over /usr/local/lib/neo-convert) without the 14 minutes of a new stick. The stick's BUILT hash and the USB volume's
# conversion.env are NOT touched: only the files change. A run that counts as proof uses a stick built by build-all.sh.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
d="$QC/hot-src"
rm -rf "$d" "$QC/iso/hot.iso"
mkdir -p "$d"
cp "${NEO_HOT_SRC:-$HERE/..}"/*.sh "$d/"
hdiutil makehybrid -quiet -iso -joliet -default-volume-name HOT -o "$QC/iso/hot" "$d"
[ -f "$QC/iso/hot.iso" ] || mv "$QC/iso/hot.iso.iso" "$QC/iso/hot.iso" 2>/dev/null || true
ls -la "$QC/iso/hot.iso"
