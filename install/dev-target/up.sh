#!/usr/bin/env bash
# Starts the real-host dev target and waits until systemd is up. Idempotent.
# Env (defaults in brackets; see env.sh, which also reads the git-ignored local.env), so several instances can run
# side by side, e.g. one per git worktree:
#   NEO_DEV_TARGET_NAME      container name and hostname [neo-dev-target]
#   NEO_DEV_TARGET_SSH_PORT  sshd port published on 127.0.0.1 [2222]
#   NEO_DEV_TARGET_USER      login user in the container, uid 1000, sudo without a password [user]
# Example: NEO_DEV_TARGET_NAME=neo-dev-a NEO_DEV_TARGET_SSH_PORT=2223 bash install/dev-target/up.sh
# A running container whose authorized key differs from .state/id_ed25519.pub is recreated.
# /var/lib/docker and /var/lib/containerd are anonymous volumes: the Docker that stage 72 installs inside the target
# would otherwise sit on the container's overlay and fall back to the vfs storage driver, which copies every layer in
# full and fills the Docker VM disk. `down.sh` (docker rm -f -v) removes the volumes with the container.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
. "$here/env.sh"
container="$NEO_DEV_TARGET_NAME"
port="$NEO_DEV_TARGET_SSH_PORT"
login_user="$NEO_DEV_TARGET_USER"
state_dir="$here/.state"

# Fail fast (exit 3) when the Docker VM disk is nearly full; the fix it prints is `pnpm dev-target:prune`.
bash "$here/preflight.sh"

# Keep a running container only if it trusts this checkout's key; otherwise ssh would fail on a stale key.
recreate=1
running="$(docker container inspect -f '{{.State.Running}}' "$container" 2>/dev/null || true)"
if [ "$running" = "true" ] && [ -f "$state_dir/id_ed25519.pub" ]; then
	keys="$(docker exec "$container" cat "/home/$login_user/.ssh/authorized_keys" 2>/dev/null || true)"
	if grep -qxF -- "$(cat "$state_dir/id_ed25519.pub")" <<<"$keys"; then
		recreate=0
	fi
fi

if [ "$recreate" -eq 1 ]; then
	mkdir -p "$state_dir"
	chmod 0700 "$state_dir"
	if [ ! -f "$state_dir/id_ed25519" ]; then
		ssh-keygen -q -t ed25519 -N "" -C "$container" -f "$state_dir/id_ed25519"
	fi
	docker build --tag neo-dev-target --build-arg "LOGIN_USER=$login_user" "$here"
	docker rm -f -v "$container" >/dev/null 2>&1 || true
	docker run --detach --name "$container" --hostname "$container" \
		--label neo.dev-target=1 \
		--privileged --cgroupns=host \
		--tmpfs /run --tmpfs /tmp \
		--mount type=volume,dst=/var/lib/docker \
		--mount type=volume,dst=/var/lib/containerd \
		--stop-signal SIGRTMIN+3 \
		--publish "127.0.0.1:$port:22" \
		neo-dev-target >/dev/null
fi

ready=0
for _ in $(seq 1 60); do
	sysstate="$(docker exec "$container" sh -c 'systemctl is-system-running || true' 2>/dev/null || true)"
	case "$sysstate" in
		running | degraded)
			ready=1
			break
			;;
	esac
	sleep 1
done

if [ "$ready" -ne 1 ]; then
	echo "$container: systemd did not reach running/degraded within 60s (last state: ${sysstate:-none})." >&2
	echo "Container logs (tail):" >&2
	docker logs --tail 50 "$container" >&2 || true
	echo "Failed units:" >&2
	docker exec "$container" systemctl --failed --no-pager >&2 || true
	exit 1
fi

echo "$container is up (systemd: $sysstate). ssh: ssh -i $state_dir/id_ed25519 -p $port $login_user@127.0.0.1"
