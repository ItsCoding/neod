#!/bin/bash
# Spike (preboot plan T1), guest step 0: the packages the unlock environment needs on the Debian 13 "NUC", neod's node, a tailscale client from Tailscale's own
# apt source (the key pinned by SHA-256 as install stage 62 does) and a hello-HTTPS script. Throw-away: never run by tests.
# Args: TS_KEYRING_SHA256 NODE_TARBALL_NAME (the tarball is in /home/user)
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
want="${1:?keyring sha256}"
node_tar="${2:?node tarball}"

apt-get update -qq
# cryptsetup-initramfs is installed on purpose: S4 measures what it does on a root without a crypttab entry
apt-get install -y -qq --no-install-recommends cryptsetup cryptsetup-initramfs dropbear-initramfs dnsmasq efibootmgr e2fsprogs \
	zstd grub-efi-amd64 grub-efi-amd64-signed shim-signed gdisk parted rsync openssl ca-certificates curl busybox iproute2 nftables \
	network-manager netcat-openbsd psmisc lsof xz-utils kmod debootstrap

# tailscale: Tailscale's keyring, pinned
install -d -m 0755 /usr/share/keyrings
curl -fsSL --proto '=https' --tlsv1.2 -o /tmp/ts.gpg https://pkgs.tailscale.com/stable/debian/trixie.noarmor.gpg
have="$(sha256sum /tmp/ts.gpg | awk '{ print $1 }')"
[ "$have" = "$want" ] || { echo "keyring hash mismatch: $have"; exit 1; }
install -m 0644 /tmp/ts.gpg /usr/share/keyrings/tailscale-archive-keyring.gpg
printf '%s\n' "deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] https://pkgs.tailscale.com/stable/debian trixie main" >/etc/apt/sources.list.d/tailscale.list
apt-get update -qq
apt-get install -y -qq --no-install-recommends tailscale
systemctl disable --now tailscaled || true

# neod's node, laid out as in a release: /opt/neo/current/node/bin/node
install -d /opt/neo/current/node
tar -xJf "/home/user/$node_tar" -C /opt/neo/current/node --strip-components=1
/opt/neo/current/node/bin/node --version

# hello-HTTPS script (node built-ins only), certificate self-signed
install -d /opt/neo/current/app/dist/preboot /etc/neo/unlock-tls
cat >/opt/neo/current/app/dist/preboot/hello.js <<'JS'
const https = require("node:https");
const fs = require("node:fs");
const [, , port = "443", keyF = "/neo-preboot/tls/key.pem", certF = "/neo-preboot/tls/cert.pem"] = process.argv;
const srv = https.createServer({ key: fs.readFileSync(keyF), cert: fs.readFileSync(certF) }, (req, res) => {
	res.setHeader("Cache-Control", "no-store");
	res.end("neod is locked (hello)\n");
});
srv.listen(Number(port), "0.0.0.0", () => console.log("listening", port, "rss", process.memoryUsage().rss));
JS
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=neo.example.com -keyout /etc/neo/unlock-tls/key.pem -out /etc/neo/unlock-tls/cert.pem 2>/dev/null
chmod 0600 /etc/neo/unlock-tls/key.pem

dpkg -l cryptsetup cryptsetup-initramfs dropbear-initramfs tailscale dnsmasq initramfs-tools grub-efi-amd64 | awk '/^ii/ { print $2, $3 }'
cryptsetup --version
tailscaled --version | head -2
