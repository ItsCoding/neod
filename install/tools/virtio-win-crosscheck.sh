#!/usr/bin/env bash
# Cross-check of the pinned virtio-win driver ISO hash. The project publishes no checksum, so install/virtio-win.sha256
# is trust-on-first-download. Run this once from a SECOND network (a phone hotspot, not the network the pin was recorded
# on): it downloads the ISO over HTTPS, prints its SHA-256 next to the pinned one and says whether they are the same.
# Nothing is installed; the download is deleted. Run it anywhere with curl and sha256sum (or shasum), not only on the NUC.
#
#   bash install/tools/virtio-win-crosscheck.sh [--keep PATH]
#
# Exit codes: 0 equal, 1 different, 2 could not download or read the pin. --keep PATH also keeps the file (for
# `install.sh --virtio-win-iso PATH` once the hashes agree).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
iso=virtio-win-0.1.266.iso
url=https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/archive-virtio/virtio-win-0.1.266-1/virtio-win-0.1.266.iso

keep=
case "${1:-}" in
--keep) keep="${2:?--keep needs a path}" ;;
"") ;;
*) echo "usage: virtio-win-crosscheck.sh [--keep PATH]" >&2; exit 2 ;;
esac

want="$(awk -v f="$iso" '$2 == f { print $1 }' "$here/virtio-win.sha256")"
[[ "$want" =~ ^[0-9a-f]{64}$ ]] || { echo "install/virtio-win.sha256 has no hash for $iso" >&2; exit 2; }

sha256() {
	if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{ print $1 }'; else shasum -a 256 "$1" | awk '{ print $1 }'; fi
}

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
echo "downloading $iso (about 700 MB) over HTTPS ..."
curl -fsSL --proto '=https' --tlsv1.2 --retry 3 --max-time 3600 -o "$work/$iso" "$url" || { echo "could not download $url" >&2; exit 2; }
have="$(sha256 "$work/$iso")"

echo "pinned:     $want"
echo "downloaded: $have"
if [ "$have" = "$want" ]; then
	echo "SAME: this network sees the file the pin was recorded from."
	if [ -n "$keep" ]; then cp -- "$work/$iso" "$keep"; echo "kept as $keep"; fi
	exit 0
fi
echo "DIFFERENT: do not install Windows guests from this pin until you know why (a new upload under the same name, a" >&2
echo "proxy or captive portal on one of the two networks, or a tampered download)." >&2
exit 1
