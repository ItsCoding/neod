#!/usr/bin/env bash
# MUST-PROVE item 135: the state-lock script tests under Debian 13's own bash 5.2. A node:26-trixie container (the Mac's arm64, native speed: bash 5.2 behaves the
# same on every architecture) gets a COPY of the worktree (the Mac's node_modules are never touched), installs the dependencies for Linux and runs
# tests/unit-scripts/state-lock-* and uninstall-state-lock with NEO_TEST_BASH=/bin/bash and NEO_TEST_BASH_MIN=5.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
docker run --rm --platform linux/arm64 -v "$REPO_DIR:/src:ro" node:26-trixie bash /src/install/tools/state-lock/qemu/guest/in-container-tests.sh
