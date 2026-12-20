#!/usr/bin/env bash
# Frees Docker disk space the dev target is responsible for. Nothing else is touched.
#
# Usage: prune.sh [--build-cache] [--dry-run]
# Removes only:
#   - containers labelled neo.dev-target=1 that are not running, with their anonymous volumes (rm -v)
#   - dangling images labelled neo.dev-target=1 (old builds of the neo-dev-target image)
#   - with --build-cache: the Docker build cache older than 72 h. Build cache cannot be filtered by owner, so
#     this one step also drops other projects' cache of that age (it is only cache, rebuilt on demand).
# Never runs `docker system prune`, never removes a running container, a tagged image or a named volume.
# --dry-run prints what would be removed and removes nothing.
set -euo pipefail

build_cache=0
dry_run=0
for arg in "$@"; do
	case "$arg" in
		--build-cache) build_cache=1 ;;
		--dry-run) dry_run=1 ;;
		*)
			echo "usage: prune.sh [--build-cache] [--dry-run]" >&2
			exit 2
			;;
	esac
done

label="neo.dev-target=1"
removed=0

# One line per container: "<id> <name> <state>"; names and ids contain no spaces.
while read -r id name state; do
	[ -n "${id:-}" ] || continue
	if [ "$state" = "running" ]; then
		echo "keep container $name (running)"
		continue
	fi
	if [ "$dry_run" -eq 1 ]; then
		echo "would remove container $name ($id, $state) and its anonymous volumes"
	else
		docker rm -v "$id" >/dev/null
		echo "removed container $name ($id, $state) and its anonymous volumes"
	fi
	removed=$((removed + 1))
done < <(docker ps -a --filter "label=$label" --format '{{.ID}} {{.Names}} {{.State}}')

while read -r id; do
	[ -n "${id:-}" ] || continue
	if [ "$dry_run" -eq 1 ]; then
		echo "would remove dangling image $id"
	else
		if docker image rm "$id" >/dev/null 2>&1; then
			echo "removed dangling image $id"
		else
			echo "kept dangling image $id (still in use)"
			continue
		fi
	fi
	removed=$((removed + 1))
done < <(docker image ls --filter dangling=true --filter "label=$label" --format '{{.ID}}')

if [ "$build_cache" -eq 1 ]; then
	if [ "$dry_run" -eq 1 ]; then
		echo "would remove build cache older than 72h"
	else
		docker builder prune --force --filter until=72h
	fi
fi

echo "prune done: $removed item(s)$([ "$dry_run" -eq 1 ] && echo ' (dry run)')."
