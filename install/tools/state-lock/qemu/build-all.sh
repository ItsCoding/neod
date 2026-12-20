#!/usr/bin/env bash
# Builds the release tarball and the live ISO from the CURRENT commit of this worktree (they must come from the same scripts: phase 2 refuses a stick
# built from other scripts than the release phase 1 ran from). Logs and the ISO go under $QC. build-all.sh [tag]  (the tag names the ISO file)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
tag="${1:-$(git -C "$REPO_DIR" rev-parse --short HEAD)}"
cd "$REPO_DIR"
NEO_DEV_TARGET_MIN_FREE_GB="${NEO_DEV_TARGET_MIN_FREE_GB:-8}" bash install/release/build.sh >"$QC/logs/release-$tag.log" 2>&1
tail -1 "$QC/logs/release-$tag.log"
rm -rf "$QC/live-work"
bash install/tools/state-lock/live-image.sh --work "$QC/live-work" --out "$QC/iso/neo-convert-$tag.iso" >"$QC/logs/iso-$tag.log" 2>&1
tail -1 "$QC/logs/iso-$tag.log"
rm -rf "$QC/live-work"
