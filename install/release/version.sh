#!/usr/bin/env bash
# Sourced by build.sh and sign.sh (and the unit tests): the version of a build and the check of the shipped keys.
# The caller sets ROOT to the repository root. Needs node and git; works with bash 3.2.
#
# Versions are semver 2.0 without build metadata (spec 3.6; packages/shared/src/neo-update.ts has the same forms in `channelOf`):
#   release  X.Y.Z                                          beta     X.Y.Z-(alpha|beta|rc).N
#   nightly  X.Y.(Z+1)-nightly.<YYYYMMDDHHMM>.g<sha 7-40>   local    X.Y.(Z+1)-local.<YYYYMMDDHHMMSS>.g<sha 7>[.dirty]
#
# release_version prints the version to build:
#   - without NEO_RELEASE_VERSION: a local version, made from the package.json version (X.Y.Z, one patch up), the UTC time and the
#     short sha of HEAD; `.dirty` is added when the tree has changes (such a build can be verified but never signed);
#   - with NEO_RELEASE_VERSION (CI): it must have the form of a release, beta or nightly version, and is printed as it is. A local
#     version cannot be given, it is only made here. With NEO_RELEASE_STRICT=1 (CI; needs NEO_RELEASE_VERSION) a dirty tree is
#     refused, a release must equal package.json, a beta's X.Y.Z must equal it, and a nightly's X.Y.Z must be one patch above
#     NEO_RELEASE_NIGHTLY_BASE, which the nightly workflow sets to the newest release (the package.json version while there is none).
# On a refusal it prints why on stderr, nothing on stdout, and returns 1.

_NEO_VERSION_SH_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

_RV_RELEASE='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
_RV_BETA='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-(alpha|beta|rc)\.(0|[1-9][0-9]*)$'
_RV_NIGHTLY='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-nightly\.[1-9][0-9]{11}\.g[0-9a-f]{7,40}$'

_rv_fail() {
  echo "release version: $*" >&2
  return 1
}

release_version() {
  local root="${ROOT:-}"
  [ -n "$root" ] || { _rv_fail "ROOT is not set"; return 1; }
  local version="${NEO_RELEASE_VERSION:-}"
  local strict="${NEO_RELEASE_STRICT:-0}"
  local pkg dirty=0 sha stamp major minor patch

  pkg="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version' "$root/package.json")" \
    || { _rv_fail "cannot read the version of package.json"; return 1; }
  if [ -n "$(git -C "$root" status --porcelain)" ]; then dirty=1; fi

  if [ -z "$version" ]; then
    if [ "$strict" = 1 ]; then
      _rv_fail "NEO_RELEASE_STRICT=1 needs NEO_RELEASE_VERSION (a strict build is a CI build)"; return 1
    fi
    [[ $pkg =~ $_RV_RELEASE ]] || { _rv_fail "package.json must hold a plain X.Y.Z version for a local build"; return 1; }
    major="${BASH_REMATCH[1]}"; minor="${BASH_REMATCH[2]}"; patch="${BASH_REMATCH[3]}"
    sha="$(git -C "$root" rev-parse --short=7 HEAD)" || { _rv_fail "cannot read the commit"; return 1; }
    [[ $sha =~ ^[0-9a-f]{7,40}$ ]] || { _rv_fail "the commit is not a hex hash"; return 1; }
    stamp="$(date -u +%Y%m%d%H%M%S)"
    [[ $stamp =~ ^[1-9][0-9]{13}$ ]] || { _rv_fail "the clock did not give 14 digits"; return 1; }
    version="$major.$minor.$((patch + 1))-local.$stamp.g$sha"
    if [ "$dirty" = 1 ]; then version="$version.dirty"; fi
    printf '%s\n' "$version"
    return 0
  fi

  if [ "${#version}" -gt 80 ]; then _rv_fail "NEO_RELEASE_VERSION is too long"; return 1; fi
  local channel
  if [[ $version =~ $_RV_RELEASE ]]; then channel=release
  elif [[ $version =~ $_RV_BETA ]]; then channel=beta
  elif [[ $version =~ $_RV_NIGHTLY ]]; then channel=nightly
  else
    _rv_fail "NEO_RELEASE_VERSION must be X.Y.Z, X.Y.Z-(alpha|beta|rc).N or X.Y.Z-nightly.<12 digits>.g<sha>"; return 1
  fi
  major="${BASH_REMATCH[1]}"; minor="${BASH_REMATCH[2]}"; patch="${BASH_REMATCH[3]}"

  if [ "$strict" = 1 ]; then
    if [ "$dirty" = 1 ]; then _rv_fail "the working tree has changes"; return 1; fi
    case "$channel" in
      release)
        [ "$version" = "$pkg" ] || { _rv_fail "a release must equal the package.json version"; return 1; } ;;
      beta)
        [ "$major.$minor.$patch" = "$pkg" ] || { _rv_fail "a pre-release must be of the package.json version"; return 1; } ;;
      nightly)
        local base="${NEO_RELEASE_NIGHTLY_BASE:-}"
        [[ $base =~ $_RV_RELEASE ]] || { _rv_fail "NEO_RELEASE_NIGHTLY_BASE must be the newest release as X.Y.Z"; return 1; }
        [ "$major.$minor.$patch" = "${BASH_REMATCH[1]}.${BASH_REMATCH[2]}.$((BASH_REMATCH[3] + 1))" ] \
          || { _rv_fail "a nightly must be one patch above NEO_RELEASE_NIGHTLY_BASE"; return 1; } ;;
    esac
  fi
  printf '%s\n' "$version"
}

# Fails when install/update/keys/ holds anything the list install/release/trusted-keys.txt does not name, or lacks a listed key.
# Optional arguments: the key folder and the list (the tests pass temp copies).
check_shipped_keys() {
  local root="${ROOT:-}"
  local keys="${1:-$root/install/update/keys}"
  local list="${2:-$root/install/release/trusted-keys.txt}"
  node "$_NEO_VERSION_SH_DIR/check-shipped-keys.mts" "$keys" "$list"
}
