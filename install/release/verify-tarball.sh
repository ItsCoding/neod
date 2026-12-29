#!/usr/bin/env bash
# Verifies a release tarball: SHA-256 against SHA256SUMS, complete layout, the bundled Node's SHA-256,
# and the native modules. For the host-native arch the modules are loaded by the bundled Node inside
# the container $NEO_VERIFY_CONTAINER (default $NEO_DEV_TARGET_NAME, else neo-dev-target).
# For the other arch the three native files (@node-rs/argon2, better-sqlite3 and @lydell/node-pty) must exist by name and be
# ELF of that arch. With --run-foreign the modules are also loaded under emulation:
#   docker run --platform linux/<arch> <the Dockerfile's pinned debian image> <bundled node> -e <check>
# That is slow (minutes under emulation), so it is off by default.
# With --fresh the modules and Caddy of the tarball's own arch are loaded the same way, in a throwaway `docker run --rm` of the
# Dockerfile's pinned image: no dev target container is needed (CI builds and checks a release on a bare runner this way).
# Usage: bash install/release/verify-tarball.sh [--fresh] [--run-foreign] <dist-release/neo-<version>-linux-<arch>.tar.gz>
set -euo pipefail

RUN_FOREIGN=0
FRESH=0
while [ "$#" -gt 1 ]; do
  case "$1" in
    --run-foreign) RUN_FOREIGN=1 ;;
    --fresh) FRESH=1 ;;
    *) break ;;
  esac
  shift
done
if [ "$#" -ne 1 ] || [ "${1#--}" != "$1" ]; then
  echo "usage: $0 [--fresh] [--run-foreign] <tarball>" >&2
  exit 2
fi
TARBALL_DIR="$(cd "$(dirname "$1")" && pwd)"
BASE="$(basename "$1")"
TARBALL="$TARBALL_DIR/$BASE"
[ -f "$TARBALL" ] || { echo "no such file: $TARBALL" >&2; exit 1; }

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
NODE_VERSION=26.15.0
CONTAINER="${NEO_VERIFY_CONTAINER:-${NEO_DEV_TARGET_NAME:-neo-dev-target}}"
DEBIAN_IMAGE="$(awk -F= '/^ARG DEBIAN_IMAGE=/ { print $2 }' "$ROOT/install/release/Dockerfile")"

case "$BASE" in
  neo-*-linux-amd64.tar.gz) ARCH=amd64; NODE_ARCH=x64; ELF_MACHINE="x86-64" ;;
  neo-*-linux-arm64.tar.gz) ARCH=arm64; NODE_ARCH=arm64; ELF_MACHINE="aarch64" ;;
  *) echo "unexpected tarball name: $BASE" >&2; exit 1 ;;
esac
NODE_TAR="node-v$NODE_VERSION-linux-$NODE_ARCH.tar.xz"
# Loads the native modules, spawns a pty with node-pty (resolved from @neo/host, which owns it), then imports the workspace packages.
CHECK='const Database = require("better-sqlite3"); new Database(":memory:").close(); require("@node-rs/argon2"); const pty = require("node:module").createRequire(require("node:fs").realpathSync("node_modules/@neo/host") + "/package.json")("@lydell/node-pty"); let out = ""; const p = pty.spawn("/bin/sh", ["-c", "echo pty-spawn-ok"], { name: "xterm", cols: 80, rows: 24 }); p.onData((d) => { out += d; }); p.onExit(() => { if (!out.includes("pty-spawn-ok")) { console.error("node-pty output: " + out); process.exit(1); } import("@neo/shared").then(() => import("@neo/host")).then(() => console.log("native modules and workspace packages load")); });'

echo "[1/5] SHA-256 of $BASE"
LINE="$(grep " $BASE\$" "$TARBALL_DIR/SHA256SUMS" || true)"
[ -n "$LINE" ] || { echo "$BASE is not listed in SHA256SUMS" >&2; exit 1; }
(cd "$TARBALL_DIR" && printf '%s\n' "$LINE" | shasum -a 256 -c -)

