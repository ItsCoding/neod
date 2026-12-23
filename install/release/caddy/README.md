# Caddy for neod (with the Cloudflare DNS module)

`main.go`, `go.mod` and `go.sum` are what `xcaddy` generates for

```
xcaddy build v2.11.8 --with github.com/caddy-dns/cloudflare@v0.2.4
```

committed, so the release is built with plain `go build` (`install/release/Dockerfile`, stage `caddy`) from pinned
module versions whose hashes are in `go.sum`. Nothing here runs on the target: the installer copies the finished
binary to `/opt/neo/caddy/caddy`. Go exists only in the release container; its tarballs are pinned by SHA-256 in
`../go-checksums.txt` and the version is `ARG GO_VERSION` of the Dockerfile.

## Regenerate (new Caddy or module version, new Go)

```
bash install/release/caddy/regenerate.sh [<caddy version> <cloudflare module version>]
```

The script runs the pinned Go toolchain in the release builder's Debian image, rewrites `go.mod` and `go.sum` and
leaves the review to you: read the diff, rebuild the release, and run `tests/integration-real/gateway-stage.test.ts`
and `release.test.ts`. A new Go version needs its two tarball hashes in `../go-checksums.txt` (from
<https://go.dev/dl/?mode=json>) and `ARG GO_VERSION` changed together.

Some modules are pinned higher than the Caddy release asks for, because of known vulnerabilities; the list is the
`go mod edit -require` call in `regenerate.sh`, so regenerating does not lose them. Drop a line there once the Caddy
release asks for that version itself.

`-mod=readonly` makes the build fail when `go.mod` and `go.sum` disagree with `main.go`, and `-trimpath`,
`-buildvcs=false` and `-ldflags '-s -w'` keep the binary independent of the build machine.
