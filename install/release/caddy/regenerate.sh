#!/usr/bin/env bash
# Regenerates go.mod and go.sum of this directory for the pinned Caddy and caddy-dns/cloudflare versions.
# Runs the pinned Go toolchain (SHA-256 checked against ../go-checksums.txt) inside the release builder's Debian image.
# Usage: bash install/release/caddy/regenerate.sh [<caddy version> <cloudflare module version>]
# Review the diff of go.mod and go.sum, then rebuild a release (install/release/build.sh).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
release="$(dirname "$here")"
caddy_version="${1:-v2.11.8}"
cf_version="${2:-v0.2.4}"
image="$(awk -F= '/^ARG DEBIAN_IMAGE=/ { print $2 }' "$release/Dockerfile")"
go_version="$(awk -F= '/^ARG GO_VERSION=/ { print $2 }' "$release/Dockerfile")"
case "$(uname -m)" in
x86_64) go_arch=amd64 ;;
*) go_arch=arm64 ;;
esac
tarball="go${go_version}.linux-${go_arch}.tar.gz"
want="$(awk -v f="$tarball" '$2 == f { print $1 }' "$release/go-checksums.txt")"
[ -n "$want" ] || { echo "no checksum for $tarball in go-checksums.txt" >&2; exit 1; }

docker run --rm --volume "$here:/work" --workdir /work \
	--env "CADDY=$caddy_version" --env "CF=$cf_version" --env "TARBALL=$tarball" --env "WANT=$want" \
	"$image" bash -euc '
apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates curl git >/dev/null
curl -fsSLo /tmp/go.tgz "https://go.dev/dl/$TARBALL"
echo "$WANT  /tmp/go.tgz" | sha256sum -c -
tar -xzf /tmp/go.tgz -C /usr/local
export PATH=/usr/local/go/bin:$PATH GOFLAGS=-mod=mod GOTOOLCHAIN=local
rm -f go.mod go.sum
go mod init neo.local/caddy
go get "github.com/caddyserver/caddy/v2@$CADDY" "github.com/caddy-dns/cloudflare@$CF"
go mod tidy
chown "$(stat -c %u:%g /work/main.go)" go.mod go.sum
'