WORK="$(mktemp -d)"
# /var/tmp, not /tmp: the dev target mounts /tmp as tmpfs, where `docker cp` cannot write
REMOTE="/var/tmp/neo-verify-$$"
cleanup() {
  rm -rf "$WORK"
  docker exec "$CONTAINER" rm -rf "$REMOTE" >/dev/null 2>&1 || true
}
trap cleanup EXIT
tar -xzf "$TARBALL" -C "$WORK"
NEO="$WORK/neo"

echo "[2/5] layout and bundled Node"
REQUIRED=(
  VERSION
  app/package.json
  app/dist/main.js
  app/dist/jobs/entry.js
  app/dist/helper/main.js
  app/dist/agent/main.js
  app/icloud/Dockerfile
  app/icloud/IMAGE_TAG
  app/icloud/requirements.txt
  app/icloud/worker.py
  app/icloud/archive.py
  app/icloud/drive.py
  app/icloud/errors.py
  app/icloud/immich.py
  app/icloud/overrides.py
  app/icloud/photos.py
  app/icloud/report.py
  app/icloud/signin.py
  app/takeout/Dockerfile
  app/takeout/IMAGE_TAG
  app/takeout/requirements.txt
  app/takeout/schema.json
  app/takeout/worker.py
  app/takeout/apply.py
  app/takeout/archive.py
  app/takeout/audit.py
  app/takeout/best.py
  app/takeout/dupes.py
  app/takeout/errors.py
  app/takeout/files.py
  app/takeout/fsio.py
  app/takeout/icloud.py
  app/takeout/immich.py
  app/takeout/index.py
  app/takeout/journal.py
  app/takeout/jsonstream.py
  app/takeout/media.py
  app/takeout/names.py
  app/takeout/overrides.py
  app/takeout/pairing.py
  app/takeout/parts.py
  app/takeout/plan.py
  app/takeout/report.py
  app/takeout/safe.py
  app/takeout/stacks.py
  app/takeout/unpack.py
  app/takeout/xmp.py
  app/drizzle/meta/_journal.json
  app/templates/static/package.json
  app/templates/static/package-lock.json
  app/templates/static/Dockerfile
  app/templates/fullstack/package.json
  app/templates/fullstack/package-lock.json
  app/templates/fullstack/Dockerfile
  app/templates/fullstack/server/app.test.ts
  app/templates/api/package.json
  app/templates/api/package-lock.json
  app/templates/api/Dockerfile
  app/templates/blank/package.json
  app/templates/blank/Dockerfile
  app/node_modules/better-sqlite3/package.json
  app/node_modules/@node-rs/argon2/package.json
  app/node_modules/@neo/shared/dist/index.js
  app/node_modules/@neo/host/dist/index.js
  app/node_modules/@neo/host/dist/remote/askpass.js
  app/node_modules/@neo/host/bin/neo-ssh-askpass
  web/index.html
  spike/run-local.sh
  install/stages/62-tailscale.sh
  install/tailscale/tailscale-archive-keyring.gpg.sha256
  install/stages/65-virtualization.sh
  install/stages/66-jobs.sh
  install/stages/67-helper.sh
  install/stages/68-nas.sh
  install/units/neo-helper.socket
  install/units/neo-helper.service
  install/stages/73-files.sh
  install/tools/home-folders.sh
  install/tools/home-tidy.sh
  install/units/neo-files-host.socket
  install/units/neo-files-host@.service
  install/units/neo-files-roots.socket
  install/units/neo-files-roots@.service
  app/dist/files/helper-main.js
  app/dist/files/vm-helper.js
  install/stages/70-network.sh
  install/stages/72-docker.sh
  install/docker/neo-docker-firewall.sh
  install/docker/neo-docker-store.sh
  install/docker/merge-daemon-json.mjs
  install/docker/daemon.neo.json
  install/docker/docker-apt-key.sha256
  install/restic.image
  install/units/neo-docker-firewall.service
  install/net/check-nm-profile.sh
  install/tools/virtio-win-crosscheck.sh
  install/virtio-win.sha256
  install/polkit/50-neo-jobs.rules
  caddy/caddy
  cli/dist/neod-linux-amd64
  cli/dist/neod-linux-arm64
  cli/dist/neod-darwin-amd64
  cli/dist/neod-darwin-arm64
  install/stages/75-gateway.sh
  install/units/neo-caddy.service
  install/caddy/bootstrap.json
  install/polkit/51-neo-gateway.rules
  install/stages/76-dns.sh
  install/units/neo-dns-ts.service
  install/units/neo-dns-lan.service
  install/stages/77-cloudflared.sh
  install/stages/69-apt.sh
  install/units/neo-apt-check.service
  install/units/neo-apt-upgrade.service
  install/units/neo-apt-simulate.service
  install/units/neo-apt-security-on.service
  install/units/neo-apt-security-off.service
  install/units/neo-apt-upgrade-list.service
  install/units/neo-apt-needrestart.service
  install/units/neo-apt-restart-services.service
  install/apt/52neo-security-updates
  install/apt/52neo-security-updates.off
  install/apt/neo-apt-upgrade-list.sh
  install/apt/neo-apt-security-kernel.sh
  install/apt/needrestart-neo.conf
  install/stages/78-update.sh
  install/hwcheck/run.sh
  install/units/neo-hwcheck.service
  install/units/neo-hwcheck-boot.service
  install/update/run.sh
  install/update/rollback.sh
  install/update/lib.sh
  install/update/keys.sh
  install/update/recover.sh
  install/update/cli.sh
  install/update/trusted-keys.txt
  install/update/keys/release-1.pub
  install/update/keys/nightly/nightly-1.pub
  install/units/neo-update-recover.service
  install/stages/80-preboot.sh
  install/tools/state-lock/common.sh
  install/tools/state-lock/manifest.sh
  install/tools/system-move/move.sh
  install/tools/system-move/lib.sh
  install/tools/system-move/checks.sh
  install/tools/system-move/copy-lib.sh
  install/tools/system-move/boot-lib.sh
  install/tools/system-move/prepare.sh
  install/tools/system-move/cutover.sh
  install/tools/system-move/after.sh
  install/tools/system-move/root.list
  install/preboot/lib.sh
  install/preboot/ensure.sh
  install/preboot/inplace-lib.sh
  install/preboot/inplace-journal.sh
  install/preboot/inplace-boot.sh
  install/preboot/reencrypt-run.sh
  install/preboot/neo-preboot
  install/preboot/allow-list.txt
  install/preboot/hooks/neo-preboot
  install/preboot/scripts/init-premount/neo-preboot
  install/preboot/scripts/local-top/neo-preboot
  install/preboot/scripts/init-bottom/neo-preboot
  install/preboot/post-update/neo-preboot-check
  install/preboot/post-kernel/zzz-neo-preboot-pin
  install/preboot/conf/dropbear.conf
  install/preboot/conf/initramfs.conf.d/neo-preboot.conf
  install/preboot/units/neo-preboot-refresh.service
  install/preboot/units/neo-preboot-refresh.path
  install/preboot/units/neo-preboot-refresh.timer
  install/preboot/units/neo-preboot-inplace-finish.service
  install/preboot/units/neo-preboot-reencrypt.service
  app/dist/preboot/main.js
  app/dist/preboot/page-main.js
  app/dist/preboot/ssh-menu-main.js
  app/dist/statelock/recovery.js
  app/dist/statelock/header-backup.js
  app/dist/statelock/rate.js
  app/dist/statelock/addresses.js
  app/dist/statelock/page.js
  install/units/neo-cloudflared.service
  app/dist/drop/public/main.js
  app/dist/listen-fd.js
  app/dist/drop/public/server.js
  app/dist/drop/public/assets.js
  app/dist/drop/public/assets-direct.js
  app/dist/drop/public/assets-room.js
  app/dist/drop/public/room-socket.js
  app/dist/drop/files/main.js
  install/stages/74-drop.sh
  app/dist/power/main.js
  app/dist/power/button.js
  install/stages/61-power.sh
  install/units/neo-power.service
  install/power/neo-power.conf
  install/units/neo-drop-files.service
  install/units/neo-drop-public.service
  install/units/neo-drop-public.socket
  install/tmpfiles/neo-drop.conf
  app/dist/signin-public/main.js
  app/dist/signin-public/server.js
  app/dist/signin-public/provider.js
  app/dist/signin-public/adapter.js
  app/dist/signin-public/api-client.js
  app/dist/signin-public/limits.js
  app/dist/signin-public/pages.js
  app/dist/signin-public/script.js
  install/stages/74-signin.sh
  install/units/neo-signin-public.service
  install/units/neo-signin-public.socket
  install/tmpfiles/neo-signin.conf
  install/logrotate/neo-cloudflared
  install/cloudflared.sha256
  "cloudflared/cloudflared-linux-$ARCH.deb"
  "node/$NODE_TAR"
  node/SHA256SUMS
)
for path in "${REQUIRED[@]}"; do
  [ -f "$NEO/$path" ] || { echo "missing: neo/$path" >&2; exit 1; }
