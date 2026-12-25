#!/usr/bin/env bash
# A throw-away Tailscale control server (headscale) and one tailscale test client, both in Docker on the Mac, for the QEMU proofs of the unlock
# environment (preboot plan O13). DEV ONLY: nothing of this ships, and the owner's real tailnet is never used in a test.
#
#   headscale.sh up                         starts headscale (embedded DERP, no outside DERP map, no update checks) on the Docker network neo-hs
#   headscale.sh down [--purge]             removes the containers and the network (--purge also deletes the headscale data folder)
#   headscale.sh authkey [--tag TAG] [--once]   prints ONLY a pre-auth key (reusable, 24 h unless --once); TAG must be tag:neod-unlock or tag:neod-test
#   headscale.sh client-up                  starts the test client container neo-hs-client and joins it (a key of its own, tag:neod-test)
#   headscale.sh ca                         prints the path of the test CA certificate (the guest and the test client trust it; copy it into a guest)
#   headscale.sh status                     prints running or stopped
#
# How the guest reaches it: QEMU user-mode networking sends 10.0.2.2 to the Mac's loopback, where headscale is published (127.0.0.1:$NEO_HS_PORT, default
# 18080). The server URL is https://neo-headscale:$NEO_HS_PORT: the Docker network resolves the name for the test client, and the guest gets
# `10.0.2.2 neo-headscale` in its /etc/hosts. Both images are pinned by digest (multi-arch index digests), so a test never pulls a moved tag.
# Everything lives under $NEO_QEMU_CACHE/headscale (config, policy, data), never in the repository.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"

# headscale v0.29.8 and tailscale v1.106.6 (Docker Hub, checked 2026-12-21)
HEADSCALE_IMAGE="headscale/headscale@sha256:f549a444481d7ab0ad8b506a7ee43cadb00001a20fbaec34b56f8ccb136735e0"
TAILSCALE_IMAGE="tailscale/tailscale@sha256:b6f00ab1c0a8423591e587847c58ac21f64c043fc644a161a7f85791dbd94f45"
NET=neo-hs
HS=neo-headscale
CLIENT=neo-hs-client
PORT="${NEO_HS_PORT:-18080}"
HSD="$QC/headscale"
HS_USER=neo

cmd="${1:-}"
[ -n "$cmd" ] || die "usage: headscale.sh up|down|authkey|client-up|status"
shift || true
qc_require_tools docker

# A private CA and a server certificate for neo-headscale. Needed because the embedded DERP relay only works over TLS (a plain-http control server leaves
# the two nodes without a data path: measured in the preboot spike), and because the real control plane is https too: the unlock environment must carry a
# CA bundle (spike S2). The CA is only ever trusted by the test guest and the test client.
write_tls() {
	[ -f "$HSD/tls/server.pem" ] || {
		mkdir -p "$HSD/tls"
		openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=neo test CA" -keyout "$HSD/tls/ca.key" -out "$HSD/tls/ca.pem" 2>/dev/null
		openssl req -newkey rsa:2048 -nodes -subj "/CN=$HS" -keyout "$HSD/tls/server.key" -out "$HSD/tls/server.csr" 2>/dev/null
		printf 'subjectAltName=DNS:%s,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' "$HS" >"$HSD/tls/san.ext"
		openssl x509 -req -in "$HSD/tls/server.csr" -CA "$HSD/tls/ca.pem" -CAkey "$HSD/tls/ca.key" -CAcreateserial -days 30 -extfile "$HSD/tls/san.ext" -out "$HSD/tls/server.pem" 2>/dev/null
		chmod 0644 "$HSD/tls/server.key"
	}
}

write_config() {
	mkdir -p "$HSD/data"
	write_tls
	cat >"$HSD/config.yaml" <<EOF
server_url: https://$HS:$PORT
tls_cert_path: /etc/headscale/tls/server.pem
tls_key_path: /etc/headscale/tls/server.key
listen_addr: 0.0.0.0:$PORT
metrics_listen_addr: 127.0.0.1:9090
grpc_listen_addr: 127.0.0.1:50443
grpc_allow_insecure: false
noise:
  private_key_path: /var/lib/headscale/noise_private.key
prefixes:
  v4: 100.64.0.0/10
  v6: fd7a:115c:a1e0::/48
  allocation: sequential
derp:
  server:
    enabled: true
    region_id: 999
    region_code: "neo-test"
    region_name: "neo test DERP"
    verify_clients: true
    stun_listen_addr: "0.0.0.0:3478"
    private_key_path: /var/lib/headscale/derp_server_private.key
    automatically_add_embedded_derp_region: true
  urls: []
  paths: []
  auto_update_enabled: false
disable_check_updates: true
node:
  expiry: 0
database:
  type: sqlite
  sqlite:
    path: /var/lib/headscale/db.sqlite
    write_ahead_log: true
log:
  level: info
  format: text
policy:
  mode: file
  path: /etc/headscale/policy.json
dns:
  magic_dns: false
  base_domain: example-tailnet.test
  override_local_dns: false
  nameservers:
    global: []
unix_socket: /var/run/headscale/headscale.sock
unix_socket_permission: "0770"
logtail:
  enabled: false
taildrop:
  enabled: false
EOF
	# The ACL of the locked-mode node (owner answer 2026-12-21: it may only offer the unlock page and ssh 2222): nothing can be reached FROM it, and
	# only the owner's nodes and the test client reach it, on 443 and 2222 only. Owner nodes see each other freely.
	cat >"$HSD/policy.json" <<EOF
{
  "tagOwners": {
    "tag:neod-unlock": ["$HS_USER@"],
    "tag:neod-test": ["$HS_USER@"]
  },
  "acls": [
    { "action": "accept", "src": ["$HS_USER@", "tag:neod-test"], "dst": ["tag:neod-unlock:443,2222"] },
    { "action": "accept", "src": ["$HS_USER@"], "dst": ["$HS_USER@:*", "tag:neod-test:*"] },
    { "action": "accept", "src": ["tag:neod-test"], "dst": ["$HS_USER@:*"] }
  ]
}
EOF
}

