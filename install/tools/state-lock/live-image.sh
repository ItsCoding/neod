#!/usr/bin/env bash
# Builds the conversion stick's ISO (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 7; plan Task 11): a Debian 13 live image with
# cryptsetup, e2fsprogs, parted, rsync and the conversion scripts (convert.sh, rollback.sh and what they call). Built on the Mac (or any host with
# Docker) in a container for linux/amd64, so nothing of the host's disks is involved: the only things this writes are a work folder and the ISO file.
#
#   live-image.sh [--out neo-convert.iso] [--work DIR] [--config-only]
#
#   --out          the ISO file to write (default ./neo-convert.iso). Never a device node: the ISO is put on the stick by hand (see the checklist).
#   --work         the folder the live-build tree is made in (default: a new temporary folder; it is kept with --config-only)
#   --config-only  only make the live-build tree (config, package list, the scripts) and print where; no Docker, no download
#
# live-build needs `--privileged` for its chroot and mounts, and on an Apple-silicon Mac the amd64 container runs under emulation: the build takes a
# long time (tens of minutes) and about 5 GB of disk. The result is not committed anywhere.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/common.sh"
# an exit 0 that the script did not reach the end for is an error (review 11, I3: bash 3.2 and set -u)
trap conv_exit_guard EXIT
OUT=./neo-convert.iso
WORK=
CONFIG_ONLY=0
SCRIPTS=("${CONV_STICK_SCRIPTS[@]}")

die() {
	printf 'live-image: %s\n' "$*" >&2
	exit 1
}
say() { printf '==> %s\n' "$*"; }

while [ $# -gt 0 ]; do
	case "$1" in
	--out) OUT="${2:-}"; shift 2 ;;
	--work) WORK="${2:-}"; shift 2 ;;
	--config-only) CONFIG_ONLY=1; shift ;;
	*) die "usage: live-image.sh [--out neo-convert.iso] [--work DIR] [--config-only]" ;;
	esac
done
case "$OUT" in /dev/* | /dev) die "--out is a device node ($OUT). The ISO is a file; put it on the stick by hand." ;; esac
[ -n "$OUT" ] || die "--out is empty"

if [ -z "$WORK" ]; then WORK="$(mktemp -d "${TMPDIR:-/tmp}/neo-live.XXXXXX")"; fi
[ ! -e "$WORK/config" ] || die "$WORK already holds a live-build tree; give an empty folder (--work) or none."
mkdir -p "$WORK"

make_tree() {
	local lib f
	mkdir -p "$WORK/auto" "$WORK/config"
	cp "$HERE/live/auto/config" "$WORK/auto/config"
	chmod 0755 "$WORK/auto/config"
	cp -R "$HERE/live/config/." "$WORK/config/"
	lib="$WORK/config/includes.chroot/usr/local/lib/neo-convert"
	mkdir -p "$lib"
	for f in "${SCRIPTS[@]}"; do
		cp "$HERE/$f" "$lib/$f"
		chmod 0755 "$lib/$f"
	done
	# the release's install/ folder is not on the stick: phase 1 copied the one that matches the host to the USB volume
	# BUILT: when, and the hash of the scripts on the stick; phase 1 records the hash of the scripts it ran from and convert.sh refuses a stick
	# that was built from other ones (review 9, m9)
	{
		printf 'BUILT=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
		printf 'TOOLS_SHA256=%s\n' "$(conv_tools_sha "$HERE")"
	} >"$lib/BUILT"
}

make_tree
say "live-build tree: $WORK"
if [ "$CONFIG_ONLY" = 1 ]; then
	conv_done
	exit 0
fi

command -v docker >/dev/null 2>&1 || die "docker is needed to build the image (or use --config-only)"
IMAGE="neo-live-build:amd64"
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
	say "building the build container $IMAGE (once)"
	ctx="$(mktemp -d "${TMPDIR:-/tmp}/neo-live-ctx.XXXXXX")"
	printf '%s\n' \
		'FROM debian:trixie' \
		'ENV DEBIAN_FRONTEND=noninteractive' \
		'RUN apt-get update && apt-get install -y --no-install-recommends live-build debootstrap squashfs-tools xorriso mtools dosfstools isolinux syslinux syslinux-common grub-pc-bin grub-efi-amd64-bin grub-common ca-certificates gnupg cpio e2fsprogs && rm -rf /var/lib/apt/lists/*' \
		>"$ctx/Dockerfile"
	docker build --platform linux/amd64 -t "$IMAGE" "$ctx"
	rm -rf "$ctx"
fi

say "building the ISO (this takes a long time under emulation)"
# The build runs in a folder INSIDE the container: a folder shared from a Mac is case-insensitive, and debootstrap fails on it ("Cannot
# create symlink to 'PAM.7.gz': File exists", pam.7.gz and PAM.7.gz). Only the tree goes in and the ISO comes out through the share.
docker run --rm --privileged --platform linux/amd64 -v "$WORK:/build" -w /work "$IMAGE" \
	bash -c 'cp -a /build/auto /build/config /work/ && lb config && lb build && cp /work/*.iso /build/'
iso="$(find "$WORK" -maxdepth 1 -name '*.iso' | head -n 1)"
[ -n "$iso" ] || die "the build finished without an ISO in $WORK (see the output above)"
cp "$iso" "$OUT"
say "the ISO: $OUT ($(wc -c <"$OUT" | tr -d ' ') bytes). Put it on a USB stick by hand (the checklist says how); this script never writes a device."
conv_done