done
[ -d "$NEO/install" ] || { echo "missing: neo/install" >&2; exit 1; }
# ssh starts this program for a saved server's password; one that cannot be executed would read as an empty password.
[ -x "$NEO/app/node_modules/@neo/host/bin/neo-ssh-askpass" ] \
  || { echo "neo-ssh-askpass is not executable" >&2; exit 1; }
# The app templates ship as sources: no installed packages and no build output.
[ -z "$(find "$NEO/app/templates" \( -name node_modules -o -name dist \) -print -quit)" ] \
  || { echo "app/templates must not contain node_modules or dist" >&2; exit 1; }
# The Google Photos import worker's image is built from app/takeout on the host: no tests and no caches in it.
[ -z "$(find "$NEO/app/takeout" \( -name 'test*' -o -name __pycache__ \) -print -quit)" ] \
  || { echo "app/takeout must not contain tests or __pycache__" >&2; exit 1; }
# The iCloud worker's image is built from app/icloud on the host: no tests and no caches in it.
[ -z "$(find "$NEO/app/icloud" \( -name 'test*' -o -name 'fakes.py' -o -name __pycache__ \) -print -quit)" ] \
  || { echo "app/icloud must not contain tests or __pycache__" >&2; exit 1; }
# Every shell script of the release parses (a typo in a stage would only show on the NUC otherwise).
while IFS= read -r script; do
  bash -n "$script" || { echo "syntax error in ${script#"$NEO"/}" >&2; exit 1; }
