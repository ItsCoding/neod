// Caddy with the standard modules and the Cloudflare DNS provider (the DNS-01 challenge of the wildcard certificate).
// This is what xcaddy would generate for:
//   xcaddy build v2.11.8 --with github.com/caddy-dns/cloudflare@v0.2.4
// The versions are pinned in go.mod and go.sum; see README.md for how this directory is regenerated.
package main

import (
	caddycmd "github.com/caddyserver/caddy/v2/cmd"

	// plug in Caddy modules here
	_ "github.com/caddy-dns/cloudflare"
	_ "github.com/caddyserver/caddy/v2/modules/standard"
)

func main() {
	caddycmd.Main()
}
