#!/usr/bin/env bash
# Fails fast when the Docker Desktop VM disk (or, with --release, the Mac disk) is nearly full.
# The Docker VM disk filled up during phase 2 and made builds and real-host tests fail late and confusingly.
#
# Usage: preflight.sh [--release]
# Exit:  0 ok, 3 Docker VM disk low, 4 Mac disk low (--release only), 5 docker does not answer in time (10 s, NEO_PREFLIGHT_WAIT_S).
# Env:   NEO_DEV_TARGET_MIN_FREE_GB  needed free space in the Docker VM [20]
#        NEO_MAC_MIN_FREE_GB         needed free space on the Mac disk, --release only [5]
#        NEO_PREFLIGHT_WAIT_S        seconds docker may take to run the df container [10]; a CI runner under load needs more
# Test seam (skips docker and df when set): NEO_PREFLIGHT_FAKE_AVAIL_KB, NEO_PREFLIGHT_FAKE_MAC_AVAIL_KB.
#
# The Docker VM disk is measured by running `df` in a throwaway container (no network, no mounts) from an image
# that is already local: the overlay root reports the VM disk. Nothing is pulled when one of them exists.
set -euo pipefail

release=0
case "${1:-}" in
	"") ;;
	--release) release=1 ;;
	*)
		echo "usage: preflight.sh [--release]" >&2
		exit 2
		;;
esac

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
min_gb="${NEO_DEV_TARGET_MIN_FREE_GB:-20}"
mac_min_gb="${NEO_MAC_MIN_FREE_GB:-5}"
wait_s="${NEO_PREFLIGHT_WAIT_S:-10}"
# Same digest as install/release/Dockerfile (DEBIAN_IMAGE).
fallback_image="debian:trixie@sha256:4c25275446ca371766b8b093c696782eabce06263fccacb8d5d813b3dc44b308"

require_number() {
	case "$2" in
		'' | *[!0-9]*)
			echo "$1 must be a whole number, got: $2" >&2
			exit 2
			;;
	esac
}
require_number NEO_DEV_TARGET_MIN_FREE_GB "$min_gb"
require_number NEO_MAC_MIN_FREE_GB "$mac_min_gb"
require_number NEO_PREFLIGHT_WAIT_S "$wait_s"

gb() { echo $(($1 / 1024 / 1024)); }

# Mac disk: only for a release build (buildx exports a tree and a tarball here).
if [ "$release" -eq 1 ]; then
	if [ -n "${NEO_PREFLIGHT_FAKE_MAC_AVAIL_KB:-}" ]; then
		mac_avail_kb="$NEO_PREFLIGHT_FAKE_MAC_AVAIL_KB"
	else
		mac_avail_kb="$(df -Pk "$root" | awk 'NR == 2 { print $4 }')"
	fi
	require_number "Mac free space" "$mac_avail_kb"
	if [ "$mac_avail_kb" -lt $((mac_min_gb * 1024 * 1024)) ]; then
		echo "Mac disk is low: $(gb "$mac_avail_kb") GB free, $mac_min_gb GB needed for a release build." >&2
		echo "Remove old tarballs in dist-release/ or other files, then try again (NEO_MAC_MIN_FREE_GB lowers the limit)." >&2
		exit 4
	fi
fi

if [ -n "${NEO_PREFLIGHT_FAKE_AVAIL_KB:-}" ]; then
	avail_kb="$NEO_PREFLIGHT_FAKE_AVAIL_KB"
else
	if image="$(docker image inspect --format '{{.Id}}' neo-dev-target 2>/dev/null)" && [ -n "$image" ]; then
		image="neo-dev-target"
	else
		image="$fallback_image"
	fi
	out="$(mktemp)"
	trap 'rm -f "$out"' EXIT
	docker run --rm --network none --entrypoint df "$image" -Pk / >"$out" 2>/dev/null &
	pid=$!
	waited=0
	while kill -0 "$pid" 2>/dev/null; do
		if [ "$waited" -ge $((wait_s * 10)) ]; then
			kill "$pid" 2>/dev/null || true
			echo "docker did not answer within $wait_s s. Is Docker Desktop running and not stuck? (NEO_PREFLIGHT_WAIT_S allows more.)" >&2
			exit 5
		fi
		sleep 0.1
		waited=$((waited + 1))
	done
	if ! wait "$pid"; then
		echo "docker could not run df in a container (daemon down or its disk full?). Is Docker Desktop running?" >&2
		exit 5
	fi
	avail_kb="$(awk 'NR == 2 { print $4 }' "$out")"
fi
require_number "Docker VM free space" "$avail_kb"

if [ "$avail_kb" -lt $((min_gb * 1024 * 1024)) ]; then
	echo "Docker VM disk is low: $(gb "$avail_kb") GB free, $min_gb GB needed (NEO_DEV_TARGET_MIN_FREE_GB)." >&2
	if [ -z "${NEO_PREFLIGHT_FAKE_AVAIL_KB:-}" ]; then
		docker system df 2>/dev/null | head -n 8 >&2 || true
	fi
	echo "Fix: pnpm dev-target:prune   (removes stopped neo dev-target containers and their volumes, dangling neo images)" >&2
	echo "More: pnpm dev-target:prune --build-cache   (also build cache older than 72 h, shared with other projects)" >&2
	exit 3
fi
echo "preflight ok: Docker VM $(gb "$avail_kb") GB free (needs $min_gb)."