done < <(find "$NEO/install" -name '*.sh' -type f | LC_ALL=C sort)
# Docker (3.N): neo may restart the cloudflared unit and no other unit of the Docker side, every Docker job kind is in the
# bundle the job runner starts, and the installer's default features include Docker and the Desktop view.
grep -q 'neo-cloudflared.service' "$NEO/install/polkit/51-neo-gateway.rules" \
  || { echo "51-neo-gateway.rules does not list neo-cloudflared.service" >&2; exit 1; }
if grep -q 'neo-docker-firewall' "$NEO/install/polkit/51-neo-gateway.rules"; then
  echo "51-neo-gateway.rules must not let neod control the Docker firewall unit" >&2; exit 1
fi
# neo Drop: neo may restart the confined file unit (and the polkit rule says exactly that unit), the public service's compiled
# sources import neither the database nor the file system, and its unit is the throwaway user with only the neo-drop group.
grep -q 'neo-drop-files.service' "$NEO/install/polkit/51-neo-gateway.rules" \
  || { echo "51-neo-gateway.rules does not list neo-drop-files.service" >&2; exit 1; }
if grep -q 'neo-drop-public' "$NEO/install/polkit/51-neo-gateway.rules"; then
  echo "51-neo-gateway.rules must not let neod control neo-drop-public.service" >&2; exit 1
fi
drop_public_dir="$NEO/app/dist/drop/public"
# The files main.js can load: everything under public/ (any depth) and the three modules it may import from outside the folder.
# The compiled test helper and tests are in the build but never loaded by main.js.
drop_public_files="$(find "$drop_public_dir" -type f -name '*.js' ! -name 'test-support.js' ! -name '*.test.js')"
for drop_public_js in $drop_public_files "$NEO/app/dist/drop/internal-protocol.js" "$NEO/app/dist/auth/ratelimit.js" "$NEO/app/dist/listen-fd.js"; do
  [ -f "$drop_public_js" ] || { echo "${drop_public_js#"$NEO"/} is missing" >&2; exit 1; }
  if grep -Eq "from ['\"](node:)?(fs|fs/promises|child_process)['\"]|better-sqlite3|drizzle-orm|/db/|/storage\\.js|@neo/host" "$drop_public_js"; then
    echo "${drop_public_js#"$NEO"/} imports the database, the file system or a Drop service" >&2; exit 1
  fi
