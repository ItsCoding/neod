#!/usr/bin/env bash
# Prints the cache key of the base image: a hash of everything the base is built from. The base is the release tarball (apps, packages, the installer under
# install/ without the tools folder) and the harness that provisions it. What is NOT in the key and still changes often: the scenarios, the checks and the
# move tool itself (install/tools/system-move/*.sh and install/tools/state-lock/*.sh): `scenarios.sh sync-tool` copies those into the guest of the cached base
# before the scenarios run, so a fix of the move tool does not cost a new base (about 35 minutes).
# Run in the repository root; needs git. Bump BASE_VERSION when the way the base is built changes in a way these files do not show.
set -euo pipefail
BASE_VERSION=1
Q=install/tools/system-move/qemu
S=install/tools/state-lock/qemu
{
	echo "base-version $BASE_VERSION"
	git ls-files -s -- apps packages pnpm-lock.yaml package.json .nvmrc install ':(exclude)install/tools'
	# what the installer takes from the tools folder into the base all the same: sync-tool replaces the copy in the extracted release only, so a cached
	# base would keep running the old /usr/local/lib/neo/preboot/common.sh
	git ls-files -s -- install/tools/state-lock/common.sh install/tools/system-move/root.list install/tools/home-folders.sh install/tools/home-tidy.sh install/tools/data-disk-folders.sh
	git ls-files -s -- "$S/run.sh" "$S/setup.sh" "$S/disks.sh" "$S/boot.sh" "$S/lib.sh" "$S/vmssh.sh" "$S/relayout.sh" "$S/wait-for.sh" "$S/guest/provision-base.sh" \
		"$S/guest/provision-nas.sh" "$S/guest/provision-neo.sh" "$S/guest/owner-setup.sh" "$S/guest/swap-release.sh" "$S/guest/relayout.sh" "$S/guest/nuc-lan.sh" \
		"$S/guest/neoapi.mjs" "$S/guest/checklib.sh" \
		"$Q/provision.sh" "$Q/lib.sh" "$Q/ci/build-base.sh" "$Q/ci/prepare-runner.sh" "$Q/guest/install-neo.sh" "$Q/guest/wait-install.sh" "$Q/guest/wait-neo.sh" \
		"$Q/guest/prep-runbook.sh" "$Q/guest/nuc-fidelity.sh"
} | sort | { if command -v sha1sum >/dev/null 2>&1; then sha1sum; else shasum -a 1; fi; } | cut -c1-16
