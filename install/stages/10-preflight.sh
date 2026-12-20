# shellcheck shell=bash disable=SC2034
# Stage 10: refuse early, before anything on the host changes.

[ "$(id -u)" -eq 0 ] || die "run as root: sudo bash install/install.sh"

# shellcheck source=/dev/null
os="$(. /etc/os-release && printf '%s %s' "${ID:-}" "${VERSION_ID:-}")"
[ "$os" = "debian 13" ] || die "Debian 13 (trixie) is required, this host is: $os"

systemd_state="$(systemctl is-system-running 2>/dev/null || true)"
case "$systemd_state" in
running | degraded) ;;
*) die "systemd must be running as PID 1 (state: ${systemd_state:-unknown})" ;;
esac

neo_account_guard
net_pending_guard
# With the state lock configured every stage writes into paths that live in the encrypted volume: refuse while it is locked.
state_lock_ready || die "the encrypted state volume is not mounted (the host is locked, or $NEO_STATE_LOCK_LIB/binds.sh is missing). Nothing was changed. Unlock first (sudo neo-unlock, or the lock page), then run the installer again."

for tool in tar xz sha256sum curl runuser setsid timeout head useradd install ip awk; do
	command -v "$tool" >/dev/null || die "missing tool: $tool (apt-get install it first)"
done

# The release must be complete and built for this machine.
for path in VERSION app/dist/main.js app/dist/cli/neo.js web/index.html node/SHA256SUMS; do
	[ -f "$RELEASE_SRC/$path" ] || die "this is not a complete neod release: $RELEASE_SRC/$path is missing"
done
VERSION="$(tr -d '\n' <"$RELEASE_SRC/VERSION")"
[[ "$VERSION" =~ ^[0-9A-Za-z][0-9A-Za-z._-]*$ ]] || die "VERSION has an unexpected form"

case "$(uname -m)" in
x86_64) node_arch=x64 ;;
aarch64) node_arch=arm64 ;;
*) die "unsupported CPU architecture: $(uname -m)" ;;
esac
shopt -s nullglob
node_tars=("$RELEASE_SRC"/node/node-v*-linux-*.tar.xz)
shopt -u nullglob
[ "${#node_tars[@]}" -eq 1 ] || die "expected exactly one Node tarball in $RELEASE_SRC/node"
NODE_TARBALL="${node_tars[0]}"
[[ "$NODE_TARBALL" == *"-linux-$node_arch.tar.xz" ]] \
	|| die "this release is built for another CPU architecture than this host ($(uname -m))"
NODE_VERSION="$(basename "$NODE_TARBALL")"
NODE_VERSION="${NODE_VERSION#node-}"
NODE_VERSION="${NODE_VERSION%%-linux-*}"

# Hardware virtualisation: /dev/kvm, and on x86_64 the CPU flag. Without it VMs run under TCG (very slow): test hosts only.
NEO_ACCEL=kvm
if [ ! -c /dev/kvm ] || { [ "$(uname -m)" = x86_64 ] && ! grep -Eqw 'vmx|svm' /proc/cpuinfo; }; then
	[ "$ALLOW_TCG" -eq 1 ] \
		|| die "KVM is not available on this host (/dev/kvm is missing). Enable Intel VT-x or AMD-V (SVM) in the firmware setup, or pass --allow-tcg on a test host (VMs will be very slow)."
	warn "KVM is not available: VMs will run under TCG emulation and be very slow (--allow-tcg)"
	NEO_ACCEL=tcg
fi

# 2 GiB free on /opt and /var (in KiB).
for dir in /opt /var; do
	free_kib="$(df -Pk "$dir" | awk 'NR == 2 { print $4 }')"
	[ "$free_kib" -ge 2097152 ] || die "less than 2 GiB free on $dir"
done

log "Debian 13, systemd $systemd_state, release $VERSION for $(uname -m)"