done
# A new import out of the public folder would pull code in that the check above does not look at.
# shellcheck disable=SC2086  # the list is words by design
drop_public_foreign="$(grep -hoE "from ['\"]\\.\\.[^'\"]*['\"]" $drop_public_files | sort -u | grep -vxE "from ['\"](\\.\\./internal-protocol\\.js|\\.\\./\\.\\./auth/ratelimit\\.js|\\.\\./\\.\\./listen-fd\\.js)['\"]" || true)"
if [ -n "$drop_public_foreign" ]; then
  echo "the Drop public service imports code from outside its folder that is not checked: $drop_public_foreign" >&2; exit 1
fi
if ! grep -q '^DynamicUser=yes' "$NEO/install/units/neo-drop-public.service" \
  || ! grep -q '^SupplementaryGroups=neo-drop$' "$NEO/install/units/neo-drop-public.service"; then
  echo "neo-drop-public.service is not a DynamicUser with only the neo-drop group" >&2; exit 1
fi
# The public service has no IP address and no port of its own: it takes the socket Caddy dials from systemd.
drop_public_unit="$NEO/install/units/neo-drop-public.service"
if ! grep -q '^IPAddressDeny=any$' "$drop_public_unit" \
  || grep -q '^IPAddressAllow=' "$drop_public_unit" \
  || ! grep -q '^RestrictAddressFamilies=AF_UNIX$' "$drop_public_unit" \
  || ! grep -q '^PrivateNetwork=yes$' "$drop_public_unit" \
  || grep -Eq 'NEO_DROP_PUBLIC_PORT|NEO_DROP_ORIGIN_HTTP|NEO_DROP_PUBLIC_CHUNK_BYTES' "$drop_public_unit"; then
  echo "neo-drop-public.service must deny every IP address (IPAddressDeny=any, no IPAddressAllow), allow AF_UNIX only, use PrivateNetwork=yes and set no test switch" >&2; exit 1
fi
drop_public_socket="$NEO/install/units/neo-drop-public.socket"
if ! grep -q '^ListenStream=/run/neo-drop-public.sock$' "$drop_public_socket" \
  || ! grep -q '^SocketUser=neo-caddy$' "$drop_public_socket" \
  || ! grep -q '^SocketMode=0600$' "$drop_public_socket"; then
  echo "neo-drop-public.socket is not /run/neo-drop-public.sock, owned by neo-caddy, mode 0600" >&2; exit 1
fi
# The public sign-in: the same confinement as Drop's public service. What its compiled sources import from neod stays in the
# folder, apart from two modules that import neither the database nor the file system.
if grep -q 'neo-signin-public' "$NEO/install/polkit/51-neo-gateway.rules"; then
  echo "51-neo-gateway.rules must not let neod control neo-signin-public.service" >&2; exit 1
fi
signin_public_dir="$NEO/app/dist/signin-public"
signin_public_files="$(find "$signin_public_dir" -type f -name '*.js' ! -name 'test-support.js' ! -name '*.test.js')"
for signin_public_js in $signin_public_files "$NEO/app/dist/drop/internal-protocol.js" "$NEO/app/dist/listen-fd.js"; do
  if grep -Eq "from ['\"](node:)?(fs|fs/promises|child_process)['\"]|better-sqlite3|drizzle-orm|/db/|@neo/host" "$signin_public_js"; then
    echo "${signin_public_js#"$NEO"/} imports the database, the file system or the host package" >&2; exit 1
  fi
done
# shellcheck disable=SC2086  # the list is words by design
signin_public_foreign="$(grep -hoE "from ['\"]\\.\\.[^'\"]*['\"]" $signin_public_files | sort -u | grep -vxE "from ['\"](\\.\\./drop/internal-protocol\\.js|\\.\\./listen-fd\\.js)['\"]" || true)"
if [ -n "$signin_public_foreign" ]; then
  echo "the sign-in public service imports code from outside its folder that is not checked: $signin_public_foreign" >&2; exit 1
