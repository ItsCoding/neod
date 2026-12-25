#!/bin/sh
# Compiles SQLite's vector extension vec1 (public domain) for Memory's search index into <out>/vec1.so, for the processor
# this runs on. Used by the release builder (Dockerfile), by CI before the tests, and by a developer who runs them:
#
#   sh install/release/build-vec1.sh apps/server/native
#
# The source is the one file ext/vec1/vec1.c of a pinned SQLite source release, checked by its SHA-256: the archive whose
# SHA3-256 is the one sqlite.org/download.html names for it. It is compiled against the SQLite headers of better-sqlite3,
# into which it is loaded, so run `pnpm install` first.
set -eu

version=3550000
sha256=253298b330bb5c78035db3334610b7aad3f03f92f6079a667ab22d58e3c91a8f
url=https://sqlite.org/2026/sqlite-src-$version.zip

[ $# -eq 1 ] || {
	echo "usage: build-vec1.sh <out folder>" >&2
	exit 2
}
out=$1
root=$(cd "$(dirname "$0")/../.." && pwd)
include=$(cd "$root/apps/server" && node -p "require('node:path').join(require.resolve('better-sqlite3/package.json'), '../deps/sqlite3')")
test -f "$include/sqlite3ext.h"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl -fsSL -o "$work/src.zip" "$url"
echo "$sha256  $work/src.zip" | sha256sum -c -
unzip -q -j "$work/src.zip" "sqlite-src-$version/ext/vec1/vec1.c" -d "$work"

flags="-O3 -DNDEBUG -fPIC -I$include"
mkdir -p "$out"
out=$(cd "$out" && pwd)
# inside the folder, so that no path of this build ends up in the library
cd "$work"
case "$(uname -m)" in
x86_64)
	# twice, with and without AVX2, chosen at run time (the target vec1multi.so of ext/vec1/Makefile)
	# shellcheck disable=SC2086  # the flags are words
	gcc -DVEC1SIMD=SCALAR $flags -c vec1.c -o scalar.o
	# shellcheck disable=SC2086
	gcc -DVEC1SIMD=AVX2 -mavx2 -mfma $flags -c vec1.c -o avx2.o
	gcc -shared scalar.o avx2.o -o "$out/vec1.so" -lm -lpthread
	;;
aarch64)
	# NEON needs no switch
	# shellcheck disable=SC2086
	gcc $flags -shared vec1.c -o "$out/vec1.so" -lm -lpthread
	;;
*)
	echo "build-vec1.sh: unsupported processor $(uname -m)" >&2
	exit 1
	;;
esac
