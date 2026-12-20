#!/usr/bin/env bash
# Runs a command in the dev target (NEO_DEV_TARGET_NAME, default neo-dev-target): as root by default, as the login user
# (NEO_DEV_TARGET_USER, default user) with --login, or as any other account with -u NAME.
# Usage: exec.sh <cmd...>   |   exec.sh --login <cmd...>   |   exec.sh -u NAME <cmd...>
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
. "$here/env.sh"
container="$NEO_DEV_TARGET_NAME"

if [ "${1:-}" = "--login" ]; then
	shift
	exec docker exec -u "$NEO_DEV_TARGET_USER" "$container" "$@"
fi
if [ "${1:-}" = "-u" ]; then
	user="${2:?usage: exec.sh [--login | -u user] <cmd...>}"
	shift 2
	exec docker exec -u "$user" "$container" "$@"
fi
exec docker exec "$container" "$@"