fi
signin_public_unit="$NEO/install/units/neo-signin-public.service"
if ! grep -q '^DynamicUser=yes' "$signin_public_unit" \
  || ! grep -q '^SupplementaryGroups=neo-signin$' "$signin_public_unit"; then
  echo "neo-signin-public.service is not a DynamicUser with only the neo-signin group" >&2; exit 1
fi
if ! grep -q '^IPAddressDeny=any$' "$signin_public_unit" \
  || grep -q '^IPAddressAllow=' "$signin_public_unit" \
  || ! grep -q '^RestrictAddressFamilies=AF_UNIX$' "$signin_public_unit" \
  || ! grep -q '^PrivateNetwork=yes$' "$signin_public_unit" \
  || grep -q 'NEO_SIGNIN_PUBLIC_PORT' "$signin_public_unit"; then
  echo "neo-signin-public.service must deny every IP address (IPAddressDeny=any, no IPAddressAllow), allow AF_UNIX only, use PrivateNetwork=yes and set no test switch" >&2; exit 1
fi
signin_public_socket="$NEO/install/units/neo-signin-public.socket"
if ! grep -q '^ListenStream=/run/neo-signin-public.sock$' "$signin_public_socket" \
  || ! grep -q '^SocketUser=neo-caddy$' "$signin_public_socket" \
  || ! grep -q '^SocketMode=0600$' "$signin_public_socket"; then
  echo "neo-signin-public.socket is not /run/neo-signin-public.sock, owned by neo-caddy, mode 0600" >&2; exit 1
fi
for kind in stack.deploy stack.action stack.delete image.pull image.update volume.backup volume.restore backup.maintain; do
  grep -rqF "\"$kind\"" "$NEO/app/dist/jobs/kinds" \
    || { echo "app/dist/jobs/kinds has no job kind $kind" >&2; exit 1; }
done
grep -Eq '^NEO_ALL_FEATURES=.*,docker,docker\.git,docker\.tunnel,docker\.nas,docker\.backups,desktop,desktop\.services(,|$)' "$NEO/install/stages/20-user-dirs.sh" \
  || { echo "the default features of stage 20 do not include the docker and desktop features" >&2; exit 1; }
[ ! -e "$NEO/install/release" ] && [ ! -e "$NEO/install/dev-target" ] \
  || { echo "install/ must not contain release/ or dev-target/" >&2; exit 1; }
EXPECTED="$(awk -v f="$NODE_TAR" '$2 == f { print $1 }' "$ROOT/install/release/node-checksums.txt")"
ACTUAL="$(shasum -a 256 "$NEO/node/$NODE_TAR" | awk '{ print $1 }')"
[ -n "$EXPECTED" ] && [ "$ACTUAL" = "$EXPECTED" ] \
  || { echo "bundled Node SHA-256 mismatch for $NODE_TAR" >&2; exit 1; }
CFD_FILE="cloudflared-linux-$ARCH.deb"
CFD_EXPECTED="$(awk -v f="$CFD_FILE" '$2 == f { print $1 }' "$ROOT/install/cloudflared.sha256")"
CFD_ACTUAL="$(shasum -a 256 "$NEO/cloudflared/$CFD_FILE" | awk '{ print $1 }')"
[ -n "$CFD_EXPECTED" ] && [ "$CFD_ACTUAL" = "$CFD_EXPECTED" ] \
  || { echo "bundled cloudflared SHA-256 mismatch for $CFD_FILE" >&2; exit 1; }
tar -xJf "$NEO/node/$NODE_TAR" -C "$WORK"
mv "$WORK/node-v$NODE_VERSION-linux-$NODE_ARCH" "$WORK/nodebin"

echo "[3/5] native modules ($ARCH)"
HOST_ARCH="$(uname -m)"
case "$HOST_ARCH" in
  arm64|aarch64) HOST_ARCH=arm64 ;;
  x86_64) HOST_ARCH=amd64 ;;
esac

if [ "$ARCH" = "$HOST_ARCH" ] && [ "$FRESH" -eq 0 ]; then
  # Load the modules with the bundled Node, inside the real-host container.
  docker exec "$CONTAINER" mkdir -p "$REMOTE"
  docker cp "$WORK/." "$CONTAINER:$REMOTE/"
  docker exec -w "$REMOTE/neo/app" "$CONTAINER" "$REMOTE/nodebin/bin/node" -e "$CHECK"
