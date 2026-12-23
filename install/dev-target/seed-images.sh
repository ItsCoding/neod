#!/usr/bin/env bash
# Loads the test images of images.lock into the Docker inside a dev target, without the target touching the internet.
#
# Usage: seed-images.sh <container> [<short> ...]
# For each line of images.lock (<short> <repo>:<tag>@sha256:<index digest>), or only for the ones named:
#   - if the target's Docker already has <repo>:<tag>, prints "<short>: cached" and does nothing;
#   - else the image is pulled once on this Mac by digest (docker pull <ref>), saved to
#     install/dev-target/.state/images/<short>-<arch>-<digest12>.tar (git-ignored, on the Mac disk, not in the Docker VM)
#     and loaded into the target with `docker load`, then tagged <repo>:<tag>. Prints "<short>: loaded".
# Nothing is ever pruned or removed here. The Docker inside the target must be running (install stage 72).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
lock="$here/images.lock"
cache="$here/.state/images"
container="${1:-}"
only=" ${*:2} "
if [ -z "$container" ]; then
	echo "usage: seed-images.sh <container> [<short> ...]" >&2
	exit 2
fi

case "$(docker exec "$container" uname -m)" in
	aarch64 | arm64) platform=linux/arm64 ;;
	x86_64) platform=linux/amd64 ;;
	*)
		echo "$container: unsupported architecture" >&2
		exit 1
		;;
esac
mkdir -p "$cache"

while read -r short ref; do
	case "$short" in '' | '#'*) continue ;; esac
	if ! [[ "$short" =~ ^[a-z0-9]+$ && "$ref" =~ ^[a-z0-9./_-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$ ]]; then
		echo "images.lock: bad line: $short $ref" >&2
		exit 1
	fi
	[[ "$only" == "  " || "$only" == *" $short "* ]] || continue
	tag="${ref%@*}"
	digest="${ref##*@sha256:}"
	if docker exec "$container" docker image inspect "$tag" >/dev/null 2>&1; then
		echo "$short: cached"
		continue
	fi
	tarball="$cache/$short-${platform#linux/}-${digest:0:12}.tar"
	if [ ! -f "$tarball" ]; then
		docker pull --quiet --platform "$platform" "$ref" >/dev/null
		# Saved by image id: the tarball carries no name, so the Mac's own tags stay untouched.
		id="$(docker image inspect --format '{{.Id}}' "$ref")"
		docker save --platform "$platform" -o "$tarball.part" "$id" 2>/dev/null || docker save -o "$tarball.part" "$id"
		mv "$tarball.part" "$tarball"
	fi
	loaded="$(docker exec -i "$container" docker load <"$tarball")"
	# "Loaded image ID: sha256:..." or "Loaded image: <name>"
	loaded_ref="${loaded##*: }"
	docker exec "$container" docker tag "$loaded_ref" "$tag"
	echo "$short: loaded"
done <"$lock"
