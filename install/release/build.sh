#!/usr/bin/env bash
# Builds the neo release tarball for one architecture (NEO_RELEASE_ARCH=amd64|arm64, default amd64).
# Output: dist-release/neo-<version>-linux-<arch>.tar.gz and dist-release/SHA256SUMS (lists that tarball only).
# <version> comes from version.sh (release_version): a local version `X.Y.(Z+1)-local.<UTC time>.g<sha>` (plus `.dirty` when the tree
# has changes; a dirty build can never be signed), or, in CI, NEO_RELEASE_VERSION (release, beta or nightly form; spec 3.6).
# NEO_RELEASE_STRICT=1 (CI) refuses a dirty tree and a version that does not fit package.json (nightly: NEO_RELEASE_NIGHTLY_BASE).
# Before anything is built, install/update/keys/ is checked against install/release/trusted-keys.txt, so no test key can ship.
# NEO_RELEASE_NO_CACHE=1 builds without Docker's layer cache (cold-cache reproducibility checks).
# Works with GNU tar or bsdtar, and with sha256sum or shasum.
# Layout under neo/: VERSION, app/ (dist/, drizzle/, templates/ = the app templates, node_modules/), web/, node/, install/,
# spike/ (the libvirt probes, run on the NUC with spike/run-local.sh). app/ is assembled in install/release/Dockerfile.
set -euo pipefail

NODE_VERSION=26.15.0
ARCH="${NEO_RELEASE_ARCH:-amd64}"
case "$ARCH" in
  amd64) NODE_ARCH=x64 ;;
  arm64) NODE_ARCH=arm64 ;;
  *) echo "NEO_RELEASE_ARCH must be amd64 or arm64, got: $ARCH" >&2; exit 1 ;;
esac

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

# Reproducible archive: fixed mtime (epoch, UTC), no gzip name or timestamp, no macOS copyfile metadata.
export TZ=UTC COPYFILE_DISABLE=1

# sha256sum on Linux, shasum on macOS. Output format is the same: "<hash>  <file>".
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

# shellcheck source=install/release/version.sh
. "$ROOT/install/release/version.sh"
check_shipped_keys
VERSION="$(release_version)"
NAME="neo-$VERSION-linux-$ARCH"
OUT="$ROOT/dist-release"
TREE="$OUT/tree-$ARCH"
LIST="$OUT/filelist-$ARCH.txt"
NODE_TAR="node-v$NODE_VERSION-linux-$NODE_ARCH.tar.xz"

# Fail fast on a full Docker VM disk (exit 3) or Mac disk (exit 4) instead of half way through the build.
bash "$ROOT/install/dev-target/preflight.sh" --release

rm -rf "$TREE" "$LIST"
mkdir -p "$OUT"

CACHE_FLAG=
if [ "${NEO_RELEASE_NO_CACHE:-0}" = 1 ]; then
  CACHE_FLAG=--no-cache
fi

echo "Building $NAME (docker buildx, linux/$ARCH${CACHE_FLAG:+, no cache})"
# shellcheck disable=SC2086  # CACHE_FLAG is empty or one word
docker buildx build $CACHE_FLAG \
  --platform "linux/$ARCH" \
  --build-arg "NEO_VERSION=$VERSION" \
  --file install/release/Dockerfile \
  --output "type=local,dest=$TREE" \
  "$ROOT"

mkdir -p "$TREE/neo/node" "$TREE/neo/install"

curl -fsSL -o "$TREE/neo/node/$NODE_TAR" "https://nodejs.org/dist/v$NODE_VERSION/$NODE_TAR"
EXPECTED="$(awk -v f="$NODE_TAR" '$2 == f { print $1 }' install/release/node-checksums.txt)"
ACTUAL="$(sha256 "$TREE/neo/node/$NODE_TAR" | awk '{ print $1 }')"
if [ -z "$EXPECTED" ] || [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "SHA-256 mismatch for $NODE_TAR (expected '$EXPECTED', got '$ACTUAL')" >&2
  exit 1
fi

printf '%s  %s\n' "$EXPECTED" "$NODE_TAR" > "$TREE/neo/node/SHA256SUMS"

# cloudflared (3.12): the pinned .deb of the release named in install/cloudflared.sha256, checked here and again by stage 77.
CFD_VERSION="$(awk '$1 == "#" && $2 == "version" { print $3 }' install/cloudflared.sha256)"
CFD_FILE="cloudflared-linux-$ARCH.deb"
CFD_EXPECTED="$(awk -v f="$CFD_FILE" '$2 == f { print $1 }' install/cloudflared.sha256)"
mkdir -p "$TREE/neo/cloudflared"
curl -fsSL -o "$TREE/neo/cloudflared/$CFD_FILE" "https://github.com/cloudflare/cloudflared/releases/download/$CFD_VERSION/$CFD_FILE"
CFD_ACTUAL="$(sha256 "$TREE/neo/cloudflared/$CFD_FILE" | awk '{ print $1 }')"
if [ -z "$CFD_VERSION" ] || [ -z "$CFD_EXPECTED" ] || [ "$CFD_ACTUAL" != "$CFD_EXPECTED" ]; then
  echo "SHA-256 mismatch for $CFD_FILE (expected '$CFD_EXPECTED', got '$CFD_ACTUAL')" >&2
  exit 1
fi

cp -R install/. "$TREE/neo/install/"
rm -rf "$TREE/neo/install/release" "$TREE/neo/install/dev-target"
# stage 78 checks the shipped keys against this list on the host (the release folder is not shipped, the list is)
cp install/release/trusted-keys.txt "$TREE/neo/install/update/trusted-keys.txt"
mkdir -p "$TREE/neo/spike"
cp -R install/dev-target/spike/. "$TREE/neo/spike/"

(cd "$TREE" && find neo -print | LC_ALL=C sort > "$LIST")
(cd "$TREE" && tr '\n' '\0' < "$LIST" | xargs -0 touch -h -t 197001010000)

# GNU tar: --no-recursion because the list already names every directory; --mtime and --owner/--group pin the metadata.
# bsdtar: the original flags (-n is --norecurse there).
case "$(tar --version)" in
  *"GNU tar"*) TAR_FLAGS=(--sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 --no-recursion) ;;
  *) TAR_FLAGS=(--format gnutar -n --numeric-owner --uid 0 --gid 0 --uname root --gname root) ;;
esac

rm -f "$OUT/$NAME.tar.gz"
(cd "$TREE" && tar "${TAR_FLAGS[@]}" -cf - -T "$LIST") | gzip -n -9 > "$OUT/$NAME.tar.gz"
(cd "$OUT" && sha256 "$NAME.tar.gz" > SHA256SUMS)

rm -rf "$TREE" "$LIST"

# Keep the newest 3 tarballs of this architecture (NEO_KEEP_RELEASES=1 keeps all); older ones only fill the disk.
if [ "${NEO_KEEP_RELEASES:-0}" != 1 ]; then
  while IFS= read -r old; do
    [ -n "$old" ] || continue
    echo "Removing old release $old"
    rm -f -- "$old"
  done < <(ls -1t "$OUT"/neo-*-linux-"$ARCH".tar.gz 2>/dev/null | tail -n +4)
fi
echo "Wrote $OUT/$NAME.tar.gz"
