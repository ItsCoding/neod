#!/usr/bin/env bash
# Signs a local build with the owner's release key (spec 3.6 "Local builds"). A maintainer step, run on the owner's own machine:
#
#   pnpm release                                 # builds dist-release/neo-<X.Y.(Z+1)-local....>-linux-<arch>.tar.gz
#   pnpm release:sign -- --key <secret key file> # writes <tarball minus .tar.gz>.manifest.json and .manifest.json.minisig2
#
# Then upload the three files in Settings > Updates. Options: --key <file> (required, there is no default path, so no key is ever
# picked up by accident), --pub <file> (the public key of that secret key, default install/update/keys/release-1.pub; tests pass
# the public part of a generated key), and a folder with the tarballs (default dist-release).
#
# It takes the newest tarball of each architecture in the folder and refuses it when its version is not of the `local` form, when it
# is a `.dirty` build, or when it was built from another commit than HEAD; it refuses when the shipped keys differ from
# install/release/trusted-keys.txt, and when minisign is older than 2.0 (0.12 and older cannot read SLH-DSA keys). minisign asks for
# the key's password itself; this script never sees it. The result is checked with `minisign -V` and with neod's verifier
# (scripts/verify-release.mts) before the files are named. Agents never run it with the owner's key.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
# shellcheck source=install/release/version.sh
. "$ROOT/install/release/version.sh"

die() { echo "sign.sh: $*" >&2; exit 1; }

KEY=""
PUB="$ROOT/install/update/keys/release-1.pub"
DIR="$ROOT/dist-release"
# `pnpm release:sign -- --key ...` may hand the `--` on.
if [ "${1:-}" = "--" ]; then shift; fi
while [ "$#" -gt 0 ]; do
  case "$1" in
    --key) [ "$#" -ge 2 ] || die "--key needs a file"; KEY="$2"; shift 2 ;;
    --pub) [ "$#" -ge 2 ] || die "--pub needs a file"; PUB="$2"; shift 2 ;;
    -*) die "unknown option $1 (usage: sign.sh --key <secret key file> [--pub <public key>] [<folder>])" ;;
    *) DIR="$1"; shift ;;
  esac
done
[ -n "$KEY" ] || die "--key <secret key file> is required (there is no default key)"
[ -f "$KEY" ] || die "the secret key file does not exist"
[ -f "$PUB" ] || die "the public key file does not exist"
[ -d "$DIR" ] || die "the folder $DIR does not exist"

MINISIGN_VERSION="$(minisign -v 2>/dev/null || true)"
[[ $MINISIGN_VERSION =~ ^minisign\ 2\. ]] || die "minisign 2.0 or newer is needed (found: ${MINISIGN_VERSION:-none}); older versions cannot read SLH-DSA keys"

check_shipped_keys || die "install/update/keys does not match install/release/trusted-keys.txt"

COMMIT="$(git -C "$ROOT" rev-parse HEAD)"
[[ $COMMIT =~ ^[0-9a-f]{40}$ ]] || die "cannot read the commit"
NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# The newest tarball of each architecture.
SIGNED=()
for arch in amd64 arm64; do
  newest="$(ls -1t "$DIR"/neo-*-linux-"$arch".tar.gz 2>/dev/null | head -n 1 || true)"
  [ -n "$newest" ] || continue
  name="$(basename "$newest")"
  version="${name#neo-}"
  version="${version%-linux-"$arch".tar.gz}"
  case "$version" in
    *.dirty) die "$name was built from a tree with changes; commit first and build again (a dirty build is never signed)" ;;
  esac
  [[ $version =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-local\.[1-9][0-9]{13}\.g([0-9a-f]{7,40})$ ]] \
    || die "$name is not a local build (its version is not X.Y.Z-local.<time>.g<sha>); build with 'pnpm release'"
  sha="${BASH_REMATCH[4]}"
  [[ $COMMIT == "$sha"* ]] || die "$name was built from another commit than HEAD; build again"

  notes="$(mktemp)"
  printf 'Local build of %s from %s.\n' "$version" "$COMMIT" > "$notes"
  node "$ROOT/install/release/manifest.mjs" \
    --channel local --version "$version" --commit "$COMMIT" --published "$NOW" \
    --journal "$ROOT/apps/server/drizzle/meta/_journal.json" --out-dir "$DIR" --notes-text "$notes" "$newest" > /dev/null
  rm -f "$notes"
  manifest="$DIR/neo-$version-linux-$arch.manifest.json"
  comment="$(node "$ROOT/scripts/release-tools.mts" comment --manifest "$manifest")"
  minisign -S -s "$KEY" -m "$manifest" -x "$manifest.minisig2" -t "$comment"

  # Check what was made: minisign itself, then neod's verifier with the key folder hosts would have (or the given public key).
  minisign -V -q -p "$PUB" -m "$manifest" -x "$manifest.minisig2"
  if [ "$PUB" = "$ROOT/install/update/keys/release-1.pub" ]; then
    node "$ROOT/scripts/verify-release.mts" --keys "$ROOT/install/update/keys" "$manifest" "$manifest.minisig2" "$newest"
  else
    keys="$(mktemp -d)"
    cp "$PUB" "$keys/signing.pub"
    node "$ROOT/scripts/verify-release.mts" --keys "$keys" "$manifest" "$manifest.minisig2" "$newest"
    rm -rf "$keys"
  fi
  SIGNED+=("$newest" "$manifest" "$manifest.minisig2")
done

[ "${#SIGNED[@]}" -gt 0 ] || die "no neo-*-linux-<arch>.tar.gz in $DIR; build with 'pnpm release' first"
echo "Signed. Upload these in Settings > Updates:"
printf '  %s\n' "${SIGNED[@]}"