else
  # Cross-arch: the modules cannot run on this host. Each native file must exist by name and be ELF of this arch.
  for name in "@node-rs/argon2-linux-$NODE_ARCH-gnu/argon2.linux-$NODE_ARCH-gnu.node" "better-sqlite3/prebuilds/linux-$NODE_ARCH.node" "@lydell/node-pty-linux-$NODE_ARCH/pty.node"; do
    found=0
    while IFS= read -r f; do
      found=1
      MACHINE="$(file -Lb "$f")"
      case "$MACHINE" in
        *"$ELF_MACHINE"*) ;;
        *) echo "wrong ELF machine for $ARCH: ${f#"$NEO"/}: $MACHINE" >&2; exit 1 ;;
      esac
    done < <(find "$NEO/app/node_modules/.pnpm" -path "*/node_modules/$name" -type f)
    [ "$found" -eq 1 ] || { echo "missing native module for $ARCH: $name" >&2; exit 1; }
  done
  echo "argon2, better-sqlite3 and node-pty native files for $ARCH are $ELF_MACHINE ELF"
  if [ "$RUN_FOREIGN" -eq 1 ] || [ "$FRESH" -eq 1 ]; then
    echo "loading the modules in a throwaway container (linux/$ARCH, $DEBIAN_IMAGE)"
    # Node 26 needs libatomic.so.1 (Debian's libatomic1), which the plain image lacks; stage 30 of the installer adds it on a host.
    LOADED="$(docker run --rm -e DEBIAN_FRONTEND=noninteractive --platform "linux/$ARCH" -v "$NEO:/neo:ro" -v "$WORK/nodebin:/nodebin:ro" -w /neo/app "$DEBIAN_IMAGE" \
      bash -c 'apt-get update -qq >/dev/null && apt-get install -y -qq --no-install-recommends libatomic1 >/dev/null && exec /nodebin/bin/node -e "$1"' bash "$CHECK")"
    echo "$LOADED"
    [[ "$LOADED" == *"native modules and workspace packages load"* ]] \
      || { echo "the $ARCH modules did not load in the throwaway container" >&2; exit 1; }
  else
    echo "skipped the load check under emulation (pass --run-foreign to run it)"
  fi
fi

echo "[4/5] caddy ($ARCH)"
# The gateway's Caddy must be an ELF of this arch, and must carry the Cloudflare DNS module (the wildcard certificate).
CADDY_MACHINE="$(file -Lb "$NEO/caddy/caddy")"
case "$CADDY_MACHINE" in
  *"$ELF_MACHINE"*) ;;
  *) echo "wrong ELF machine for $ARCH: caddy/caddy: $CADDY_MACHINE" >&2; exit 1 ;;
esac
if [ "$ARCH" = "$HOST_ARCH" ] && [ "$FRESH" -eq 0 ]; then
  MODULES="$(docker exec "$CONTAINER" "$REMOTE/neo/caddy/caddy" list-modules)"
  VERSION_LINE="$(docker exec "$CONTAINER" "$REMOTE/neo/caddy/caddy" version)"
  [[ "$MODULES" == *"dns.providers.cloudflare"* ]] || { echo "caddy has no dns.providers.cloudflare module" >&2; exit 1; }
  echo "caddy $VERSION_LINE runs and has dns.providers.cloudflare"
elif [ "$RUN_FOREIGN" -eq 1 ] || [ "$FRESH" -eq 1 ]; then
  MODULES="$(docker run --rm --platform "linux/$ARCH" -v "$NEO:/neo:ro" "$DEBIAN_IMAGE" /neo/caddy/caddy list-modules)"
  [[ "$MODULES" == *"dns.providers.cloudflare"* ]] || { echo "caddy ($ARCH, emulated) has no dns.providers.cloudflare module" >&2; exit 1; }
  echo "caddy for $ARCH runs under emulation and has dns.providers.cloudflare"
else
  echo "caddy for $ARCH is $ELF_MACHINE ELF; skipped running it under emulation (pass --run-foreign to run it)"
fi

echo "[5/5] verified $BASE"