hs() { docker exec "$HS" headscale "$@"; }

running() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null || true)" = true ]; }

user_id() { # creates the user when it is missing, prints its numeric id
	local out id
	out="$(hs users list -o json 2>/dev/null || true)"
	id="$(printf '%s' "$out" | tr -d ' \n' | grep -Eo "\"id\":[0-9]+,[^}]*\"name\":\"$HS_USER\"" | head -1 | grep -Eo '^"id":[0-9]+' | grep -Eo '[0-9]+' || true)"
	if [ -z "$id" ]; then
		hs users create "$HS_USER" >/dev/null
		out="$(hs users list -o json)"
		id="$(printf '%s' "$out" | tr -d ' \n' | grep -Eo "\"id\":[0-9]+,[^}]*\"name\":\"$HS_USER\"" | head -1 | grep -Eo '^"id":[0-9]+' | grep -Eo '[0-9]+' || true)"
	fi
	[ -n "$id" ] || die "could not find or create the headscale user $HS_USER"
	printf '%s' "$id"
}

authkey() {
	local tag="" reusable=(--reusable --expiration 24h) uid out key
	while [ $# -gt 0 ]; do
		case "$1" in
		--tag) tag="${2:?}"; shift 2 ;;
		--once) reusable=(--expiration 1h); shift ;;
		*) die "unknown option $1" ;;
		esac
	done
	case "$tag" in "" | tag:neod-unlock | tag:neod-test) ;; *) die "the tag must be tag:neod-unlock or tag:neod-test" ;; esac
	running "$HS" || die "headscale is not running: headscale.sh up"
	uid="$(user_id)"
	if [ -n "$tag" ]; then
		out="$(hs preauthkeys create --user "$uid" "${reusable[@]}" --tags "$tag" 2>&1)"
	else
		out="$(hs preauthkeys create --user "$uid" "${reusable[@]}" 2>&1)"
	fi
	key="$(printf '%s\n' "$out" | grep -E '^[A-Za-z0-9_.-]{20,}$' | tail -1 || true)"
	[ -n "$key" ] || die "headscale gave no key"
	printf '%s\n' "$key"
}

up() {
	write_config
	docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
	if ! running "$HS"; then
		docker rm -f "$HS" >/dev/null 2>&1 || true
		docker run -d --name "$HS" --network "$NET" \
			-p "127.0.0.1:$PORT:$PORT" \
			-v "$HSD/config.yaml:/etc/headscale/config.yaml:ro" \
			-v "$HSD/policy.json:/etc/headscale/policy.json:ro" \
			-v "$HSD/tls:/etc/headscale/tls:ro" \
			-v "$HSD/data:/var/lib/headscale" \
			"$HEADSCALE_IMAGE" serve >/dev/null
	fi
	local t=0
	until hs users list >/dev/null 2>&1; do
		[ "$t" -lt 60 ] || die "headscale did not come up in 60 s (docker logs $HS)"
		sleep 1
		t=$((t + 1))
	done
	user_id >/dev/null
	say "headscale is up: https://$HS:$PORT (guest: 10.0.2.2 neo-headscale, port $PORT)"
}

client_up() {
	running "$HS" || die "headscale is not running: headscale.sh up"
	docker rm -f "$CLIENT" >/dev/null 2>&1 || true
	local key
	key="$(authkey --tag tag:neod-test)"
	# the key is an argument of docker run (visible in ps and docker inspect while the container exists): a throw-away key (24 h) of a throw-away server
	docker run -d --name "$CLIENT" --network "$NET" --hostname neod-test-client \
		--cap-add NET_ADMIN --cap-add NET_RAW --device /dev/net/tun \
		-v "$HSD/tls/ca.pem:/neo-test-ca.pem:ro" -e SSL_CERT_FILE=/neo-test-ca.pem \
		-e "TS_AUTHKEY=$key" -e "TS_EXTRA_ARGS=--login-server=https://$HS:$PORT" -e TS_USERSPACE=false -e TS_NO_LOGS_NO_SUPPORT=true -e TS_STATE_DIR=/var/lib/tailscale -e TS_HOSTNAME=neod-test-client \
		"$TAILSCALE_IMAGE" >/dev/null
	local t=0
	until docker exec "$CLIENT" tailscale ip -4 >/dev/null 2>&1; do
		[ "$t" -lt 60 ] || die "the test client did not join in 60 s (docker logs $CLIENT)"
		sleep 1
		t=$((t + 1))
	done
	say "test client joined: $(docker exec "$CLIENT" tailscale ip -4 | head -1)"
}

down() {
	docker rm -f "$CLIENT" >/dev/null 2>&1 || true
	docker rm -f "$HS" >/dev/null 2>&1 || true
	docker network rm "$NET" >/dev/null 2>&1 || true
	if [ "${1:-}" = --purge ]; then rm -rf "${HSD:?}"; fi
	say "headscale and the test client are gone"
}

case "$cmd" in
up) up ;;
down) down "$@" ;;
authkey) authkey "$@" ;;
client-up) client_up ;;
ca) printf '%s\n' "$HSD/tls/ca.pem" ;;
status) if running "$HS"; then echo running; else echo stopped; fi ;;
*) die "unknown command $cmd" ;;
esac
